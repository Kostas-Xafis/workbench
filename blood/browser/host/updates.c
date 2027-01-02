// Desktop-only release checks. Signed updates are staged beside previous versions.
#include "updates.h"
#include "desktop.h"

#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <libsoup/soup.h>
#include <openssl/pem.h>
#include <string.h>
#include <unistd.h>

#define RELEASES "https://github.com/Kostas-Xafis/workbench/releases"
#define METADATA_LIMIT 65536
#define FILE_LIMIT (512 * 1024 * 1024)

#define EXECUTABLE_COUNT 6
static const char *files[] = {
    "workbench-browser", "gateway", "blood-browser", // executable files first
    "helper", "usage-scan", "local-server",
    "bridge.js", "transfers.js", "report-transfers.js",
    "icon.png", "LICENSE", "NOTICES.txt", "README.md"
};

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)

static Json *state, *pending;
static char *prefs, *feed, *publisher;
static gint64 until;
static guint initial_timer, repeat_timer;
static GCancellable *active;

// Only the GTK main loop accesses the live state or responds to the bridge.
// A worker gets its own inputs and rechecks the signed manifest before staging.
typedef struct {
    Reply reply;
    gboolean automatic;
    char *version, *base, *pem, *expected, *folder;
    GCancellable *cancel;
    SoupSession *http;
    gint64 done, total, last;
} Request;

static gint64 now_ms(void) { return g_get_real_time() / 1000; }

static gboolean fail(GError **error, const char *message) {
    g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, message);
    return FALSE;
}

static void field(Json *o, const char *key, const char *s) {
    json_object_object_add(o, key, s ? json_object_new_string(s) : NULL);
}

static const char *string(Json *o, const char *key) {
    const char *s = jstr(o, key);
    Json *value = jget(o, key);
    return json_object_is_type(value, json_type_string) &&
        strlen(s) == (size_t)json_object_get_string_len(value) ? s : "";
}

static Json *parse(const char *s, gsize n) {
    if (!n || n > METADATA_LIMIT || memchr(s, 0, n)) return NULL;
    struct json_tokener *t = json_tokener_new();
    json_tokener_set_flags(t, JSON_TOKENER_STRICT | JSON_TOKENER_VALIDATE_UTF8);
    Json *obj = json_tokener_parse_ex(t, s, (int)n);
    json_tokener_free(t);
    if (json_object_is_type(obj, json_type_object)) return obj;
    json_object_put(obj);
    return NULL;
}

static gboolean version_parts(const char *s, guint parts[3]) {
    for (int i = 0; i < 3; i++) {
        const char *start = s;
        guint n = 0;
        while (g_ascii_isdigit(*s)) {
            if (s - start >= 8) return FALSE;
            n = n * 10 + (*s++ - '0');
        }
        if (s == start || (s - start > 1 && *start == '0')) return FALSE;
        parts[i] = n;
        if (i < 2 && *s++ != '.') return FALSE;
    }
    return !*s;
}

static gboolean newer(const char *candidate, const char *current, GError **error) {
    guint a[3], b[3];
    // The public feed contains stable releases. A release candidate can move to its final version.
    g_auto(GStrv) installed = g_strsplit(current, "-", 2);
    if (!version_parts(candidate, a) || !installed[0] || !version_parts(installed[0], b))
        return fail(error, "Invalid Workbench version");
    for (int i = 0; i < 3; i++) if (a[i] != b[i]) return a[i] > b[i];
    return installed[1] && *installed[1];
}

static gboolean allowed(GUri *uri, gboolean redirect) {
    const char *host = uri ? g_uri_get_host(uri) : NULL;
    if (!host || !*host || g_strcmp0(g_uri_get_scheme(uri), "https") ||
        g_uri_get_userinfo(uri) || g_uri_get_fragment(uri)) return FALSE;
    if (!redirect) return !g_uri_get_query(uri);
    return (g_uri_get_port(uri) < 0 || g_uri_get_port(uri) == 443) &&
        (!strcmp(host, "github.com") || !strcmp(host, "release-assets.githubusercontent.com") ||
         !strcmp(host, "objects.githubusercontent.com"));
}

static GInputStream *source(Request *req, const char *name, GError **error) {
    g_autofree char *path = g_build_filename(req->base, name, NULL);
    if (g_path_is_absolute(req->base)) {
        g_autoptr(GFile) local = g_file_new_for_path(path);
        return G_INPUT_STREAM(g_file_read(local, req->cancel, error));
    }
    g_autoptr(GUri) uri = g_uri_parse(path, SOUP_HTTP_URI_FLAGS, NULL);
    if (!req->http) {
        req->http = soup_session_new();
        soup_session_set_timeout(req->http, 30);
    }
    for (int hop = 0; hop <= 5 && allowed(uri, hop > 0); hop++) {
        g_autoptr(SoupMessage) msg = soup_message_new_from_uri("GET", uri);
        soup_message_set_flags(msg, SOUP_MESSAGE_NO_REDIRECT);
        g_autoptr(GInputStream) in = soup_session_send(req->http, msg, req->cancel, error);
        if (!in) return NULL;
        guint status = soup_message_get_status(msg);
        if (status == SOUP_STATUS_OK) return g_steal_pointer(&in);
        const char *to = soup_message_headers_get_one(soup_message_get_response_headers(msg), "Location");
        if (!SOUP_STATUS_IS_REDIRECTION(status) || !to) {
            g_set_error(error, G_IO_ERROR, G_IO_ERROR_FAILED, "Release request failed (HTTP %u)", status);
            return NULL;
        }
        GUri *next = g_uri_parse_relative(uri, to, SOUP_HTTP_URI_FLAGS, NULL);
        g_uri_unref(uri);
        uri = next;
    }
    fail(error, "Expected an absolute release directory or trusted HTTPS location");
    return NULL;
}

static Json *metadata(Request *r, const char *name, GError **error) {
    g_autoptr(GInputStream) stream = source(r, name, error);
    if (!stream) return NULL;
    char data[METADATA_LIMIT + 1];
    gsize n;
    if (!g_input_stream_read_all(stream, data, sizeof data, &n, r->cancel, error)) return NULL;
    Json *doc = parse(data, n);
    if (!doc) fail(error, "Invalid or oversized release metadata");
    return doc;
}

static gboolean verify(const char *pem, const char *text, const char *signature) {
    if (!*text || strlen(signature) != 88) return FALSE;
    gsize len;
    g_autofree guchar *raw = g_base64_decode(signature, &len);
    if (len != 64) return FALSE;
    g_autofree char *canonical = g_base64_encode(raw, len);
    if (strcmp(signature, canonical)) return FALSE;
    BIO *bio = BIO_new_mem_buf(pem, -1);
    EVP_PKEY *key = bio ? PEM_read_bio_PUBKEY(bio, NULL, NULL, NULL) : NULL;
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    gboolean ok = key && ctx && EVP_PKEY_base_id(key) == EVP_PKEY_ED25519 &&
        EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, key) == 1 &&
        EVP_DigestVerify(ctx, raw, len, (const guchar *)text, strlen(text)) == 1;
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(key);
    BIO_free(bio);
    return ok;
}

static gboolean valid_files(Json *items) {
    if (!json_object_is_type(items, json_type_object) ||
        json_object_object_length(items) != G_N_ELEMENTS(files)) return FALSE;
    for (guint i = 0; i < G_N_ELEMENTS(files); i++) {
        Json *f = jget(items, files[i]);
        Json *bytes = jget(f, "bytes");
        const char *hash = string(f, "sha256");
        if (!json_object_is_type(bytes, json_type_int) || json_object_get_int64(bytes) < 1 ||
            json_object_get_int64(bytes) > FILE_LIMIT || strlen(hash) != 64 ||
            strspn(hash, "0123456789abcdef") != 64) return FALSE;
    }
    return TRUE;
}

static Json *inspect(Request *req, GError **error) {
    g_autoptr(Json) doc = metadata(req, req->pem ? "browser.json" : "latest.json", error);
    if (!doc) return NULL;
    if (!req->pem) {
        const char *v = string(doc, "version");
        if (*v == 'v') v++;
        if (!newer(v, req->version, error)) return NULL;
        g_autofree char *page = g_strconcat(RELEASES "/tag/v", v, NULL);
        field(doc, "version", v);
        field(doc, "page", page);
        return g_steal_pointer(&doc);
    }
    const char *text = string(doc, "manifest");
    if (!verify(req->pem, text, string(doc, "signature"))) {
        fail(error, "Publisher signature verification failed");
        return NULL;
    }
    g_autoptr(Json) release = parse(text, strlen(text));
    if (!release || strcmp(string(release, "product"), "workbench-browser") ||
        strcmp(string(release, "platform"), "linux-x64")) {
        fail(error, "Wrong release product or platform");
        return NULL;
    }
    if (!newer(string(release, "version"), req->version, error)) return NULL;
    if (!valid_files(jget(release, "files"))) {
        fail(error, "Invalid or unexpected release files");
        return NULL;
    }
    return g_steal_pointer(&release);
}

static void publish(void) {
    const char *v = jstr(jget(state, "available"), "version");
    desk_update(*v && strcmp(v, jstr(state, "skipped")) && !jget(state, "busy") ? v : NULL);
    host_emit("update-state", json_object_get(state));
}

static void save(void) {
    if (!prefs) return;
    g_autoptr(Json) out = json_object_new_object();
    const char *keys[] = {"auto", "checkedAt", "skipped", "later"};
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++)
        json_object_object_add(out, keys[i], json_object_get(jget(state, keys[i])));
    field(out, "seen", jstr(state, "version"));
    field(out, "notes", jstr(jget(state, "available"), "notes"));
    json_object_object_add(out, "until", json_object_new_int64(until));
    if (!host_write(prefs, js(out))) field(state, "error", "Could not save update preferences");
}

typedef struct {
    GCancellable *operation;
    gint64 done, total;
} Progress;

static gboolean progress(gpointer data) {
    Progress *p = data;
    if (active == p->operation) {
        json_object_object_add(state, "done", json_object_new_int64(p->done));
        json_object_object_add(state, "total", json_object_new_int64(p->total));
        publish();
    }
    g_object_unref(p->operation);
    g_free(p);
    return G_SOURCE_REMOVE;
}

static gboolean download(Request *req, const char *name, Json *item, GError **error) {
    g_autoptr(GInputStream) src = source(req, name, error);
    if (!src) return FALSE;
    g_autofree char *path = g_build_filename(req->folder, name, NULL);
    g_autoptr(GChecksum) sum = g_checksum_new(G_CHECKSUM_SHA256);
    gint64 left = json_object_get_int64(jget(item, "bytes"));
    g_autofree guint8 *buf = g_malloc(256 * 1024);
    int fd = g_open(path, O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return fail(error, "Could not create update file");
    for (;;) {
        gssize n = g_input_stream_read(src, buf, 256 * 1024, req->cancel, error);
        if (n < 0) break;
        if (n > left || !n) {
            if (n || left || strcmp(g_checksum_get_string(sum), string(item, "sha256")))
                fail(error, "Invalid release file contents");
            else if (fsync(fd) < 0) fail(error, "Could not flush update file");
            break;
        }
        g_checksum_update(sum, buf, n);
        for (gssize at = 0; at < n;) {
            ssize_t out = write(fd, buf + at, n - at);
            if (out < 0 && errno == EINTR) continue;
            if (out <= 0) {
                close(fd);
                return fail(error, "Could not write update file");
            }
            at += out;
        }
        left -= n;
        req->done += n;
        gint64 now = g_get_monotonic_time();
        if (now - req->last > 50000 || req->done == req->total) {
            Progress *p = g_new(Progress, 1);
            *p = (Progress){g_object_ref(req->cancel), req->done, req->total};
            g_idle_add(progress, p);
            req->last = now;
        }
    }
    if (close(fd) < 0 && !*error) return fail(error, "Could not close update file");
    return !*error;
}

static gboolean stage(Request *req, Json *doc, GError **error) {
    if (!doc || strcmp(js(doc), req->expected))
        return fail(error, "Release changed. Check for updates again.");
    g_autofree char *target = g_build_filename(g_get_user_data_dir(), "workbench-browser", "versions", NULL);
    g_autofree char *temp = g_strdup_printf("%s/%s-XXXXXX", target, string(doc, "version"));
    if (g_mkdir_with_parents(target, 0700) || !g_mkdtemp_full(temp, 0700))
        return fail(error, "Could not create release directory");
    req->folder = g_steal_pointer(&temp);
    Json *items = jget(doc, "files");
    for (guint i = 0; i < G_N_ELEMENTS(files); i++)
        req->total += json_object_get_int64(jget(jget(items, files[i]), "bytes"));
    for (guint i = 0; i < G_N_ELEMENTS(files); i++)
        if (!download(req, files[i], jget(items, files[i]), error)) return FALSE;
    g_autofree char *key = g_build_filename(req->folder, "publisher.pem", NULL);
    if (!g_file_set_contents_full(key, req->pem, -1, G_FILE_SET_CONTENTS_DURABLE |
                                  G_FILE_SET_CONTENTS_CONSISTENT, 0600, error)) return FALSE;
    for (guint i = 0; i < EXECUTABLE_COUNT; i++) {
        g_autofree char *path = g_build_filename(req->folder, files[i], NULL);
        if (g_chmod(path, 0700)) return fail(error, "Could not mark update executable");
    }
    return TRUE;
}

static void request_free(gpointer data) {
    Request *r = data;
    if (r->folder) {
        for (guint i = 0; i <= G_N_ELEMENTS(files); i++) {
            const char *name = i < G_N_ELEMENTS(files) ? files[i] : "publisher.pem";
            g_autofree char *path = g_build_filename(r->folder, name, NULL);
            g_unlink(path);
        }
        g_rmdir(r->folder);
        g_free(r->folder);
    }
    g_free(r->version);
    g_free(r->base);
    g_free(r->pem);
    g_free(r->expected);
    g_free(r);
}

static void discard_result(gpointer data) { json_object_put(data); }

static void worker(GTask *task, gpointer source_object, gpointer task_data, GCancellable *cancel) {
    Request *req = task_data;
    GError *error = NULL;
    Json *doc = inspect(req, &error);
    if (!error && req->expected) stage(req, doc, &error);
    g_clear_object(&req->http);
    if (error) {
        json_object_put(doc);
        g_task_return_error(task, error);
    } else g_task_return_pointer(task, doc, discard_result);
}

static Json *offer(Json *doc, gboolean signed_build) {
    if (!doc) return NULL;
    Json *o = json_object_new_object();
    field(o, "version", string(doc, "version"));
    field(o, "install", signed_build ? "app" : "manual");
    field(o, "page", signed_build ? NULL : string(doc, "page"));
    g_autofree char *notes = g_utf8_substring(string(doc, "notes"), 0,
        MIN(g_utf8_strlen(string(doc, "notes"), -1), 20000));
    field(o, "notes", notes);
    const char *s = string(doc, "pub_date");
    g_autoptr(GDateTime) date = *s ? g_date_time_new_from_iso8601(s, NULL) : NULL;
    json_object_object_add(o, "date", date ? json_object_new_int64(g_date_time_to_unix(date)*1000 +
                                                       g_date_time_get_microsecond(date)/1000) : NULL);
    return o;
}

static void finish(GObject *source_object, GAsyncResult *result, gpointer data) {
    GTask *task = G_TASK(result);
    Request *req = g_task_get_task_data(task);
    g_autoptr(GError) error = NULL;
    g_autoptr(Json) doc = g_task_propagate_pointer(task, &error);
    if (active != req->cancel) return;
    g_clear_object(&active);
    field(state, "error", error ? error->message : NULL);
    if (!req->expected) {
        json_object_put(pending);
        pending = req->pem ? json_object_get(doc) : NULL;
        json_object_object_add(state, "available", offer(doc, req->pem != NULL));
        json_object_object_add(state, "checking", json_object_new_boolean(FALSE));
        json_object_object_add(state, "checkedAt", json_object_new_int64(now_ms()));
        save();
        publish();
        if (!req->automatic) host_reply(req->reply, json_object_get(state));
        return;
    }
    g_autofree char *exe = error ? NULL : g_build_filename(req->folder, files[0], NULL);
    if (exe && !host_upgrade(exe)) fail(&error, "Could not switch desktop shortcuts");
    if (error) {
        field(state, "busy", NULL);
        field(state, "error", error->message);
        publish();
        host_reject(req->reply, error->message);
        return;
    }
    g_clear_pointer(&req->folder, g_free);  // Keep the verified release.
    field(state, "busy", "restart");
    publish();
    host_reply(req->reply, NULL);
}

static void start(Reply reply, gboolean automatic, gboolean install) {
    active = g_cancellable_new();
    Request *r = g_new0(Request, 1);
    r->reply = reply;
    r->automatic = automatic;
    r->version = g_strdup(jstr(state, "version"));
    r->pem = g_strdup(publisher);
    r->base = g_strdup(feed ? feed : RELEASES "/latest/download");
    r->cancel = active;
    if (install) {
        r->expected = g_strdup(js(pending));
        field(state, "busy", "download");
        json_object_object_add(state, "done", json_object_new_int64(0));
        json_object_object_add(state, "total", NULL);
    } else json_object_object_add(state, "checking", json_object_new_boolean(TRUE));
    field(state, "error", NULL);
    publish();
    g_autoptr(GTask) task = g_task_new(NULL, active, finish, NULL);
    g_task_set_task_data(task, r, request_free);
    g_task_run_in_thread(task, worker);
}

static gboolean automatic(gpointer data) {
    if (!active && !jget(state, "busy") && json_object_get_boolean(jget(state, "auto")))
        start((Reply){0}, TRUE, FALSE);
    if (!data) initial_timer = 0;
    return data ? G_SOURCE_CONTINUE : G_SOURCE_REMOVE;
}

void updates_init(void) {
    const char *version = jstr(host_info, "version");
    const char *base = g_getenv("WB_BROWSER_UPDATE_FEED");
    if (host_profile) {
        g_autofree char *key = g_build_filename(host_dir, "publisher.pem", NULL);
        if (g_file_test(key, G_FILE_TEST_IS_REGULAR) && g_file_get_contents(key, &publisher, NULL, NULL))
            feed = g_strdup(base && *base ? base : RELEASES "/latest/download");
    }
    state = json_tokener_parse("{\"auto\":false,\"checking\":false,\"checkedAt\":null,\"available\":null,"
        "\"skipped\":null,\"later\":null,\"busy\":null,\"done\":0,\"total\":null,\"error\":null,\"justUpdated\":null}");
    field(state, "version", version);
    field(state, "kind", feed ? "browser" : "source");
    json_object_object_add(state, "enabled", json_object_new_boolean(host_profile != NULL));
    if (!host_profile) return;
    prefs = g_build_filename(host_profile, "updates.json", NULL);
    g_autoptr(Json) saved = json_object_from_file(prefs);
    if (json_object_is_type(saved, json_type_object)) {
        until = json_object_get_int64(jget(saved, "until"));
        Json *setting = jget(saved, "auto");
        if (json_object_is_type(setting, json_type_boolean))
            json_object_object_add(state, "auto", json_object_get(setting));
        const char *keys[] = {"checkedAt", "skipped", "later"};
        for (guint i = 0; i < G_N_ELEMENTS(keys); i++) {
            Json *x = jget(saved, keys[i]);
            if (json_object_is_type(x, i ? json_type_string : json_type_int))
                json_object_object_add(state, keys[i], json_object_get(x));
        }
        const char *seen = string(saved, "seen");
        if (*seen && newer(version, seen, NULL)) {
            Json *updated = json_object_new_object();
            field(updated, "from", seen);
            field(updated, "to", version);
            field(updated, "notes", string(saved, "notes"));
            json_object_object_add(state, "justUpdated", updated);
        }
    }
    save();
    initial_timer = g_timeout_add_seconds(10, automatic, NULL);
    repeat_timer = g_timeout_add_seconds(6 * 3600, automatic, GINT_TO_POINTER(1));
}

static void confirm(Reply r, const char *version) {
    GtkWidget *dialog = gtk_message_dialog_new(GTK_WINDOW(host_window), GTK_DIALOG_MODAL,
        GTK_MESSAGE_QUESTION, GTK_BUTTONS_NONE, "Update Workbench · Blood Browser to %s?", version);
    gtk_message_dialog_format_secondary_text(GTK_MESSAGE_DIALOG(dialog),
        "The desktop will verify the signed release, update its shortcuts and restart. Save any unfinished edits first.");
    gtk_dialog_add_buttons(GTK_DIALOG(dialog), "Cancel", GTK_RESPONSE_CANCEL,
                           "Install and restart", GTK_RESPONSE_OK, NULL);
    gtk_dialog_set_default_response(GTK_DIALOG(dialog), GTK_RESPONSE_CANCEL);
    field(state, "busy", "install");
    publish();
    int response = gtk_dialog_run(GTK_DIALOG(dialog));
    gtk_widget_destroy(dialog);
    if (response == GTK_RESPONSE_OK && host_current(r)) start(r, FALSE, TRUE);
    else {
        field(state, "busy", NULL);
        publish();
        host_reject(r, "Update cancelled");
    }
}

void updates_command(const char *name, Json *args, Reply r) {
    if (jget(state, "later") && now_ms() >= until) {
        field(state, "later", NULL);
        publish();
    }
    if (!strcmp(name, "update_state")) return host_reply(r, json_object_get(state));
    if (!prefs) return host_reject(r, "Updates are available in live mode only");
    if (active || jget(state, "busy")) return host_reject(r, "An update operation is already in progress");
    if (!strcmp(name, "update_check")) return start(r, FALSE, FALSE);
    Json *on = jget(args, "on");
    if (!strcmp(name, "update_auto") && json_object_is_type(on, json_type_boolean))
        json_object_object_add(state, "auto", json_object_get(on));
    else if (!strcmp(name, "update_seen")) field(state, "justUpdated", NULL);
    else if (!strcmp(name, "update_skip") && !jget(args, "version")) field(state, "skipped", NULL);
    else {
        const char *v = string(args, "version");
        if (!*v || strcmp(v, jstr(jget(state, "available"), "version")))
            return host_reject(r, "Check for updates again");
        if (!strcmp(name, "update_skip")) field(state, "skipped", v);
        else if (!strcmp(name, "update_later")) {
            until = now_ms() + 86400000;
            field(state, "later", v);
        } else if (!strcmp(name, "update_install") && pending) return confirm(r, v);
        else return host_reject(r, "This build requires a manual update");
    }
    save();
    publish();
    host_reply(r, json_object_get(state));
}

void updates_close(void) {
    if (initial_timer) g_source_remove(initial_timer);
    if (repeat_timer) g_source_remove(repeat_timer);
    initial_timer = repeat_timer = 0;
    until = 0;
    if (active) g_cancellable_cancel(active);
    g_clear_object(&active);
    g_clear_pointer(&state, json_object_put);
    g_clear_pointer(&pending, json_object_put);
    g_clear_pointer(&prefs, g_free);
    g_clear_pointer(&publisher, g_free);
    g_clear_pointer(&feed, g_free);
}
