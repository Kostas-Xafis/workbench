// The renderer only sees /usr, fonts, a private temporary directory and
// the gateway socket and an optional frame socket. Credentials and the user's environment stay outside.
#include "session.h"
#include "surface.h"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <poll.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

Child engine, gateway;
static Child demo;
static char *root;
const char *host_socket;
Json *host_info;

static gboolean spawn(Child *child, const char *cwd, char **args, char **env, GError **error) {
    return g_spawn_async_with_pipes(cwd, args, env, G_SPAWN_DO_NOT_REAP_CHILD,
        NULL, NULL, &child->pid, &child->input, &child->output, NULL, error);
}

static char **isolated(const char *home) {
    char **env = g_new0(char *, 4);
    env[0] = g_strdup_printf("HOME=%s", home);
    env[1] = g_strdup("PATH=/usr/bin:/bin");
    env[2] = g_strdup("LANG=C.UTF-8");
    return env;
}

static char *first_line(Child *child, GError **error) {
    struct pollfd fd = {child->output, POLLIN, 0};
    gint64 deadline = g_get_monotonic_time() + 30 * G_TIME_SPAN_SECOND;
    char line[8192];
    for (size_t n = 0; n < sizeof line; n++) {
        gint64 ms = (deadline - g_get_monotonic_time()) / 1000;
        if (ms <= 0 || poll(&fd, 1, ms) <= 0 || read(fd.fd, &line[n], 1) != 1) break;
        if (line[n] == '\n') return g_strndup(line, n);
    }
    g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, "No response from the board process.");
    return NULL;
}

static gboolean start_engine(GError **error) {
    g_autofree char *browser = g_build_filename(host_dir,"blood-browser",NULL);
    g_autofree char *surface = surface_open(root);
    g_auto(GStrv) env = isolated(root);
    char *command =
        "/usr/bin/socat -d0 TCP4-LISTEN:24812,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/board.sock </dev/null >/dev/null &\n"
        "for attempt in 1 2 3 4 5 6 7 8 9 10; do\n"
        "  grep -q '0100007F:60EC ' /proc/net/tcp && break\n"
        "  kill -0 \"$!\"; sleep .01\n"
        "done\n"
        "grep -q '0100007F:60EC ' /proc/net/tcp\n"
        // Keep glibc's dynamic mmap cutoff from climbing after large frames.
        "export MALLOC_MMAP_THRESHOLD_=8388608 MALLOC_TRIM_THRESHOLD_=8388608\n"
        "exec /browser serve --cdp --remote-debugging-pipe --no-first-page 3<&0 4>&1 </dev/null >/dev/null";
    char *args[] = {
        "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/var/cache/fontconfig", "/var/cache/fontconfig",
        "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
        "--ro-bind", browser, "/browser", "--ro-bind", (char *)host_socket, "/board.sock",
        "--chdir", "/tmp", "--setenv", "HOME", "/tmp",
        NULL, NULL, NULL, NULL, NULL, NULL, NULL
    };
    size_t i = G_N_ELEMENTS(args) - 7;
    if (surface) {
        args[i++] = "--ro-bind";
        args[i++] = surface;
        args[i++] = "/wb-surface.sock";
    }
    args[i++] = "/bin/sh";
    args[i++] = "-ec";
    args[i++] = command;
    return spawn(&engine, root, args, env, error);
}

gboolean session_start(int mode, GError **error) {
    root = g_strdup("/tmp/wb-desktop-XXXXXX");
    if (!g_mkdtemp(root)) {
        g_clear_pointer(&root, g_free);
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, "Cannot create private session directory.");
        return FALSE;
    }
    host_socket = g_build_filename(root, "board.sock", NULL);
    g_autofree char *exe = g_build_filename(host_dir, "gateway", NULL);
    g_autofree char *port = NULL;
    if (mode == 0) {
        g_autofree char *home = g_build_filename(root, "demo", NULL);
        g_autofree char *db = g_build_filename(home, "demo.db", NULL);
        g_auto(GStrv) env = isolated(home);
        env = g_environ_setenv(env, "WB_DB", db, TRUE);
        env = g_environ_setenv(env, "WB_PORT", "0", TRUE);
        char *args[] = {exe, "--demo", NULL};
        if (g_mkdir(home, 0700) || !spawn(&demo, home, args, env, error)) return FALSE;
        port = first_line(&demo,error);
        if (!port) return FALSE;
        printf("Temporary Workbench on http://127.0.0.1:%s\n", port);
        fflush(stdout);
    } else if (mode > 0) port = g_strdup_printf("%d", mode);
    g_auto(GStrv) env = mode == -1 ? g_get_environ() : isolated(root);
    const char *paths[] = {"WB_APP_DB","WB_DB","WB_BACKUPS",NULL};
    for (int i=0; paths[i]; i++) {
        const char *val = g_environ_getenv(env, paths[i]);
        if (val && *val) {
            g_autofree char *path = g_canonicalize_filename(val,NULL);
            env = g_environ_setenv(env, paths[i], path, TRUE);
        }
    }
    env = g_environ_setenv(env, "WB_BROWSER_SOCKET", host_socket, TRUE);
    char *args[] = {exe, port ? "--port" : "--live", port, NULL};
    if (!spawn(&gateway, root, args, env, error)) return FALSE;
    g_autofree char *line = first_line(&gateway, error);
    if (!line) return FALSE;
    host_info = json_tokener_parse(line);
    if (!json_object_get_boolean(jget(host_info, "ready"))) {
        const char *reason = jstr(host_info, "error");
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, *reason ? reason : "No board available.");
        return FALSE;
    }
    return start_engine(error);
}

static void stop(Child *child) {
    if (!child->pid) return;
    close(child->input);
    close(child->output);
    for (int n = 0; n < 150; n++) {
        pid_t rc = waitpid(child->pid, NULL, WNOHANG);
        if (rc > 0 || (rc < 0 && errno == ECHILD)) return;
        g_usleep(20000);
    }
    kill(child->pid, SIGKILL);
    while (waitpid(child->pid,NULL,0) < 0 && errno == EINTR) {}
}

static void discard(const char *path) {
    if (g_file_test(path,G_FILE_TEST_IS_SYMLINK) || !g_file_test(path,G_FILE_TEST_IS_DIR)) {
        g_unlink(path);
        return;
    }
    g_autoptr(GDir) dir = g_dir_open(path,0,NULL);
    if (!dir) return;
    const char *name;
    while ((name = g_dir_read_name(dir))) {
        g_autofree char *file = g_build_filename(path,name,NULL);
        discard(file);
    }
    g_rmdir(path);
}

void session_stop(void) {
    stop(&engine);
    surface_close();
    stop(&gateway);
    stop(&demo);
    if (root) discard(root);
}
