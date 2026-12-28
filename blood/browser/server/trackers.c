// Trackers share the desktop helper's command approval, subprocess limits
// and meter parser. Only the server main loop owns the SQLite lease and row.
#include "board.h"
#include <gio/gio.h>
#include <math.h>
#include <string.h>

extern Json *agent_job(const char *kind,Json *payload,GError **error);
extern Json *helper_reading(char *text,GError **error);
extern int local_current(void);
extern void access_notify(void);

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)
#define NEW json_object_new_object
#define STR json_object_new_string
#define NUM json_object_new_int64
#define DOUBLE json_object_new_double
#define BOOL json_object_new_boolean
#define GET json_object_object_get
#define PUT json_object_object_add
#define DROP json_object_object_del
#define REF json_object_get
#define LEN(a) (json_object_is_type((a),json_type_array)?json_object_array_length(a):0)
#define AT json_object_array_get_idx
#define EQ(a,b) (!g_strcmp0((a),(b)))
#define TRACKER_COLUMNS "*,CASE WHEN kind<>'manual' AND every>0 THEN CASE WHEN checked_at IS NULL THEN datetime('now') ELSE datetime(checked_at,'+'||every||' seconds') END END due_at," \
    "kind<>'manual' AND every>0 AND read_at<datetime('now','-'||max(every*3,every+600)||' seconds') stale," \
    "running_since>datetime('now','-5 minutes') running FROM trackers "
#define FREE " (running_since IS NULL OR running_since<datetime('now','-5 minutes')) "
#define KEEP "coalesce((SELECT cast(value AS integer) FROM settings WHERE key='keep.tracker-history'),2000)"
static const char *json(Json *v) { return json_object_to_json_string_ext(v,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE); }
static const char *author(void) { return board.author && *board.author?board.author:"kostas"; }
static char *tracker_id(void) {
    const char *id=board.path+strlen("/api/trackers/");
    return g_strndup(id,strcspn(id,"/"));
}
static uint64_t copy(uint8_t *buf,size_t size,const char *s) {
    size_t n=strlen(s);
    if(n>size) return 0;
    memcpy(buf,s,n); return n;
}
uint64_t trackers_path(uint8_t *buf,size_t n) { return copy(buf,n,board.path); }
uint64_t trackers_method(uint8_t *buf,size_t n) { return copy(buf,n,board.method); }
void trackers_presets(void) { respond(200,catalog_presets()); }

static gboolean number(Json *v) {
    return (json_object_is_type(v,json_type_int)||json_object_is_type(v,json_type_double)) && isfinite(json_object_get_double(v));
}
static gboolean url_ok(const char *url) {
    return !*url || g_str_has_prefix(url,"https://") || g_str_has_prefix(url,"http://");
}
static gboolean valid(Json *r) {
    Json *meters=GET(r,"meters");
    if(!LEN(meters) || LEN(meters)>12 || !url_ok(field(r,"url")) || strlen(field(r,"url"))>500 || g_utf8_strlen(field(r,"note"),-1)>500) return FALSE;
    for(size_t n=0;n<LEN(meters);n++) {
        Json *m=AT(meters,n);
        if(!json_object_is_type(m,json_type_object)) return FALSE;
        const char *level=field(m,"level");
        if((!GET(m,"value") && !*field(m,"text")) || (GET(m,"value") && !number(GET(m,"value"))) ||
            (GET(m,"max") && (!number(GET(m,"max")) || json_object_get_double(GET(m,"max"))<0)) ||
            (*level && !EQ(level,"ok") && !EQ(level,"warn") && !EQ(level,"bad")) ||
            g_utf8_strlen(field(m,"label"),-1)>40 || g_utf8_strlen(field(m,"unit"),-1)>16 || g_utf8_strlen(field(m,"text"),-1)>120) return FALSE;
    }
    return TRUE;
}
static double limit(const char *v,double max) {
    if(!*v) return NAN;
    double raw=g_ascii_strtod(v+(*v=='>'||*v=='<'),NULL);
    return strchr(v,'%')?(max?max*raw/100:NAN):raw;
}
static int classify(Json *meter,Json *t) {
    if(!GET(meter,"unit") && *field(t,"unit")) PUT(meter,"unit",REF(GET(t,"unit")));
    if(!GET(meter,"value")) return 0;
    if(!GET(meter,"max") && GET(t,"max")) PUT(meter,"max",REF(GET(t,"max")));
    double value=json_object_get_double(GET(meter,"value")),max=json_object_get_double(GET(meter,"max"));
    if(max) PUT(meter,"pct",DOUBLE(floor(value/max*1000+.5)/10));
    if(GET(meter,"max")) PUT(meter,"left",DOUBLE(floor((max-value)*100+.5)/100));
    const char *warn=field(t,"warn"),*bad=field(t,"bad");
    if(!*warn && !*bad) {
        if(!max) return 0;
        warn="75%"; bad="90%";
    }
    double w=limit(warn,max),b=limit(bad,max);
    gboolean low=*bad=='<' || *warn=='<' || (*bad!='>' && *warn!='>' && b<w);
    if(low?value<=b:value>=b) return 3;
    if(low?value<=w:value>=w) return 2;
    return 1;
}
static void view(Json *t) {
    if(!t) return;
    g_autofree char *ref=g_strconcat(field(t,"project"),*field(t,"project")?"/":"",field(t,"name"),NULL);
    PUT(t,"ref",STR(ref));
    Json *options=json_tokener_parse(field(t,"options"));
    if(!json_object_is_type(options,json_type_object)) { json_object_put(options); options=NEW(); }
    PUT(t,"options",options);
    Json *reading=json_tokener_parse(field(t,"reading"));
    if(reading && !valid(reading)) g_clear_pointer(&reading,json_object_put);
    PUT(t,"reading",reading);
    const char *levels[]={"","ok","warn","bad"};
    int worst=0;
    if(reading) {
        Json *meters=GET(reading,"meters");
        if(!*field(reading,"url") && *field(t,"url")) PUT(reading,"url",REF(GET(t,"url")));
        for(size_t n=0;n<LEN(meters);n++) {
            Json *m=AT(meters,n);
            int level=classify(m,t);
            PUT(m,"level",STR(levels[level])); worst=MAX(worst,level);
        }
    }
    PUT(t,"level",STR(levels[worst]));
    PUT(t,"stale",BOOL(json_object_get_boolean(GET(t,"stale"))));
    PUT(t,"running",BOOL(json_object_get_boolean(GET(t,"running"))));
    DROP(t,"rev"); DROP(t,"running_since");
}
static Json *tracker(const char *id) {
    Json *t=one_sql("SELECT " TRACKER_COLUMNS "WHERE id=?",id);
    view(t);
    return t;
}
int tracker_hold(const char *project,int warn) {
    g_autoptr(Json) list=rows_sql("SELECT " TRACKER_COLUMNS "WHERE project IN('',?) AND error='' AND reading<>''",project);
    if(!list) return 1;
    for(size_t n=0;n<LEN(list);n++) {
        Json *t=AT(list,n);
        view(t);
        const char *level=field(t,"level");
        if(EQ(level,"bad") || (warn && EQ(level,"warn"))) return 1;
    }
    return 0;
}
void trackers_list(void) {
    Json *list=rows_sql("SELECT " TRACKER_COLUMNS "WHERE ?1='' OR project IN('',?1) ORDER BY project='',project,sort,title COLLATE NOCASE,id",param("project"));
    if(!list) { respond_error(500,"could not load trackers"); return; }
    for(size_t n=0;n<LEN(list);n++) view(AT(list,n));
    respond(200,list);
}
void trackers_detail(void) {
    g_autofree char *id=tracker_id();
    Json *t=tracker(id);
    if(!t) { respond_error(404,"not found"); return; }
    Json *history=rows_sql("SELECT at,reading,author FROM (SELECT * FROM tracker_history WHERE tracker_id=? AND json_valid(reading) "
        "ORDER BY id DESC LIMIT max(1,min(200," KEEP "))) ORDER BY id",id);
    for(size_t n=0;n<LEN(history);n++) {
        Json *point=AT(history,n);
        Json *reading=json_tokener_parse(field(point,"reading"));
        PUT(point,"reading",reading);
    }
    PUT(t,"history",history); respond(200,t);
}
void trackers_remove(void) {
    g_autofree char *id=tracker_id();
    if(run_sql("DELETE FROM trackers WHERE id=?",id)!=1) { respond_error(400,"no such tracker"); return; }
    Json *r=NEW(); PUT(r,"ok",BOOL(TRUE)); respond(200,r);
}

static gboolean store(const char *id,const char *rev,const char *lease,Json *reading,const char *by) {
    if(run_sql("BEGIN IMMEDIATE")<0) return FALSE;
    g_autoptr(Json) old=one_sql("SELECT reading FROM trackers WHERE id=?1 AND ("
        "(?2 IS NULL AND kind='manual') OR (rev=?2 AND running_since=?3))",id,rev,lease);
    const char *encoded=json(reading);
    gboolean ok=old && run_sql("UPDATE trackers SET reading=?,read_at=datetime('now'),checked_at=datetime('now'),error='',running_since=NULL WHERE id=?",encoded,id)==1;
    if(ok && !EQ(field(old,"reading"),encoded)) {
        ok=run_sql("INSERT INTO tracker_history(tracker_id,reading,author) VALUES(?,?,?)",id,encoded,by)==1 &&
            run_sql("DELETE FROM tracker_history WHERE tracker_id=?1 AND id<=(SELECT id FROM tracker_history WHERE tracker_id=?1 "
            "ORDER BY id DESC LIMIT 1 OFFSET " KEEP ")",id)>=0;
    }
    if(ok && run_sql("COMMIT")>=0) return TRUE;
    run_sql("ROLLBACK"); return FALSE;
}
void trackers_read(void) {
    g_autofree char *id=tracker_id();
    Json *input=GET(board.body,"reading");
    g_autofree char *text=g_strdup(input && !json_object_is_type(input,json_type_string)?json(input):field(board.body,input?"reading":"text"));
    g_autoptr(GError) err=NULL;
    g_autoptr(Json) r=helper_reading(text,&err);
    if(!r || !valid(r)) { respond_error(400,err?err->message:"invalid tracker reading"); return; }
    if(!store(id,NULL,NULL,r,author())) { respond_error(400,"expected a manual tracker"); return; }
    respond(200,tracker(id));
}

// Copy all helper inputs before dispatch. No SQLite handles or borrowed
// request data leave the main loop. Discard readings from an old revision.
typedef struct {
    char *id,*rev,*lease,*by;
    Json *payload;
} Job;
static int inflight;
static void dispose_job(gpointer ptr) {
    Job *j=ptr;
    g_free(j->id); g_free(j->rev); g_free(j->lease); g_free(j->by);
    json_object_put(j->payload); g_free(j);
}
static void release_reading(gpointer data) { json_object_put(data); }
static void fetch_reading(GTask *task,gpointer source,gpointer data,GCancellable *cancel) {
    Job *j=data;
    g_autoptr(GError) error=NULL;
    Json *r=agent_job("tracker",j->payload,&error);
    if(r) g_task_return_pointer(task,r,release_reading);
    else if(error) g_task_return_error(task,g_steal_pointer(&error));
    else g_task_return_new_error(task,G_IO_ERROR,G_IO_ERROR_FAILED,"could not refresh the tracker");
}
static void completed(GObject *source,GAsyncResult *result,gpointer data) {
    inflight--;
    Job *j=g_task_get_task_data(G_TASK(result));
    g_autoptr(GError) error=NULL;
    g_autoptr(Json) r=g_task_propagate_pointer(G_TASK(result),&error);
    if(!local_current() || !board.db) return;
    if(!r || !valid(r)) {
        run_sql("UPDATE trackers SET checked_at=datetime('now'),error=substr(?,1,500),running_since=NULL WHERE id=? AND rev=? AND running_since=?",
            error?error->message:"invalid reading",j->id,j->rev,j->lease);
    } else store(j->id,j->rev,j->lease,r,j->by);
    access_notify();
}
static gboolean schedule(const char *id,const char *by) {
    if(board.demo || inflight>=3 || !local_current()) return FALSE;
    g_autoptr(Json) lease=one_sql("UPDATE trackers SET running_since=strftime('%Y-%m-%d %H:%M:%f','now') "
        "WHERE id=? AND kind<>'manual' AND " FREE "RETURNING *,running_since stamp,rev version",id);
    if(!lease) return FALSE;
    g_autoptr(Json) project=one_sql("SELECT coalesce((SELECT path FROM project_folders WHERE device='' AND project=?1 ORDER BY how='set' DESC LIMIT 1),path) folder FROM projects WHERE slug=?1",field(lease,"project"));
    Job *j=g_new0(Job,1);
    j->id=g_strdup(id); j->by=g_strdup(by); j->rev=g_strdup(field(lease,"version")); j->lease=g_strdup(field(lease,"stamp"));
    DROP(lease,"version"); DROP(lease,"stamp"); view(lease);
    j->payload=NEW(); PUT(j->payload,"tracker",REF(lease)); PUT(j->payload,"folder",STR(field(project,"folder")));
    g_autoptr(GTask) task=g_task_new(NULL,NULL,completed,NULL);
    g_task_set_task_data(task,j,dispose_job); inflight++;
    g_task_run_in_thread(task,fetch_reading);
    return TRUE;
}
int trackers_next(void) {
    if(board.demo || inflight>=3) return 0;
    g_autoptr(Json) next=one_sql("SELECT id FROM trackers WHERE kind<>'manual' AND every>0 AND " FREE
        "AND project NOT IN(SELECT slug FROM projects WHERE archived_at IS NOT NULL) "
        "AND (checked_at IS NULL OR checked_at<=datetime('now','-'||every||' seconds')) ORDER BY checked_at,id LIMIT 1");
    return next && schedule(field(next,"id"),"workbench");
}
void trackers_refresh(void) {
    if(board.demo) { respond_error(403,"Automatic refresh is unavailable on the demo board."); return; }
    g_autofree char *id=tracker_id();
    g_autoptr(Json) before=tracker(id);
    if(!before || EQ(field(before,"kind"),"manual")) { respond_error(400,"expected an automatic tracker"); return; }
    if(!json_object_get_boolean(GET(before,"running")) && !schedule(id,author())) { respond_error(503,"trackers busy"); return; }
    respond(200,tracker(id));
}

static gboolean has(Json *obj,const char *key) { return obj && json_object_object_get_ex(obj,key,NULL); }
static gboolean threshold(const char *text) {
    return !*text || g_regex_match_simple("^[<>]?\\s*-?[0-9]+(\\.[0-9]+)?\\s*%?\\z",text,0,0);
}
static gboolean save_options(Json *options,Json *patch,Json *preset) {
    if(!patch) return TRUE;
    if(!json_object_is_type(patch,json_type_object)) return FALSE;
    json_object_object_foreach(patch,key,value) {
        if(!preset || !has(GET(preset,"options"),key) || !json_object_is_type(value,json_type_string) ||
            g_utf8_strlen(json_object_get_string(value),-1)>200) return FALSE;
        if(!*json_object_get_string(value)) DROP(options,key);
        else PUT(options,key,REF(value));
    }
    return TRUE;
}
void trackers_save(int add) {
    g_autofree char *id=add?NULL:tracker_id();
    g_autoptr(Json) old=add?NULL:one_sql("SELECT * FROM trackers WHERE id=?",id);
    if(!add && !old) { respond_error(400,"no such tracker"); return; }
    Json *p=board.body;
    g_autoptr(Json) next=NEW();
    const char *keys[]={"project","name","title","command","warn","bad","unit","url"};
    for(size_t n=0;n<G_N_ELEMENTS(keys);n++) {
        const char *k=keys[n];
        if(has(p,k) && !json_object_is_type(GET(p,k),json_type_string)) { respond_error(400,"expected tracker text"); return; }
        g_autofree char *v=g_strdup(field(has(p,k)?p:old,k));
        g_strstrip(v);
        if(EQ(k,"name")) for(char *q=v;*q;q++) *q=g_ascii_tolower(*q);
        PUT(next,k,STR(v));
    }
    const char *command=field(next,"command"),*name=field(next,"name"),*project=field(next,"project");
    const char *kind=has(p,"kind")?field(p,"kind"):*command?"command":add?"manual":field(old,"kind");
    gboolean changed=!add && !EQ(kind,field(old,"kind"));
    if(changed && !EQ(kind,"command")) command="";
    if(*command && (!EQ(command,field(old,"command")) || !EQ(project,field(old,"project"))) && !board_only()) {
        respond_error(403,"Tracker commands can only be set on the board on this computer."); return;
    }
    g_autoptr(Json) presets=catalog_presets();
    Json *preset=GET(presets,kind);
    if((!preset && !EQ(kind,"manual") && !EQ(kind,"command")) || EQ(kind,"command")!=(*command!='\0') ||
        strlen(command)>4000 || !g_regex_match_simple("^[a-z0-9][a-z0-9_-]{0,39}\\z",name,0,0) ||
        g_regex_match_simple("^(add|edit|show|refresh|rm|remove|set|help)$",name,0,0)) {
        respond_error(400,"invalid tracker name, kind or command"); return;
    }
    if(*project) {
        g_autoptr(Json) exists=one_sql("SELECT 1 FROM projects WHERE slug=?",project);
        if(!exists) { respond_error(400,"unknown project"); return; }
    }
    const char *title=field(next,"title"),*warn=field(next,"warn"),*bad=field(next,"bad");
    if(add && !*title) title=*field(preset,"title")?field(preset,"title"):name;
    if(add && !has(p,"unit") && *field(preset,"unit")) PUT(next,"unit",REF(GET(preset,"unit")));
    Json *every=GET(has(p,"every")?p:old,"every");
    int seconds=json_object_get_int(every);
    if(!has(p,"every") && (add || (changed && (EQ(kind,"manual") || !seconds))))
        seconds=EQ(kind,"manual")?0:GET(preset,"every")?json_object_get_int(GET(preset,"every")):3600;
    Json *max=GET(has(p,"max")?p:old,"max");
    if(!*title || g_utf8_strlen(title,-1)>80 || !url_ok(field(next,"url")) || g_utf8_strlen(field(next,"unit"),-1)>16 ||
        !threshold(warn) || !threshold(bad) || (*warn=='<' && *bad=='>') || (*warn=='>' && *bad=='<') ||
        (seconds && (seconds<60 || seconds>2592000)) || (has(p,"every") && !json_object_is_type(every,json_type_int)) ||
        (max && (!number(max) || json_object_get_double(max)<0)) || (has(p,"sort") && !json_object_is_type(GET(p,"sort"),json_type_int))) {
        respond_error(400,"invalid tracker fields"); return;
    }
    g_autoptr(Json) options=add || changed?NEW():json_tokener_parse(field(old,"options"));
    if(!json_object_is_type(options,json_type_object) || !save_options(options,GET(p,"options"),preset)) {
        respond_error(400,"invalid tracker options"); return;
    }
    g_autofree char *interval=g_strdup_printf("%d",seconds);
    const char *limit=max?json_object_get_string(max):NULL;
    g_autoptr(Json) saved=add?
        one_sql("INSERT INTO trackers(project,name,title,kind,command,options,every,warn,bad,unit,max,url,sort) "
            "VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,(SELECT coalesce(max(sort),0)+1 FROM trackers WHERE project=?1)) RETURNING id",
            project,name,title,kind,command,json(options),interval,warn,bad,field(next,"unit"),limit,field(next,"url")):
        one_sql("UPDATE trackers SET project=?1,name=?2,title=?3,kind=?4,command=?5,options=?6,every=?7,warn=?8,bad=?9,unit=?10,max=?11,url=?12,sort=?13,"
            "updated_at=datetime('now'),rev=rev+(kind<>?4 OR command<>?5 OR options<>?6),"
            "checked_at=CASE WHEN kind=?4 AND command=?5 AND options=?6 THEN checked_at END,"
            "error=CASE WHEN kind=?4 AND command=?5 AND options=?6 THEN error ELSE '' END,"
            "running_since=CASE WHEN kind=?4 AND command=?5 AND options=?6 THEN running_since END "
            "WHERE id=?14 AND rev=?15 RETURNING id",
            project,name,title,kind,command,json(options),interval,warn,bad,field(next,"unit"),limit,field(next,"url"),
            field(has(p,"sort")?p:old,"sort"),id,field(old,"rev"));
    if(!saved) { respond_error(400,"duplicate or outdated tracker"); return; }
    const char *saved_id=field(saved,"id");
    Json *result=tracker(saved_id);
    if(result && !EQ(kind,"manual") && !GET(result,"checked_at")) schedule(saved_id,author());
    respond(add?201:200,result);
}

// MCP refreshes use the same three-job limit and SQLite leases as the UI.
Json *tracker_lookup(const char *id) { return tracker(id); }
int tracker_recheck(const char *id) { return schedule(id,"agent"); }
