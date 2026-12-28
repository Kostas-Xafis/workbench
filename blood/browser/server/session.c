// One GLib event loop. Only the test executable accepts synthetic network
// events on stdin. The packaged binary derives identity from libsoup.
#include "board.h"
#include "http.h"
#include "access.h"
#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <glib/gstdio.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

extern int mcp_event(const char *,gint64);
extern void mcp_close(void);
Board board;
const char *helper_db, *helper_name;
static GQueue events = G_QUEUE_INIT;
static char *sync_file;
static gboolean stopping, tick;
static Json *headers;
static GUri *uri;
static GHashTable *query;
static int response_status;

void http_send(Json *obj) {
    if (!stopping) g_queue_push_tail(&events,json_object_get(obj));
}
Json *envelope(const char *type,gint64 id) {
    Json *e=json_object_new_object();
    json_object_object_add(e,"t",json_object_new_string(type));
    json_object_object_add(e,"id",json_object_new_int64(id));
    return e;
}
void send_event(Json *obj) {
#ifdef TEST_BOARD_EVENTS
    puts(json_object_to_json_string_ext(obj,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE));
    fflush(stdout);
#else
    http_reply(obj);
#endif
    json_object_put(obj);
}

const char *field(Json *obj,const char *name) {
    Json *value=json_object_object_get(obj,name);
    const char *text=json_object_get_string(value);
    if (!text || (json_object_is_type(value,json_type_string) &&
        (size_t)json_object_get_string_len(value)!=strlen(text))) return "";
    return text;
}
const char *header(const char *name) {
    Json *list=json_object_object_get(board.event,"headers");
    if (json_object_is_type(list,json_type_array))
        for (size_t i=0;i<json_object_array_length(list);i++) {
            Json *p=json_object_array_get_idx(list,i);
            const char *key=json_object_get_string(json_object_array_get_idx(p,0));
            if (!g_ascii_strcasecmp(key,name)) return json_object_get_string(json_object_array_get_idx(p,1));
        }
    return "";
}
const char *param(const char *name) {
    if (board.capturing) return field(board.body,name);
    const char *val=query ? g_hash_table_lookup(query,name) : NULL;
    return val ? val : "";
}
void set_header(const char *name,const char *value) {
    if (!headers || !value || strpbrk(value,"\r\n")) return;
    Json *p=json_object_new_array();
    json_object_array_add(p,json_object_new_string(name));
    json_object_array_add(p,json_object_new_string(value));
    json_object_array_add(headers,p);
}

static gboolean cached(const void *data,gsize len) {
    g_autoptr(GChecksum) sum=g_checksum_new(G_CHECKSUM_SHA1);
    guint8 digest[20];
    gsize size=sizeof digest;
    g_checksum_update(sum,data,len);
    g_checksum_get_digest(sum,digest,&size);
    g_autofree char *hash=g_base64_encode(digest,12);
    g_strdelimit(hash,"+",'-');
    g_strdelimit(hash,"/",'_');
    g_autofree char *tag=g_strdup_printf("\"%s\"",hash);
    set_header("etag",tag);
    g_auto(GStrv) offered=g_strsplit(header("if-none-match"),",",-1);
    for (char **s=offered;*s;s++) {
        char *val=g_strstrip(*s);
        if (!strcmp(val,"*") || !strcmp(g_str_has_prefix(val,"W/")?val+2:val,tag)) return TRUE;
    }
    return FALSE;
}
void respond_bytes(int status,const char *type,const void *data,gsize len) {
    if (!headers) return;
    if (status==200 && !strcmp(board.method,"GET") && type &&
        (g_str_has_prefix(type,"application/json") || g_str_has_prefix(type,"text/html")) &&
        cached(data,len)) status=304;
    if (status==304 || status==204) len=0;
    else if (type) set_header("content-type",type);
    if (!strcmp(field(board.event,"method"),"HEAD")) len=0;
    response_status=status;
    Json *res=envelope("response",board.id);
    json_object_object_add(res,"headers",g_steal_pointer(&headers));
    json_object_object_add(res,"status",json_object_new_int(status));
    g_autofree char *encoded=len?g_base64_encode(data,len):NULL;
    json_object_object_add(res,"body",json_object_new_string(encoded?encoded:""));
    send_event(res);
}
void respond(int status,Json *value) {
    if (board.capturing) { board.code=status; board.result=value; return; }
    if (value) access_filter(value,status);
    const char *text=value?json_object_to_json_string_ext(value,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE):"";
    set_header("cache-control","no-store");
    respond_bytes(status,"application/json; charset=utf-8",text,strlen(text));
    json_object_put(value);
}
void respond_error(int status,const char *message) {
    Json *error=json_object_new_object();
    json_object_object_add(error,"error",json_object_new_string(message));
    respond(status,error);
}

static int local(void) {
    return (!strcmp(board.ip,"127.0.0.1") || !strcmp(board.ip,"::1") || !strcmp(board.ip,"::ffff:127.0.0.1")) &&
        g_regex_match_simple("^(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?$",header("host"),0,0);
}
int local_read(void) {
    const char *site=header("sec-fetch-site");
    return local() && (!*site || !strcmp(site,"same-origin") || !strcmp(site,"none"));
}
int board_only(void) {
    const char *site=header("sec-fetch-site"),*origin=header("origin");
    g_autofree char *expected=g_strconcat("http://",header("host"),NULL);
    return local() && (!*site || !strcmp(site,"same-origin")) && (!*origin || !strcmp(origin,expected)) &&
        (!strcmp(board.path,"/mcp") || g_str_has_prefix(header("content-type"),"application/json"));
}

int local_current(void) {
    struct stat st;
    return sync_file && g_lstat(sync_file,&st)<0 && errno==ENOENT;
}
static gboolean clock_tick(gpointer unused) { tick=TRUE; return G_SOURCE_CONTINUE; }
static gboolean stop(gpointer unused) { stopping=TRUE; return G_SOURCE_REMOVE; }
static gboolean eof(int fd,GIOCondition cond,gpointer unused) {
    char buf[128];
    ssize_t n=read(fd,buf,sizeof buf);
    if (n>0 || (n<0 && (errno==EINTR || errno==EAGAIN))) return G_SOURCE_CONTINUE;
    return stop(NULL);
}

int local_open(int mode) {
    board.demo=mode==1;
    board.lan=mode==3;
    const char *db=g_getenv("WB_DB"),*number=g_getenv("WB_PORT");
    guint64 requested;
    if (!db || !g_path_is_absolute(db) ||
        !g_ascii_string_to_unsigned(number?number:"4321",10,0,65535,&requested,NULL)) return 0;
    helper_db=db; helper_name=g_get_host_name();
    sync_file=g_strconcat(db,".sync.json",NULL);
    if (!local_current()) { g_printerr("Board pairing exists or is inaccessible.\n"); return 0; }
    if (board.demo) {
        g_autofree char *expected=g_build_filename(g_get_home_dir(),"demo.db",NULL);
        if (requested || strcmp(db,expected)) return 0;
        int fd=open(db,O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
        if (fd<0) return 0;
        close(fd);
    }
    signal(SIGPIPE,SIG_IGN);
    g_setenv("WB_APP","1",TRUE);
#ifdef TEST_BOARD_EVENTS
    board.port=4141;
#else
    g_unix_signal_add(SIGTERM,stop,NULL);
    g_unix_signal_add(SIGINT,stop,NULL);
    g_unix_fd_add(STDIN_FILENO,G_IO_IN|G_IO_HUP|G_IO_ERR,eof,NULL);
    g_timeout_add(500,clock_tick,NULL);
    board.port=http_open(requested,board.lan);
#endif
    return board.port>0 && local_current();
}

void local_ready(void) {
#ifdef TEST_BOARD_EVENTS
    puts("{\"t\":\"ready\"}");
#else
    if (board.demo) printf("%d\n",board.port);
#endif
    fflush(stdout);
}
int64_t local_now(void) { return g_get_monotonic_time()/G_TIME_SPAN_SECOND; }
static void reset(void) {
    g_clear_pointer(&query,g_hash_table_unref);
    g_clear_pointer(&uri,g_uri_unref);
    g_clear_pointer(&headers,json_object_put);
    g_clear_pointer(&board.event,json_object_put);
    g_clear_pointer(&board.body,json_object_put);
    board.method=board.path=board.ip=board.author=board.device="";
    board.person="kostas";
    board.guest=response_status=0;
    board.id=0;
}
int local_next(void) {
    reset();
#ifdef TEST_BOARD_EVENTS
    char *line=NULL;
    size_t n=0;
    ssize_t got=getline(&line,&n,stdin);
    board.event=got>0?json_tokener_parse(line):NULL;
    free(line);
    if (!board.event) return 0;
#else
    while (!stopping && !tick && g_queue_is_empty(&events)) g_main_context_iteration(NULL,TRUE);
    if (stopping) return 0;
    if (tick) { tick=FALSE; return 4; }
    board.event=g_queue_pop_head(&events);
#endif
    board.id=json_object_get_int64(json_object_object_get(board.event,"id"));
    const char *type=field(board.event,"t");
    if (mcp_event(type,board.id)) return 2;
    if (strcmp(type,"request")) return !strcmp(type,"maintenance")?5:2;
    headers=json_object_new_array();
    board.method=field(board.event,"method");
    if (!strcmp(board.method,"HEAD")) board.method="GET";
    board.ip=field(board.event,"ip");
    uri=g_uri_parse(field(board.event,"url"),G_URI_FLAGS_ENCODED,NULL);
    if (uri) {
        board.path=g_uri_get_path(uri);
        if (g_uri_get_query(uri)) query=g_uri_parse_params(g_uri_get_query(uri),-1,"&",G_URI_PARAMS_WWW_FORM,NULL);
    }
    return 1;
}

int64_t local_updates(void) { return sqlite3_total_changes64(board.db); }
int local_decode(void) {
    if (!uri || !*board.path) { respond_error(400,"Invalid request URL"); return 0; }
    if (!strcmp(board.method,"GET")) return 1;
    if (strcmp(board.path,"/mcp") && !g_str_has_prefix(header("content-type"),"application/json")) {
        respond_error(415,"Expected a JSON request"); return 0;
    }
    const char *body=field(board.event,"body");
    if (!*body) { board.body=json_object_new_object(); return 1; }
    gsize size;
    g_autofree guchar *data=g_base64_decode(body,&size);
    struct json_tokener *tok=json_tokener_new_ex(64);
    // json-c's strict mode rejects valid multi-byte strings on some Linux
    // releases. Use SQLite's strict JSON grammar and GLib's UTF-8 check.
    sqlite3_stmt *valid=NULL;
    if (g_utf8_validate((char *)data,size,NULL) &&
        sqlite3_prepare_v2(board.db,"SELECT json_valid(?)",-1,&valid,NULL)==SQLITE_OK &&
        sqlite3_bind_text(valid,1,(char *)data,size,SQLITE_STATIC)==SQLITE_OK &&
        sqlite3_step(valid)==SQLITE_ROW && sqlite3_column_int(valid,0))
        board.body=json_tokener_parse_ex(tok,(char *)data,size);
    sqlite3_finalize(valid);
    json_tokener_free(tok);
    if (!strcmp(board.path,"/mcp")) return 1; // JSON-RPC validates batches, notifications and objects.
    if (!json_object_is_type(board.body,json_type_object) && !(g_str_has_suffix(board.path,"/state") && json_object_is_type(board.body,json_type_array))) {
        respond_error(400,"Expected a JSON object"); return 0;
    }
    return 1;
}
int local_changed(void) {
    return response_status>=200 && response_status<300 && strcmp(board.method,"GET") && local_current();
}
void local_error(int status) {
    respond_error(status,status==409?"The board has moved":status==404?"Not found":"Unavailable in the standalone desktop");
}
void local_close(void) {
    stopping=TRUE;
    reset();
    mcp_close();
    access_cleanup();
    http_close();
    g_queue_clear_full(&events,(GDestroyNotify)json_object_put);
    g_free(sync_file);
}

// A release check may finish after another client has reached the listener.
// Complete just the saved exchange without borrowing the current request.
void local_release_reply(gint64 id, Json *value) {
    Json *res=envelope("response",id);
    const char *text=json_object_to_json_string_ext(value,JSON_C_TO_STRING_PLAIN);
    g_autofree char *data=g_base64_encode((const guchar *)text,strlen(text));
    json_object_object_add(res,"status",json_object_new_int(200));
    json_object_object_add(res,"headers",json_tokener_parse("[[\"content-type\",\"application/json\"],[\"cache-control\",\"no-store\"]]"));
    json_object_object_add(res,"body",json_object_new_string(data));
    json_object_put(value);
    send_event(res);
}
