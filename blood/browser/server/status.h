// Local settings views and the informational version check. Installing an
// update remains the responsibility of the signed desktop updater.
#include <libsoup/soup.h>
#include <glib/gstdio.h>
#include <ifaddrs.h>
#include <arpa/inet.h>
#include <net/if.h>
static Json *release_state;
static gboolean checking;
static char *release_file(void) {
    g_autofree char *dir=g_path_get_dirname(helper_db);
    return g_build_filename(dir,"update-check.json",NULL);
}
static const char *release_feed(void) {
    const char *feed=g_getenv("WB_UPDATE_FEED");
    return feed && *feed?feed:"https://github.com/Kostas-Xafis/workbench/releases/latest/download/latest.json";
}
static void load_release(void) {
    if (release_state) return;
    g_autofree char *path=release_file();
    if (!board.demo) release_state=json_object_from_file(path);
    if (!json_object_is_type(release_state,json_type_object)) {
        json_object_put(release_state); release_state=OBJ();
    }
}
static void lookup(GTask *task,gpointer obj,gpointer input,GCancellable *cancel) {
    g_autoptr(SoupSession) session=soup_session_new_with_options("timeout",15u,NULL);
    g_autoptr(SoupMessage) msg=soup_message_new("GET",release_feed());
    g_autoptr(GError) err=NULL;
    g_autoptr(GInputStream) stream=msg?soup_session_send(session,msg,NULL,&err):NULL;
    Json *state=OBJ();
    SET(state,"at",INT(g_get_real_time()/1000));
    if (stream && soup_message_get_status(msg)==200) {
        g_autofree char *buf=g_malloc0(512*1024+1);
        gsize n=0;
        if (g_input_stream_read_all(stream,buf,512*1024,&n,NULL,&err) && n<512*1024) {
            g_autoptr(Json) body=json_tokener_parse(buf);
            const char *version=str(body,"version");
            if (*version=='v') version++;
            if (g_regex_match_simple("^[0-9]+\\.[0-9]+\\.[0-9]+(-[a-zA-Z0-9.-]+)?$",version,0,0)) {
                Json *latest=OBJ();
                SET(latest,"version",STR(version)); SET(latest,"notes",STR(str(body,"notes")));
                SET(latest,"date",REF(GET(body,"pub_date")));
                if (g_str_has_prefix(release_feed(),"https://github.com/")) {
                    g_auto(GStrv) prefix=g_strsplit(release_feed(),"/releases/",2);
                    g_autofree char *url=g_strconcat(prefix[0],"/releases/tag/v",version,NULL);
                    SET(latest,"page",STR(url));
                }
                SET(state,"latest",latest);
            }
        }
    }
    if (!GET(state,"latest")) SET(state,"error",STR(err?err->message:"Release information is unavailable"));
    g_task_return_pointer(task,state,(GDestroyNotify)json_object_put);
}
static void current_update(void);
static gint64 waiting_for_release;
static void received(GObject *obj,GAsyncResult *result,gpointer data) {
    checking=FALSE;
    json_object_put(release_state);
    release_state=g_task_propagate_pointer(G_TASK(result),NULL);
    g_autofree char *file=release_file();
    if (!board.demo) g_file_set_contents_full(file,json(release_state),-1,G_FILE_SET_CONTENTS_CONSISTENT,0600,NULL);
    // A user-initiated check parks only its HTTP exchange.
    if (waiting_for_release) {
        extern void local_release_reply(gint64 id, Json *value);
        extern Json *catalog_update_info(void);
        local_release_reply(waiting_for_release,catalog_update_info());
        waiting_for_release=0;
    }
}
void local_release(int manual) {
    if (!manual && board.demo) return;
    load_release();
    if (checking) return;
    if (!manual) {
        g_autoptr(Json) prefs=settings();
        if (!json_object_get_boolean(GET(prefs,"updates.check")) ||
            g_get_real_time()/1000-NUM(GET(release_state,"at"))<86400000) return;
    }
    checking=TRUE;
    if (manual) waiting_for_release=board.id;
    g_autoptr(GTask) task=g_task_new(NULL,NULL,received,NULL);
    g_task_run_in_thread(task,lookup);
}
static gboolean newer(const char *v) {
    int a[3]={0},b[3]={0};
    if (sscanf(v,"%d.%d.%d",&a[0],&a[1],&a[2])!=3 ||
        sscanf(app_version,"%d.%d.%d",&b[0],&b[1],&b[2])!=3) return FALSE;
    for (int i=0;i<3;i++) if (a[i]!=b[i]) return a[i]>b[i];
    return strchr(app_version,'-') && !strchr(v,'-');
}
Json *catalog_update_info(void) {
    load_release();
    g_autoptr(Json) prefs=settings();
    g_autofree char *exe=g_file_read_link("/proc/self/exe",NULL);
    Json *info=OBJ(), *latest=GET(release_state,"latest");
    SET(info,"version",STR(app_version)); SET(info,"how",STR("app")); SET(info,"exe",STR(exe));
    SET(info,"service",BOOL(FALSE)); SET(info,"newer",BOOL(newer(str(latest,"version"))));
    SET(info,"check",REF(GET(prefs,"updates.check"))); SET(info,"skipped",REF(GET(prefs,"updates.skip")));
    SET(info,"error",REF(GET(release_state,"error"))); SET(info,"latest",REF(latest));
    SET(info,"checkedAt",REF(GET(release_state,"at"))); SET(info,"folder",NULL); SET(info,"feed",STR(release_feed()));
    return info;
}
static void current_update(void) { respond(200,catalog_update_info()); }

static Json *board_projects(void) {
    Json *all=projects();
    g_autoptr(Json) args=OBJ();
    Json *paths=ARR();
    EACH(all,i) PUSH(paths,REF(GET(AT(all,i),"path")));
    SET(args,"paths",paths);
    g_autoptr(Json) states=folder_job("status",args,NULL);
    EACH(all,i) {
        Json *p=AT(all,i),*detail=GET(states,str(p,"path"));
        json_object_object_del(p,"here");
        SET(p,"folder",REF(GET(detail,"folder"))); SET(p,"agents",REF(GET(detail,"agents")));
        const char *slug=str(p,"slug");
        SET(p,"folders",rows_sql("SELECT project,device,path,how,at FROM project_folders WHERE project=? ORDER BY device",slug));
        SET(p,"usage",one_sql("SELECT (SELECT count(*) FROM items WHERE project=?1) items,"
            "(SELECT count(*) FROM reports WHERE project=?1) reports,(SELECT count(*) FROM links WHERE project=?1) links,"
            "(SELECT count(*) FROM secrets WHERE project=?1) secrets,(SELECT count(*) FROM trackers WHERE project=?1) trackers,"
            "(SELECT count(*) FROM sources WHERE project=?1) sources,(SELECT count(*) FROM analytics_days WHERE project=?1) 'analytics readings',"
            "(SELECT count(*) FROM rulings WHERE project=?1) rulings",slug));
    }
    return all;
}
static Json *phone_urls(void) {
    Json *out=ARR();
    struct ifaddrs *list;
    if (!board.lan || getifaddrs(&list)) return out;
    for (struct ifaddrs *p=list;p;p=p->ifa_next) {
        if (!p->ifa_addr || p->ifa_addr->sa_family!=AF_INET || p->ifa_flags&IFF_LOOPBACK) continue;
        char addr[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET,&((struct sockaddr_in*)p->ifa_addr)->sin_addr,addr,sizeof addr)) continue;
        g_autofree char *url=g_strdup_printf("http://%s:%d",addr,board.port);
        Json *o=OBJ(); SET(o,"url",STR(url)); SET(o,"qr",STR("")); PUSH(out,o);
    }
    freeifaddrs(list);
    return out;
}
static Json *binary_checks(void) {
    const char *bins[]={"git","gh","cloudflared","wb"};
    const char *uses[]={"Branches and commits","GitHub Actions and pull requests","Shared reports","Command line and MCP"};
    Json *checks=ARR();
    for (int i=0;i<4;i++) {
        g_autofree char *path=g_find_program_in_path(bins[i]);
        Json *check=OBJ(); SET(check,"key",STR(bins[i])); SET(check,"title",STR(bins[i]));
        SET(check,"use",STR(uses[i])); SET(check,"fix",ARR());
        SET(check,"status",STR(path?"ok":"warn")); SET(check,"detail",STR(path?path:"Not installed on PATH"));
        PUSH(checks,check);
    }
    return checks;
}
static void status_info(int action) {
    g_autoptr(Json) list=board_projects();
    if (action==2) return respond(200,REF(list));
    g_autoptr(Json) prefs=settings();
    Json *out=OBJ(),*mcp=OBJ(),*rules=OBJ(),*details=ARR(),*behind=ARR();
    Json *counts=json_tokener_parse("{\"current\":0,\"outdated\":0,\"manual\":0,\"none\":0}");
    EACH(list,i) {
        Json *p=AT(list,i);
        if (GET(p,"archived_at")) continue;
        Json *r=REF(GET(p,"agents"));
        if (!r) r=OBJ();
        SET(r,"name",REF(GET(p,"name"))); SET(r,"path",REF(GET(p,"path"))); SET(r,"slug",REF(GET(p,"slug")));
        SET(r,"folder",REF(GET(GET(p,"folder"),"exists")));
        PUSH(details,r);
        const char *state=str(r,"state");
        if (!EQ(state,"current")) PUSH(behind,REF(GET(p,"name")));
        SET(counts,state,INT(NUM(GET(counts,state))+1));
    }
    SET(rules,"counts",counts); SET(rules,"behind",behind); SET(rules,"projects",details);
    SET(rules,"prompt",STR(rules_prompt)); SET(rules,"version",INT(atoi(rules_version)));
    SET(out,"app",BOOL(TRUE));
    SET(out,"startup",json_tokener_parse("{\"supported\":false,\"installed\":false,\"underSystemd\":false,\"unit\":\"\",\"install\":\"\"}"));
    g_autofree char *bin=g_find_program_in_path("wb");
    g_autofree char *http=g_strdup_printf("claude mcp add -s user --transport http wb http://localhost:%d/mcp",board.port);
    SET(mcp,"contacts",rows_sql("SELECT * FROM mcp_contact ORDER BY at DESC"));
    SET(mcp,"configured",NULL); SET(mcp,"wb",bin?STR(bin):NULL); SET(mcp,"http",STR(http));
    SET(mcp,"stdio",STR("claude mcp add -s user wb -- wb mcp"));
    if (action==1) {
        Json *name=OBJ(),*stats=OBJ();
        g_autoptr(Json) amounts=one_sql("SELECT (SELECT count(*) FROM items) n, EXISTS(SELECT 1 FROM settings WHERE key='name') named");
        SET(name,"set",BOOL(NUM(GET(amounts,"named")))); SET(name,"value",REF(GET(prefs,"name")));
        SET(out,"name",name); SET(out,"items",REF(GET(amounts,"n")));
        g_autoptr(Json) payload=OBJ(); SET(payload,"projects",REF(list));
        g_autoptr(Json) dirs=folder_job("folders",payload,NULL);
        SET(stats,"active",INT(length(details))); SET(stats,"total",INT(length(list))); SET(stats,"suggestions",INT(length(dirs)));
        SET(out,"projects",stats); SET(out,"mcp",mcp); SET(out,"rules",rules); SET(out,"state",REF(GET(prefs,"setup")));
    } else {
        Json *phone=OBJ(),*summary=OBJ();
        SET(out,"integrate",rules); SET(out,"agents",mcp); SET(out,"checks",binary_checks());
        SET(phone,"lan",BOOL(board.lan)); SET(phone,"urls",phone_urls()); SET(out,"phone",phone);
        g_autoptr(Json) devices=one_sql("SELECT count(*) AS n FROM devices");
        SET(out,"devices",REF(GET(devices,"n")));
        GStatBuf st;
        g_autofree char *dir=g_path_get_dirname(helper_db),*backup=g_build_filename(dir,"backups",NULL);
        SET(summary,"db",STR(helper_db)); SET(summary,"dbBytes",INT(g_stat(helper_db,&st)?0:st.st_size));
        SET(summary,"port",INT(board.port)); SET(summary,"bun",STR("Blood desktop"));
        SET(summary,"backups",STR(g_getenv("WB_BACKUPS")?g_getenv("WB_BACKUPS"):backup));
        SET(out,"board",summary);
    }
    respond(200,out);
}
static void privacy(void) {
    Json *out=OBJ(),*key=OBJ(),*share=OBJ(),*hours=ARR();
    SET(out,"lan",BOOL(board.lan)); SET(out,"port",INT(board.port));
    SET(out,"vault",one_sql("SELECT changed_at,(SELECT count(*) FROM secrets) AS secrets FROM vault WHERE id=1"));
    SET(out,"sources",sources());
    g_autofree char *file=g_build_filename(g_get_user_config_dir(),"workbench","sources.key",NULL);
    const char *path=g_getenv("WB_SOURCES_KEY")?g_getenv("WB_SOURCES_KEY"):file;
    SET(key,"path",STR(path)); SET(key,"exists",BOOL(g_file_test(path,G_FILE_TEST_EXISTS))); SET(out,"sourcesKey",key);
    g_autoptr(Json) prefs=settings();
    gint64 max=NUM(GET(prefs,"share.max-hours"));
    const int choices[]={1,2,4,8,12,24};
    for (int i=0;i<G_N_ELEMENTS(choices);i++) if (choices[i]<=max) PUSH(hours,INT(choices[i]));
    SET(share,"hours",hours); SET(share,"default",INT(MIN(max,NUM(GET(prefs,"share.default-hours")))));
    SET(share,"max",INT(max)); SET(out,"share",share);
    respond(200,out);
}
