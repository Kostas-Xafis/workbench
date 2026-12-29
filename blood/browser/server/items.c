// Item persistence for the Blood server. A single event owns its transaction,
// JSON result, path components and first error until Items.finish.
#include "board.h"
#include "items.inc"
#include <gio/gio.h>
#include <stdio.h>
#include <string.h>

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)
#define NEW json_object_new_object
#define ARRAY json_object_new_array
#define NUM json_object_new_int64
#define STR json_object_new_string
#define BOOL json_object_new_boolean
#define GET json_object_object_get
#define PUT json_object_object_add
#define DROP json_object_object_del
#define REF json_object_get
#define LEN(a) ((a)?json_object_array_length(a):0)
#define AT json_object_array_get_idx
#define ADD json_object_array_add
#define EQ(a,b) (!g_strcmp0((a),(b)))
#define EMPTY(s) (!(s) || !*(s))
#define OPEN "('todo','doing','waiting')"
#define IMAGES "id,item_id,caption,type,size,width,height,author,at"
#define CURRENT_NAME "COALESCE((SELECT json_extract(value,'$') FROM settings WHERE key='name' AND json_valid(value)), 'Konstantinos')"
#define GOAL_RANK "WITH ranked AS (SELECT id,title,due,row_number() OVER (PARTITION BY project ORDER BY active DESC,sort,id) as pos FROM goals WHERE status='open') "

static struct {
    char **p;
    const char *author;
    char *failed;
    Json *result;
    int status;
    gboolean bytes;
} req;

static gboolean has(Json *o,const char *k) {
    return json_object_is_type(o,json_type_object) && json_object_object_get_ex(o,k,NULL);
}
static const char *s(Json *o,const char *k) {
    Json *v=o?GET(o,k):NULL;
    return v?json_object_get_string(v):"";
}
static const char *encoded(Json *o) {
    return json_object_to_json_string_ext(o,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE);
}
static Json *parsed_array(const char *text) {
    Json *a=json_tokener_parse(text);
    if(json_object_is_type(a,json_type_array)) return a;
    json_object_put(a);
    return ARRAY();
}
static const char *person(void) { return EMPTY(board.person)?"kostas":board.person; }
static char *trim(const char *text) { return g_strstrip(g_strdup(text)); }
static gboolean fail(const char *message) {
    if(!req.failed) req.failed=g_strdup(message);
    return FALSE;
}
static gboolean db_fail(void) { return fail(sqlite3_errmsg(board.db)); }
#define APPLY(...) do { if(run_sql(__VA_ARGS__)<0) db_fail(); } while(0)

static uint64_t copy_value(uint8_t *p,size_t n,const char *v) {
    size_t len=strlen(v);
    if(len>n) return 0;
    memcpy(p,v,len);
    return len;
}
uint64_t items_path(uint8_t *p,size_t n) { return copy_value(p,n,board.path); }
uint64_t items_method(uint8_t *p,size_t n) { return copy_value(p,n,board.method); }
int items_begin(int write) {
    if(run_sql(write?"BEGIN IMMEDIATE":"BEGIN")<0) {
        respond_error(503,"The board is busy.");
        return 0;
    }
    req.p=g_strsplit(board.path,"/",-1);
    req.author=!EMPTY(board.author)?board.author:"kostas";
    if(EQ(req.author,"kostas") && ((EQ(board.method,"POST") && EQ(board.path,"/api/items")) ||
        (EQ(board.method,"PATCH") && EQ(req.p[2],"items")))) req.author="web";
    return 1;
}
void items_finish(int status) {
    if(!req.failed && !req.bytes && !req.result && status) db_fail();
    if(!req.failed && run_sql("COMMIT")<0) db_fail();
    if(req.failed) {
        run_sql("ROLLBACK");
        if(status && !req.bytes) respond_error(req.status?req.status:400,req.failed);
        if(!status) g_printerr("Decision deadline: %s\n",req.failed);
        json_object_put(req.result);
    } else if(status && !req.bytes) respond(status,req.result);
    else json_object_put(req.result);
    g_strfreev(req.p);
    g_free(req.failed);
    memset(&req,0,sizeof req);
}

static Json *item(const char *key) {
    g_autofree char *v=g_ascii_strdown(key,-1);
    char *r=g_strstrip(v);
    if(g_str_has_prefix(r,"wb-")) r+=3;
    if(*r=='#') r++;
    Json *row=one_sql("SELECT * FROM items WHERE ref=?1 OR (?1<>'' AND ?1 NOT GLOB '*[^0-9]*' AND id=?1) ORDER BY ref=?1 DESC LIMIT 1",r);
    if(!row) { req.status=404; fail("not found"); }
    return row;
}
static const char *member_sql=
    "SELECT member_touched AS who FROM items WHERE id=?1 AND member_touched<>'' "
    "UNION ALL SELECT i.member_touched FROM item_links l JOIN items i ON i.id=l.blocker_id WHERE l.item_id=?1 AND i.member_touched<>'' "
    "UNION ALL SELECT i.member_touched FROM item_links l JOIN items i ON i.id=l.item_id WHERE l.blocker_id=?1 AND i.member_touched<>'' LIMIT 1";

#define ITEM_COLS "items.*, " \
    "(SELECT COUNT(*) FROM images WHERE item_id=items.id) image_count," \
    "CASE WHEN status IN('done','dropped') OR answer!='' THEN 0 ELSE " \
    "(SELECT COUNT(*) FROM item_links l JOIN items w ON w.id=l.item_id WHERE l.blocker_id=items.id AND (w.status='waiting' OR w.needs_review)) END unblocks," \
    "(SELECT COUNT(*) FROM item_links l WHERE l.item_id=items.id) waiting_on," \
    "(item_id IS NOT NULL OR alive_at>datetime('now','-5 minutes')) alive," \
    "CASE WHEN owner='agent' AND status='doing' AND item_id IS NULL THEN max(coalesce(last,updated_at),ifnull(alive_at,'')) " \
    "WHEN owner='agent' AND status='waiting' THEN max(coalesce(last,''),updated_at) END quiet," \
    "CASE WHEN status IN " OPEN " AND max(coalesce(taken_at,''),updated_at,coalesce(alive_at,''))>datetime('now','-3 days') AND taken_by<>'' THEN " \
    "CASE WHEN taken_by='kostas' THEN " CURRENT_NAME " ELSE coalesce((SELECT name FROM people WHERE id=taken_by),'Unnamed person') END END taken_name," \
    "CASE for_person WHEN '' THEN " CURRENT_NAME " WHEN '*' THEN 'anyone' ELSE coalesce((SELECT name FROM people WHERE id=for_person),'Unnamed person') END for_name "
#define ITEM_FROM "FROM items LEFT JOIN (SELECT DISTINCT item_id FROM runs WHERE ended_at IS NULL) live ON item_id=items.id " \
    "LEFT JOIN (SELECT item_id AS nid,MAX(at) AS last FROM notes GROUP BY item_id) activity ON activity.nid=items.id "
#define ITEM_ORDER "ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 WHEN 'waiting' THEN 2 ELSE 3 END," \
    "CASE WHEN owner='agent' AND rank IS NOT NULL THEN 0 ELSE 1 END,CASE WHEN owner='agent' THEN rank END," \
    "priority,CASE WHEN owner='kostas' THEN -unblocks ELSE 0 END,coalesce(done_at,'') DESC,id"

static void decorate(Json *r,gboolean detail,gboolean bodies_open) {
    gboolean waiting=EQ(s(r,"status"),"waiting");
    const char *quiet=s(r,"quiet");
    Json *stale=NULL;
    if(*quiet) {
        int y,m,d,h,mi,t;
        if(sscanf(quiet,"%d-%d-%d %d:%d:%d",&y,&m,&d,&h,&mi,&t)==6) {
            g_autoptr(GDateTime) at=g_date_time_new_utc(y,m,d,h,mi,t);
            if(at && g_get_real_time()/G_USEC_PER_SEC-g_date_time_to_unix(at)>=(waiting?7:1)*86400) {
                stale=NEW(); PUT(stale,"why",STR(waiting?"waiting":"stalled")); PUT(stale,"since",STR(quiet));
            }
        }
    }
    PUT(r,"stale",stale); DROP(r,"quiet");
    PUT(r,"alive",BOOL(json_object_get_boolean(GET(r,"alive"))));
    if(!GET(r,"taken_name")) { DROP(r,"taken_name"); PUT(r,"taken_by",STR("")); }
    if(!detail && !*s(r,"for_person")) DROP(r,"for_name");
    if(bodies_open && (EQ(s(r,"status"),"done") || EQ(s(r,"status"),"dropped"))) DROP(r,"body");
    const char *session=s(r,"session");
    gboolean local=g_str_has_prefix(session,"local_");
    if(*session && (!*s(r,"session_provider") || EQ(s(r,"session_provider"),"claude")) && g_uuid_string_is_valid(local?session+6:session)) {
        g_autofree char *link=g_strconcat(local?"claude://claude.ai/epitaxy/":"claude://resume?session=",session,NULL);
        PUT(r,"desktop",STR(link));
    }
}
#define LINK_COLS "SELECT i.id,i.ref,i.title,i.kind,i.owner,i.status,i.project,i.answer FROM item_links l JOIN items i ON "
static Json *detail(const char *id,gboolean member) {
    // Limit both aggregate sides to this one id for single-item reads.
    Json *r=one_sql("SELECT " ITEM_COLS ", EXISTS(SELECT 1 FROM work_attempts WHERE item_id=?1 AND ended_at IS NULL AND run_id IS NULL) assigned"
      " FROM items LEFT JOIN (SELECT DISTINCT item_id FROM runs WHERE ended_at IS NULL AND item_id=?1) live ON item_id=id "
      "LEFT JOIN (SELECT MAX(at) AS last FROM notes WHERE item_id=?1) activity ON 1 WHERE id=?1",id);
    if(!r) { db_fail(); return NULL; }
    decorate(r,TRUE,FALSE);
    PUT(r,"notes",rows_sql("SELECT * FROM notes WHERE item_id=? ORDER BY at,id",id));
    PUT(r,"images",rows_sql("SELECT " IMAGES " FROM images WHERE item_id=? ORDER BY id",id));
    PUT(r,"waits_on",rows_sql(LINK_COLS "i.id=l.blocker_id WHERE l.item_id=? ORDER BY l.created_at,i.id",id));
    PUT(r,"blocks",rows_sql(LINK_COLS "i.id=l.item_id WHERE l.blocker_id=? AND (i.status='waiting' OR i.needs_review) ORDER BY l.created_at,i.id",id));
    if(member) {
        g_autoptr(Json) w=one_sql(member_sql,id);
        PUT(r,"member_wrote",STR(s(w,"who")));
    }
    return r;
}
void items_detail(void) {
    g_autoptr(Json) i=item(req.p[3]);
    if(i) req.result=detail(s(i,"id"),TRUE);
}
// Apply the same project visibility before selecting search results as
// the response filter applies afterwards. For members, truncate only after
// the filter has removed any rows with cross-project references.
#define IN_SCOPE(who) " AND (" who "='kostas' OR project IN (SELECT p.slug FROM people_orgs m JOIN projects p ON m.org=p.org WHERE m.person=" who " AND p.org!='')) "
static Json *matching_items(const char *q,gboolean search) {
    Json *list=rows_sql("SELECT " ITEM_COLS ITEM_FROM
        "WHERE (?1='' OR project=?1) AND (?2='' OR owner=?2) AND (?3='' OR kind=?3) "
        "AND (?4='' OR instr(','||?4||',',','||status||',')>0) "
        "AND (?5='' OR (goal_id IS NULL AND ?5='none') OR goal_id=?5) "
        "AND (?6='' OR title LIKE '%'||?6||'%' OR body LIKE '%'||?6||'%' OR area LIKE '%'||?6||'%' OR "
        "ref=replace(lower(trim(?6)),'wb-','') OR id IN(SELECT item_id FROM notes WHERE text LIKE '%'||?6||'%')) "
        IN_SCOPE("?7") ITEM_ORDER " LIMIT CASE WHEN ?7='kostas' THEN ?8 ELSE -1 END",param("project"),search?"":param("owner"),search?"":param("kind"),search?"":param("status"),
        search?"":param("goal"),q,person(),search?"15":"-1");
    gboolean omit=!search && EQ(param("bodies"),"open");
    for(size_t n=0;n<LEN(list);n++) decorate(AT(list,n),FALSE,omit);
    return list;
}
void items_list(void) { req.result=matching_items(param("q"),FALSE); }

static void note(const char *id,const char *author,const char *text) {
    APPLY("INSERT INTO notes(item_id,author,text) VALUES(?,?,?)",id,author,text);
    APPLY("UPDATE items SET updated_at=datetime('now'), member_touched=CASE WHEN ?1='Unnamed person' OR "
          "EXISTS(SELECT 1 FROM people WHERE role='member' AND name=?1 COLLATE NOCASE) THEN ?1 ELSE member_touched END WHERE id=?2",author,id);
}
void items_note(void) {
    g_autoptr(Json) i=item(req.p[3]);
    if(!i) return;
    g_autofree char *text=trim(field(board.body,"text"));
    if(!*text) { fail("empty note"); return; }
    note(s(i,"id"),req.author,text);
    req.result=detail(s(i,"id"),FALSE);
}

static char *replace_all(const char *text,const char *pattern,const char *replacement) {
    g_autoptr(GRegex) regex=g_regex_new(pattern,0,0,NULL);
    return g_regex_replace(regex,text,-1,0,replacement,0,NULL);
}
static char *day_label(const char *timestamp) {
    static const char *days[]={"Mon","Tue","Wed","Thu","Fri","Sat","Sun"};
    static const char *months[]={"Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sept","Oct","Nov","Dec"};
    g_autoptr(GTimeZone) zone=g_time_zone_new_utc();
    g_autoptr(GDateTime) utc=g_date_time_new_from_iso8601(timestamp,zone);
    if(!utc) return g_strdup(timestamp);
    g_autoptr(GDateTime) local=g_date_time_to_local(utc);
    return g_strdup_printf("%s %d %s",days[g_date_time_get_day_of_week(local)-1],g_date_time_get_day_of_month(local),
        months[g_date_time_get_month(local)-1]);
}

static char *time_value(const char *input,gboolean defer) {
    g_autofree char *v=g_ascii_strdown(input,-1);
    g_strstrip(v);
    if(!*v || (defer && EQ(v,"now")) || EQ(v,"none") || EQ(v,"never") || EQ(v,"off") || EQ(v,"no")) return NULL;
    g_autoptr(GDateTime) now=g_date_time_new_now_local();
    g_autoptr(GDateTime) t=NULL;
    int days=0;
    if(EQ(v,"tomorrow")) days=1;
    else if(defer && EQ(v,"next week")) days=8-g_date_time_get_day_of_week(now);
    else if(g_regex_match_simple("^(in +)?[0-9]{1,3} *(days?|d|weeks?|w|hours?|h)$",v,0,0)) {
        char *end;
        int n=strtol(g_str_has_prefix(v,"in ")?v+3:v,&end,10);
        while(*end==' ') ++end;
        if(*end=='h') t=g_date_time_add_hours(now,n);
        else if(defer) days=n*(*end=='w'?7:1);
        else t=g_date_time_add_hours(now,n*(*end=='w'?168:24));
    } else if(strlen(v)==10 && v[4]=='-' && v[7]=='-') {
        int y,m,d;
        if(sscanf(v,"%d-%d-%d",&y,&m,&d)==3) t=g_date_time_new_local(y,m,d,defer?0:23,defer?0:59,defer?0:59);
    } else if(g_regex_match_simple("^[0-9]{4}-[0-9]{2}-[0-9]{2}[ t][0-9]{2}:[0-9]{2}(:[0-9]{2})?z?$",v,0,0)) {
        int y,m,d,h,mi,sec=0;
        gboolean z=g_str_has_suffix(v,"z");
        gboolean utc=!defer && (z || (strlen(v)==19 && v[10]==' '));
        if((!defer || !z) && sscanf(v,"%d-%d-%d%*c%d:%d:%d",&y,&m,&d,&h,&mi,&sec)>=5)
            t=utc?g_date_time_new_utc(y,m,d,h,mi,sec):g_date_time_new_local(y,m,d,h,mi,defer?0:sec);
    }
    if(days) {
        g_autoptr(GDateTime) date=g_date_time_add_days(now,days);
        t=g_date_time_new_local(g_date_time_get_year(date),g_date_time_get_month(date),g_date_time_get_day_of_month(date),defer?0:23,defer?0:59,defer?0:59);
    }
    if(!t || g_date_time_compare(t,now)<=0) { fail("Give a future date, tomorrow or none."); return NULL; }
    g_autoptr(GDateTime) utc=g_date_time_to_utc(t);
    return g_date_time_format(utc,"%Y-%m-%d %H:%M:%S");
}

static Json *choices(Json *v,gboolean single) {
    g_autoptr(Json) a=NULL;
    if(json_object_is_type(v,json_type_array)) a=REF(v);
    else {
        const char *text=v?json_object_get_string(v):"";
        if(*text=='[') a=parsed_array(text);
        else { a=ARRAY(); if(single) ADD(a,STR(text)); }
    }
    Json *out=ARRAY();
    for(size_t n=0;n<LEN(a);n++) {
        Json *el=AT(a,n);
        if(!el) continue;
        g_autofree char *value=trim(json_object_get_string(el));
        if(*value) ADD(out,STR(value));
    }
    return out;
}
static const char *option(Json *opts,const char *v) {
    for(size_t n=0;n<LEN(opts);n++) if(EQ(v,json_object_get_string(AT(opts,n)))) return v;
    if(*v && strspn(v,"0123456789")==strlen(v)) {
        guint64 i=g_ascii_strtoull(v,NULL,10);
        if(i>0 && i<=LEN(opts)) return json_object_get_string(AT(opts,i-1));
    }
    return NULL;
}
static Json *split_picks(const char *text,Json *options) {
    Json *out=ARRAY();
    gboolean numbers=*text && strspn(text," \t\r\n0123456789,")==strlen(text);
    if(!numbers && (!strchr(text,';') || option(options,text))) {
        if(*text) ADD(out,STR(text));
        return out;
    }
    g_auto(GStrv) parts=g_strsplit_set(text,numbers?" \t\r\n,":";",-1);
    // An option may itself contain semicolons. At each delimiter consume the
    // longest matching option before treating the rest as separate choices.
    for(char **v=parts;*v;v++) g_strstrip(*v);
    for(char **v=parts;*v;) {
        const char *pick=*v;
        size_t used=1;
        if(!numbers) for(size_t n=0;n<LEN(options);n++) {
            const char *candidate=json_object_get_string(AT(options,n));
            g_auto(GStrv) tokens=g_strsplit(candidate,";",-1);
            size_t k=0;
            while(tokens[k] && v[k] && EQ(g_strstrip(tokens[k]),v[k])) k++;
            if(!tokens[k] && k>=used) { used=k; pick=candidate; }
        }
        if(*pick) ADD(out,STR(pick));
        v+=used;
    }
    return out;
}
static gboolean none_of_them(const char *s) {
    return !g_ascii_strcasecmp(s,"none") || !g_ascii_strcasecmp(s,"none of them");
}
static char *joined(Json *list,const char *sep) {
    GString *text=g_string_new(NULL);
    for(size_t n=0;n<LEN(list);n++) {
        if(n) g_string_append(text,sep);
        g_string_append(text,json_object_get_string(AT(list,n)));
    }
    return g_string_free(text,FALSE);
}
static char *default_text(const char *text,gboolean many) {
    if(!many || *text!='[') return g_strdup(text);
    g_autoptr(Json) list=parsed_array(text);
    return LEN(list)?joined(list,"; "):g_strdup("none of them");
}
static const char *after(Json *i,Json *p,const char *key) { return s(has(p,key)?p:i,key); }
static gboolean routine(Json *i,Json *p) {
    if(!EQ(after(i,p,"approval"),"routine")) return FALSE;
    const char *fields[]={"title","body","options","default_answer"};
    for(size_t n=0;n<G_N_ELEMENTS(fields);n++)
        if(g_regex_match_simple(PROTECTED_DECISION,after(i,p,fields[n]),G_REGEX_CASELESS,0)) return FALSE;
    return TRUE;
}
static gboolean normalize(Json *p,Json *i) {
    if(!json_object_is_type(p,json_type_object)) return fail("expected an item");
    const char *handoff[]={"acceptance","revision","merge_target","verification","remaining"};
    for(size_t n=0;n<G_N_ELEMENTS(handoff);n++) {
        const char *key=handoff[n];
        if(has(p,key) && (!json_object_is_type(GET(p,key),json_type_string) || g_utf8_strlen(s(p,key),-1)>2000))
            return fail("Handoff details must be text of at most 2,000 characters.");
    }
    if(*s(p,"revision") && !g_regex_match_simple("^[a-fA-F0-9]{7,64}\\z",s(p,"revision"),0,0))
        return fail("The revision must be a Git commit hash.");
    if(!i || has(p,"title")) {
        g_autofree char *title=trim(field(p,"title"));
        if(!*title) return fail("title can't be empty");
        PUT(p,"title",STR(title));
    }
    const char *keys[]={"kind","status","owner","pick","priority"};
    const char *patterns[]={"^(decision|check|setup|review|notice|task|bug|idea)$","^(todo|doing|waiting|done|dropped)$","^(agent|kostas)$","^(one|many)$","^[123]$"};
    for(int n=0;n<5;n++) if(has(p,keys[n])) {
        if(!*s(p,keys[n]) && n<4) DROP(p,keys[n]);
        else if(!g_regex_match_simple(patterns[n],s(p,keys[n]),0,0)) return fail("invalid kind, status, owner, pick or priority");
    }
    if(has(p,"options")) {
        g_autoptr(Json) options=choices(GET(p,"options"),FALSE);
        PUT(p,"options",STR(LEN(options)?encoded(options):""));
    }
    if(!i && !has(p,"kind")) PUT(p,"kind",STR(*s(p,"options")?"decision":"task"));
    const char *kind=after(i,p,"kind");
    if(!i && !has(p,"owner")) {
        g_autoptr(Json) owner=one_sql("SELECT json_extract(value,'$') AS owner FROM settings WHERE key='owner.'||?",kind);
        gboolean mine=!(EQ(kind,"task")||EQ(kind,"bug")||EQ(kind,"idea"));
        PUT(p,"owner",STR(owner?s(owner,"owner"):mine?"kostas":"agent"));
    }
    const char *project=after(i,p,"project");
    if(!*project) return fail("missing project");
    if(i && !EQ(project,s(i,"project")) && !has(p,"goal_id")) PUT(p,"goal_id",NULL);
    if(GET(p,"goal_id")) {
        g_autoptr(Json) goal=one_sql("SELECT 1 FROM goals WHERE id=? AND project=? AND status='open'",s(p,"goal_id"),project);
        if(!goal) return fail("choose an open goal on this project");
    }
    if(has(p,"for_person")) {
        const char *v=s(p,"for_person");
        if(EQ(v,"kostas") || !*v) PUT(p,"for_person",STR(""));
        else if(EQ(v,"anyone")) PUT(p,"for_person",STR("*"));
        else if(!EQ(v,"*")) {
            g_autoptr(Json) person=one_sql("SELECT id FROM people WHERE id=?",v);
            if(!person) return fail("no such person");
        }
    }
    gboolean many=EQ(after(i,p,"pick"),"many");
    g_autoptr(Json) options=parsed_array(after(i,p,"options"));
    if(has(p,"picks")) {
        g_autoptr(Json) values=choices(GET(p,"picks"),TRUE);
        PUT(p,"picks",STR(LEN(values) || *s(p,"picks")=='['?encoded(values):""));
    }
    const char *fields[]={"recommended","default_answer"};
    for(int n=0;n<2;n++) {
        const char *key=fields[n];
        gboolean supplied=has(p,key);
        if(!supplied) {
            if(!i || !*s(i,key)) continue;
            gboolean invalid=n?!EQ(kind,s(i,"kind")):!EQ(kind,"decision") || !LEN(options);
            if(!invalid && EQ(kind,"decision") && LEN(options)) {
                g_autoptr(Json) picks=choices(GET(i,key),TRUE);
                for(size_t j=0;j<LEN(picks);j++) {
                    const char *value=json_object_get_string(AT(picks,j));
                    if(!EQ(value,option(options,value))) { invalid=TRUE; break; }
                }
            }
            if(invalid) PUT(p,key,STR(""));
            continue;
        }
        Json *raw=GET(p,key);
        gboolean array=json_object_is_type(raw,json_type_array);
        g_autoptr(Json) list=choices(raw,TRUE);
        if(n && (!EQ(kind,"decision") || !LEN(options))) {
            g_autofree char *value=array?joined(list,"; "):trim(s(p,key));
            PUT(p,key,STR(value));
            continue;
        }
        if(n && !many && LEN(list)>1) return fail("pick one option");
        gboolean none=n && many && !array && LEN(list)==1 && none_of_them(json_object_get_string(AT(list,0)));
        gboolean empty=n && many && (none || array || *s(p,key)=='[');
        g_autoptr(Json) mapped=ARRAY();
        for(size_t j=0;!none && j<LEN(list);j++) {
            g_autoptr(Json) parts=(!n || many)?split_picks(json_object_get_string(AT(list,j)),options):REF(list);
            for(size_t k=0;k<LEN(parts);k++) {
                const char *opt=option(options,json_object_get_string(AT(parts,k)));
                if(!opt) return fail("not an option");
                gboolean used=FALSE;
                for(size_t t=0;t<LEN(mapped);t++) if(EQ(opt,json_object_get_string(AT(mapped,t)))) used=TRUE;
                if(!used) ADD(mapped,STR(opt));
            }
        }
        if(!many && LEN(mapped)>1) return fail("pick one option");
        const char *text=!LEN(mapped)&&!empty?"":n&&!many?json_object_get_string(AT(mapped,0)):encoded(mapped);
        PUT(p,key,STR(text));
    }
    if(has(p,"approval") && !EQ(s(p,"approval"),"explicit") && !EQ(s(p,"approval"),"routine"))
        return fail("approval must be explicit or routine");
    if(i && json_object_get_boolean(GET(i,"needs_review")) && has(p,"status") &&
        !EQ(s(p,"status"),"waiting") && !EQ(s(p,"status"),"dropped") && !EQ(s(p,"status"),s(i,"status")))
        return fail("An answer was withdrawn. Review the decision before continuing.");
    if(i && EQ(s(i,"kind"),"decision") && EQ(s(i,"owner"),"kostas") && !*s(i,"answer") && !routine(i,NULL) &&
        !EQ(s(i,"status"),"done") && !EQ(s(i,"status"),"dropped")) {
        if(!*s(p,"answer") && (EQ(s(p,"status"),"done") || EQ(s(p,"owner"),"agent") || !EQ(kind,"decision")))
            return fail("This decision needs an answer. Drop it to cancel the request.");
        if(EQ(s(p,"approval"),"routine") && EQ(req.author,"agent"))
            return fail("Only the board owner can allow timed defaults for an existing decision.");
    }
    if(EQ(kind,"decision") && !routine(i,p)) {
        PUT(p,"approval",STR("explicit")); PUT(p,"decide_by",NULL); PUT(p,"default_answer",STR(""));
    } else if(!EQ(kind,"decision") && EQ(after(i,p,"approval"),"routine")) {
        if(EQ(s(p,"approval"),"routine")) return fail("Only decisions have an approval policy.");
        PUT(p,"approval",STR("explicit"));
    }
    if(has(p,"decide_by") && GET(p,"decide_by") && !EQ(s(i,"decide_by"),s(p,"decide_by"))) {
        g_autofree char *date=time_value(s(p,"decide_by"),FALSE);
        PUT(p,"decide_by",date?STR(date):NULL);
    }
    gboolean defaulted=*after(i,p,"default_answer") || EQ(kind,"notice");
    if((defaulted || *s(p,"decide_by")) && !EQ(kind,"notice") && !EQ(kind,"review") && !EQ(kind,"decision"))
        return fail("only decisions, reviews and notices take a default or deadline");
    if(defaulted && EQ(after(i,p,"owner"),"kostas") && !has(p,"decide_by") && !*s(i,"decide_by") &&
       (!i || !EQ(kind,s(i,"kind")) || !EQ(s(i,"owner"),"kostas") || (*s(p,"default_answer") && !*s(i,"default_answer")))) {
        g_autoptr(Json) date=one_sql("SELECT datetime('now','+'||coalesce((SELECT value FROM settings WHERE key='asks.days'),3)||' days') AS at "
            "WHERE coalesce((SELECT value FROM settings WHERE key='asks.days'),'3')<>'0'");
        if(date) PUT(p,"decide_by",STR(s(date,"at")));
    }
    if(i && EQ(kind,"decision") && EQ(s(p,"owner"),"kostas") && EQ(s(i,"owner"),"agent") && !has(p,"answer")) {
        PUT(p,"answer",STR("")); PUT(p,"picks",STR(""));
    }
    return !req.failed;
}

static const char *editable[]={"project","title","body","kind","owner","status","area","priority","branch","session","sources","options","answer","approval","goal_id","default_answer","decide_by","pick","recommended","picks","for_person","acceptance","revision","merge_target","verification","remaining"};
#include "items_claims.h"
static void append_order(const char *id) {
    APPLY("WITH ordered AS MATERIALIZED(SELECT id,row_number() OVER(ORDER BY CASE WHEN id=?1 AND priority=1 THEN 0 WHEN id=?1 THEN 2 ELSE 1 END,"
        "rank IS NULL,rank,priority,id) n FROM items WHERE owner='agent' AND status IN " OPEN " AND project=(SELECT project FROM items WHERE id=?1)) "
        "UPDATE items SET rank=(SELECT n FROM ordered WHERE ordered.id=items.id) WHERE id IN (SELECT id FROM ordered) AND EXISTS"
        "(SELECT 1 FROM items WHERE id IN (SELECT id FROM ordered) AND rank IS NOT NULL AND id<>?1)",id);
}
static Json *create(Json *p) {
    if(*s(p,"answer") || *s(p,"picks")) { fail("File the item first, then answer the decision."); return NULL; }
    if(!normalize(p,NULL)) return NULL;
    g_autoptr(GString) sql=g_string_new("INSERT INTO items(ref");
    g_autoptr(GString) vals=g_string_new(") VALUES(?1");
    for(size_t n=0;n<G_N_ELEMENTS(editable);n++) {
        const char *key=editable[n];
        if(!has(p,key)) continue;
        g_string_append_printf(sql,",%s",key);
        g_string_append_printf(vals,",json_extract(?2,'$.%s')",key);
    }
    g_string_append(sql,vals->str); g_string_append(sql,") RETURNING id");
    const char *alphabet="23456789abcdefghjkmnpqrstuvwxyz";
    Json *created=NULL;
    for(int attempt=0;attempt<10 && !created;attempt++) {
        char ref[5]={0};
        for(int b=0;b<4;b++) ref[b]=alphabet[g_random_int_range(0,strlen(alphabet))];
        g_autoptr(Json) used=one_sql("SELECT 1 FROM items WHERE ref=?",ref);
        if(!used) {
            created=one_sql(sql->str,ref,encoded(p));
            if(!created) { db_fail(); return NULL; }
        }
    }
    if(!created) { fail("could not allocate item reference"); return NULL; }
    const char *id=s(created,"id");
    if(EQ(s(p,"status"),"done")) { APPLY("UPDATE items SET done_at=datetime('now') WHERE id=?",id); }
    else if(!EQ(s(p,"status"),"dropped")) { APPLY("UPDATE projects SET archived_at=NULL WHERE slug=? AND archived_at IS NOT NULL",s(p,"project")); }
    note(id,req.author,"created");
    if(EQ(s(p,"owner"),"agent")) append_order(id);
    return created;
}
static void mcp_fields(const char *id);
void items_create(void) {
    req.result=create(board.body);
    if(req.result) {
        if(EQ(s(board.body,"status"),"doing") && EQ(s(board.body,"owner"),"agent") && (!board.capturing || !LEN(GET(board.body,"waits_on")))) {
            g_autoptr(Json) i=one_sql("SELECT * FROM items WHERE id=?",s(req.result,"id"));
            if(!guard_agent(i,"doing",TRUE)) return;
        }
        if(board.capturing) mcp_fields(s(req.result,"id"));
    }
}

static void unblock(const char *id) {
    // A cross-project dependency never copies the other project's answer.
    g_autoptr(Json) waiters=rows_sql("SELECT w.id,w.owner,w.needs_review,w.status AS work_status,b.ref,b.status,b.member_touched,w.project=b.project AS same,b.answer "
        "FROM item_links l JOIN items w ON w.id=l.item_id JOIN items b ON b.id=l.blocker_id WHERE b.id=? AND (w.status='waiting' OR w.needs_review)",id);
    APPLY("DELETE FROM item_links WHERE blocker_id=?",id);
    for(size_t n=0;n<LEN(waiters);n++) {
        Json *w=AT(waiters,n);
        const char *wait=s(w,"id"),*answer=s(w,"answer");
        gboolean include=*answer && json_object_get_boolean(GET(w,"same"));
        if(include && *s(w,"member_touched")) { APPLY("UPDATE items SET member_touched=? WHERE id=?",s(w,"member_touched"),wait); }
        g_autofree char *what=g_strdup_printf("wb-%s was %s%s%s",s(w,"ref"),
            *answer?"answered":EQ(s(w,"status"),"done")?"finished":"dropped",include?": ":"",include?answer:"");
        g_autoptr(Json) resolved=one_sql("INSERT INTO item_resolutions(item_id,blocker_id,outcome,answer) VALUES(?,?,?,?) RETURNING id",
            wait,id,*answer?"answered":s(w,"status"),what);
        if(!resolved) { db_fail(); return; }
        g_autoptr(Json) left=one_sql("SELECT 1 FROM item_links l JOIN items i ON l.blocker_id=i.id "
            "WHERE l.item_id=? AND i.status IN " OPEN " AND i.answer='' LIMIT 1",wait);
        if(!left) {
            if(json_object_get_boolean(GET(w,"needs_review")) && !EQ(s(w,"work_status"),"waiting")) {
                APPLY("UPDATE items SET needs_review=0,version=version+1 WHERE id=?",wait);
                g_autofree char *msg=g_strconcat(what,". Review this change before continuing.",NULL);
                note(wait,"workbench",msg);
                continue;
            }
            APPLY("UPDATE items SET status='todo',needs_review=0,version=version+1,updated_at=datetime('now') WHERE id=?",wait);
            APPLY("DELETE FROM item_links WHERE item_id=?",wait);
            note(wait,"workbench","status: waiting → todo");
            if(EQ(s(w,"owner"),"agent"))
                APPLY("INSERT INTO resume_requests(item_id,resolution,auto) SELECT ?,?,"
                    "EXISTS(SELECT 1 FROM settings WHERE key='agents.on' AND json_extract(value,'$')=1) AND "
                    "EXISTS(SELECT 1 FROM settings WHERE key='agents.unblocked' AND json_extract(value,'$')='send')",wait,s(resolved,"id"));
        }
        g_autofree char *msg=g_strconcat(left?"":"Unblocked: ",what,left?". Still waiting.":"",NULL);
        note(wait,"workbench",msg);
    }
}
static void revoke_answer(Json *decision) {
    const char *id=s(decision,"id");
    g_autoptr(Json) rows=rows_sql("SELECT DISTINCT w.id,w.status,w.status='doing' OR EXISTS "
        "(SELECT 1 FROM runs WHERE item_id=w.id AND ended_at IS NULL) AS started "
        "FROM item_resolutions r JOIN items w ON w.id=r.item_id WHERE r.blocker_id=? AND r.outcome='answered' AND r.revoked_at IS NULL",id);
    APPLY("UPDATE item_resolutions SET revoked_at=datetime('now') WHERE blocker_id=? AND revoked_at IS NULL",id);
    g_autofree char *message=g_strdup_printf("Answer withdrawn on wb-%s.",s(decision,"ref"));
    for(size_t n=0;n<LEN(rows);n++) {
        Json *row=AT(rows,n);
        const char *wait=s(row,"id"),*status=s(row,"status");
        APPLY("UPDATE resume_requests SET state='cancelled' WHERE item_id=? AND state='pending'",wait);
        const char *next=" Review any work already delivered.";
        if(!EQ(status,"done") && !EQ(status,"dropped")) {
            APPLY("INSERT OR IGNORE INTO item_links(item_id,blocker_id) VALUES(?,?)",wait,id);
            if(json_object_get_boolean(GET(row,"started"))) {
                APPLY("UPDATE items SET needs_review=1,version=version+1 WHERE id=?",wait);
                APPLY("UPDATE runs SET error=? WHERE item_id=? AND ended_at IS NULL AND error=''",message,wait);
                next=" Pause this work and review the decision before continuing.";
            } else {
                APPLY("UPDATE items SET status='waiting',version=version+1,updated_at=datetime('now') WHERE id=?",wait);
                next=" Waiting for a new answer.";
            }
        }
        g_autofree char *line=g_strconcat(message,next,NULL);
        note(wait,"workbench",line);
    }
}
static const char *shown(const char *v) { return *v?v:"—"; }
static void update(Json *i,Json *patch) {
    if(!normalize(patch,i)) return;
    g_autoptr(GString) sql=g_string_new("UPDATE items SET updated_at=datetime('now'),version=version+1");
    g_autoptr(GString) history=g_string_new(NULL);
    const char *id=s(i,"id");
    gboolean status=FALSE,answered=FALSE;
    for(size_t j=0;j<G_N_ELEMENTS(editable);j++) {
        const char *k=editable[j];
        if(!has(patch,k) || json_object_equal(GET(i,k),GET(patch,k))) continue;
        const char *before=s(i,k),*value=s(patch,k);
        g_string_append_printf(sql,",%s=json_extract(?1,'$.%s')",k,k);
        if(EQ(k,"status")) status=TRUE;
        if(EQ(k,"answer") && *value) answered=TRUE;
        if(EQ(k,"picks")) continue;
        if(history->len) g_string_append(history," · ");
        if(EQ(k,"body")) g_string_append(history,"body edited");
        else if(EQ(k,"options") || EQ(k,"recommended")) {
            g_autoptr(Json) options=parsed_array(value);
            g_autofree char *line=joined(options," | ");
            g_string_append_printf(history,"%s: %s",k,shown(line));
        } else if(EQ(k,"pick")) g_string_append(history,EQ(value,"many")?"pick: several":"pick: one");
        else if(EQ(k,"decide_by")) {
            g_autofree char *date=*value?day_label(value):g_strdup("none");
            g_string_append_printf(history,"deadline: %s",date);
        } else if(EQ(k,"default_answer")) {
            g_autofree char *text=default_text(value,EQ(after(i,patch,"pick"),"many"));
            g_string_append_printf(history,"default: %s",shown(text));
        } else if(EQ(k,"goal_id")) {
            g_autoptr(Json) old=one_sql("SELECT title FROM goals WHERE id=?",before);
            g_autoptr(Json) next=one_sql("SELECT title FROM goals WHERE id=?",value);
            g_string_append_printf(history,"goal: %s → %s",shown(s(old,"title")),shown(s(next,"title")));
        } else g_string_append_printf(history,"%s: %s → %s",k,shown(before),shown(value));
    }
    if(!history->len && !has(patch,"picks")) return;
    gboolean done=status && (EQ(s(patch,"status"),"done") || EQ(s(patch,"status"),"dropped"));
    if(has(patch,"answer") && !*s(patch,"answer")) g_string_append(sql,",answer_source=''");
    if(status) g_string_append(sql,done?",done_at=datetime('now')":",done_at=NULL");
    if(done || EQ(s(patch,"owner"),"kostas") || !EQ(after(i,patch,"project"),s(i,"project"))) g_string_append(sql,",rank=NULL");
    g_string_append(sql," WHERE id=?2");
    APPLY(sql->str,encoded(patch),id);
    if(req.failed) return;
    if(history->len) note(id,req.author,history->str);
    if((status && !EQ(s(patch,"status"),"doing")) || !EQ(after(i,patch,"owner"),s(i,"owner")) || !EQ(after(i,patch,"project"),s(i,"project")))
        APPLY("UPDATE work_attempts SET ended_at=datetime('now') WHERE item_id=? AND ended_at IS NULL",id);
    if((status && !EQ(s(patch,"status"),"todo")) || !EQ(after(i,patch,"owner"),s(i,"owner")) || !EQ(after(i,patch,"project"),s(i,"project")))
        APPLY("UPDATE resume_requests SET state='cancelled' WHERE item_id=? AND state='pending'",id);
    if(status && EQ(s(i,"status"),"waiting")) { APPLY("DELETE FROM item_links WHERE item_id=?",id); }
    if(done || answered) unblock(id);
    if(EQ(s(patch,"priority"),"1") && !EQ(s(i,"priority"),"1") && EQ(after(i,patch,"owner"),"agent")) append_order(id);
}
void items_edit(void) {
    if(has(board.body,"answer") || has(board.body,"picks") || has(board.body,"answer_source")) {
        fail("Use Answer or Change answer to record a decision."); return;
    }
    g_autoptr(Json) i=board.capturing && *s(board.body,"_next")?next_for_agent(s(board.body,"_next")):item(req.p[3]);
    if(!i) return;
    const char *status=s(board.body,"status");
    gboolean reopen=!board.capturing && EQ(status,"todo") && (EQ(s(i,"status"),"done") || EQ(s(i,"status"),"dropped"));
    if(!board.capturing && has(board.body,"version") && !EQ(s(i,"version"),s(board.body,"version"))) {
        fail("The task changed. Read the latest version before retrying."); return;
    }
    if(!reopen && (board.capturing || *status || has(board.body,"owner") || has(board.body,"project") ||
        has(board.body,"session") || has(board.body,"branch")) && !guard_agent(i,status,FALSE)) return;
    if(board.capturing && *s(board.body,"note")) note(s(i,"id"),req.author,s(board.body,"note"));
    update(i,board.body);
    if(!req.failed && board.capturing) mcp_fields(s(i,"id"));
    req.result=detail(s(i,"id"),FALSE);
}

static void draft(const char *id) {
    g_autoptr(Json) i=one_sql("SELECT * FROM items WHERE id=? AND kind='decision' AND answer_source='human' AND trim(answer)<>'' AND member_touched=''",id);
    if(!i) return;
    const char *title=s(i,"title"),*answer=s(i,"answer");
    g_autofree char *flat=replace_all(title,"\\s+"," ");
    g_autofree char *topic=replace_all(g_strstrip(flat),"(?i)^(decide|choose|pick)\\s*(:|\\s-\\s)\\s*","");
    g_autofree char *question=replace_all(topic,"(?i)^(decide|choose|pick)\\s+(whether|if|on)\\s+","Whether ");
    g_autofree char *q=replace_all(question,"(?i)^(decide|choose|pick)\\s+","");
    g_autofree char *upper=*q?g_utf8_strup(q,g_utf8_next_char(q)-q):g_strdup("");
    g_autofree char *clean=replace_all(answer,"(?i)\\s*\\((recommended|προτείνεται)\\)","");
    g_autofree char *single=replace_all(clean,"\\s+"," ");
    g_autofree char *a=replace_all(g_strstrip(single),"^\\(?\\d+\\)\\s*","");
    g_autofree char *line=g_strdup_printf("%s%s%s%s",upper,*q?g_utf8_next_char(q):q,*q && strchr("?;:",q[strlen(q)-1])?" ":": ",a);
    if(g_utf8_strlen(line,-1)>400) { *g_utf8_offset_to_pointer(line,399)=0; char *longer=g_strconcat(g_strchomp(line),"…",NULL); g_free(line); line=longer; }
    g_autoptr(Json) existing=one_sql("SELECT id,from_answer FROM rulings WHERE item_id=? AND origin='answer' ORDER BY id LIMIT 1",id);
    if(!existing) {
        APPLY("INSERT INTO rulings(project,text,item_id,item_ref,question,origin,from_answer,drafted,author) "
              "VALUES(?,?,?,?,?,'answer',?,1,?)",s(i,"project"),line,id,s(i,"ref"),title,answer,req.author);
    } else if(!EQ(s(existing,"from_answer"),answer)) {
        APPLY("UPDATE rulings SET text=?,question=?,from_answer=?,drafted=1,retired_at=NULL,author=?,updated_at=datetime('now') WHERE id=?",
              line,title,answer,req.author,s(existing,"id"));
    }
}
static gboolean answer_patch(Json *i,Json *patch,Json *raw) {
    g_autoptr(Json) options=parsed_array(s(i,"options"));
    gboolean many=EQ(s(i,"pick"),"many") && LEN(options);
    gboolean array=json_object_is_type(raw,json_type_array);
    g_autoptr(Json) values=array?choices(raw,TRUE):NULL;
    g_autofree char *text=array?joined(values,"; "):trim(raw?json_object_get_string(raw):"");
    if(many) {
        gboolean none=!array && none_of_them(text);
        if(!array) values=split_picks(text,options);
        if(!none && !LEN(values) && !array) return fail("empty answer");
        g_autoptr(Json) mapped=ARRAY();
        for(size_t n=0;!none && n<LEN(values);n++) {
            const char *opt=option(options,json_object_get_string(AT(values,n)));
            if(!opt) {
                if(array && LEN(values)>1) return fail("not an option");
                PUT(patch,"answer",STR(text)); PUT(patch,"picks",STR(""));
                return TRUE;
            }
            gboolean used=FALSE;
            for(size_t k=0;k<LEN(mapped);k++) if(EQ(opt,json_object_get_string(AT(mapped,k)))) used=TRUE;
            if(!used) ADD(mapped,STR(opt));
        }
        g_autofree char *line=joined(mapped,"; ");
        PUT(patch,"answer",STR(*line?line:"None of them"));
        PUT(patch,"picks",STR(encoded(mapped)));
    } else {
        if(!*text) return fail("empty answer");
        const char *opt=option(options,text);
        PUT(patch,"answer",STR(opt?opt:text));
    }
    return TRUE;
}
#define DUE "owner='kostas' AND status IN " OPEN " AND decide_by<=datetime('now') AND (kind IN('notice','review') OR (kind='decision' AND approval='routine' AND answer='')) AND (default_answer<>'' OR kind='notice') AND NOT EXISTS (SELECT 1 FROM item_links WHERE item_id=items.id)"
static sqlite3_int64 cursor;
int items_next(void) {
    if(run_sql("BEGIN IMMEDIATE")<0) { cursor=0; return 0; }
    g_autofree char *last=g_strdup_printf("%"G_GINT64_FORMAT,(gint64)cursor);
    g_autoptr(Json) i=one_sql("SELECT id FROM items WHERE " DUE " AND id>? ORDER BY id LIMIT 1",last);
    if(!i) { run_sql("ROLLBACK"); cursor=0; return 0; }
    cursor=json_object_get_int64(GET(i,"id"));
    req.author="board";
    return 1;
}
static void resolve_ask(Json *i,const char *action,Json *input) {
    gboolean due=EQ(action,"due");
    if(!i) return;
    const char *id=s(i,"id"),*kind=s(i,"kind");
    gboolean decision=EQ(kind,"decision");
    g_autoptr(Json) p=NEW();
    if(EQ(action,"answer")) {
        if(!decision || !EQ(s(i,"owner"),"kostas") || *s(i,"answer") || EQ(s(i,"status"),"done") || EQ(s(i,"status"),"dropped")) {
            fail("Only an open decision can be answered."); return;
        }
        if(json_object_get_boolean(GET(input,"shortcut")) && !routine(i,NULL)) {
            fail("Open this decision and choose an answer."); return;
        }
        Json *a=GET(input,"answer");
        if(!json_object_is_type(a,json_type_array) && !json_object_is_type(a,json_type_string)) {
            fail("Give an answer or a list of choices."); return;
        }
        if(json_object_is_type(a,json_type_array)) for(size_t k=0;k<LEN(a);k++)
            if(!json_object_is_type(AT(a,k),json_type_string) || !*json_object_get_string(AT(a,k))) { fail("Empty option."); return; }
    }
    if(EQ(action,"object") && !EQ(kind,"review") && !EQ(kind,"notice")) { fail("Only reviews and notices accept objections."); return; }
    if(due && decision && !routine(i,NULL)) {
        APPLY("UPDATE items SET approval='explicit',decide_by=NULL,default_answer='' WHERE id=?",id);
        return;
    }
    if(EQ(action,"agents-ok")) {
        APPLY("UPDATE items SET member_touched='' WHERE id=?",id);
        note(id,req.author,"OK for agents: what a member wrote here may reach an agent");
    } else if(EQ(action,"reopen")) {
        if(decision && EQ(s(i,"owner"),"kostas") && !EQ(s(i,"status"),"done") && !EQ(s(i,"status"),"dropped")) {
            req.result=detail(id,FALSE); return;
        }
        if(!decision || !*s(i,"answer")) { fail("no decision answer to take back"); return; }
        g_autofree char *msg=g_strconcat("Answer taken back: ",s(i,"answer"),NULL);
        note(id,req.author,msg);
        PUT(p,"owner",STR("kostas")); PUT(p,"status",STR("todo")); PUT(p,"answer",STR("")); PUT(p,"picks",STR(""));
        update(i,p);
        revoke_answer(i);
        APPLY("UPDATE rulings SET retired_at=coalesce(retired_at,datetime('now')),from_answer='',updated_at=datetime('now') WHERE item_id=? AND origin='answer'",id);
    } else {
        if(due) {
            g_autofree char *v=default_text(s(i,"default_answer"),EQ(s(i,"pick"),"many"));
            g_autofree char *date=day_label(s(i,"decide_by"));
            gboolean review=EQ(kind,"review") && EQ(v,"No objections");
            g_autofree char *msg=g_strconcat("No answer by ",date,review?": closed with no objections":
                *v?": went ahead with ":": closed as seen",review?"":v,NULL);
            note(id,req.author,msg);
        }
        if(EQ(action,"ack") || (due && !decision)) {
            if(!EQ(kind,"review") && !EQ(kind,"notice")) { fail("only reviews and notices can be acknowledged"); return; }
            if(!due) note(id,req.author,EQ(kind,"review")?"No objections":"Got it");
            PUT(p,"status",STR("done"));
        } else {
            gboolean object=EQ(action,"object");
            if(object) {
                g_autofree char *text=trim(field(input,"text"));
                if(!*text) { fail("say what you object to"); return; }
                g_autofree char *msg=g_strconcat("Objection: ",text,NULL);
                note(id,req.author,msg);
            } else {
                Json *raw=due?GET(i,"default_answer"):GET(input,"answer");
                g_autoptr(Json) defaults=due && EQ(s(i,"pick"),"many") && *s(i,"default_answer")=='['?
                    parsed_array(s(i,"default_answer")):NULL;
                if(!answer_patch(i,p,defaults?defaults:raw)) {
                    // Legacy rows may contain choices which have since disappeared.
                    if(!due || !defaults) return;
                    g_clear_pointer(&req.failed,g_free);
                    g_autofree char *old=default_text(s(i,"default_answer"),TRUE);
                    PUT(p,"answer",STR(old));
                }
            }
            g_autoptr(Json) linked=decision?one_sql("SELECT 1 FROM item_links l JOIN items w ON w.id=l.item_id "
                "WHERE l.blocker_id=? AND (w.status='waiting' OR w.needs_review) LIMIT 1",id):NULL;
            PUT(p,"owner",STR("agent"));
            PUT(p,"status",STR(linked?"done":!object && EQ(s(i,"status"),"doing")?"doing":"todo"));
        }
        if(decision)
            APPLY("UPDATE items SET answer_source=? WHERE id=?",due?"default":EQ(req.author,"agent")?"reported":"human",id);
        update(i,p);
        APPLY("UPDATE items SET decide_by=NULL WHERE id=?",id);
    }
    if(decision && !req.failed) draft(id);
    if(!due) req.result=detail(id,EQ(action,"agents-ok"));
}
void items_ask(const char *name,size_t n) {
    g_autofree char *action=g_strndup(name,n);
    gboolean due=EQ(action,"due");
    g_autofree char *due_id=due?g_strdup_printf("%"G_GINT64_FORMAT,(gint64)cursor):NULL;
    g_autoptr(Json) i=due?one_sql("SELECT * FROM items WHERE id=?",due_id):item(req.p[3]);
    resolve_ask(i,action,board.body);
}
// Answer-and-launch belongs to the activity handler's transaction. Share
// validation, history and draft creation without committing or sending a reply.
int items_agent_answer(const char *id,int object) {
    if(req.p || !id || sqlite3_get_autocommit(board.db)) return 0;
    g_autoptr(Json) i=one_sql("SELECT * FROM items WHERE id=?",id);
    req.author=!EMPTY(board.author)?board.author:"kostas";
    g_autoptr(Json) objection=NEW();
    if(object) PUT(objection,"text",REF(GET(board.body,"object")));
    resolve_ask(i,object?"object":"answer",object?objection:board.body);
    int ok=!req.failed && req.result;
    json_object_put(req.result);
    g_free(req.failed);
    memset(&req,0,sizeof req);
    return ok;
}
void items_assign(const char *name,size_t n) {
    g_autofree char *action=g_strndup(name,n);
    g_autoptr(Json) i=item(req.p[3]);
    if(!i) return;
    const char *id=s(i,"id");
    if(EQ(s(i,"status"),"done") || EQ(s(i,"status"),"dropped")) { fail("item is closed"); return; }
    if(EQ(action,"take") || EQ(action,"release")) {
        g_autoptr(Json) before=detail(id,FALSE);
        const char *holder=s(before,"taken_by");
        gboolean take=EQ(action,"take");
        gboolean over=take && json_object_get_boolean(GET(board.body,"over"));
        if(over) {
            g_autoptr(Json) active=one_sql("SELECT 1 FROM runs WHERE item_id=? AND ended_at IS NULL",id);
            if(active) { fail("Stop the run and wait for confirmation before taking over."); return; }
        }
        if(take) {
            g_autoptr(Json) attempt=one_sql("SELECT person FROM work_attempts WHERE item_id=? AND ended_at IS NULL",id);
            if(attempt && !EQ(s(attempt,"person"),person()) && !(over && EQ(person(),"kostas"))) {
                fail("An agent holds this task. Request a handoff first."); return;
            }
            if(attempt && over) {
                APPLY("UPDATE work_attempts SET ended_at=datetime('now') WHERE item_id=? AND ended_at IS NULL",id);
                APPLY("UPDATE items SET session='',session_provider='',session_device='',alive_at=NULL,version=version+1,"
                    "status=CASE WHEN EXISTS (SELECT 1 FROM item_links WHERE item_id=?1) THEN 'waiting' ELSE 'todo' END WHERE id=?1",id);
                note(id,req.author,"The previous assignment was released for handoff.");
            }
        }
        if(*holder && !EQ(holder,person()) && (take?!json_object_get_boolean(GET(board.body,"over")):!EQ(person(),"kostas"))) {
            fail("someone else has this item"); return;
        }
        if((take && !EQ(holder,person())) || (!take && *holder)) {
            APPLY("UPDATE items SET taken_by=?1,taken_at=CASE WHEN ?1<>'' THEN datetime('now') END WHERE id=?2",take?person():"",id);
            note(id,req.author,take?"Took it":"Let it go");
        }
    } else {
        if(!EQ(s(i,"owner"),"kostas")) { fail("already with the agent"); return; }
        if(EQ(action,"defer")) {
            g_autofree char *until=time_value(has(board.body,"until")?s(board.body,"until"):"tomorrow",TRUE);
            if(req.failed) return;
            if(!EQ(s(i,"deferred_until"),until?until:"")) {
                APPLY("UPDATE items SET deferred_until=? WHERE id=?",until,id);
                g_autofree char *date=until?day_label(until):NULL;
                g_autofree char *msg=until?g_strconcat("Deferred until ",date,NULL):g_strdup("Back in the queue");
                note(id,req.author,msg);
            }
        } else {
            APPLY("UPDATE items SET decide_by=NULL,deferred_until=NULL WHERE id=?",id);
            g_autoptr(Json) patch=NEW();
            PUT(patch,"owner",STR("agent")); PUT(patch,"status",STR("todo"));
            update(i,patch);
            g_autofree char *text=trim(field(board.body,"text"));
            g_autofree char *msg=g_strconcat("Given back to the agent: ",*text?text:"You decide, with your recommendation.",NULL);
            note(id,req.author,msg);
        }
    }
    req.result=detail(id,FALSE);
}

#include "items_views.h"
#include "items_media.h"
#include "items_links.h"
#include "items_check.h"

// The run/landing bindings use the same item projection as the item routes.
Json *items_full(const char *id) {
    Json *result=detail(id,FALSE);
    if(req.failed) g_clear_pointer(&req.failed,g_free);
    return result;
}
