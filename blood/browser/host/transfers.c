// File paths and clipboard reads originate exclusively in GTK callbacks. The
// board gets metadata plus one-use, document-scoped handles for reading chunks.
#include "transfers.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <gio/gunixsocketaddress.h>
#include <libsoup/soup.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <unistd.h>

#define MIB (1024 * 1024)
#define MAX_FILE (20 * MIB)
#define CHUNK (384 * 1024)
#define UUID_PATTERN "[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"

static GtkFileChooserNative *chooser;
static GHashTable *pending;
static guint expiry;
static gint64 gesture_until, gesture_context;

void transfer_gesture(void) {
    gesture_context = host_context();
    gesture_until = g_get_monotonic_time() + 5 * G_USEC_PER_SEC;
}

gboolean transfer_require(void) {
    gboolean allowed = gesture_context && host_context() == gesture_context &&
                       g_get_monotonic_time() <= gesture_until;
    gesture_until = 0;
    return allowed;
}

// JSON string buffers may contain embedded NUL. Reject those before using any
// NUL-terminated GLib path, URL, clipboard or command payload function.
static const char *text_arg(Json *args, const char *key) {
    Json *value = jget(args, key);
    if (!json_object_is_type(value, json_type_string)) return NULL;
    const char *s = json_object_get_string(value);
    return g_utf8_validate(s, json_object_get_string_len(value), NULL) ? s : NULL;
}

static gboolean external_url(const char *url) {
    if (!url || !*url || strlen(url) > 8192 ||
        g_regex_match_simple("[\\\\\\s\\x00-\\x1f\\x7f]", url, 0, 0)) return FALSE;
    if (g_regex_match_simple("^claude://(?:resume/?[?]session=|claude[.]ai/epitaxy/local_)" UUID_PATTERN "\\z",
                             url, 0, 0)) return TRUE;
    g_autoptr(GUri) uri = g_uri_parse(url, G_URI_FLAGS_NONE, NULL);
    if (!uri) return FALSE;
    const char *scheme = g_uri_get_scheme(uri);
    if (!strcmp(scheme, "mailto"))
        return *g_uri_get_path(uri) && !g_regex_match_simple("%0[ad]", url, G_REGEX_CASELESS, 0);
    if ((strcmp(scheme, "http") && strcmp(scheme, "https")) ||
        g_uri_get_userinfo(uri) || !g_uri_get_host(uri) || g_uri_get_port(uri) == 0) return FALSE;

    // GLib decodes percent escapes in host names. Check the original authority
    // as well, so URI handlers cannot give it a different interpretation.
    const char *authority = strstr(url, "://");
    if (!authority) return FALSE;
    authority += 3;
    if (memchr(authority, '%', strcspn(authority, "/?#"))) return FALSE;
    g_autofree char *host = g_ascii_strdown(g_uri_get_host(uri), -1);
    gsize n = strlen(host);
    while (n && host[n-1] == '.') host[--n] = 0;
    if (!n || !strcmp(host, "localhost") || g_str_has_suffix(host, ".localhost")) return FALSE;
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_pton(AF_INET6, host, &v6)) {
        if (!IN6_IS_ADDR_V4MAPPED(&v6))
            return !IN6_IS_ADDR_LOOPBACK(&v6) && !IN6_IS_ADDR_UNSPECIFIED(&v6);
        memcpy(&v4, v6.s6_addr + 12, 4);
    } else if (!inet_aton(host, &v4)) {
        return !strchr(host, ':');
    }
    return v4.s_addr && (ntohl(v4.s_addr) >> 24) != 127;
}

static void open_link(const char *url, Reply r) {
    g_autofree char *report = NULL;
    if (url && host_origin && g_regex_match_simple("^/[?]solo#report/[0-9]+(?:/v[0-9]+)?\\z", url, 0, 0)) {
        gsize n = strlen(host_origin);
        while (n && host_origin[n-1] == '/') n--;
        report = g_strdup_printf("%.*s%s", (int)n, host_origin, url);
        url = report;
    } else if (!external_url(url)) {
        host_reject(r, "Blocked a link outside the supported protocols.");
        return;
    }

    static double tokens = 3;
    static gint64 last;
    static char *recent[3];
    static gint64 opened[3];
    gint64 now = g_get_monotonic_time();
    tokens = MIN(3., tokens + (now - last) / (5. * G_USEC_PER_SEC));
    last = now;
    guint oldest = 0;
    for (guint i = 0; i < G_N_ELEMENTS(recent); i++) {
        if (tokens < 1 || (now - opened[i] < 3 * G_USEC_PER_SEC && !g_strcmp0(recent[i], url))) {
            host_reply(r, NULL);
            return;
        }
        if (opened[i] < opened[oldest]) oldest = i;
    }
    tokens--;
    opened[oldest] = now;
    g_free(recent[oldest]);
    recent[oldest] = g_strdup(url);
    if (g_app_info_launch_default_for_uri(url, NULL, NULL)) host_reply(r, NULL);
    else host_reject(r, "Could not open this link.");
}

static char *safe_name(const char *name) {
    g_autofree char *clean = g_utf8_make_valid(name ? name : "", -1);
    GString *result = g_string_sized_new(200);
    for (const char *p = clean; *p; p = g_utf8_next_char(p)) {
        gunichar c = g_utf8_get_char(p);
        if (c == '/' || c == '\\' || c < 32 || c == 127 ||
            (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) c = '_';
        if (!result->len && (c == '.' || g_unichar_isspace(c))) continue;
        if (result->len + g_unichar_to_utf8(c, NULL) > 200) break;
        g_string_append_unichar(result, c);
    }
    if (!result->len) g_string_assign(result, "download");
    return g_strchomp(g_string_free(result, FALSE));
}

// Do not clobber downloads, follow existing symlinks, or leave partial files.
static char *save_file(const char *directory, const char *name, GInputStream *stream, goffset expected) {
    if (g_mkdir_with_parents(directory, 0700) != 0) return NULL;
    const char *suffix = strrchr(name, '.');
    if (!suffix) suffix = name + strlen(name);
    g_autofree char *buf = g_malloc(CHUNK);
    for (guint i = 0; i < 10000; i++) {
        g_autofree char *target = i ? g_strdup_printf("%.*s (%u)%s", (int)(suffix-name), name, i, suffix)
                                    : g_strdup(name);
        g_autofree char *path = g_build_filename(directory, target, NULL);
        int fd = open(path, O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL, 0600);
        if (fd < 0 && errno == EEXIST) continue;
        if (fd < 0) return NULL;
        goffset total = 0;
        gboolean ok = FALSE;
        for (;;) {
            gssize n = g_input_stream_read(stream, buf, CHUNK, NULL, NULL);
            if (n <= 0) {
                ok = n == 0 && (expected < 0 || total == expected);
                break;
            }
            for (gssize pos = 0; pos < n;) {
                ssize_t written = write(fd, buf + pos, n - pos);
                if (written < 0 && errno == EINTR) continue;
                if (written <= 0) goto done;
                pos += written;
            }
            total += n;
        }
done:
        if (close(fd) == 0 && ok) return g_steal_pointer(&target);
        unlink(path);
        return NULL;
    }
    return NULL;
}

typedef struct {
    Reply reply;
    char *directory, *socket_path, *name, *path;
    GBytes *bytes;
} Download;

static void free_download(gpointer data) {
    Download *d = data;
    g_free(d->directory);
    g_free(d->socket_path);
    g_free(d->name);
    g_free(d->path);
    g_clear_pointer(&d->bytes, g_bytes_unref);
    g_free(d);
}

static char *stream_export(Download *d) {
    // Stay on the private socket. Never forward downloads to arbitrary URLs,
    // a proxy, redirects, or the user's local TCP listener.
    if (!d->socket_path) return NULL;
    g_autoptr(GSocketAddress) addr = g_unix_socket_address_new(d->socket_path);
    g_autoptr(SoupSession) session = g_object_new(SOUP_TYPE_SESSION, "remote-connectable", addr,
                                                  "proxy-resolver", NULL, "timeout", 60, NULL);
    g_autofree char *url = g_strconcat("http://127.0.0.1:24812", d->path, NULL);
    g_autoptr(SoupMessage) msg = soup_message_new("GET", url);
    soup_message_add_flags(msg, SOUP_MESSAGE_NO_REDIRECT | SOUP_MESSAGE_DO_NOT_USE_AUTH_CACHE);
    soup_message_disable_feature(msg, SOUP_TYPE_CONTENT_DECODER);
    g_autoptr(GInputStream) body = soup_session_send(session, msg, NULL, NULL);
    if (!body || soup_message_get_status(msg) != SOUP_STATUS_OK) return NULL;
    SoupMessageHeaders *headers = soup_message_get_response_headers(msg);
    goffset expected = soup_message_headers_get_encoding(headers) == SOUP_ENCODING_CONTENT_LENGTH
                     ? soup_message_headers_get_content_length(headers) : -1;
    g_autoptr(GHashTable) params = NULL;
    g_autofree char *disposition = NULL;
    soup_message_headers_get_content_disposition(headers, &disposition, &params);
    const char *filename = params ? g_hash_table_lookup(params, "filename") : NULL;
    g_autofree char *name = safe_name(filename && *filename ? filename : d->name);
    return save_file(d->directory, name, body, expected);
}

static void save_worker(GTask *task, gpointer source, gpointer data, GCancellable *cancel) {
    Download *d = data;
    char *saved;
    if (d->bytes) {
        g_autoptr(GInputStream) stream = g_memory_input_stream_new_from_bytes(d->bytes);
        saved = save_file(d->directory, d->name, stream, g_bytes_get_size(d->bytes));
    } else saved = stream_export(d);
    g_task_return_pointer(task, saved, g_free);
}

static void save_finished(GObject *source, GAsyncResult *result, gpointer user_data) {
    Download *d = g_task_get_task_data(G_TASK(result));
    g_autofree char *saved = g_task_propagate_pointer(G_TASK(result), NULL);
    if (!host_current(d->reply)) return;
    Json *payload = json_object_new_object();
    json_object_object_add(payload, "success", json_object_new_boolean(saved != NULL));
    json_object_object_add(payload, "name", json_object_new_string(saved ? saved : d->name));
    json_object_object_add(payload, "url", json_object_new_string(d->path));
    json_object_object_add(payload, "path", NULL);
    host_emit("download-finished", payload);
    if (saved) host_reply(d->reply, json_object_new_string(saved));
    else host_reject(d->reply, "Could not save the file.");
}

static void download(Json *args, Reply r) {
    const char *path = jget(args, "path") ? text_arg(args, "path") : "";
    const char *name = text_arg(args, "name");
    GBytes *bytes = NULL;
    if (!path || (*path && !g_regex_match_simple(
        "^/api/data/(?:export|backups/workbench-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}[.]db)\\z", path, 0, 0))) {
        host_reject(r, "Unsupported download.");
        return;
    }
    if (!*path) {
        const char *b64 = text_arg(args, "base64");
        if (!b64 || strlen(b64) > 8 * MIB || strlen(b64) % 4) {
            host_reject(r, "Invalid or oversized generated file.");
            return;
        }
        const char *pad = b64 + strspn(b64, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
        if (*pad && strcmp(pad, "=") && strcmp(pad, "==")) {
            host_reject(r, "Invalid generated file.");
            return;
        }
        gsize n;
        guchar *raw = g_base64_decode(b64, &n);
        bytes = g_bytes_new_take(raw, n);
    }
    Download *d = g_new0(Download, 1);
    const char *dir = g_get_user_special_dir(G_USER_DIRECTORY_DOWNLOAD);
    d->directory = dir ? g_strdup(dir) : g_build_filename(g_get_home_dir(), "Downloads", NULL);
    d->name = safe_name(name);
    d->socket_path = g_strdup(host_socket);
    d->bytes = bytes;
    d->path = g_strdup(path);
    d->reply = r;
    g_autoptr(GTask) task = g_task_new(NULL, NULL, save_finished, NULL);
    g_task_set_task_data(task, d, free_download);
    g_task_run_in_thread(task, save_worker);
}

typedef struct {
    char *name;
    const char *mime;
    GBytes *bytes;
    gsize offset;
    gint64 context;
} Selection;

static void free_selection(gpointer data) {
    Selection *f = data;
    g_free(f->name);
    g_bytes_unref(f->bytes);
    g_free(f);
}

static const char *file_type(const char *path, gboolean csv, const guint8 *data, gsize n) {
    if (csv) {
        const char *ext = strrchr(path, '.');
        if (ext && !g_ascii_strcasecmp(ext, ".csv")) return "text/csv";
        if (ext && !g_ascii_strcasecmp(ext, ".tsv")) return "text/tab-separated-values";
    } else {
        if (n >= 8 && !memcmp(data, "\x89PNG\r\n\x1a\n", 8)) return "image/png";
        if (n >= 3 && !memcmp(data, "\xff\xd8\xff", 3)) return "image/jpeg";
        if (n >= 6 && (!memcmp(data, "GIF87a", 6) || !memcmp(data, "GIF89a", 6))) return "image/gif";
        if (n >= 12 && !memcmp(data, "RIFF", 4) && !memcmp(data+8, "WEBP", 4)) return "image/webp";
    }
    return NULL;
}

static Selection *read_file(const char *path, gboolean csv, const char **error) {
    *error = "Could not read the selected file.";
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size < 0 || st.st_size > MAX_FILE) {
        close(fd);
        *error = "Choose a regular file up to 20 MiB.";
        return NULL;
    }
    gsize len = st.st_size;
    g_autofree guint8 *data = g_malloc(len+1);
    gsize used = 0;
    while (used <= len) {
        ssize_t n = read(fd, data+used, len+1-used);
        if (n == 0) break;
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return NULL;
        }
        used += n;
    }
    close(fd);
    if (used != len) return NULL; // Changed while being read.
    const char *mime = file_type(path, csv, data, len);
    if (!mime) {
        *error = csv ? "Choose CSV or TSV." : "Choose PNG, JPEG, GIF or WebP.";
        return NULL;
    }
    Selection *f = g_new0(Selection, 1);
    f->name = g_filename_display_basename(path);
    f->mime = mime;
    f->bytes = g_bytes_new_take(g_steal_pointer(&data), len);
    return f;
}

typedef enum { CHOOSE_FILES, DROP_FILES, PASTE_FILES } Target;
typedef struct {
    Reply reply;
    Target target;
    gboolean csv;
    double x, y;
    GSList *paths;
} Batch;

static void free_batch(gpointer data) {
    Batch *batch = data;
    g_slist_free_full(batch->paths, g_free);
    g_free(batch);
}

static void selection_error(Batch *batch, const char *error) {
    if (!host_current(batch->reply)) return;
    if (batch->target == CHOOSE_FILES) host_reject(batch->reply, error);
    else {
        Json *message = json_object_new_string(error);
        g_autofree char *code = g_strdup_printf("window.wbTransferError?.(%s)", js(message));
        host_eval(code);
        json_object_put(message);
    }
}

static gboolean expire(gpointer unused) {
    g_hash_table_remove_all(pending);
    expiry = 0;
    return G_SOURCE_REMOVE;
}

static void offer(Batch *batch, GPtrArray *files) {
    if (!pending || !host_current(batch->reply)) return;
    if (expiry) g_source_remove(expiry);
    expiry = g_timeout_add_seconds(90, expire, NULL);
    g_hash_table_remove_all(pending);
    Json *items = json_object_new_array();
    while (files->len) {
        guint8 random[16];
        if (getrandom(random, sizeof random, 0) != sizeof random) {
            g_hash_table_remove_all(pending);
            json_object_put(items);
            selection_error(batch, "Could not prepare the transfer.");
            return;
        }
        Selection *f = g_ptr_array_steal_index(files, 0);
        f->context = batch->reply.context;
        g_autofree char *handle = g_base64_encode(random, sizeof random);
        Json *info = json_object_new_object();
        json_object_object_add(info, "id", json_object_new_string(handle));
        json_object_object_add(info, "name", json_object_new_string(f->name));
        json_object_object_add(info, "type", json_object_new_string(f->mime));
        json_object_object_add(info, "size", json_object_new_int64(g_bytes_get_size(f->bytes)));
        json_object_array_add(items, info);
        g_hash_table_insert(pending, g_steal_pointer(&handle), f);
    }
    if (batch->target == CHOOSE_FILES) host_reply(batch->reply, items);
    else {
        Json *point = NULL;
        if (batch->target == DROP_FILES) {
            point = json_object_new_array();
            json_object_array_add(point, json_object_new_double(batch->x));
            json_object_array_add(point, json_object_new_double(batch->y));
        }
        g_autofree char *code = g_strdup_printf("window.wbDesktopFiles?.(%s,%s)", js(items), js(point));
        host_eval(code);
        json_object_put(items);
        json_object_put(point);
    }
}

static void chunk(const char *handle, Reply r) {
    Selection *f = handle && pending ? g_hash_table_lookup(pending, handle) : NULL;
    if (!f || f->context != r.context) {
        host_reject(r, "File selection expired.");
        return;
    }
    gsize length;
    const guint8 *bytes = g_bytes_get_data(f->bytes, &length);
    gsize n = MIN(CHUNK, length-f->offset);
    g_autofree char *piece = g_base64_encode(bytes+f->offset, n);
    f->offset += n;
    if (f->offset == length) g_hash_table_remove(pending, handle);
    host_reply(r, json_object_new_string(piece));
}

static void read_worker(GTask *task, gpointer source, gpointer data, GCancellable *cancel) {
    Batch *batch = data;
    g_autoptr(GPtrArray) files = g_ptr_array_new_with_free_func(free_selection);
    gsize total = 0;
    for (GSList *p = batch->paths; p; p = p->next) {
        const char *error;
        Selection *f = read_file(p->data, batch->csv, &error);
        if (!f) {
            g_task_return_new_error(task, G_IO_ERROR, G_IO_ERROR_FAILED, "%s", error);
            return;
        }
        g_ptr_array_add(files, f);
        total += g_bytes_get_size(f->bytes);
        if (files->len > 32 || total > 3 * MAX_FILE) {
            g_task_return_new_error(task, G_IO_ERROR, G_IO_ERROR_FAILED, "Select up to 32 files and 60 MiB at a time.");
            return;
        }
    }
    g_task_return_pointer(task, g_steal_pointer(&files), (GDestroyNotify)g_ptr_array_unref);
}

static void read_finished(GObject *source, GAsyncResult *result, gpointer user_data) {
    Batch *batch = g_task_get_task_data(G_TASK(result));
    g_autoptr(GError) error = NULL;
    g_autoptr(GPtrArray) files = g_task_propagate_pointer(G_TASK(result), &error);
    if (files) offer(batch, files);
    else selection_error(batch, error->message);
}

static void load(Batch *batch) {
    if (!batch->paths || !host_current(batch->reply)) {
        if (batch->target == CHOOSE_FILES) host_reply(batch->reply, json_object_new_array());
        free_batch(batch);
        return;
    }
    g_autoptr(GTask) task = g_task_new(NULL, NULL, read_finished, NULL);
    g_task_set_task_data(task, batch, free_batch);
    g_task_run_in_thread(task, read_worker);
}

static void chosen(GtkNativeDialog *dialog, gint response, gpointer unused) {
    Batch *batch = g_object_steal_data(G_OBJECT(dialog), "batch");
    if (response == GTK_RESPONSE_ACCEPT) batch->paths = gtk_file_chooser_get_filenames(GTK_FILE_CHOOSER(dialog));
    chooser = NULL;
    gtk_native_dialog_destroy(dialog);
    g_object_unref(dialog);
    load(batch);
}

static void choose(Json *args, Reply r) {
    if (chooser) {
        host_reject(r, "A file chooser is already open.");
        return;
    }
    Batch *batch = g_new0(Batch, 1);
    batch->reply = r;
    batch->target = CHOOSE_FILES;
    batch->csv = json_object_get_boolean(jget(args, "csv"));
    chooser = gtk_file_chooser_native_new("Choose a file", GTK_WINDOW(host_window),
                                         GTK_FILE_CHOOSER_ACTION_OPEN, "Open", "Cancel");
    GtkFileChooser *picker = GTK_FILE_CHOOSER(chooser);
    gtk_file_chooser_set_local_only(picker, TRUE);
    gtk_file_chooser_set_select_multiple(picker, json_object_get_boolean(jget(args, "multiple")));
    GtkFileFilter *filter = gtk_file_filter_new();
    gtk_file_filter_set_name(filter, batch->csv ? "CSV or TSV" : "Pictures");
    const char *pictures[] = {"*.jpg", "*.jpeg", "*.png", "*.gif", "*.webp", NULL};
    const char *tables[] = {"*.csv", "*.tsv", NULL};
    for (const char **p = batch->csv ? tables : pictures; *p; p++) {
        g_autofree char *upper = g_ascii_strup(*p, -1);
        gtk_file_filter_add_pattern(filter, *p);
        gtk_file_filter_add_pattern(filter, upper);
    }
    gtk_file_chooser_add_filter(picker, filter);
    g_object_set_data_full(G_OBJECT(chooser), "batch", batch, free_batch);
    g_signal_connect(chooser, "response", G_CALLBACK(chosen), NULL);
    gtk_native_dialog_show(GTK_NATIVE_DIALOG(chooser));
}

static void drop(GtkWidget *window, GdkDragContext *drag, gint x, gint y, GtkSelectionData *selection,
                 guint info, guint time, gpointer unused) {
    if (!host_context() || !gtk_widget_translate_coordinates(window, gtk_bin_get_child(GTK_BIN(window)),
                                                             x, y, &x, &y)) return;
    Batch *batch = g_new0(Batch, 1);
    batch->reply.context = host_context();
    batch->target = DROP_FILES;
    batch->x = x / host_level;
    batch->y = y / host_level;
    g_auto(GStrv) uris = gtk_selection_data_get_uris(selection);
    for (char **uri = uris; uri && *uri; uri++) {
        g_autofree char *remote = NULL;
        g_autofree char *path = g_filename_from_uri(*uri, &remote, NULL);
        if (path && !(remote && *remote)) batch->paths = g_slist_prepend(batch->paths, g_steal_pointer(&path));
    }
    batch->paths = g_slist_reverse(batch->paths);
    load(batch);
}

static void paste_image(GtkClipboard *cb, GdkPixbuf *pixbuf, gpointer data) {
    Batch *batch = data;
    if (pixbuf && host_current(batch->reply)) {
        g_autofree char *png = NULL;
        gsize n;
        if (gdk_pixbuf_save_to_buffer(pixbuf, &png, &n, "png", NULL, NULL) && n <= MAX_FILE) {
            Selection *f = g_new0(Selection, 1);
            f->bytes = g_bytes_new_take(g_steal_pointer(&png), n);
            f->mime = "image/png";
            f->name = g_strdup("paste.png");
            g_autoptr(GPtrArray) files = g_ptr_array_new_with_free_func(free_selection);
            g_ptr_array_add(files, f);
            offer(batch, files);
        } else selection_error(batch, "Paste an image up to 20 MiB.");
    }
    free_batch(batch);
}

static void paste_text(GtkClipboard *cb, const char *text, gpointer data) {
    Batch *batch = data;
    if (host_current(batch->reply)) {
        if (!text || !*text) {
            gtk_clipboard_request_image(cb, paste_image, batch);
            return;
        }
        host_insert(text);
    }
    free_batch(batch);
}

void transfer_paste(void) {
    if (!host_context()) return;
    Batch *batch = g_new0(Batch, 1);
    batch->reply.context = host_context();
    batch->target = PASTE_FILES;
    gtk_clipboard_request_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), paste_text, batch);
}

void transfer_command(const char *name, Json *args, Reply r) {
    if (!strcmp(name, "transfer_chunk")) {
        chunk(text_arg(args, "id"), r);
        return;
    }
    if (!transfer_require()) {
        host_reject(r, "Click or press a key to allow this action.");
        return;
    }
    if (!strcmp(name, "transfer_copy")) {
        const char *text = text_arg(args, "text");
        if (!text || strlen(text) > MIB) {
            host_reject(r, "Could not copy this text.");
            return;
        }
        gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), text, -1);
        host_reply(r, NULL);
    } else if (!strcmp(name, "transfer_choose")) choose(args, r);
    else if (!strcmp(name, "transfer_open")) open_link(text_arg(args, "url"), r);
    else if (!strcmp(name, "transfer_download")) download(args, r);
    else host_reject(r, "Unsupported transfer.");
}

void transfer_init(void) {
    pending = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, free_selection);
    gtk_drag_dest_set(host_window, GTK_DEST_DEFAULT_ALL, NULL, 0, GDK_ACTION_COPY);
    gtk_drag_dest_add_uri_targets(host_window);
    g_signal_connect(host_window, "drag-data-received", G_CALLBACK(drop), NULL);
}

void transfer_close(void) {
    if (chooser) {
        gtk_native_dialog_destroy(GTK_NATIVE_DIALOG(chooser));
        g_clear_object(&chooser);
    }
    if (expiry) g_source_remove(expiry);
    expiry = 0;
    gesture_context = gesture_until = 0;
    g_clear_pointer(&pending, g_hash_table_unref);
}
