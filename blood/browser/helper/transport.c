// Device transport. Only the main context touches the socket, queue and
// connection state. Jobs receive private JSON trees and return owned results.
#include "jobs.h"
#include "agents.h"
#include <libsoup/soup.h>
#include <glib-unix.h>
#include <signal.h>
#include <sys/prctl.h>
#include <unistd.h>
#include "version.h"

const char *helper_db, *helper_name;
static char *cfg_path, *origin, *authorization, *device;
static SoupSession *http;
static SoupServer *listener;
static SoupWebsocketConnection *ws;
static GCancellable *shutdown_io;
static gboolean quitting, refreshing, following;
static Json *places;
static GQueue queue = G_QUEUE_INIT;
static GThreadPool *pool, *control;
static gint outstanding;
static int result;
typedef struct { char *event; Json *msg; } Event;
static Event *current;

static void enqueue(const char *type, Json *message) {
    if (queue.length >= 2048) {
        json_object_put(message);
        result = 1;
        quitting = TRUE;
        return;
    }
    Event *e = g_new(Event,1);
    *e = (Event){g_strdup(type),message};
    g_queue_push_tail(&queue,e);
}
static void incoming(Json *msg) {
    const char *allowed[] = {"welcome","stop","next","ack","folders","job",NULL};
    const char *type = str(msg,"t");
    if (g_strv_contains(allowed,type)) enqueue(type,REF(msg));
}

static Json *parse(const void *p,gsize len) {
    if (!len || len > 64*1024*1024 || memchr(p,0,len)) return NULL;
    struct json_tokener *t = json_tokener_new_ex(64);
    json_tokener_set_flags(t, JSON_TOKENER_VALIDATE_UTF8);
    Json *value = json_tokener_parse_ex(t,p,len);
    // json-c 0.18 strict mode rejects even valid non-ASCII strings.
    size_t end=json_tokener_get_parse_end(t);
    while (end<len && g_ascii_isspace(((char *)p)[end])) end++;
    if (end!=len) { json_object_put(value); value=NULL; }
    json_tokener_free(t);
    return value;
}

static gboolean identity(gboolean first) {
    g_autoptr(Json) cfg = json_object_from_file(cfg_path);
    g_autofree char *url = copy_text(cfg,"url");
    size_t n = strlen(url);
    if (n && url[n-1] == '/') url[n-1] = 0;
    const char *token = str(cfg,"token");
    if (!*token || strpbrk(token,"; \t\r\n")) return FALSE;
    for (const unsigned char *p=(const unsigned char *)token; *p; p++)
        if (*p<33 || *p==127) return FALSE;
    g_autoptr(GUri) uri = g_uri_parse(url,G_URI_FLAGS_NONE,NULL);
    if (!uri || g_uri_get_userinfo(uri) || !g_uri_get_host(uri) || *g_uri_get_path(uri) ||
        g_uri_get_query(uri) || g_uri_get_fragment(uri)) return FALSE;
    const char *local[] = {"localhost","127.0.0.1","::1",NULL};
    if (strcmp(g_uri_get_scheme(uri),"https") &&
        (strcmp(g_uri_get_scheme(uri),"http") || !g_strv_contains(local,g_uri_get_host(uri)))) return FALSE;
    if (!first) return !strcmp(origin,url) && !strcmp(authorization+7,token) && !strcmp(device,str(cfg,"device"));
    origin = g_steal_pointer(&url);
    authorization = g_strconcat("Bearer ",token,NULL);
    device = copy_text(cfg,"device");
    return TRUE;
}

int hb_current(void) {
    if (identity(FALSE)) return 1;
    result = 75;
    return 0;
}
static SoupMessage *authenticated(const char *method,const char *url) {
    SoupMessage *msg = soup_message_new(method,url);
    if (msg) {
        soup_message_add_flags(msg,SOUP_MESSAGE_NO_REDIRECT);
        soup_message_headers_replace(soup_message_get_request_headers(msg),"Authorization",authorization);
    }
    return msg;
}
Json *cloud_call(const char *method,const char *path,Json *body,GError **err) {
    if (!g_str_has_prefix(path,"/api/") || !identity(FALSE)) return error_msg(err,"Board connection changed.");
    g_autofree char *url = g_strconcat(origin,path,NULL);
    g_autoptr(SoupMessage) msg = authenticated(method,url);
    if (!msg) return error_msg(err,"Invalid board URL.");
    if (body) {
        const char *s = json(body);
        g_autoptr(GBytes) bytes = g_bytes_new(s,strlen(s));
        soup_message_set_request_body_from_bytes(msg,"application/json",bytes);
    }
    g_autoptr(SoupSession) client = soup_session_new_with_options("timeout",45,"user-agent","workbench-helper/" WB_VERSION,NULL);
    g_autoptr(GBytes) data = soup_session_send_and_read(client,msg,shutdown_io,err);
    if (!data) return NULL;
    guint status = soup_message_get_status(msg);
    if (!SOUP_STATUS_IS_SUCCESSFUL(status)) {
        g_set_error(err,G_IO_ERROR,G_IO_ERROR_FAILED,"Cloud board returned HTTP %u.",status);
        return NULL;
    }
    gsize len;
    const void *raw = g_bytes_get_data(data,&len);
    Json *res = len ? parse(raw,len) : OBJ();
    if (!res) return error_msg(err,"Invalid cloud response.");
    return res;
}

static void ping_server(SoupServer *server,SoupServerMessage *msg,const char *path,GHashTable *query,gpointer unused) {
    gboolean ping = !strcmp(path,"/api/ping") && !strcmp(soup_server_message_get_method(msg),"GET");
    g_autoptr(Json) data = OBJ();
    SET(data,"moved",STR(origin));
    if (ping) {
        SET(data,"app",STR("workbench"));
        SET(data,"version",STR(WB_VERSION));
        SET(data,"pid",INT(getpid()));
        SET(data,"helper",BOOL(ws!=NULL));
    } else SET(data,"error",STR("The board is in the cloud."));
    soup_message_headers_replace(soup_server_message_get_response_headers(msg),"Cache-Control","no-store");
    if (!ping && !g_str_has_prefix(path,"/api/") && !strcmp(soup_server_message_get_method(msg),"GET")) {
        g_autofree char *html = g_markup_printf_escaped("<!doctype html><title>Workbench</title><h1>The board is in the cloud</h1><p>Open <a href=\"%s/\">%s</a>.</p>",origin,origin);
        soup_server_message_set_status(msg,200,NULL);
        soup_server_message_set_response(msg,"text/html",SOUP_MEMORY_COPY,html,strlen(html));
        return;
    }
    soup_server_message_set_status(msg,ping ? 200 : 409,NULL);
    const char *s = json(data);
    soup_server_message_set_response(msg,"application/json",SOUP_MEMORY_COPY,s,strlen(s));
}

static void on_message(SoupWebsocketConnection *conn,gint type,GBytes *bytes,gpointer unused) {
    gsize len;
    const char *data = g_bytes_get_data(bytes,&len);
    if (len==4 && !memcmp(data,"pong",4)) return enqueue("pong",NULL);
    g_autoptr(Json) msg = parse(data,len);
    if (msg) incoming(msg);
}
static void closed(SoupWebsocketConnection *conn,gpointer unused) {
    if (ws != conn) return;
    g_clear_object(&ws);
    enqueue("lost",NULL);
}
static void connected(GObject *source,GAsyncResult *r,gpointer unused) {
    ws = soup_session_websocket_connect_finish(SOUP_SESSION(source),r,NULL);
    if (!ws) return enqueue("lost",NULL);
    soup_websocket_connection_set_max_incoming_payload_size(ws,8*1024*1024);
    g_signal_connect(ws,"closed",G_CALLBACK(closed),NULL);
    g_signal_connect(ws,"message",G_CALLBACK(on_message),NULL);
    enqueue("connected",NULL);
}
void hb_connect(void) {
    g_autofree char *url = g_strconcat("ws",origin+4,"/api/helper/ws",NULL);
    g_autoptr(SoupMessage) msg = authenticated("GET",url);
    if (!msg) return enqueue("lost",NULL);
    soup_session_websocket_connect_async(http,msg,NULL,NULL,G_PRIORITY_DEFAULT,shutdown_io,connected,NULL);
}
static gboolean online(void) { return ws && soup_websocket_connection_get_state(ws)==SOUP_WEBSOCKET_STATE_OPEN; }
void hb_disconnect(void) { if (online()) soup_websocket_connection_close(ws,4000,"No pong"); }
void hb_ping(void) { if (online()) soup_websocket_connection_send_text(ws,"ping"); }
static Json *hello(void) {
    Json *m = OBJ();
    SET(m,"t",STR("hello"));
    SET(m,"name",STR(helper_name));
    SET(m,"version",STR(WB_VERSION));
    SET(m,"caps",json_tokener_parse("[\"continue\",\"landing\",\"ask\",\"ghruns\",\"places\",\"tell\"]"));
    SET(m,"folders",REF(GET(places,"folders")));
    SET(m,"found",REF(GET(places,"found")));
    SET(m,"remotes",REF(GET(places,"remotes")));
    return m;
}
void hb_hello(void) {
    g_autoptr(Json) data = hello();
    if (online()) soup_websocket_connection_send_text(ws,json(data));
}

typedef enum { BOOT, REFRESH, FOLLOW, CONTROL, POLL, POST, JOB } Kind;
typedef struct { Kind op; int group; Json *data,*output; } Work;
static void submit(Kind op,int group,Json *data);
static gboolean on_send(gpointer data) {
    g_autoptr(Json) msg = data;
    if (quitting) return G_SOURCE_REMOVE;
    const char *s = json(msg);
    if (online() && strlen(s)<512*1024) soup_websocket_connection_send_text(ws,s);
    else {
        Json *body=OBJ(), *list=ARR();
        PUSH(list,REF(msg));
        SET(body,"msgs",list);
        submit(POST,0,body);
    }
    return G_SOURCE_REMOVE;
}
void helper_send(Json *msg) { g_idle_add(on_send,msg); }
void hb_tick(void) {
    Json *msg=OBJ();
    SET(msg,"t",STR("tick"));
    on_send(msg);
}
static gboolean completed(gpointer data) {
    Work *work = data;
    Json *out = work->output;
    outstanding--;
    switch (work->op) {
    case BOOT: case REFRESH:
        refreshing = FALSE;
        if (out && !json_object_equal(places,out)) {
            json_object_put(places);
            places = REF(out);
            if (work->op==REFRESH) enqueue("places_changed",NULL);
        }
        if (work->op==BOOT) enqueue("ready",NULL);
        break;
    case FOLLOW: following=FALSE; break;
    case POST: case POLL: {
        Json *msgs = GET(out,"msgs");
        EACH(msgs,i) incoming(AT(msgs,i));
        if (work->op==POLL) enqueue(length(msgs) || json_object_is_type(msgs,json_type_array) ? "polled":"poll_failed",NULL);
        break;
    }
    case JOB: helper_send(REF(out)); break;
    case CONTROL: break;
    }
    json_object_put(work->data);
    json_object_put(out);
    g_free(work);
    return G_SOURCE_REMOVE;
}
static Json *answer(Work *w) {
    Json *msg=w->data,*payload=GET(msg,"payload"),*result=NULL,*reply=OBJ();
    const char *kind=str(msg,"kind");
    g_autoptr(GError) err=NULL;
    if (!identity(FALSE)) error_msg(&err,"Board connection changed.");
    else switch (w->group) {
        case 1: result=usage_job(kind,payload,&err); break;
        case 2: result=folder_job(kind,payload,&err); break;
        case 3: result=repository_job(kind,payload,&err); break;
        case 4: result=agent_job(kind,payload,&err); break;
        default: error_msg(&err,"Unknown helper job. Update Workbench."); break;
    }
    SET(reply,"t",STR("done"));
    SET(reply,"id",REF(GET(msg,"id")));
    if (err) {
        SET(reply,"error",STR(err->message));
        json_object_put(result);
    } else SET(reply,"ok",result);
    return reply;
}
static void worker(gpointer data,gpointer unused) {
    Work *w=data;
    switch (w->op) {
    case BOOT: agents_init(); G_GNUC_FALLTHROUGH;
    case REFRESH: {
        g_autoptr(Json) list=cloud_call("GET","/api/projects",NULL,NULL);
        if (json_object_is_type(list,json_type_array)) w->output=discover(list);
        break;
    }
    case FOLLOW: agents_follow(); break;
    case CONTROL: agents_message(w->data); break;
    case POLL: case POST:
        w->output = cloud_call("POST", w->op==POLL ? "/api/helper/poll" : "/api/helper/call",w->data,NULL);
        break;
    case JOB: w->output=answer(w); break;
    }
    g_idle_add(completed,w);
}
static void submit(Kind op,int group,Json *data) {
    Work *w = g_new0(Work,1);
    w->op=op; w->group=group; w->data=data;
    outstanding++;
    g_thread_pool_push(op==CONTROL || op==FOLLOW ? control : pool,w,NULL);
}
void hb_poll(void) {
    Json *data=OBJ();
    // The pool owns this copy. json-c reference counts are not atomic.
    g_autoptr(Json) h=hello();
    SET(data,"hello",json_tokener_parse(json(h)));
    SET(data,"wait",INT(25));
    submit(POLL,0,data);
}
void hb_follow(void) {
    if (!following) { following=TRUE; submit(FOLLOW,0,NULL); }
}
void hb_refresh(void) {
    if (!refreshing) { refreshing=TRUE; submit(REFRESH,0,NULL); }
}
void hb_job(int group) {
    if (!json_object_is_type(GET(current->msg,"id"),json_type_int)) return;
    if (outstanding>=128) {
        Json *reply=OBJ();
        SET(reply,"t",STR("done"));
        SET(reply,"id",REF(GET(current->msg,"id")));
        SET(reply,"error",STR("The computer helper is busy."));
        helper_send(reply);
        return;
    }
    submit(JOB,group,g_steal_pointer(&current->msg));
}
void hb_control(void) {
    if (!strcmp(current->event,"welcome") && *str(current->msg,"name"))
        g_atomic_pointer_set(&helper_name, g_intern_string(str(current->msg,"name")));
    submit(CONTROL,0,g_steal_pointer(&current->msg));
}
int64_t hb_delay(void) { return NUM(GET(current->msg,"ms")); }
int64_t hb_now(void) { return g_get_monotonic_time()/1000; }
static uint64_t copy(char *p,size_t n,const char *s) {
    if (strlen(s)>n) return 0;
    memcpy(p,s,strlen(s));
    return strlen(s);
}
uint64_t hb_kind(char *p,size_t n) { return copy(p,n,str(current->msg,"kind")); }
uint64_t hb_next(char *p,size_t n) {
    if (current) { json_object_put(current->msg); g_free(current->event); g_free(current); current=NULL; }
    while (!quitting && !queue.length) g_main_context_iteration(NULL,TRUE);
    if (quitting) return 0;
    current=g_queue_pop_head(&queue);
    return copy(p,n,current->event);
}
static gboolean clock_tick(gpointer unused) { enqueue("clock",NULL); return G_SOURCE_CONTINUE; }
static gboolean stop(gpointer unused) { quitting=TRUE; return G_SOURCE_REMOVE; }
int hb_open(void) {
    helper_db=g_getenv("WB_DB");
    helper_name=g_get_host_name();
    const char *port=g_getenv("WB_PORT");
    guint64 n;
    if (!helper_db || !g_path_is_absolute(helper_db) ||
        !g_ascii_string_to_unsigned(port ? port : "4321",10,1,65535,&n,NULL)) return -1;
    cfg_path=g_strconcat(helper_db,".sync.json",NULL);
    if (!identity(TRUE)) return -1;
    signal(SIGPIPE,SIG_IGN);
    g_unix_signal_add(SIGTERM,stop,NULL);
    g_unix_signal_add(SIGINT,stop,NULL);
    if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) return -1;
    shutdown_io=g_cancellable_new();
    listener=soup_server_new(NULL,NULL);
    soup_server_add_handler(listener,NULL,ping_server,NULL,NULL);
    if (!soup_server_listen_local(listener,n,SOUP_SERVER_LISTEN_IPV4_ONLY,NULL)) return -1;
    http=soup_session_new_with_options("timeout",30,"user-agent","workbench-helper/" WB_VERSION,NULL);
    places=json_tokener_parse("{\"folders\":[],\"found\":[],\"remotes\":{}}");
    pool=g_thread_pool_new(worker,NULL,8,FALSE,NULL);
    control=g_thread_pool_new(worker,NULL,1,FALSE,NULL);
    g_timeout_add(1000,clock_tick,NULL);
    submit(BOOT,0,NULL);
    return g_strcmp0(g_getenv("WB_HELPER_WS"),"0") ? 1:0;
}
int hb_close(void) {
    quitting=TRUE;
    g_cancellable_cancel(shutdown_io);
    if (online()) soup_websocket_connection_close(ws,1000,"Desktop closed");
    soup_server_disconnect(listener);
    agents_stop();
    return result;
}
