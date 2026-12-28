// A share has a distinct loopback listener. It only serves one pinned
// report and a read-only projection of that report's project. It never
// forwards requests to the main listener.
#include <libsoup/soup.h>
#include <sys/prctl.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <errno.h>
extern Json *access_qr(const char *url);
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
static gboolean share_online(void);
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
    if (!share_online()) return share_reply(msg,503,"text/plain","Board offline");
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

// Keep the loopback port bound for the whole lifetime of a link. A private
// request file grants a single pinned version until a wall-clock deadline.
// A separate read-only process owns the listener and tunnel. It serves no
// content while the local board is down, even between two desktop sessions.
static char *share_dir;
static int online_fd=-1;
static char *request_path,*instance,*status_path;
static gboolean probe_busy,reached;
static gint64 next_probe;
static gboolean share_directory(gboolean create) {
    if (!share_dir) share_dir=g_strconcat(g_getenv("WB_DB"),".shares",NULL);
    if (create && g_mkdir(share_dir,0700) && errno!=EEXIST) return FALSE;
    struct stat mode;
    return !g_lstat(share_dir,&mode) && S_ISDIR(mode.st_mode) && mode.st_uid==getuid() && !(mode.st_mode&0077);
}
static char *share_file(const char *id) {
    return g_strconcat(share_dir,"/",id,".json",NULL);
}
static int open_online(void) {
    g_autofree char *lock=g_build_filename(share_dir,"online",NULL);
    return open(lock,O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW,0600);
}
void sharing_open(void) {
    if (online_fd>=0 || board.demo || !share_directory(FALSE)) return;
    online_fd=open_online();
    if (online_fd>=0 && flock(online_fd,LOCK_SH|LOCK_NB)) {
        close(online_fd);
        online_fd=-1;
    }
}
void sharing_close(void) {
    if (online_fd>=0) close(online_fd);
    online_fd=-1;
    g_clear_pointer(&share_dir,g_free);
}
static gboolean same_database(Json *data) {
    struct stat st;
    return !stat(g_getenv("WB_DB"),&st) && (gint64)st.st_ino==NUM(GET(data,"inode")) &&
        (gint64)st.st_dev==NUM(GET(data,"device"));
}
static Json *active_request(void) {
    Json *data=json_object_from_file(request_path);
    if (data && EQ(str(data,"instance"),instance) && same_database(data) &&
        NUM(GET(data,"expiresAt"))>millis()) return data;
    json_object_put(data);
    return NULL;
}
static gboolean share_online(void) {
    g_autoptr(Json) active=active_request();
    if (!active || online_fd<0) return FALSE;
    if (flock(online_fd,LOCK_EX|LOCK_NB)<0) return errno==EWOULDBLOCK;
    flock(online_fd,LOCK_UN);
    return FALSE;
}
static gboolean write_private(const char *file,Json *data) {
    return g_file_set_contents_full(file,json(data),-1,G_FILE_SET_CONTENTS_CONSISTENT,0600,NULL);
}
static void probed(GObject *source,GAsyncResult *response,gpointer arg) {
    g_autoptr(SoupMessage) msg=arg;
    g_autoptr(GInputStream) body=soup_session_send_finish(SOUP_SESSION(source),response,NULL);
    reached=body && soup_message_get_status(msg)==200;
    probe_busy=FALSE;
}
static void probe(const char *url) {
    if (reached || probe_busy || next_probe>millis() || !g_strcmp0(g_getenv("WB_SHARE_PROBE"),"0")) return;
    next_probe=millis()+5000;
    g_autofree char *health=g_strconcat(url,"/health",NULL);
    g_autoptr(SoupSession) session=soup_session_new_with_options("timeout",4,NULL);
    SoupMessage *msg=soup_message_new("GET",health);
    if (!msg) return;
    soup_message_add_flags(msg,SOUP_MESSAGE_NO_REDIRECT);
    probe_busy=TRUE;
    soup_session_send_async(session,msg,G_PRIORITY_DEFAULT,NULL,probed,msg);
}
static void write_status(Share *s,const char *status,const char *error) {
    SET(s->info,"status",STR(status)); SET(s->info,"error",STR(error));
    SET(s->info,"reachable",BOOL(reached));
    write_private(status_path,s->info);
}
static gboolean monitor(gpointer data) {
    Share *s=data;
    g_autoptr(Json) grant=active_request();
    if (!grant) { s->ended=TRUE; return G_SOURCE_REMOVE; }
    s->expires=MIN(NUM(GET(grant,"expiresAt")),NUM(GET(grant,"maxAt")));
    GPollableInputStream *stream=G_POLLABLE_INPUT_STREAM(g_subprocess_get_stderr_pipe(s->child));
    char chunk[4096];
    for (int i=0;i<16;i++) {
        gssize n=g_pollable_input_stream_read_nonblocking(stream,chunk,sizeof chunk,NULL,NULL);
        if (!n || (!GET(s->info,"url") && millis()-NUM(GET(grant,"startedAt"))>45000)) {
            s->ended=TRUE;
            write_status(s,"failed","The tunnel stopped or timed out.");
            return G_SOURCE_REMOVE;
        }
        if (n<0) break;
        g_string_append_len(s->log,chunk,n);
        if (s->log->len>65536) g_string_erase(s->log,0,s->log->len-32768);
    }
    if (!GET(s->info,"url")) {
        g_autoptr(GRegex) pattern=g_regex_new("https://[a-z0-9-]+\\.trycloudflare\\.com\\b",0,0,NULL);
        g_autoptr(GMatchInfo) info=NULL;
        if (g_regex_match(pattern,s->log->str,0,&info)) {
            g_autofree char *link=g_match_info_fetch(info,0);
            SET(s->info,"url",STR(link)); SET(s->info,"qr",access_qr(link));
            write_status(s,"ready","");
        }
    }
    if (GET(s->info,"url")) {
        if (reached && !NUM(GET(s->info,"reachable"))) write_status(s,"ready","");
        probe(str(s->info,"url"));
    }
    return G_SOURCE_CONTINUE;
}
// Only a server-created, unexpired request with the same database identity
// may launch a share. A held lock prevents duplicate tunnel launches.
int sharing_serve(void) {
    const char *db=g_getenv("WB_DB"),*id=g_getenv("WB_SHARE_ID"),*token=g_getenv("WB_SHARE_INSTANCE");
    if (!db || !g_getenv("WB_SHARE_BINARY") || !id || !token || !g_uuid_string_is_valid(token) ||
        !g_regex_match_simple("^[1-9][0-9]{0,18}\\z",id,0,0) || !share_directory(FALSE)) return 1;
    instance=g_strdup(token);
    request_path=share_file(id);
    status_path=g_build_filename(share_dir,token,NULL);
    g_autoptr(Json) grant=active_request();
    if (!grant || strcmp(field(grant,"report"),id)) return 1;
    online_fd=open_online();
    g_autofree char *lock=g_strconcat(status_path,".lock",NULL);
    int fd=open(lock,O_CREAT|O_RDWR|O_CLOEXEC|O_NOFOLLOW,0600);
    if (fd<0 || flock(fd,LOCK_EX|LOCK_NB)) return 1;
    Share share={.info=OBJ(),.project=copy_text(grant,"project"),.report=g_strdup(id),
        .version=g_strdup(field(grant,"version")),.expires=NUM(GET(grant,"expiresAt"))};
    Share *s=&share;
    s->listener=soup_server_new(NULL,NULL);
    soup_server_add_handler(s->listener,NULL,shared_page,s,NULL);
    if (sqlite3_open_v2(db,&board.db,SQLITE_OPEN_READONLY,NULL)!=SQLITE_OK ||
        !soup_server_listen_local(s->listener,0,SOUP_SERVER_LISTEN_IPV4_ONLY,NULL)) {
        write_status(s,"failed","Cannot open the shared report.");
        return 1;
    }
    GSList *uris=soup_server_get_uris(s->listener);
    g_autofree char *address=g_uri_to_string(uris->data);
    g_slist_free_full(uris,(GDestroyNotify)g_uri_unref);
    g_autoptr(GSubprocessLauncher) launcher=g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDERR_PIPE|G_SUBPROCESS_FLAGS_STDOUT_SILENCE);
    g_subprocess_launcher_set_child_setup(launcher,child_setup,NULL,NULL);
    s->child=g_subprocess_launcher_spawn(launcher,NULL,g_getenv("WB_SHARE_BINARY"),"tunnel","--no-autoupdate","--url",address,NULL);
    if (!s->child) { write_status(s,"failed","Cannot start cloudflared."); return 1; }
    s->log=g_string_new(NULL);
    g_timeout_add(500,monitor,s);
    while (!s->ended) g_main_context_iteration(NULL,TRUE);
    g_subprocess_force_exit(s->child);
    g_subprocess_wait(s->child,NULL,NULL);
    g_object_unref(s->child);
    soup_server_disconnect(s->listener);
    g_object_unref(s->listener);
    sqlite3_close(board.db);
    if (!EQ(str(s->info,"status"),"failed")) g_unlink(status_path);
    g_unlink(lock);
    close(fd);
    return 0;
}

static Json *share_diagnostics(void) {
    const char *custom=g_getenv("WB_CLOUDFLARED");
    g_autofree char *exe=g_find_program_in_path(custom && *custom?custom:"cloudflared");
    if (!exe && !custom) {
        const char *locations[]={".local/bin","bin",NULL};
        for (int i=0;locations[i] && !exe;i++) {
            g_autofree char *candidate=g_build_filename(g_get_home_dir(),locations[i],"cloudflared",NULL);
            if (g_file_test(candidate,G_FILE_TEST_IS_EXECUTABLE)) exe=g_steal_pointer(&candidate);
        }
    }
    Json *out=OBJ(),*problems=ARR();
    SET(out,"cloudflared",exe?STR(exe):NULL); SET(out,"version",STR(""));
    if (!exe) PUSH(problems,STR("Install cloudflared to create report links."));
    else if (!board.demo) {
        char *argv[]={"/usr/bin/timeout","-k1","4",exe,"--version",NULL};
        int status=-1;
        g_autofree char *stdout_text=NULL,*stderr_text=NULL;
        if (!g_spawn_sync(NULL,argv,NULL,0,NULL,NULL,&stdout_text,&stderr_text,&status,NULL) || status)
            PUSH(problems,STR("cloudflared could not report its version."));
        else {
            g_autofree char *line=g_utf8_make_valid(*stdout_text?stdout_text:stderr_text,-1);
            const char *match=strstr(line,"version ");
            g_auto(GStrv) words=g_strsplit_set(match?match+8:line," \n\r",-1);
            if (words[0]) SET(out,"version",STR(words[0]));
        }
    }
    const char *configs[]={"config.yml","config.yaml",NULL};
    for (int i=0;configs[i];i++) {
        g_autofree char *path=g_build_filename(g_get_home_dir(),".cloudflared",configs[i],NULL);
        if (g_file_test(path,G_FILE_TEST_EXISTS))
            PUSH(problems,STR("A local cloudflared configuration prevents quick tunnels."));
    }
    SET(out,"ok",BOOL(length(problems)==0)); SET(out,"problems",problems);
    SET(out,"install",exe?ARR():json_tokener_parse(share_install));
    return out;
}
void sharing_check(void) { respond(200,share_diagnostics()); }

static void stop_saved(const char *file,Json *data) {
    const char *token=str(data,"instance");
    if (g_unlink(file) || !g_uuid_string_is_valid(token)) return;
    g_autofree char *state=g_build_filename(share_dir,token,NULL);
    g_unlink(state);
}
static Json *share_info(Json *data) {
    const char *token=str(data,"instance");
    if (!g_uuid_string_is_valid(token)) return NULL;
    g_autofree char *state=g_build_filename(share_dir,token,NULL);
    g_autoptr(Json) current=json_object_from_file(state);
    Json *info=json_tokener_parse(json(data));
    json_object_object_del(info,"inode"); json_object_object_del(info,"device");
    json_object_object_del(info,"instance");
    if (current) {
        json_object_object_foreach(current,k,v) { SET(info,k,REF(v)); }
    }
    if (millis()-NUM(GET(info,"startedAt"))>45000) {
        g_autofree char *lock=g_strconcat(state,".lock",NULL);
        int fd=open(lock,O_RDONLY|O_CLOEXEC|O_NOFOLLOW);
        if (fd<0 || !flock(fd,LOCK_SH|LOCK_NB)) {
            SET(info,"status",STR("failed"));
            SET(info,"error",STR("The tunnel stopped."));
        }
        if (fd>=0) close(fd);
    }
    return info;
}
static Json *saved_shares(gboolean stop) {
    Json *list=ARR();
    if (board.demo || !share_directory(FALSE)) return list;
    g_autoptr(GDir) dir=g_dir_open(share_dir,0,NULL);
    if (!dir) return list;
    const char *name;
    while ((name=g_dir_read_name(dir))) {
        if (!g_regex_match_simple("^[1-9][0-9]{0,18}\\.json\\z",name,0,0)) continue;
        g_autofree char *file=g_build_filename(share_dir,name,NULL);
        g_autoptr(Json) data=json_object_from_file(file);
        if (!data) continue;
        if (stop || !same_database(data) || NUM(GET(data,"expiresAt"))<=millis()) {
            stop_saved(file,data); continue;
        }
        Json *info=share_info(data);
        if (info) PUSH(list,info);
    }
    return list;
}
void sharing_list(void) { respond(200,saved_shares(FALSE)); }
static void own_session(gpointer unused) { if (setsid()<0) _exit(1); }
void sharing_start(void) {
    const char *id=share_id();
    if (!*id || board.demo) BAD("Select a local report to share.");
    if (!share_directory(TRUE)) BAD("Cannot open private report directory.");
    sharing_open();
    if (online_fd<0) BAD("Cannot register this board.");
    g_autofree char *file=share_file(id);
    g_autoptr(Json) prior=json_object_from_file(file);
    if (prior) {
        g_autoptr(Json) info=share_info(prior);
        if (info && same_database(prior) && NUM(GET(info,"expiresAt"))>millis() && !EQ(str(info,"status"),"failed"))
            BAD("Already shared");
        stop_saved(file,prior);
    }
    g_autoptr(Json) prefs=settings();
    gint64 max=NUM(GET(prefs,"share.max-hours"));
    gint64 hours=HAS("hours")?NUM(GET(board.body,"hours")):MIN(max,NUM(GET(prefs,"share.default-hours")));
    if (hours>max || !(hours==1 || hours==2 || hours==4 || hours==8 || hours==12 || hours==24)) BAD("Invalid link duration");
    g_autoptr(Json) report=one_sql("SELECT r.project,r.title,max(v.n) AS version FROM reports r JOIN report_versions v ON r.id=v.report_id "
        "WHERE r.id=?1 AND (?2='' OR v.n=?2) GROUP BY r.id",id,VAL("version"));
    if (!report) BAD("Unknown report version");
    g_autoptr(Json) check=share_diagnostics();
    if (length(GET(check,"problems"))) BAD(text(AT(GET(check,"problems"),0)));
    struct stat db;
    if (stat(helper_db,&db)) BAD("Cannot read board identity.");
    gint64 now=millis();
    g_autofree char *token=g_uuid_string_random();
    SET(report,"instance",STR(token)); SET(report,"device",INT(db.st_dev)); SET(report,"inode",INT(db.st_ino));
    SET(report,"report",INT(g_ascii_strtoll(id,NULL,10))); SET(report,"startedAt",INT(now));
    SET(report,"expiresAt",INT(now+hours*HOUR_MS)); SET(report,"maxAt",INT(now+max*HOUR_MS));
    SET(report,"status",STR("starting")); SET(report,"reachable",BOOL(FALSE));
    SET(report,"url",NULL); SET(report,"error",STR("")); SET(report,"qr",STR(""));
    if (!write_private(file,report)) BAD("Cannot save the share.");
    g_autoptr(GSubprocessLauncher) launch=g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDERR_SILENCE|G_SUBPROCESS_FLAGS_STDOUT_SILENCE);
    g_subprocess_launcher_set_child_setup(launch,own_session,NULL,NULL);
    g_subprocess_launcher_setenv(launch,"WB_SHARE_BINARY",str(check,"cloudflared"),TRUE);
    g_subprocess_launcher_setenv(launch,"WB_SHARE_ID",id,TRUE);
    g_subprocess_launcher_setenv(launch,"WB_SHARE_INSTANCE",token,TRUE);
    g_autoptr(GSubprocess) child=g_subprocess_launcher_spawn(launch,NULL,"/proc/self/exe","--share",NULL);
    if (!child) { stop_saved(file,report); BAD("Cannot start the report listener."); }
    respond(201,share_info(report));
}
void sharing_extend(void) {
    if (board.demo || !share_directory(FALSE)) BAD("Not shared");
    g_autofree char *file=share_file(share_id());
    g_autoptr(Json) data=json_object_from_file(file);
    if (!data || !same_database(data) || NUM(GET(data,"expiresAt"))<=millis()) BAD("Not shared");
    g_autoptr(Json) info=share_info(data);
    if (!info || EQ(str(info,"status"),"failed")) BAD("Not shared");
    g_autoptr(Json) prefs=settings();
    gint64 max=NUM(GET(data,"startedAt"))+NUM(GET(prefs,"share.max-hours"))*HOUR_MS;
    gint64 expires=NUM(GET(data,"expiresAt"));
    if (expires>=max) BAD("Link is at the maximum duration");
    SET(data,"expiresAt",INT(MIN(max,expires+HOUR_MS))); SET(data,"maxAt",INT(max));
    if (!write_private(file,data)) BAD("Cannot extend share.");
    respond(200,share_info(data));
}
void sharing_stop(int all) {
    if (!all && !board.demo && share_directory(FALSE)) {
        g_autofree char *file=share_file(share_id());
        g_autoptr(Json) data=json_object_from_file(file);
        if (data) stop_saved(file,data);
    }
    respond(200,saved_shares(all));
}
