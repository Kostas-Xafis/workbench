// Standalone GTK test. Run only on a disposable display with a private HOME.
#include "host.h"
#include <sys/socket.h>
#include <sys/un.h>
#include <stdlib.h>

static char *launched;
static gboolean launch(const char *url, GAppLaunchContext *context, GError **error) {
    g_free(launched);
    launched = g_strdup(url);
    return TRUE;
}

#define g_app_info_launch_default_for_uri launch
#include "transfers.c"

GtkWidget *host_window;
const char *host_socket, *host_origin = "http://127.0.0.1:9944";
double host_level = 1.;
static Json *reply;
static guint replies, rejected;
static char *pasted;
static Reply request = {1, 23};

void host_insert(const char *text) { pasted = g_strdup(text); }
void host_eval(const char *script) { g_assert_not_reached(); }
void host_emit(const char *name, Json *value) { json_object_put(value); }
gint64 host_context(void) { return request.context; }
gboolean host_current(Reply r) { return r.context == request.context; }

void host_reply(Reply r, Json *value) {
    g_assert_true(host_current(r));
    replies++;
    json_object_put(reply);
    reply = value;
}

void host_reject(Reply r, const char *error) { rejected++; }

static void links(void) {
    const char *good[] = {"https://example.org/a?b=c", "mailto:a@example.com", "http://192.168.1.1",
        "claude://resume?session=07ac1ebc-b571-480c-a26f-7cf8a8ae7efa",
        "claude://claude.ai/epitaxy/local_07ac1ebc-b571-480c-a26f-7cf8a8ae7efa"};
    const char *bad[] = {"javascript:void(0)", "http://user@example.com", "mailto:a%0d%0abc",
        "file:///etc/hosts", "http://localhost:9000", "http://other.localhost./", "http://127.1",
        "http://2130706433", "http://0x7f000001", "http://0", "http://[::1]",
        "http://[::ffff:127.0.0.1]", "https://%31%32%37.0.0.1", "claude://other",
        "claude://resume?session=07ac1ebc-b571-480c-a26f-7cf8a8ae7efa&more", "//evil.example/?solo#report/23"};
    for (guint i = 0; i < G_N_ELEMENTS(good); i++) g_assert_true(external_url(good[i]));
    for (guint i = 0; i < G_N_ELEMENTS(bad); i++) g_assert_false(external_url(bad[i]));
    Json *args = json_tokener_parse("{\"url\":\"/?solo#report/23\"}");
    guint errors = rejected;
    transfer_gesture();
    request.context++;
    g_assert_false(transfer_require());
    transfer_command("transfer_open", args, request);
    g_assert_null(launched);
    transfer_gesture();
    transfer_command("transfer_open", args, request);
    g_assert_cmpstr(launched, ==, "http://127.0.0.1:9944/?solo#report/23");
    transfer_command("transfer_open", args, request);
    g_assert_cmpuint(rejected, ==, errors + 2);
    json_object_put(args);
    g_clear_pointer(&launched, g_free);
}

static void selected_file(void) {
    g_autofree char *data = g_malloc0(CHUNK+8);
    memcpy(data, "\x89PNG\r\n\x1a\n", 8);
    g_assert_true(g_file_set_contents("input.png", "fake", 4, NULL));
    const char *error;
    g_assert_null(read_file("input.png", FALSE, &error));
    g_assert_true(g_file_set_contents("input.png", data, CHUNK+8, NULL));
    g_assert_cmpint(symlink("input.png", "link.png"), ==, 0);
    g_assert_null(read_file("link.png", FALSE, &error));
    g_assert_cmpint(mkfifo("pipe", 0600), ==, 0);
    g_assert_null(read_file("pipe", FALSE, &error));
    Selection *f = read_file("input.png", FALSE, &error);
    g_assert_nonnull(f);
    g_autoptr(GPtrArray) files = g_ptr_array_new_with_free_func(free_selection);
    g_ptr_array_add(files, f);
    Batch batch = {.reply = request, .target = CHOOSE_FILES};
    offer(&batch, files);
    Json *info = json_object_array_get_idx(reply, 0);
    g_assert_cmpstr(jstr(info, "name"), ==, "input.png");
    g_autofree char *id = g_strdup(jstr(info, "id"));
    guint errors = rejected;
    chunk(id, (Reply){request.context+1, 0});
    g_assert_cmpuint(rejected, ==, errors+1);
    for (gsize i = 0; i < CHUNK+8; i += CHUNK) {
        chunk(id, request);
        gsize n;
        g_autofree guchar *raw = g_base64_decode(json_object_get_string(reply), &n);
        g_assert_cmpmem(raw, n, data+i, MIN(CHUNK, CHUNK+8-i));
    }
    chunk(id, request);
    g_assert_cmpuint(rejected, ==, errors+2);
    unlink("input.png");
    unlink("link.png");
    unlink("pipe");
}

static void clipboard(void) {
    Json *args = json_tokener_parse("{\"text\":\"Clipboard δοκιμή\"}");
    transfer_gesture();
    transfer_command("transfer_copy", args, request);
    transfer_paste();
    while (!pasted) g_main_context_iteration(NULL, TRUE);
    g_assert_cmpstr(pasted, ==, jstr(args, "text"));
    json_object_put(args);
    g_free(pasted);
    guint before = replies;
    transfer_gesture();
    args = json_object_new_object();
    transfer_command("transfer_choose", args, request);
    g_assert_nonnull(chooser);
    g_signal_emit_by_name(chooser, "response", GTK_RESPONSE_CANCEL);
    g_assert_cmpuint(replies, ==, before+1);
    g_assert_cmpuint(json_object_array_length(reply), ==, 0);
    json_object_put(args);
}

static gpointer serve(gpointer data) {
    int fd = accept(GPOINTER_TO_INT(data), NULL, NULL);
    g_assert_cmpint(fd, >=, 0);
    char request_buf[4096] = {0};
    gsize used = 0;
    while (!strstr(request_buf, "\r\n\r\n")) {
        ssize_t n = read(fd, request_buf+used, sizeof request_buf-used-1);
        g_assert_cmpint(n, >, 0);
        used += n;
    }
    g_assert_nonnull(strstr(request_buf, "GET /api/data/export HTTP/1.1\r\n"));
    g_assert_nonnull(strstr(request_buf, "Host: 127.0.0.1:24812\r\n"));
    const char response[] = "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n"
                            "Content-Disposition: attachment; filename=\"export.jsonl\"\r\n\r\nTEST";
    g_assert_cmpint(write(fd, response, sizeof response-1), ==, sizeof response-1);
    close(fd);
    return NULL;
}

static void downloads(void) {
    g_autofree char *clean = safe_name("../private\nfile");
    g_assert_cmpstr(clean, ==, "_private_file");
    g_assert_true(g_file_set_contents("existing", "untouched", -1, NULL));
    g_assert_cmpint(symlink("existing", "secret.env"), ==, 0);
    g_autoptr(GInputStream) body = g_memory_input_stream_new_from_data("private", 7, NULL);
    g_autofree char *name = save_file(".", "secret.env", body, 7);
    g_assert_cmpstr(name, ==, "secret (1).env");
    struct stat st;
    g_assert_cmpint(stat(name, &st), ==, 0);
    g_assert_cmpint(st.st_mode & 0777, ==, 0600);
    g_assert_null(save_file(".", "partial.db", body, 99));
    g_assert_false(g_file_test("partial.db", G_FILE_TEST_EXISTS));
    unlink(name);
    unlink("secret.env");
    unlink("existing");

    Json *args = json_tokener_parse("{\"path\":\"/api/data/backups/../../secret\"}");
    guint errors = rejected;
    transfer_gesture();
    transfer_command("transfer_download", args, request);
    g_assert_cmpuint(rejected, ==, errors+1);
    json_object_put(args);
    args = json_tokener_parse("{\"base64\":\"a!b?\"}");
    transfer_gesture();
    transfer_command("transfer_download", args, request);
    g_assert_cmpuint(rejected, ==, errors+2);
    json_object_put(args);

    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX, .sun_path = "board.sock"};
    g_assert_cmpint(bind(listener, (struct sockaddr *)&addr, sizeof addr), ==, 0);
    g_assert_cmpint(listen(listener, 1), ==, 0);
    GThread *server = g_thread_new("transfer-test", serve, GINT_TO_POINTER(listener));
    Download d = {.directory = ".", .socket_path = addr.sun_path, .path = "/api/data/export", .name = "fallback"};
    g_autofree char *saved = stream_export(&d);
    g_assert_cmpstr(saved, ==, "export.jsonl");
    g_autofree char *content = NULL;
    g_assert_true(g_file_get_contents(saved, &content, NULL, NULL));
    g_assert_cmpstr(content, ==, "TEST");
    g_thread_join(server);
    close(listener);
    unlink(addr.sun_path);
    unlink(saved);
}

static void generated_file(void) {
    // Test async completion and generated file renaming in the temporary HOME.
    const char *dir = g_get_user_special_dir(G_USER_DIRECTORY_DOWNLOAD);
    g_autofree char *fallback = g_build_filename(g_get_home_dir(), "Downloads", NULL);
    g_assert_true(!dir || !strcmp(dir, fallback));
    Json *args = json_tokener_parse("{\"name\":\".test.env\",\"base64\":\"YWJj\"}");
    guint before = replies;
    transfer_gesture();
    transfer_command("transfer_download", args, request);
    json_object_put(args);
    while (replies == before) g_main_context_iteration(NULL, TRUE);
    g_assert_cmpstr(json_object_get_string(reply), ==, "test.env");
    g_autofree char *file = g_build_filename(fallback, "test.env", NULL);
    g_autofree char *contents = NULL;
    g_assert_true(g_file_get_contents(file, &contents, NULL, NULL));
    g_assert_cmpstr(contents, ==, "abc");
    unlink(file);
}

int main(int argc, char **argv) {
    g_assert_cmpstr(g_getenv("WB_BROWSER_TEST_DISPLAY"), ==, "1");
    alarm(15);
    g_autofree char *work = g_dir_make_tmp("wb-transfer-test-XXXXXX", NULL);
    g_assert_nonnull(work);
    g_assert_cmpint(chdir(work), ==, 0);
    gtk_init(&argc, &argv);
    host_window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    transfer_init();
    links();
    selected_file();
    downloads();
    generated_file();
    clipboard();
    transfer_close();
    gtk_widget_destroy(host_window);
    json_object_put(reply);
    g_assert_cmpint(chdir("/"), ==, 0);
    g_assert_cmpint(rmdir(work), ==, 0);
    g_print("Native transfers passed (links, files, downloads, clipboard and chooser).\n");
    return 0;
}
