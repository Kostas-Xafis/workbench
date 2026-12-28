// Standalone desktop listener. The board sees only the actual socket peer,
// the request and a private exchange ID. It authorizes every route, including
// live updates, before the server may send any payload or switch protocols.
#include "http.h"
#include <json-c/json.h>
#include <libsoup/soup.h>
#include <string.h>

typedef struct json_object Json;
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)

#define BODY_LIMIT (32u * 1024 * 1024)
#define TOTAL_LIMIT (40u * 1024 * 1024)
#define MAX_ACTIVE 256

typedef enum { WAITING, STREAMING, UPGRADING, LIVE } Phase;
typedef struct {
    gint64 id;
    SoupServerMessage *msg;
    SoupWebsocketConnection *ws;
    Phase phase;
    guint timer;
    gboolean pulling;
} Exchange;

static SoupServer *listener;
static GHashTable *active;
static gint64 sequence;
static gsize buffered;

static Json *event(const Exchange *x, const char *type) {
    Json *obj = json_object_new_object();
    json_object_object_add(obj, "t", json_object_new_string(type));
    json_object_object_add(obj, "id", json_object_new_int64(x->id));
    return obj;
}

static void emit(Json *obj) {
    http_send(json_object_to_json_string_ext(obj, JSON_C_TO_STRING_PLAIN | JSON_C_TO_STRING_NOSLASHESCAPE));
}

static void notify(Exchange *x, const char *type) {
    g_autoptr(Json) obj = event(x, type);
    emit(obj);
}

static const char *string(Json *value) {
    if (!json_object_is_type(value, json_type_string)) return "";
    const char *s = json_object_get_string(value);
    return strlen(s) == (size_t)json_object_get_string_len(value) ? s : "";
}

static void release(gpointer data) {
    Exchange *x = data;
    if (x->timer) g_source_remove(x->timer);
    if (x->msg) {
        g_signal_handlers_disconnect_by_data(x->msg, x);
        g_object_unref(x->msg);
    }
    if (x->ws) {
        g_signal_handlers_disconnect_by_data(x->ws, x);
        if (soup_websocket_connection_get_state(x->ws) == SOUP_WEBSOCKET_STATE_OPEN)
            soup_websocket_connection_close(x->ws, SOUP_WEBSOCKET_CLOSE_GOING_AWAY, NULL);
        g_object_unref(x->ws);
    }
    g_free(x);
}

static void disconnected(SoupServerMessage *msg, gpointer data) {
    Exchange *x = data;
    notify(x, "abort");
    g_hash_table_remove(active, &x->id);
}

// The message must stay alive across unpause, which may dispatch signals.
static void finish(Exchange *x, int status) {
    g_autoptr(SoupServerMessage) msg = g_object_ref(x->msg);
    if (status) soup_server_message_set_status(msg, status, NULL);
    g_hash_table_remove(active, &x->id);
    soup_server_message_unpause(msg);
}

static void cancel(Exchange *x) {
    if (x->phase == WAITING) return finish(x, SOUP_STATUS_BAD_GATEWAY);
    if (x->msg) {
        // Never send a successful end marker after a failed export.
        g_autoptr(SoupServerMessage) msg = g_object_ref(x->msg);
        g_hash_table_remove(active, &x->id);
        GSocket *socket = soup_server_message_get_socket(msg);
        if (socket) g_socket_close(socket, NULL);
    } else g_hash_table_remove(active, &x->id);
}

static gboolean timed_out(gpointer data) {
    Exchange *x = data;
    x->timer = 0;
    notify(x, "abort");
    cancel(x);
    return G_SOURCE_REMOVE;
}

static void free_quota(gpointer data) {
    gsize *bytes = data;
    buffered -= *bytes;
    g_free(bytes);
}

static void oversized(SoupServerMessage *msg) {
    soup_message_body_set_accumulate(soup_server_message_get_request_body(msg), FALSE);
    soup_message_headers_replace(soup_server_message_get_response_headers(msg), "Connection", "close");
    soup_server_message_set_status(msg, SOUP_STATUS_REQUEST_ENTITY_TOO_LARGE, NULL);
}

static void got_chunk(SoupServerMessage *msg, GBytes *chunk, gpointer data) {
    gsize *bytes = data;
    gsize n = g_bytes_get_size(chunk);
    if (n > BODY_LIMIT - *bytes || n > TOTAL_LIMIT - buffered) return oversized(msg);
    *bytes += n;
    buffered += n;
}

static void early(SoupServer *server, SoupServerMessage *msg, const char *path, GHashTable *query, gpointer unused) {
    SoupMessageHeaders *h = soup_server_message_get_request_headers(msg);
    goffset length = soup_message_headers_get_content_length(h);
    if (length > BODY_LIMIT || length > (goffset)(TOTAL_LIMIT - buffered)) return oversized(msg);
    gsize *bytes = g_new0(gsize, 1);
    g_object_set_data_full(G_OBJECT(msg), "upload-quota", bytes, free_quota);
    g_signal_connect(msg, "got-chunk", G_CALLBACK(got_chunk), bytes);
}

static Json *request_headers(SoupMessageHeaders *headers) {
    SoupMessageHeadersIter iter;
    soup_message_headers_iter_init(&iter, headers);
    const char *key, *value;
    Json *list = json_object_new_array();
    while (soup_message_headers_iter_next(&iter, &key, &value)) {
        Json *pair = json_object_new_array();
        // The Fetch API represents each HTTP header byte as a code point.
        g_autofree char *v = g_convert(value, -1, "UTF-8", "ISO-8859-1", NULL, NULL, NULL);
        json_object_array_add(pair, json_object_new_string(key));
        json_object_array_add(pair, json_object_new_string(v ? v : ""));
        json_object_array_add(list, pair);
    }
    return list;
}

static void incoming(SoupServer *server, SoupServerMessage *msg, const char *path, GHashTable *query, gpointer unused) {
    if (soup_server_message_get_status(msg)) return;
    if (g_hash_table_size(active) >= MAX_ACTIVE) {
        soup_server_message_set_status(msg, SOUP_STATUS_SERVICE_UNAVAILABLE, NULL);
        return;
    }
    GUri *uri = soup_server_message_get_uri(msg);
    SoupMessageHeaders *headers = soup_server_message_get_request_headers(msg);
    const char *host = soup_message_headers_get_list(headers, "Host");
    const char *ip = soup_server_message_get_remote_host(msg);
    if (!ip || !host || !*host || strchr(host, ',') || !g_str_is_ascii(host) ||
        g_uri_get_userinfo(uri) || g_strcmp0(g_uri_get_scheme(uri), "http")) {
        soup_server_message_set_status(msg, SOUP_STATUS_BAD_REQUEST, NULL);
        return;
    }
    const char *method = soup_server_message_get_method(msg);
    gboolean upgrade = !strcmp(method, "GET") && !strcmp(path, "/api/live") &&
        soup_websocket_server_check_handshake(msg, NULL, NULL, NULL, NULL);
    if (upgrade) {
        const char *origin = soup_message_headers_get_list(headers, "Origin");
        g_autofree char *expected = g_strconcat("http://", host, NULL);
        if (origin && strcmp(origin, expected)) {
            soup_server_message_set_status(msg, SOUP_STATUS_FORBIDDEN, NULL);
            return;
        }
    }

    Exchange *x = g_new0(Exchange, 1);
    x->id = ++sequence;
    x->msg = g_object_ref(msg);
    x->timer = g_timeout_add_seconds(360, timed_out, x);
    g_hash_table_insert(active, &x->id, x);
    g_signal_connect(msg, "disconnected", G_CALLBACK(disconnected), x);
    soup_server_message_pause(msg);

    g_autoptr(Json) obj = event(x, "request");
    g_autofree char *url = g_uri_to_string(uri);
    json_object_object_add(obj, "method", json_object_new_string(method));
    json_object_object_add(obj, "url", json_object_new_string(url));
    json_object_object_add(obj, "headers", request_headers(headers));
    json_object_object_add(obj, "ip", json_object_new_string(ip));
    json_object_object_add(obj, "upgrade", json_object_new_boolean(upgrade));
    SoupMessageBody *body = soup_server_message_get_request_body(msg);
    g_autofree char *b64 = g_base64_encode((const guchar *)body->data, body->length);
    json_object_object_add(obj, "body", json_object_new_string(b64));
    emit(obj);
}

// No connection is stolen until the worker has checked the device and the
// server has written the 101 response. All following frames carry the same ID.
static void ws_closed(SoupWebsocketConnection *ws, gpointer data) {
    Exchange *x = data;
    notify(x, "close");
    g_hash_table_remove(active, &x->id);
}

static void ws_message(SoupWebsocketConnection *ws, int type, GBytes *bytes, gpointer data) {
    if (type != SOUP_WEBSOCKET_DATA_TEXT) return;
    gsize n;
    const char *text = g_bytes_get_data(bytes, &n);
    if (!n || !g_utf8_validate(text, n, NULL)) return;
    g_autoptr(Json) obj = event(data, "message");
    json_object_object_add(obj, "text", json_object_new_string_len(text, n));
    emit(obj);
}

static void upgraded(SoupServerMessage *msg, gpointer data) {
    Exchange *x = data;
    g_autoptr(SoupServerMessage) hold = g_steal_pointer(&x->msg);
    g_signal_handlers_disconnect_by_data(msg, x);
    g_autoptr(GIOStream) stream = soup_server_message_steal_connection(msg);
    if (!stream) return disconnected(msg, x);
    g_clear_handle_id(&x->timer, g_source_remove);
    x->phase = LIVE;
    x->ws = soup_websocket_connection_new(stream, soup_server_message_get_uri(msg),
                                          SOUP_WEBSOCKET_CONNECTION_SERVER, NULL, NULL, NULL);
    soup_websocket_connection_set_max_incoming_payload_size(x->ws, 4096);
    soup_websocket_connection_set_keepalive_interval(x->ws, 30);
    g_signal_connect(x->ws, "message", G_CALLBACK(ws_message), x);
    g_signal_connect(x->ws, "closed", G_CALLBACK(ws_closed), x);
    notify(x, "open");
}

static void upgrade(Exchange *x) {
    SoupServerMessage *msg = x->msg;
    if (strcmp(soup_server_message_get_method(msg), "GET") ||
        strcmp(g_uri_get_path(soup_server_message_get_uri(msg)), "/api/live") ||
        !soup_websocket_server_process_handshake(msg, NULL, NULL, NULL, NULL)) {
        notify(x, "abort");
        return finish(x, SOUP_STATUS_BAD_REQUEST);
    }
    x->phase = UPGRADING;
    g_signal_connect(msg, "wrote-informational", G_CALLBACK(upgraded), x);
    soup_server_message_unpause(msg);
}

static void pull(Exchange *x) {
    g_clear_handle_id(&x->timer, g_source_remove);
    x->timer = g_timeout_add_seconds(120, timed_out, x);
    x->pulling = TRUE;
    notify(x, "pull");
}

static void written(SoupServerMessage *msg, gpointer data) {
    soup_server_message_pause(msg);
    pull(data);
}

static void append_body(SoupMessageBody *body, Json *value) {
    gsize n;
    guchar *data = g_base64_decode(string(value), &n);
    if (n) soup_message_body_append_take(body, data, n);
    else g_free(data);
}

static void copy_headers(SoupMessageHeaders *dest, Json *headers, gboolean head) {
    if (!json_object_is_type(headers, json_type_array)) return;
    for (size_t i = 0; i < json_object_array_length(headers); i++) {
        Json *p = json_object_array_get_idx(headers, i);
        if (!json_object_is_type(p, json_type_array) || json_object_array_length(p) != 2) continue;
        const char *key = string(json_object_array_get_idx(p, 0));
        const char *value = string(json_object_array_get_idx(p, 1));
        if (!*key || strpbrk(key, "\r\n: ") || strpbrk(value, "\r\n")) continue;
        if (!g_ascii_strcasecmp(key, "transfer-encoding") || !g_ascii_strcasecmp(key, "connection") ||
            !g_ascii_strcasecmp(key, "upgrade") || (!head && !g_ascii_strcasecmp(key, "content-length"))) continue;
        g_autofree char *v = g_convert(value, -1, "ISO-8859-1", "UTF-8", NULL, NULL, NULL);
        if (v) soup_message_headers_append(dest, key, v);
    }
}

static void respond(Exchange *x, Json *reply, gboolean stream) {
    int status = json_object_get_int(json_object_object_get(reply, "status"));
    if (status < 200 || status > 599) return cancel(x);
    SoupServerMessage *msg = x->msg;
    gboolean head = !strcmp(soup_server_message_get_method(msg), "HEAD");
    SoupMessageHeaders *headers = soup_server_message_get_response_headers(msg);
    soup_server_message_set_status(msg, status, NULL);
    copy_headers(headers, json_object_object_get(reply, "headers"), head);
    if (head || status == SOUP_STATUS_NO_CONTENT || status == SOUP_STATUS_NOT_MODIFIED) {
        if (stream) notify(x, "abort");
        return finish(x, 0);
    }
    SoupMessageBody *body = soup_server_message_get_response_body(msg);
    if (!stream) {
        append_body(body, json_object_object_get(reply, "body"));
        return finish(x, 0);
    }

    // One pull outstanding per exchange. A slow recipient cannot make the
    // worker drain an entire backup or export into the process pipe.
    x->phase = STREAMING;
    soup_message_headers_set_encoding(headers, SOUP_ENCODING_CHUNKED);
    soup_message_body_set_accumulate(body, FALSE);
    g_signal_connect(msg, "wrote-chunk", G_CALLBACK(written), x);
    pull(x);
}

void http_reply(const char *json) {
    if (!active) return;
    g_autoptr(Json) reply = json_tokener_parse(json);
    if (!json_object_is_type(reply, json_type_object)) return;
    gint64 id = json_object_get_int64(json_object_object_get(reply, "id"));
    Exchange *x = g_hash_table_lookup(active, &id);
    if (!x) return;
    const char *type = string(json_object_object_get(reply, "t"));
    if (!strcmp(type, "abort")) return cancel(x);
    if (x->phase == LIVE) {
        if (!strcmp(type, "close")) {
            g_hash_table_remove(active, &id);
            return;
        }
        if (!strcmp(type, "send") && soup_websocket_connection_get_state(x->ws) == SOUP_WEBSOCKET_STATE_OPEN)
            soup_websocket_connection_send_text(x->ws, string(json_object_object_get(reply, "text")));
    } else if (x->phase == STREAMING && x->pulling) {
        SoupMessageBody *body = soup_server_message_get_response_body(x->msg);
        if (!strcmp(type, "end")) {
            soup_message_body_complete(body);
            return finish(x, 0);
        }
        if (strcmp(type, "chunk")) return cancel(x);
        Json *chunk = json_object_object_get(reply, "body");
        if (!*string(chunk)) return pull(x);
        x->pulling = FALSE;
        append_body(body, chunk);
        soup_server_message_unpause(x->msg);
    } else if (x->phase == WAITING) {
        if (!strcmp(type, "upgrade")) return upgrade(x);
        if (!strcmp(type, "response")) return respond(x, reply, FALSE);
        if (!strcmp(type, "stream")) return respond(x, reply, TRUE);
        cancel(x);
    }
}

int http_open(int port, int lan) {
    if (listener || port < 0 || port > 65535) return -1;
    listener = soup_server_new("raw-paths", TRUE, NULL);
    active = g_hash_table_new_full(g_int64_hash, g_int64_equal, NULL, release);
    soup_server_add_early_handler(listener, NULL, early, NULL, NULL);
    soup_server_add_handler(listener, NULL, incoming, NULL, NULL);
    g_autoptr(GError) error = NULL;
    gboolean ok = lan ? soup_server_listen_all(listener, port, SOUP_SERVER_LISTEN_IPV4_ONLY, &error)
                      : soup_server_listen_local(listener, port, SOUP_SERVER_LISTEN_IPV4_ONLY, &error);
    if (!ok) {
        g_printerr("Cannot open local board listener: %s\n", error->message);
        http_close();
        return -1;
    }
    GSList *uris = soup_server_get_uris(listener);
    int assigned = g_uri_get_port(uris->data);
    g_slist_free_full(uris, (GDestroyNotify)g_uri_unref);
    return assigned;
}

void http_close(void) {
    if (!listener) return;
    g_clear_pointer(&active, g_hash_table_unref);
    soup_server_disconnect(listener);
    g_clear_object(&listener);
}
