// A share has a distinct loopback listener. It only serves one pinned
// report and a read-only projection of that report's project. It never
// forwards requests to the main listener.
#include <libsoup/soup.h>
#include <sys/prctl.h>
#include <signal.h>
#define HOUR_MS (3600000LL)
typedef struct {
    SoupServer *listener;
    GSubprocess *child;
    Json *info;
    GString *log;
    char *project,*report,*version;
    gint64 expires;
    gboolean ended;
} Share;
static GHashTable *sharing;
static gint64 millis(void) { return g_get_real_time()/1000; }

static void share_reply(SoupServerMessage *msg,int code,const char *type,const char *data) {
    SoupMessageHeaders *h=soup_server_message_get_response_headers(msg);
    soup_message_headers_replace(h,"x-robots-tag","noindex");
    soup_message_headers_replace(h,"referrer-policy","no-referrer");
    soup_message_headers_replace(h,"cache-control","no-store");
    soup_server_message_set_status(msg,code,NULL);
    soup_server_message_set_response(msg,type,SOUP_MEMORY_COPY,data,strlen(data));
}
static Json *shared_read(Share *s,const char *method,Json *args) {
    Json *arg=length(args)?AT(args,0):NULL;
    if (EQ(method,"links")) return ARR();
    if (EQ(method,"stateSet") || EQ(method,"stateClear")) return BOOL(FALSE);
    if (EQ(method,"stateGet")) {
        g_autoptr(Json) state=one_sql("SELECT json FROM report_state WHERE project=? AND name="
            "(SELECT name FROM reports WHERE id=?)",s->project,s->report);
        return state?json_tokener_parse(str(state,"json")):NULL;
    }
    if (EQ(method,"reports")) return rows_sql(REPORTS "WHERE id=? AND project=?",s->report,s->project);
    if (EQ(method,"projects")) return rows_sql("SELECT slug,name,'' AS path,'' AS icon,"
        "(SELECT count(*) FROM items WHERE project=slug AND owner='kostas' AND status IN ('todo','doing','waiting')) AS mine "
        "FROM projects WHERE slug=?",s->project);
    if (EQ(method,"items")) {
        const char *status=str(arg,"status");
        return rows_sql("SELECT id,ref,title,body,kind,owner,status,area,priority,project,created_at,updated_at,done_at FROM items "
            "WHERE project=?1 AND (?2='' OR kind=?2) AND (?3='' OR owner=?3) AND (?4='' OR status=?4 OR "
            "(?4='open' AND status IN ('todo','doing','waiting'))) AND instr(lower(title||body),lower(?5))>0 "
            "ORDER BY priority,updated_at DESC",s->project,str(arg,"kind"),str(arg,"owner"),status,str(arg,"q"));
    }
    if (EQ(method,"item")) {
        const char *id=json_object_get_string(arg);
        if (!id) return NULL;
        if (g_str_has_prefix(id,"wb-")) id+=3;
        return one_sql("SELECT id,ref,title,body,kind,owner,status,area,priority,project,created_at,updated_at,done_at "
            "FROM items WHERE project=?1 AND (ref=?2 OR id=?2)",s->project,id);
    }
    if (EQ(method,"trackers")) {
        Json *list=rows_sql("SELECT project,name,title,read_at,project||'/'||name AS ref,reading FROM trackers WHERE project=?",s->project);
        EACH(list,i) {
            Json *r=AT(list,i);
            g_autoptr(Json) original=json_tokener_parse(str(r,"reading"));
            Json *reading=original?OBJ():NULL;
            if (reading) {
                SET(reading,"meters",REF(GET(original,"meters")));
                SET(reading,"resets_at",REF(GET(original,"resets_at")));
            }
            SET(r,"reading",reading);
        }
        return list;
    }
    return NULL;
}
static void shared_page(SoupServer *server,SoupServerMessage *msg,const char *path,GHashTable *q,gpointer user) {
    Share *s=user;
    const char *verb=soup_server_message_get_method(msg);
    if (s->ended || millis()>=s->expires) return share_reply(msg,410,"text/plain","Expired");
    g_autoptr(Json) report=one_sql(REPORTS "WHERE r.id=? AND project=?",s->report,s->project);
    if (!report) return share_reply(msg,410,"text/plain","Removed");
    if (EQ(path,"/data") && EQ(verb,"POST")) {
        SoupMessageBody *body=soup_server_message_get_request_body(msg);
        if (body->length<=0 || body->length>65536) return share_reply(msg,400,"text/plain","Invalid request");
        g_autoptr(Json) req=json_tokener_parse(body->data),out=OBJ();
        const char *method=str(req,"method");
        Json *r=shared_read(s,method,GET(req,"args"));
        gboolean ok=r || EQ(method,"stateGet");
        if (ok) SET(out,"result",r);
        else SET(out,"error",STR("Not available on this read-only share"));
        return share_reply(msg,ok?200:400,"application/json",json(out));
    }
    if (!EQ(verb,"GET") && !EQ(verb,"HEAD")) return share_reply(msg,405,"text/plain","Read only");
    if (EQ(path,"/health")) return share_reply(msg,200,"text/plain","ok");
    SoupMessageHeaders *h=soup_server_message_get_response_headers(msg);
    if (EQ(path,"/r")) {
        g_autoptr(GString) html=report_html(report,s->version);
        if (!html) return share_reply(msg,410,"text/plain","Removed");
        soup_message_headers_replace(h,"content-security-policy",report_csp);
        return share_reply(msg,200,"text/html; charset=utf-8",html->str);
    }
    if (!EQ(path,"/")) return share_reply(msg,404,"text/plain","Not found");
    g_autoptr(GString) wrapper=g_string_new(share_template);
    g_autofree char *title=g_markup_escape_text(str(report,"title"),-1);
    g_autofree char *project=g_markup_escape_text(s->project,-1);
    g_string_replace(wrapper,"@title@",title,0);
    g_string_replace(wrapper,"@project@",project,0);
    g_string_replace(wrapper,"@version@",s->version,0);
    soup_message_headers_replace(h,"content-security-policy","default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    share_reply(msg,200,"text/html; charset=utf-8",wrapper->str);
}
static void share_disconnect(Share *s) {
    if (s->listener) {
        soup_server_disconnect(s->listener);
        g_clear_object(&s->listener);
    }
    if (s->child && !s->ended) g_subprocess_force_exit(s->child);
    g_clear_object(&s->child);
}
static void share_free(gpointer user) {
    Share *s=user;
    share_disconnect(s);
    if (s->log) g_string_free(s->log,TRUE);
    json_object_put(s->info);
    g_free(s->project); g_free(s->report); g_free(s->version); g_free(s);
}
static void child_setup(gpointer unused) {
    if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) _exit(1);
}
static const char *share_id(void) {
    static char id[24];
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    gint64 n;
    if (!g_ascii_string_to_signed(parts[3],10,1,G_MAXINT,&n,NULL)) return "";
    g_snprintf(id,sizeof id,"%"G_GINT64_FORMAT,n);
    return id;
}
static void tunnel_log(Share *s) {
    if (!s->child) return;
    GPollableInputStream *stream=G_POLLABLE_INPUT_STREAM(g_subprocess_get_stderr_pipe(s->child));
    char chunk[4096];
    for (int i=0;i<16;i++) {
        gssize n=g_pollable_input_stream_read_nonblocking(stream,chunk,sizeof chunk,NULL,NULL);
        if (!n) s->ended=TRUE;
        if (n<=0) break;
        g_string_append_len(s->log,chunk,n);
        if (s->log->len>65536) g_string_erase(s->log,0,s->log->len-32768);
    }
    if (!GET(s->info,"url")) {
        g_autoptr(GRegex) pattern=g_regex_new("https://[a-z0-9-]+\\.trycloudflare\\.com\\b",0,0,NULL);
        g_autoptr(GMatchInfo) info=NULL;
        if (g_regex_match(pattern,s->log->str,0,&info)) {
            g_autofree char *link=g_match_info_fetch(info,0);
            SET(s->info,"url",STR(link)); SET(s->info,"status",STR("ready"));
        }
    }
    if (s->ended || (!GET(s->info,"url") && millis()-NUM(GET(s->info,"startedAt"))>45000)) {
        share_disconnect(s);
        SET(s->info,"status",STR("failed"));
        SET(s->info,"error",STR("The tunnel stopped or timed out."));
    }
}
void sharing_tick(void) {
    if (!sharing) return;
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter,sharing);
    while (g_hash_table_iter_next(&iter,NULL,&value)) {
        Share *s=value;
        if (s->expires<=millis()) g_hash_table_iter_remove(&iter);
        else tunnel_log(s);
    }
}
void sharing_check(void) {
    g_autofree char *exe=g_find_program_in_path("cloudflared");
    Json *out=OBJ(),*problems=ARR();
    SET(out,"ok",BOOL(exe!=NULL)); SET(out,"cloudflared",exe?STR(exe):NULL); SET(out,"version",STR(""));
    if (!exe) PUSH(problems,STR("Install cloudflared to create report links."));
    SET(out,"problems",problems); SET(out,"install",ARR());
    respond(200,out);
}
void sharing_list(void) {
    sharing_tick();
    Json *list=ARR();
    if (sharing) {
        GHashTableIter iter;
        gpointer value;
        g_hash_table_iter_init(&iter,sharing);
        while (g_hash_table_iter_next(&iter,NULL,&value)) {
            Share *s=value;
            PUSH(list,REF(s->info));
        }
    }
    respond(200,list);
}
void sharing_start(void) {
    const char *id=share_id();
    if (!*id) BAD("Invalid report");
    if (!sharing) sharing=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,share_free);
    Share *old=g_hash_table_lookup(sharing,id);
    if (old && old->child) BAD("Already shared");
    g_autoptr(Json) prefs=settings();
    gint64 max=NUM(GET(prefs,"share.max-hours"));
    gint64 hours=HAS("hours")?NUM(GET(board.body,"hours")):MIN(max,NUM(GET(prefs,"share.default-hours")));
    if (hours>max || !(hours==1 || hours==2 || hours==4 || hours==8 || hours==12 || hours==24)) BAD("Invalid link duration");
    g_autoptr(Json) report=one_sql("SELECT r.project,r.title,max(v.n) AS version FROM reports r JOIN report_versions v ON r.id=v.report_id "
        "WHERE r.id=?1 AND (?2='' OR v.n=?2) GROUP BY r.id",id,VAL("version"));
    if (!report) BAD("Unknown report version");
    g_autofree char *exe=g_find_program_in_path("cloudflared");
    if (!exe) BAD("Install cloudflared to share reports");
    Share *s=g_new0(Share,1);
    s->project=copy_text(report,"project"); s->report=g_strdup(id); s->version=g_strdup(field(report,"version"));
    s->listener=soup_server_new(NULL,NULL);
    soup_server_add_handler(s->listener,NULL,shared_page,s,NULL);
    if (!soup_server_listen_local(s->listener,0,SOUP_SERVER_LISTEN_IPV4_ONLY,NULL)) { share_free(s); BAD("Cannot open share"); }
    GSList *uris=soup_server_get_uris(s->listener);
    g_autofree char *address=g_uri_to_string(uris->data);
    g_slist_free_full(uris,(GDestroyNotify)g_uri_unref);
    g_autoptr(GSubprocessLauncher) launcher=g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDERR_PIPE|G_SUBPROCESS_FLAGS_STDOUT_SILENCE);
    g_subprocess_launcher_set_child_setup(launcher,child_setup,NULL,NULL);
    s->child=g_subprocess_launcher_spawn(launcher,NULL,exe,"tunnel","--no-autoupdate","--url",address,NULL);
    if (!s->child) { share_free(s); BAD("Cannot start cloudflared"); }
    s->log=g_string_new(NULL);
    gint64 now=millis();
    s->expires=now+hours*HOUR_MS;
    s->info=REF(report);
    SET(report,"report",INT(g_ascii_strtoll(id,NULL,10))); SET(report,"startedAt",INT(now));
    SET(report,"expiresAt",INT(s->expires)); SET(report,"maxAt",INT(now+max*HOUR_MS));
    SET(report,"status",STR("starting")); SET(report,"reachable",BOOL(FALSE));
    SET(report,"url",NULL); SET(report,"error",STR("")); SET(report,"qr",STR(""));
    g_hash_table_replace(sharing,g_strdup(id),s);
    respond(201,REF(report));
}
void sharing_extend(void) {
    Share *s=sharing?g_hash_table_lookup(sharing,share_id()):NULL;
    if (!s || !s->child || s->expires<=millis()) BAD("Not shared");
    g_autoptr(Json) prefs=settings();
    gint64 max=NUM(GET(s->info,"startedAt"))+NUM(GET(prefs,"share.max-hours"))*HOUR_MS;
    if (s->expires>=max) BAD("Link is at the maximum duration");
    s->expires=MIN(max,s->expires+HOUR_MS);
    SET(s->info,"expiresAt",INT(s->expires)); SET(s->info,"maxAt",INT(max));
    respond(200,REF(s->info));
}
void sharing_close(void) { g_clear_pointer(&sharing,g_hash_table_unref); }
void sharing_stop(int all) {
    if (all) sharing_close();
    else if (sharing) g_hash_table_remove(sharing,share_id());
    sharing_list();
}
