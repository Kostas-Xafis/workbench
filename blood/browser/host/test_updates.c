// Private test publisher. All assets are inert and no staged file is executed.
#include "updates.c"
#include <sys/stat.h>

GtkWidget *host_window;
const char *host_dir, *host_profile;
Json *host_info;
static char *selected, *tray;
static guint rejected, replies;
static gboolean switch_ok;

gboolean host_write(const char *path, const char *data) {
    return g_file_set_contents(path, data, -1, NULL);
}
gboolean host_current(Reply r) { return TRUE; }
gboolean host_upgrade(const char *exe) {
    if (!switch_ok) return FALSE;
    selected = g_strdup(exe);
    return TRUE;
}
void desk_update(const char *s) { g_free(tray); tray = g_strdup(s); }
void host_reply(Reply r, Json *value) { replies++; json_object_put(value); }
void host_emit(const char *name, Json *value) { json_object_put(value); }
void host_reject(Reply r, const char *message) { rejected++; }

static void put(const char *name, const char *value) {
    g_autofree char *path = g_build_filename(host_dir, name, NULL);
    g_assert_true(host_write(path, value));
}

static void seal(EVP_PKEY *key, Json *release, gboolean corrupt) {
    unsigned char bytes[64];
    size_t n = sizeof(bytes);
    const char *data = js(release);
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    g_assert_true(EVP_DigestSignInit(ctx, NULL, NULL, NULL, key) == 1);
    g_assert_true(EVP_DigestSign(ctx, bytes, &n, (const guchar *)data, strlen(data)) == 1);
    EVP_MD_CTX_free(ctx);
    if (corrupt) bytes[3] ^= 1;
    g_autofree char *signature = g_base64_encode(bytes, n);
    g_autoptr(Json) envelope = json_object_new_object();
    field(envelope, "manifest", data);
    field(envelope, "signature", signature);
    put("browser.json", js(envelope));
}

static void run(const char *name, const char *args) {
    g_autoptr(Json) obj = json_tokener_parse(args);
    updates_command(name, obj, (Reply){1,2});
}

static void wait_result(void) {
    gint64 deadline = g_get_monotonic_time() + 5000000;
    while (active) {
        g_main_context_iteration(NULL, FALSE);
        g_assert_true(g_get_monotonic_time() < deadline);
        g_usleep(1000);
    }
    while (g_main_context_iteration(NULL, FALSE)) {}
}

static void try_stage(gboolean expect_success) {
    unsigned before = rejected;
    start((Reply){1,2}, FALSE, TRUE);
    wait_result();
    g_assert_cmpuint(rejected, ==, before + !expect_success);
    if (!expect_success) {
        g_assert_null(selected);
        g_assert_null(jget(state, "busy"));
        g_autofree char *path = g_build_filename(g_get_user_data_dir(), "workbench-browser", "versions", NULL);
        g_autoptr(GDir) versions = g_dir_open(path, 0, NULL);
        if (versions) g_assert_null(g_dir_read_name(versions));
    }
}

static void check(const char *error) {
    run("update_check", "{}");
    wait_result();
    if (error) {
        g_assert_nonnull(strstr(jstr(state, "error"), error));
        g_assert_null(pending);
        g_assert_null(tray);
    } else g_assert_null(jget(state, "error"));
}

static Json *fixture(void) {
    Json *release = json_tokener_parse("{\"product\":\"workbench-browser\","
        "\"platform\":\"linux-x64\",\"version\":\"1.0.10\",\"files\":{},\"notes\":\"Hello\"}");
    for (guint i = 0; i < G_N_ELEMENTS(files); i++) {
        const char *name = files[i];
        put(name, name);
        Json *item = json_object_new_object();
        g_autofree char *digest = g_compute_checksum_for_string(G_CHECKSUM_SHA256, name, -1);
        field(item, "sha256", digest);
        json_object_object_add(item, "bytes", json_object_new_int64(strlen(name)));
        json_object_object_add(jget(release, "files"), name, item);
    }
    return release;
}

static void check_manual(void) {
    updates_init();
    g_assert_false(json_object_get_boolean(jget(state, "enabled")));
    run("update_check", "{}");
    g_assert_cmpuint(rejected, ==, 1);
    updates_close();
    host_profile = host_dir;
    updates_init();
    g_assert_cmpstr(jstr(state, "kind"), ==, "source");
    g_assert_false(json_object_get_boolean(jget(state, "auto")));
    // Use a local test fixture in place of the public releases endpoint.
    feed = g_strdup(host_dir);
    put("latest.json", "{\"version\":\"v1.0.10\"}");
    check(NULL);
    g_assert_cmpstr(jstr(jget(state, "available"), "install"), ==, "manual");
    run("update_install", "{\"version\":\"1.0.10\"}");
    g_assert_cmpuint(rejected, ==, 2);
    updates_close();
}

static void check_urls(void) {
    const char *invalid[] = {"http://example.org", "https://a:b@example.org", "../relative",
                             "https://example.org/?q=yes", "https://example.org/#part"};
    for (guint i = 0; i < G_N_ELEMENTS(invalid); i++) {
        g_autoptr(GUri) uri = g_uri_parse(invalid[i], SOUP_HTTP_URI_FLAGS, NULL);
        g_assert_false(allowed(uri, FALSE));
    }
    g_autoptr(GUri) custom = g_uri_parse("https://example.org/releases", SOUP_HTTP_URI_FLAGS, NULL);
    g_autoptr(GUri) asset = g_uri_parse("https://release-assets.githubusercontent.com/path?q=yes",
                                        SOUP_HTTP_URI_FLAGS, NULL);
    g_assert_true(allowed(custom, FALSE));
    g_assert_false(allowed(custom, TRUE));
    g_assert_true(allowed(asset, TRUE));
}

static void check_signed(void) {
    updates_init();
    g_assert_cmpstr(jstr(state, "kind"), ==, "browser");
    check(NULL);
    g_assert_cmpstr(tray, ==, "1.0.10");
    guint errors = rejected;
    run("update_install", "{\"version\":\"1.0.11\"}");
    g_assert_cmpuint(rejected, ==, errors + 1);
    run("update_skip", "{\"version\":\"1.0.10\"}");
    g_assert_null(tray);
    run("update_later", "{\"version\":\"1.0.10\"}");
    run("update_auto", "{\"on\":true}");
    updates_close();
    updates_init();
    g_assert_true(json_object_get_boolean(jget(state, "auto")));
    g_assert_cmpstr(jstr(state, "skipped"), ==, "1.0.10");
    g_assert_cmpstr(jstr(state, "later"), ==, "1.0.10");
    run("update_skip", "{\"version\":null}");
    check(NULL);
    g_assert_nonnull(pending);
}

int main(void) {
    g_autofree char *root = g_dir_make_tmp("wb-updates-XXXXXX", NULL);
    g_assert_nonnull(root);
    g_setenv("WB_BROWSER_UPDATE_FEED", root, TRUE);
    g_autofree char *data = g_build_filename(root, "data", NULL);
    g_setenv("XDG_DATA_HOME", data, TRUE);
    g_assert_cmpstr(g_get_user_data_dir(), ==, data);
    host_dir = root;
    host_info = json_tokener_parse("{\"version\":\"1.0.9\"}");
    check_urls();
    g_assert_true(newer("1.0.10", "1.0.10-rc.1", NULL));
    g_assert_false(newer("1.0.9", "1.0.10-rc.1", NULL));
    check_manual();
    g_autoptr(Json) doc = fixture();
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_ED25519, NULL);
    EVP_PKEY *key = NULL;
    g_assert_true(EVP_PKEY_keygen_init(ctx) == 1 && EVP_PKEY_keygen(ctx, &key) == 1);
    EVP_PKEY_CTX_free(ctx);
    BIO *public = BIO_new(BIO_s_mem());
    g_assert_true(PEM_write_bio_PUBKEY(public, key) == 1);
    char *pem;
    long len = BIO_get_mem_data(public, &pem);
    g_autofree char *pinned = g_strndup(pem, len);
    BIO_free(public);
    put("publisher.pem", pinned);
    g_unsetenv("WB_BROWSER_UPDATE_FEED");
    updates_init();
    g_assert_cmpstr(feed, ==, RELEASES "/latest/download");
    updates_close();
    g_setenv("WB_BROWSER_UPDATE_FEED", root, TRUE);
    seal(key, doc, FALSE);
    check_signed();

    field(doc, "notes", "A different release");
    seal(key, doc, FALSE);
    try_stage(FALSE);
    g_assert_nonnull(strstr(jstr(state, "error"), "changed"));
    seal(key, doc, TRUE);
    check("signature");
    field(doc, "product", "other");
    seal(key, doc, FALSE);
    check("product");
    field(doc, "product", "workbench-browser");
    field(doc, "version", "1.0.09");
    seal(key, doc, FALSE);
    check("version");
    field(doc, "version", "1.0.10");
    field(jget(doc, "files"), "../unlisted", "invalid");
    seal(key, doc, FALSE);
    check("files");
    json_object_object_del(jget(doc, "files"), "../unlisted");
    Json *file = jget(jget(doc, "files"), "gateway");
    json_object_object_add(file, "bytes", json_object_new_int64(FILE_LIMIT + 1));
    seal(key, doc, FALSE);
    check("files");
    json_object_object_add(file, "bytes", json_object_new_int64(strlen("gateway")));
    seal(key, doc, FALSE);
    check(NULL);
    put("gateway", "corrupt");
    try_stage(FALSE);
    g_assert_nonnull(strstr(jstr(state, "error"), "contents"));
    put("gateway", "gateway");
    try_stage(FALSE);
    g_assert_nonnull(strstr(jstr(state, "error"), "shortcuts"));
    switch_ok = TRUE;
    try_stage(TRUE);
    g_assert_cmpstr(jstr(state, "busy"), ==, "restart");
    struct stat st;
    g_autofree char *release = g_path_get_dirname(selected);
    for (guint i = 0; i < G_N_ELEMENTS(files); i++) {
        g_autofree char *path = g_build_filename(release, files[i], NULL);
        g_assert_cmpint(g_stat(path, &st), ==, 0);
        if (i < EXECUTABLE_COUNT) g_assert_cmpint(st.st_mode & 0777, ==, 0700);
        else g_assert_cmpint(st.st_mode & 0111, ==, 0);
    }
    updates_close();
    field(host_info, "version", "1.0.10");
    updates_init();
    g_assert_cmpstr(jstr(jget(state, "justUpdated"), "from"), ==, "1.0.9");
    check(NULL);
    g_assert_null(pending);
    updates_close();
    EVP_PKEY_free(key);
    json_object_put(host_info);
    g_free(tray);
    g_free(selected);
    char *cleanup[] = {"/bin/rm","-r","--",root,NULL};
    gint status;
    g_assert_true(g_spawn_sync(NULL, cleanup, NULL, 0, NULL, NULL, NULL, NULL, &status, NULL));
    g_assert_true(g_spawn_check_wait_status(status, NULL));
    g_print("Verified native update policy, preferences, signature and staged release.\n");
    return 0;
}
