// The network loop is single-threaded. Queue each request and response for a
// Blood decision before starting the upstream request or delivering any bytes.
#include "gateway.h"
#include <gio/gunixsocketaddress.h>
#include <glib-unix.h>
#include <glib/gstdio.h>
#include <errno.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_BODY (64 * 1024 * 1024)
#define MAX_EVENTS 512
#define KEY "workbench-exchange"
#define PEER_LIMIT 16

static SoupServer *listener;
static SoupSession *http;
static gboolean quitting, bound;
static GQueue events = G_QUEUE_INIT;
static SoupServerMessage *request;

typedef struct {
    int code;
    SoupServerMessage *message;
} Event;

static void enqueue(int code, SoupServerMessage *message) {
    if (events.length >= MAX_EVENTS) { quitting = TRUE; return; }
    Event *event = g_new(Event, 1);
    *event = (Event){code, message ? g_object_ref(message) : NULL};
    g_queue_push_tail(&events, event);
}
void queue_control(int code) { enqueue(code, NULL); }

int gw_next(void) {
    g_clear_object(&request);
    while (!quitting && !events.length) g_main_context_iteration(NULL, TRUE);
    if (quitting) return 0;
    Event *event = g_queue_pop_head(&events);
    int code = event->code;
    request = event->message;
    g_free(event);
    return code;
}

static gboolean control(int fd, GIOCondition condition, gpointer data) {
    static char line[1024];
    static size_t n;
    char bytes[256];
    ssize_t count = read(fd, bytes, sizeof bytes);
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) return G_SOURCE_CONTINUE;
    if (count <= 0) { quitting = TRUE; return G_SOURCE_REMOVE; }
    for (ssize_t i = 0; i < count; ++i) {
        if (n >= sizeof line-1) { quitting = TRUE; return G_SOURCE_REMOVE; }
        if (bytes[i] != '\n') { line[n++] = bytes[i]; continue; }
        line[n] = '\0';
        n = 0;
        g_autoptr(Json) input = json_tokener_parse(line);
        Json *setting = get(input,"lan");
        queue_control(json_object_is_type(setting,json_type_boolean) ?
            (is_true(setting) ? LAN_ON : LAN_OFF) : INVALID);
    }
    return G_SOURCE_CONTINUE;
}
static gboolean shutdown_signal(gpointer unused) { quitting = TRUE; return G_SOURCE_REMOVE; }
static gboolean monitor(gpointer unused) { queue_control(CHECK); return G_SOURCE_CONTINUE; }

// Untrusted uploads stay bounded, even with chunked transfer encoding.
static void size_guard(SoupServerMessage *msg, GBytes *chunk, gpointer data) {
    SoupMessageBody *body = soup_server_message_get_request_body(msg);
    if (body->length <= MAX_BODY) return;
    soup_message_body_set_accumulate(body, FALSE);
    soup_server_message_set_status(msg, SOUP_STATUS_REQUEST_ENTITY_TOO_LARGE, NULL);
}

static void headers(SoupServer *server, SoupServerMessage *msg, const char *path, GHashTable *query, gpointer data) {
    SoupMessageHeaders *h = soup_server_message_get_request_headers(msg);
    if (soup_message_headers_get_content_length(h) > MAX_BODY) {
        soup_server_message_set_status(msg, SOUP_STATUS_REQUEST_ENTITY_TOO_LARGE, NULL);
        soup_message_headers_replace(soup_server_message_get_response_headers(msg), "Connection", "close");
    } else g_signal_connect(msg, "got-chunk", G_CALLBACK(size_guard), NULL);
}

static void incoming(SoupServer *server, SoupServerMessage *msg, const char *path, GHashTable *query, gpointer data) {
    if (events.length >= MAX_EVENTS) {
        soup_server_message_set_status(msg, SOUP_STATUS_SERVICE_UNAVAILABLE, NULL);
        return;
    }
    soup_server_message_pause(msg);
    enqueue(REQUEST, msg);
}

static const char *header(SoupMessageHeaders *h, const char *key) {
    const char *value = soup_message_headers_get_list(h, key);
    return value ? value : "";
}

uint64_t gw_metadata(char *dest, size_t cap) {
    SoupMessageHeaders *h = soup_server_message_get_request_headers(request);
    GUri *uri = soup_server_message_get_uri(request);
    const char *origin = soup_message_headers_get_list(h, "Origin");
    if (g_strcmp0(g_uri_get_scheme(uri),"http") || g_strcmp0(g_uri_get_host(uri),"127.0.0.1") ||
        g_uri_get_port(uri) != 24812 || g_uri_get_userinfo(uri) || (origin && !*origin)) return 0;
    g_autoptr(Json) meta = json_object_new_object();
    add(meta, "host", string(header(h,"Host")));
    add(meta, "origin", string(header(h,"Origin")));
    add(meta, "site", string(header(h,"Sec-Fetch-Site")));
    add(meta, "method", string(soup_server_message_get_method(request)));
    add(meta, "path", string(g_uri_get_path(uri)));
    add(meta, "content", string(header(h,"Content-Type")));
    const char *json = JSON(meta);
    size_t n = strlen(json);
    if (n > cap) return 0;
    memcpy(dest, json, n);
    return n;
}

static gboolean root_page(void) {
    return !strcmp(g_uri_get_path(soup_server_message_get_uri(request)), "/");
}

void gw_reject(int status) {
    const char *message = status == 403 ? "Not a Workbench page request." :
        status == 409 ? "Board connection changed. Reopen Workbench." :
        status == 426 ? "WebSocket required." : "Cannot open the selected board. Check your Workbench connection and device pairing.";
    soup_server_message_set_status(request, status, NULL);
    soup_message_headers_replace(soup_server_message_get_response_headers(request), "Cache-Control", "no-store");
    if (root_page() && status != 403) {
        g_autofree char *html = g_strdup_printf(
            "<!doctype html><meta charset=utf-8><title>Workbench</title>"
            "<style>body{font:16px/1.5 system-ui;color:#222;background:#f6f5f2;max-width:34em;margin:16vh auto;padding:24px}"
            "button{font:inherit;background:#3954d4;border:0;border-radius:8px;color:white;padding:8px 18px;cursor:pointer}</style>"
            "<h1>Workbench</h1><p>%s</p><button onclick=\"location.reload()\">Try again</button>", message);
        soup_server_message_set_response(request, "text/html; charset=utf-8", SOUP_MEMORY_COPY, html, strlen(html));
    } else {
        g_autoptr(Json) json = json_object_new_object();
        add(json, "error", string(message));
        const char *text = JSON(json);
        soup_server_message_set_response(request, "application/json", SOUP_MEMORY_COPY, text, strlen(text));
    }
    soup_server_message_unpause(request);
}

// Recheck pairing on the I/O path too. A transfer or a WebSocket can outlive
// the request which opened it, including a change to the selected device.
static gboolean connected(void) {
    int check = gw_pairing();
    if (check == 1) return TRUE;
    gw_block(check == 0);
    return FALSE;
}

static SoupMessage *outbound(const char *method, const char *url) {
    SoupMessage *out = soup_message_new(method, url);
    if (!out) return NULL;
    soup_message_add_flags(out, SOUP_MESSAGE_NO_REDIRECT | SOUP_MESSAGE_DO_NOT_USE_AUTH_CACHE);
    if (gateway_cookie) soup_message_headers_replace(soup_message_get_request_headers(out), "Cookie", gateway_cookie);
    return out;
}

typedef struct {
    SoupMessage *out;
    GInputStream *stream;
    GCancellable *cancel;
} Exchange;

static void dispose_exchange(gpointer data) {
    Exchange *x = data;
    g_clear_object(&x->out);
    g_clear_object(&x->stream);
    g_clear_object(&x->cancel);
    g_free(x);
}

static void client_gone(SoupServerMessage *msg, gpointer data) {
    Exchange *x = data;
    g_cancellable_cancel(x->cancel);
}
static void upstream_headers(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(SoupServerMessage) incoming = data;
    Exchange *x = g_object_get_data(G_OBJECT(incoming), KEY);
    x->stream = soup_session_send_finish(SOUP_SESSION(source), result, NULL);
    if (!g_cancellable_is_cancelled(x->cancel)) enqueue(RESPONSE, incoming);
}
static void copy_headers(SoupMessageHeaders *from, SoupMessageHeaders *to, const char **names) {
    for (; *names; names++) {
        const char *value = soup_message_headers_get_list(from, *names);
        if (value) soup_message_headers_replace(to, *names, value);
    }
}

void gw_forward(int vault) {
    GUri *uri = soup_server_message_get_uri(request);
    const char *query = g_uri_get_query(uri);
    g_autofree char *url = g_strconcat(gateway_origin, g_uri_get_path(uri), query ? "?" : "", query, NULL);
    const char *method = soup_server_message_get_method(request);
    SoupMessage *msg = outbound(method, url);
    if (!msg) return gw_reject(403);
    Exchange *x = g_new0(Exchange,1);
    x->out = msg;
    x->cancel = g_cancellable_new();
    g_object_set_data_full(G_OBJECT(request), KEY, x, dispose_exchange);
    g_signal_connect(request, "disconnected", G_CALLBACK(client_gone), x);
    SoupMessageHeaders *from = soup_server_message_get_request_headers(request);
    SoupMessageHeaders *to = soup_message_get_request_headers(msg);
    if (strcmp(method,"GET") && strcmp(method,"HEAD")) {
        g_autoptr(GBytes) body = soup_message_body_flatten(soup_server_message_get_request_body(request));
        soup_message_set_request_body_from_bytes(msg, NULL, body);
    }
    /* Keep in sync with the request-header allowlist in scripts/browser-gateway.ts. */
    const char *names[] = {"Accept","Content-Type","If-None-Match","If-Modified-Since","Range","X-WB-Delta","X-WB-Preview",
                           vault ? "X-Vault-Auth" : NULL, NULL};
    copy_headers(from, to, names);
    if (soup_message_headers_get_one(from, "Origin")) soup_message_headers_replace(to, "Origin", gateway_origin);
    soup_session_send_async(http, msg, G_PRIORITY_DEFAULT, x->cancel, upstream_headers, g_object_ref(request));
}

int gw_response(void) {
    Exchange *x = g_object_get_data(G_OBJECT(request), KEY);
    if (!x->stream) return 0;
    int status = soup_message_get_status(x->out);
    if (status == 401 && soup_message_headers_get_one(soup_message_get_response_headers(x->out), "x-wb-pair")) return -1;
    if (root_page() && status >= 400) return 0;
    return status;
}

// Do not buffer exports in the gateway. Each chunk is read only after the
// previous one was written to the renderer or the desktop download picker.
static void chunk_read(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(SoupServerMessage) msg = data;
    Exchange *x = g_object_get_data(G_OBJECT(msg), KEY);
    g_autoptr(GBytes) bytes = g_input_stream_read_bytes_finish(x->stream, result, NULL);
    if (g_cancellable_is_cancelled(x->cancel)) return;
    if (!bytes || !connected()) {
        GSocket *socket = soup_server_message_get_socket(msg);
        if (socket) g_socket_close(socket, NULL);
        return;
    }
    SoupMessageBody *body = soup_server_message_get_response_body(msg);
    if (g_bytes_get_size(bytes)) soup_message_body_append_bytes(body, bytes);
    else soup_message_body_complete(body);
    soup_server_message_unpause(msg);
}
static void read_chunk(SoupServerMessage *msg, gpointer data) {
    Exchange *x = g_object_get_data(G_OBJECT(msg), KEY);
    if (g_cancellable_is_cancelled(x->cancel)) return;
    g_input_stream_read_bytes_async(x->stream, 65536, G_PRIORITY_DEFAULT, x->cancel, chunk_read, g_object_ref(msg));
}
static void chunk_sent(SoupServerMessage *msg, gpointer data) {
    soup_server_message_pause(msg);
    read_chunk(msg, NULL);
}

void gw_deliver(void) {
    Exchange *x = g_object_get_data(G_OBJECT(request), KEY);
    SoupMessageHeaders *from = soup_message_get_response_headers(x->out);
    SoupMessageHeaders *to = soup_server_message_get_response_headers(request);
    const char *names[] = {"Content-Type","Content-Disposition","Content-Security-Policy","X-Content-Type-Options",
        "Cache-Control","ETag","Last-Modified","Retry-After","X-WB-Delta","Accept-Ranges","Content-Range",NULL};
    copy_headers(from, to, names);
    int status = soup_message_get_status(x->out);
    soup_server_message_set_status(request, status, NULL);
    if (status == 304 || status == 204 || !strcmp(soup_server_message_get_method(request),"HEAD")) {
        soup_server_message_unpause(request);
        return;
    }
    soup_message_headers_set_encoding(to, SOUP_ENCODING_CHUNKED);
    soup_message_body_set_accumulate(soup_server_message_get_response_body(request), FALSE);
    g_signal_connect(request, "wrote-chunk", G_CALLBACK(chunk_sent), NULL);
    read_chunk(request, NULL);
}

// Each pair owns its connections and its handshake until completion. Closing
// either endpoint detaches both signal sets before releasing the pair.
typedef struct {
    SoupWebsocketConnection *page, *board;
    SoupMessage *opening;
    GCancellable *cancel;
    GQueue queued;
    gboolean ended;
} Peer;

static GList *peers;

static void close_ws(SoupWebsocketConnection *ws, Peer *peer) {
    if (!ws) return;
    g_signal_handlers_disconnect_by_data(ws, peer);
    if (soup_websocket_connection_get_state(ws) == SOUP_WEBSOCKET_STATE_OPEN)
        soup_websocket_connection_close(ws, SOUP_WEBSOCKET_CLOSE_GOING_AWAY, NULL);
    g_object_unref(ws);
}

static void end_peer(Peer *p) {
    if (p->ended) return;
    p->ended = TRUE;
    peers = g_list_remove(peers,p);
    g_cancellable_cancel(p->cancel);
    close_ws(p->page,p);
    close_ws(p->board,p);
    g_queue_clear_full(&p->queued, (GDestroyNotify)g_bytes_unref);
    if (!p->opening) {
        g_object_unref(p->cancel);
        g_free(p);
    }
}

void close_peers(void) {
    while (peers) end_peer(peers->data);
}

static void closed(SoupWebsocketConnection *ws, gpointer data) { end_peer(data); }

static void relay(SoupWebsocketConnection *ws, int type, GBytes *bytes, gpointer data) {
    Peer *p = data;
    if (type != SOUP_WEBSOCKET_DATA_TEXT || !connected()) return;
    SoupWebsocketConnection *other = ws == p->page ? p->board : p->page;
    if (!other) {
        if (p->queued.length >= PEER_LIMIT) end_peer(p);
        else g_queue_push_tail(&p->queued, g_bytes_ref(bytes));
    } else if (soup_websocket_connection_get_state(other) == SOUP_WEBSOCKET_STATE_OPEN)
        soup_websocket_connection_send_message(other, SOUP_WEBSOCKET_DATA_TEXT, bytes);
}

static void observe_peer(SoupWebsocketConnection *ws, Peer *p) {
    g_signal_connect(ws, "message", G_CALLBACK(relay), p);
    g_signal_connect(ws, "closed", G_CALLBACK(closed), p);
}

static void established(GObject *source, GAsyncResult *result, gpointer data) {
    Peer *p = data;
    SoupWebsocketConnection *ws = soup_session_websocket_connect_finish(SOUP_SESSION(source), result, NULL);
    int status = soup_message_get_status(p->opening);
    gboolean revoked = status == 401 && soup_message_headers_get_one(soup_message_get_response_headers(p->opening), "x-wb-pair");
    g_clear_object(&p->opening);
    if (p->ended) {
        close_ws(ws,p);
        g_object_unref(p->cancel);
        g_free(p);
        return;
    }
    p->board = ws;
    if (revoked) { gw_block(0); return; }
    if (!ws) { end_peer(p); return; }
    if (!connected()) return;
    soup_websocket_connection_set_max_incoming_payload_size(ws, 16 * 1024 * 1024);
    observe_peer(ws, p);
    while (p->queued.length) {
        g_autoptr(GBytes) bytes = g_queue_pop_head(&p->queued);
        soup_websocket_connection_send_message(ws, SOUP_WEBSOCKET_DATA_TEXT, bytes);
    }
}

static void upgrade_written(SoupServerMessage *msg, gpointer unused) {
    g_autoptr(SoupServerMessage) hold = g_object_ref(msg);
    g_autoptr(GIOStream) stream = soup_server_message_steal_connection(msg);
    if (!stream || !connected()) return;
    g_autofree char *url = g_strconcat(g_str_has_prefix(gateway_origin,"https:") ? "wss:" : "ws:",
        strchr(gateway_origin, ':') + 1, "/api/live", NULL);
    SoupMessage *opening = outbound("GET", url);
    if (!opening) return;
    Peer *p = g_new0(Peer, 1);
    p->opening = opening;
    p->cancel = g_cancellable_new();
    p->page = soup_websocket_connection_new(stream, soup_server_message_get_uri(msg),
        SOUP_WEBSOCKET_CONNECTION_SERVER, NULL, NULL, NULL);
    soup_websocket_connection_set_max_incoming_payload_size(p->page, 4096);
    observe_peer(p->page, p);
    peers = g_list_prepend(peers, p);
    soup_session_websocket_connect_async(http, opening, NULL, NULL, G_PRIORITY_DEFAULT,
        p->cancel, established, p);
}

void gw_upgrade(void) {
    if (!soup_websocket_server_check_handshake(request, NULL, NULL, NULL, NULL)) return gw_reject(426);
    if (!soup_websocket_server_process_handshake(request, NULL, NULL, NULL, NULL)) return gw_reject(426);
    g_signal_connect(request, "wrote-informational", G_CALLBACK(upgrade_written), NULL);
    soup_server_message_unpause(request);
}

int gw_listen(void) {
    if (strlen(gateway_socket) >= 108)
        return gateway_error("The private desktop socket path is too long.");
    listener = soup_server_new("raw-paths", TRUE, NULL);
    g_autoptr(GSocketAddress) addr = g_unix_socket_address_new(gateway_socket);
    if (!soup_server_listen(listener, addr, 0, NULL)) return gateway_error("Cannot open the desktop socket.");
    bound = TRUE;
    if (g_chmod(gateway_socket,0600)) return gateway_error("Cannot protect the desktop socket.");
    http = g_object_new(SOUP_TYPE_SESSION, "proxy-resolver", NULL, "timeout", 120,
                        "max-conns", 40, "max-conns-per-host", 32, NULL);
    soup_server_add_early_handler(listener, NULL, headers, NULL, NULL);
    soup_server_add_handler(listener, NULL, incoming, NULL, NULL);
    g_unix_fd_add(STDIN_FILENO, G_IO_IN | G_IO_HUP | G_IO_ERR, control, NULL);
    g_unix_signal_add(SIGTERM, shutdown_signal, NULL);
    g_unix_signal_add(SIGINT, shutdown_signal, NULL);
    g_timeout_add(2500, monitor, NULL);
    gw_announce(1);
    return 1;
}

void close_relay(void) {
    close_peers();
    if (listener) soup_server_disconnect(listener);
    if (http) soup_session_abort(http);
    g_clear_object(&listener);
    g_clear_object(&http);
    if (bound) g_unlink(gateway_socket);
}
