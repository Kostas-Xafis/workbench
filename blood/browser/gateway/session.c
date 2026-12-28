// Process and configuration bindings. Device credentials never cross the
// renderer socket, the control pipe, the command line or the status stream.
#include "gateway.h"
#include "version.h"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHANGED "Board connection changed. Reopen Workbench."
#define BAD_CONFIG "Cannot read the cloud connection. Check Workbench sync."

const char *gateway_socket, *gateway_origin;
char *gateway_cookie;
gboolean blocked;

typedef struct { char *origin, *token, *device; } Pairing;
static Pairing selected, replacement;
static char *database, *pinned, *local, *sync_file, *phone_file;
static const char *reason = "Could not start the Workbench gateway.";
static int mode, local_port, board_port;
static GPid child;
static int child_input = -1, server_pid;
static gboolean lan, previous_lan, ready;
static const char *previous_server;
static SoupSession *probe;

int gateway_error(const char *text) { reason = text; return -1; }

static void send_line(Json *line) {
    puts(JSON(line));
    fflush(stdout);
}

void gw_error(void) {
    g_autoptr(Json) line = json_object_new_object();
    add(line, "ready", flag(FALSE));
    add(line, "error", string(reason));
    send_line(line);
    g_printerr("%s\n", reason);
}

static const char *getenv_or(const char *key, const char *fallback) {
    const char *s = g_getenv(key);
    return s && *s ? s : fallback;
}

static char *sibling(const char *name) {
    g_autofree char *exe = g_file_read_link("/proc/self/exe", NULL);
    if (!exe) return NULL;
    g_autofree char *dir = g_path_get_dirname(exe);
    return g_build_filename(dir, name, NULL);
}

int gw_demo(void) {
    g_autofree char *exe = sibling("local-server");
    if (exe) execl(exe, exe, "--demo", (char *)NULL);
    g_printerr("Cannot open the disposable Workbench server.\n");
    return 1;
}

// Local overrides must be loopback HTTP. Only an unambiguous HTTPS origin
// (or a local test endpoint) is valid as a paired board.
static char *parse_origin(const char *input, gboolean cloud, int *port) {
    g_autoptr(GUri) uri = g_uri_parse(input, G_URI_FLAGS_NONE, NULL);
    if (!uri || !g_uri_get_host(uri) || !*g_uri_get_host(uri) || g_uri_get_userinfo(uri) ||
        g_uri_get_query(uri) || g_uri_get_fragment(uri) ||
        (*g_uri_get_path(uri) && strcmp(g_uri_get_path(uri), "/"))) return NULL;
    const char *host = g_uri_get_host(uri), *scheme = g_uri_get_scheme(uri);
    gboolean loopback = !strcmp(host, "127.0.0.1") || !strcmp(host, "localhost") || !strcmp(host, "::1");
    gboolean https = !strcmp(scheme, "https");
    if (!(loopback && !strcmp(scheme, "http")) && !(cloud && https)) return NULL;
    int default_port = https ? 443 : 80, explicit_port = g_uri_get_port(uri);
    if (explicit_port == 0) return NULL;
    if (port) *port = explicit_port < 0 ? default_port : explicit_port;
    g_autofree char *origin = g_uri_join(G_URI_FLAGS_NONE, scheme, NULL, host,
        explicit_port == default_port ? -1 : explicit_port, "", NULL, NULL);
    if (!origin) return NULL;
    if (cloud && (strncmp(input, origin, strlen(origin)) ||
        (input[strlen(origin)] && strcmp(input + strlen(origin), "/")))) return NULL;
    return g_steal_pointer(&origin);
}

static const char *text(Json *obj, const char *key) {
    Json *value = get(obj, key);
    if (!json_object_is_type(value, json_type_string)) return NULL;
    const char *str = json_object_get_string(value);
    return strlen(str) == (size_t)json_object_get_string_len(value) ? str : NULL;
}

static void clear(Pairing *pair) {
    g_clear_pointer(&pair->origin, g_free);
    g_clear_pointer(&pair->device, g_free);
    g_clear_pointer(&pair->token, g_free);
}

// Some json-c versions reject literal UTF-8 bytes in strict mode. Feed
// equivalent JSON escapes, preserving strict syntax checks and the device ID.
static Json *parse_config(const char *data, gsize length) {
    if (!g_utf8_validate(data, length, NULL)) return NULL;
    g_autoptr(GString) escaped = NULL;
    if (!g_str_is_ascii(data)) {
        escaped = g_string_sized_new(length);
        gboolean backslash = FALSE;
        for (const char *p = data; *p; p = g_utf8_next_char(p)) {
            gunichar c = g_utf8_get_char(p);
            if (backslash && c >= 128) return NULL;
            backslash = !backslash && c == '\\';
            if (c < 128) g_string_append_c(escaped, *p);
            else if (c <= 0xffff) g_string_append_printf(escaped, "\\u%04x", c);
            else {
                c -= 0x10000;
                g_string_append_printf(escaped, "\\u%04x\\u%04x", 0xd800 + (c >> 10), 0xdc00 + (c & 1023));
            }
        }
        data = escaped->str;
        length = escaped->len;
    }
    struct json_tokener *parser = json_tokener_new();
    json_tokener_set_flags(parser, JSON_TOKENER_STRICT);
    Json *config = json_tokener_parse_ex(parser, data, length + 1);
    json_tokener_free(parser);
    return config;
}

static gboolean load(Pairing *out) {
    struct stat status;
    if (g_lstat(sync_file, &status)) return errno == ENOENT;
    if (!S_ISREG(status.st_mode) || status.st_size > 1024*1024) return FALSE;
    g_autofree char *contents = NULL;
    gsize length = 0;
    if (!g_file_get_contents(sync_file, &contents, &length, NULL) || length != strlen(contents)) return FALSE;
    g_autoptr(Json) config = parse_config(contents, length);
    if (!json_object_is_type(config, json_type_object)) return FALSE;
    const char *token = text(config, "token"), *url = text(config, "url"), *device = text(config, "device");
    if (!url || !token || !*token || (get(config, "device") && !device)) return FALSE;
    for (const char *p = token; *p; ++p) if (*p == ';' || !g_ascii_isgraph(*p)) return FALSE;
    out->origin = parse_origin(url, TRUE, NULL);
    if (!out->origin) { reason = "Invalid Workbench cloud address."; return FALSE; }
    out->token = g_strdup(token);
    out->device = g_strdup(device);
    return TRUE;
}

static gboolean same(const Pairing *a, const Pairing *b) {
    return !g_strcmp0(a->origin,b->origin) && !g_strcmp0(a->token,b->token) && !g_strcmp0(a->device,b->device);
}

int gw_pairing(void) {
    if (blocked) return -2;
    if (mode == EXPLICIT) return 1;
    Pairing now = {0};
    if (!load(&now)) return -1;
    if (same(&selected, &now)) { clear(&now); return 1; }
    clear(&replacement);
    replacement = now;
    return 0;
}

static gboolean confirm_timer(gpointer unused) {
    queue_control(CONFIRM);
    return G_SOURCE_REMOVE;
}

void gw_block(int changed) {
    if (blocked) return;
    blocked = TRUE;
    if (!ready) return;
    reason = CHANGED;
    close_peers();
    g_autoptr(Json) event = json_object_new_object();
    add(event,"changed",flag(TRUE));
    add(event,"switching",flag(changed));
    add(event,"error",string(CHANGED));
    send_line(event);
    if (changed) g_timeout_add(2500, confirm_timer, NULL);
}

void gw_confirm(void) {
    Pairing now = {0};
    g_autoptr(Json) event = json_object_new_object();
    add(event,"changed",flag(TRUE));
    if (load(&now) && same(&now, &replacement)) add(event,"restart",flag(TRUE));
    else add(event,"error",string(CHANGED));
    send_line(event);
    clear(&now);
}

int gw_configure(int port) {
    signal(SIGPIPE, SIG_IGN);
    gateway_socket = g_getenv("WB_BROWSER_SOCKET");
    if (!gateway_socket || !g_path_is_absolute(gateway_socket))
        return gateway_error("A new socket in a private desktop directory is required.");
    g_autofree char *parent = g_path_get_dirname(gateway_socket);
    struct stat st;
    if (g_lstat(parent, &st) || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 077) ||
        !g_lstat(gateway_socket, &st) || errno != ENOENT)
        return gateway_error("A new socket in a private desktop directory is required.");
    const char *address = port ? NULL : getenv_or("WB_APP_URL", NULL);
    gboolean explicit = port != 0 || address;
    g_autofree char *default_url = port ? g_strdup_printf("http://127.0.0.1:%d", port)
        : g_strdup_printf("http://127.0.0.1:%s", getenv_or("WB_PORT", "4321"));
    local = parse_origin(address ? address : default_url, FALSE, &local_port);
    if (!local) return gateway_error("WB_APP_URL must point to a local Workbench server.");
    const char *home = getenv_or("HOME", g_get_home_dir());
    g_autofree char *dev = g_build_filename(home, "Projects/workbench/workbench.db", NULL);
    g_autofree char *data = g_build_filename(home, ".local/share", NULL);
    g_autofree char *file = g_build_filename(getenv_or("XDG_DATA_HOME", data), "workbench/workbench.db", NULL);
    database = g_canonicalize_filename(getenv_or("WB_APP_DB", getenv_or("WB_DB",
        g_file_test(dev, G_FILE_TEST_EXISTS) ? dev : file)), NULL);
    if (!explicit) pinned = g_strdup(database);
    sync_file = g_strconcat(database, ".sync.json", NULL);
    reason = BAD_CONFIG;
    if (!explicit && !load(&selected)) return -1;
    mode = explicit ? EXPLICIT : selected.origin ? CLOUD : LOCAL;
    gateway_origin = selected.origin ? selected.origin : local;
    if (selected.token) gateway_cookie = g_strconcat("wb_device=", selected.token, NULL);
    board_port = local_port;
    if (selected.origin) {
        g_autofree char *parsed = parse_origin(selected.origin, TRUE, &board_port);
        if (!parsed) return gateway_error("Invalid Workbench cloud address.");
    }
    g_autofree char *key = profile_id(database, NULL, NULL);
    g_autofree char *name = g_strdup_printf("phone-%s", key);
    phone_file = g_build_filename(g_get_user_config_dir(), "workbench-browser", name, NULL);
    probe = g_object_new(SOUP_TYPE_SESSION, "proxy-resolver", NULL, "timeout", 2, NULL);
    return mode;
}

int gw_running(void) {
    if (!child) return 0;
    pid_t result = waitpid(child, NULL, WNOHANG);
    if (result == 0 || (result < 0 && errno == EINTR)) return 1;
    child = 0;
    if (child_input >= 0) close(child_input);
    child_input = -1;
    return 0;
}

int gw_owned(void) { return gw_running() && server_pid == child; }
int gw_phone(void) { return lan; }

void gw_stop(void) {
    if (!gw_running()) return;
    kill(child, SIGTERM);
    if (child_input >= 0) close(child_input);
    child_input = -1;
    for (int i=0; i<100 && gw_running(); ++i) g_usleep(20000);
    if (gw_running()) {
        kill(child, SIGKILL);
        while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
        child = 0;
    }
}

int gw_ping(void) {
    g_autofree char *url = g_strconcat(local, "/api/ping", NULL);
    g_autoptr(SoupMessage) msg = soup_message_new("GET", url);
    if (!msg) return gateway_error("Invalid local board address.");
    soup_message_add_flags(msg, SOUP_MESSAGE_NO_REDIRECT | SOUP_MESSAGE_DO_NOT_USE_AUTH_CACHE);
    g_autoptr(GError) error = NULL;
    g_autoptr(GBytes) bytes = soup_session_send_and_read(probe, msg, NULL, &error);
    if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CONNECTION_REFUSED)) {
        reason = "The selected local Workbench server is unavailable.";
        return 0;
    }
    if (!bytes) return gateway_error("Cannot contact the local Workbench server.");
    if (mode == CLOUD) return 1;
    gsize length;
    const char *data = g_bytes_get_data(bytes, &length);
    g_autofree char *json = data && length < 65536 ? g_strndup(data, length) : NULL;
    g_autoptr(Json) ping = json ? json_tokener_parse(json) : NULL;
    if (is_true(get(ping, "cloud")) || is_true(get(ping, "moved"))) {
        reason = "Cloud pairing is disabled for a local port. Launch with --live.";
        return -2;
    }
    const char *db = text(ping, "db");
    g_autofree char *path = db && *db ? g_canonicalize_filename(db, NULL) : NULL;
    if (soup_message_get_status(msg) != 200 || g_strcmp0(text(ping,"app"),"workbench") ||
        !path || (pinned && strcmp(pinned, path))) {
        reason = "The local address is not serving the selected Workbench database.";
        return -2;
    }
    if (!pinned) pinned = g_strdup(path);
    lan = is_true(get(ping,"lan"));
    server_pid = json_object_get_int(get(ping,"pid"));
    return 1;
}

int gw_launch(int setting) {
    if (mode == EXPLICIT || blocked || gw_running()) return 0;
    gboolean cloud = mode == CLOUD;
    gboolean enabled = setting < 0 ? !strcmp(getenv_or("WB_APP_LAN",""),"1") ||
        g_file_test(phone_file, G_FILE_TEST_EXISTS) : !!setting;
    g_autofree char *dir = g_path_get_dirname(database);
    g_autofree char *exe = sibling(cloud ? "helper" : "local-server");
    g_autofree char *port = g_strdup_printf("%d", local_port);
    g_auto(GStrv) env = g_get_environ();
    env = g_environ_unsetenv(env, "WB_BROWSER_SOCKET");
    env = g_environ_setenv(env, "WB_DB", database, TRUE);
    env = g_environ_setenv(env, "WB_PORT", port, TRUE);
    env = g_environ_setenv(env, "WB_APP", "1", TRUE);
    char *args[] = { exe, cloud ? NULL : "--server", enabled && !cloud ? "--lan" : NULL, NULL };
    reason = "Could not start the Workbench server.";
    if (!exe || g_mkdir_with_parents(dir,0700) || !g_spawn_async_with_pipes(NULL, args, env,
        G_SPAWN_DO_NOT_REAP_CHILD | G_SPAWN_STDOUT_TO_DEV_NULL | G_SPAWN_STDERR_TO_DEV_NULL,
        NULL, NULL, &child, &child_input, NULL, NULL, NULL)) return 0;
    for (int i=0; i<80; ++i) {
        g_usleep(75000);
        if (!gw_running()) break;
        int result = gw_ping();
        if (result == 1) return 1;
        if (result < 0) return 0;
    }
    reason = "Could not start the Workbench server.";
    return 0;
}

int gw_remember(int enabled) {
    if (!enabled) return g_unlink(phone_file) == 0 || errno == ENOENT;
    g_autofree char *folder = g_path_get_dirname(phone_file);
    if (g_mkdir_with_parents(folder,0700)) return 0;
    int fd = g_open(phone_file, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return errno == EEXIST;
    gboolean ok = write(fd,"on\n",3) == 3;
    close(fd);
    return ok;
}

void gw_announce(int result) {
    const char *server = mode == CLOUD ? "cloud" : gw_owned() ? "owned" : "attached";
    if (!result && ready && !g_strcmp0(server, previous_server) && lan == previous_lan) return;
    g_autoptr(Json) line = json_object_new_object();
    add(line, "server", string(server));
    add(line, "lan", flag(lan));
    if (!ready) {
        g_autofree char *profile = profile_id(mode == CLOUD ? database : pinned, gateway_origin, selected.device);
        add(line, "ready", flag(TRUE));
        add(line, "cloud", flag(mode == CLOUD));
        add(line, "origin", string(gateway_origin));
        add(line, "version", string(BOARD_VERSION));
        add(line, "port", number(board_port));
        add(line, "profile", string(profile));
        ready = TRUE;
    } else if (result < 0) {
        const char *why = result == -1 ? "Only the app that started this local server can change phone access." :
            result == -2 ? "Phone access could not be changed." : "Expected a phone access setting.";
        add(line,"error",string(why));
    }
    previous_server = server;
    previous_lan = lan;
    send_line(line);
}

void gw_close(void) {
    blocked = TRUE;
    close_relay();
    gw_stop();
    clear(&selected);
    clear(&replacement);
    g_clear_object(&probe);
    g_free(gateway_cookie);
    g_free(database);
    g_free(pinned);
    g_free(local);
    g_free(sync_file);
    g_free(phone_file);
}
