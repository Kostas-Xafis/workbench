#pragma once
static Json *goal_index(const char *project) {
    Json *index=NEW();
    g_autoptr(Json) rows=rows_sql(GOAL_RANK "SELECT i.ref,r.id goal_id,r.title goal,r.pos rank,r.due FROM ranked r JOIN items i ON i.goal_id=r.id "
        "WHERE (?1='' OR i.project=?1)",project);
    for(size_t n=0;n<LEN(rows);n++) {
        Json *g=AT(rows,n);
        PUT(index,s(g,"ref"),REF(g));
        DROP(g,"ref"); PUT(g,"active",BOOL(EQ(s(g,"rank"),"1")));
    }
    return index;
}
static void write_goal(void) {
    Json *p=board.body;
    gboolean add=EQ(board.method,"POST");
    g_autoptr(Json) old=add?NULL:one_sql("SELECT * FROM goals WHERE id=?",req.p[3]);
    if(!add && !old) { fail("no such goal"); return; }
    const char *project=s(add?p:old,"project");
    g_autoptr(Json) check=one_sql("SELECT 1 FROM projects WHERE slug=?",project);
    if(!check) { fail("no such project"); return; }
    g_autofree char *title=trim(after(old,p,"title")),*body=trim(after(old,p,"body")),*due=trim(after(old,p,"due"));
    if(!*title || g_utf8_strlen(title,-1)>200) { fail("a goal needs a title of up to 200 characters"); return; }
    if(*due) {
        int y,m,d;
        if(strlen(due)!=10 || sscanf(due,"%4d-%2d-%2d",&y,&m,&d)!=3 || y<1 || y>9999 || m<1 || m>12 || d<1 || d>31 || !g_date_valid_dmy(d,m,y)) {
            fail("the target date is YYYY-MM-DD"); return;
        }
    }
    const char *status=add?"open":after(old,p,"status");
    gboolean active=json_object_get_boolean(GET(p,"active"));
    if(!EQ(status,"open") && (active || (!EQ(status,"dropped") && !EQ(status,"done")))) { fail("invalid goal status"); return; }
    g_autoptr(Json) changed=add?one_sql("INSERT INTO goals(project,title,body,due,sort) VALUES(?1,?2,?3,?4,"
        "(SELECT coalesce(max(sort),0)+1 FROM goals WHERE project=?1)) RETURNING id",project,title,body,due):
        one_sql("UPDATE goals SET title=?1,body=?2,due=?3,status=?4,updated_at=datetime('now'),"
            "done_at=CASE WHEN ?4='open' THEN NULL WHEN status<>?4 THEN datetime('now') ELSE done_at END WHERE id=?5 RETURNING id",
            title,body,due,status,req.p[3]);
    if(!changed) { db_fail(); return; }
    const char *id=s(changed,"id");
    if(active) { APPLY("UPDATE goals SET active=(id=?1) WHERE project=?2",id,project); }
    else if(!EQ(status,"open") || has(p,"active")) { APPLY("UPDATE goals SET active=0 WHERE id=?",id); }
    int move=json_object_get_int(GET(p,"move"));
    if(move || has(p,"position")) {
        g_autoptr(Json) ordered=rows_sql("SELECT id FROM goals WHERE project=? AND status='open' ORDER BY sort,id",project);
        int count=(int)LEN(ordered),from=0;
        while(from<count && !EQ(s(AT(ordered,from),"id"),id)) ++from;
        if(from==count) { fail("only an open goal can be moved"); return; }
        gint64 target=move?from+(move>0?1:-1):MAX(1,json_object_get_int64(GET(p,"position")))-1;
        int to=CLAMP(target,0,count-1);
        for(int k=0;k<count;k++) {
            int source=k==to?from:k>=from && k<to?k+1:k<=from && k>to?k-1:k;
            g_autofree char *rank=g_strdup_printf("%d",k+1);
            APPLY("UPDATE goals SET sort=? WHERE id=?",rank,s(AT(ordered,source),"id"));
        }
    }
}
void items_goals(void) {
    if(EQ(board.path,"/api/goals/items")) { req.result=goal_index(param("project")); return; }
    if(EQ(board.method,"POST") || EQ(board.method,"PATCH")) write_goal();
    if(req.failed) return;
    req.result=rows_sql(GOAL_RANK "SELECT g.*,coalesce(r.pos=1,0) is_active FROM goals g LEFT JOIN ranked r ON g.id=r.id "
        "WHERE (?1='' OR g.project=?1) ORDER BY project,sort,g.id",param("project"));
    for(size_t j=0;j<LEN(req.result);j++) {
        Json *g=AT(req.result,j);
        PUT(g,"is_active",BOOL(json_object_get_boolean(GET(g,"is_active"))));
        Json *stats=one_sql("SELECT count(*) total,count(*) FILTER(WHERE status='done') done,count(*) FILTER(WHERE status IN " OPEN ") open,"
            "count(*) FILTER(WHERE status IN " OPEN " AND owner='kostas' AND kind<>'notice') mine FROM items WHERE goal_id=? AND status<>'dropped'",s(g,"id"));
        if(!stats) { db_fail(); return; }
        PUT(stats,"blockers",rows_sql("SELECT ref,title,kind,owner,status,priority,CASE WHEN owner='kostas' THEN owner ELSE 'waiting' END why "
             "FROM items WHERE goal_id=? AND status IN " OPEN " AND ((owner='kostas' AND kind<>'notice') OR (owner='agent' AND status='waiting')) "
             "ORDER BY priority,CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,id",s(g,"id")));
        PUT(g,"stats",stats);
    }
}
void items_rulings(void) {
    gboolean add=EQ(board.method,"POST");
    if(!add && !EQ(board.method,"PATCH")) { req.result=rows_sql("SELECT * FROM rulings ORDER BY coalesce(retired_at,''),updated_at DESC,id DESC"); return; }
    Json *p=board.body;
    g_autoptr(Json) before=add?NULL:one_sql("SELECT * FROM rulings WHERE id=?",req.p[3]);
    if(!add && !before) { fail("no such ruling"); return; }
    g_autofree char *text=replace_all(after(before,p,"text"),"\\s+"," ");
    g_strstrip(text);
    if(!*text || g_utf8_strlen(text,-1)>400 || strpbrk(text,"\r\n")) { fail("a ruling is one line, up to 400 characters"); return; }
    const char *project=after(before,p,"project");
    g_autoptr(Json) check=one_sql("SELECT 1 FROM projects WHERE slug=?",project);
    if(!check) { fail("no such project"); return; }
    g_autoptr(Json) i=*s(p,"item")?item(s(p,"item")):NULL;
    if(req.failed) return;
    if(add) {
        if(!req.failed) req.result=one_sql("INSERT INTO rulings(project,text,item_id,item_ref,question,author) VALUES(?,?,?,?,?,?) RETURNING *",
            project,text,i?s(i,"id"):NULL,s(i,"ref"),s(i,"title"),req.author);
    } else {
        if(has(p,"item")) {
            APPLY("UPDATE rulings SET item_id=?,item_ref=?,question=? WHERE id=?",i?s(i,"id"):NULL,s(i,"ref"),s(i,"title"),req.p[3]);
        }
        req.result=one_sql("UPDATE rulings SET project=?1,text=?2,author=coalesce(?3,author),drafted=CASE WHEN ?3 IS NULL THEN drafted ELSE 0 END,"
        "retired_at=CASE ?4 WHEN '1' THEN coalesce(retired_at,datetime('now')) WHEN '0' THEN NULL ELSE retired_at END,updated_at=datetime('now') WHERE id=?5 RETURNING *",
        project,text,has(p,"text")?req.author:NULL,has(p,"retired")?(json_object_get_boolean(GET(p,"retired"))?"1":"0"):NULL,req.p[3]);
    }
}
void items_search(void) {
    const char *project=param("project");
    g_autofree char *q=trim(param("q"));
    req.result=NEW();
    if(!*q) {
        PUT(req.result,"items",ARRAY()); PUT(req.result,"reports",ARRAY()); PUT(req.result,"links",ARRAY());
        PUT(req.result,"rulings",ARRAY()); PUT(req.result,"goals",ARRAY());
        return;
    }
    PUT(req.result,"items",matching_items(q,TRUE));
    PUT(req.result,"links",rows_sql("SELECT id,project,label,url,grp,icon_url FROM links WHERE (?1='' OR project IN('',?1)) AND "
        "(label LIKE '%'||?2||'%' OR url LIKE '%'||?2||'%' OR grp LIKE '%'||?2||'%')" IN_SCOPE("?3") "ORDER BY label LIMIT CASE WHEN ?3='kostas' THEN 10 ELSE -1 END",project,q,person()));
    PUT(req.result,"goals",rows_sql("SELECT * FROM goals WHERE (?1='' OR project=?1) AND (title LIKE '%'||?2||'%' OR body LIKE '%'||?2||'%')" IN_SCOPE("?3") "ORDER BY project,sort,id LIMIT CASE WHEN ?3='kostas' THEN 10 ELSE -1 END",project,q,person()));
    PUT(req.result,"rulings",rows_sql("SELECT * FROM rulings WHERE retired_at IS NULL AND (?1='' OR project=?1) AND "
        "(text||' '||question||' wb-'||item_ref) LIKE '%'||?2||'%'" IN_SCOPE("?3") "ORDER BY updated_at DESC,id DESC LIMIT CASE WHEN ?3='kostas' THEN 10 ELSE -1 END",project,q,person()));
    PUT(req.result,"reports",rows_sql("SELECT r.*,v.n AS version,CASE WHEN instr(lower(v.text),lower(?2))=0 THEN '' ELSE "
        "substr(v.text,max(1,instr(lower(v.text),lower(?2))-60),140+length(?2)) END snippet FROM reports r JOIN report_versions v ON v.report_id=r.id "
        "AND v.n=(SELECT MAX(n) FROM report_versions WHERE report_id=r.id) WHERE (?1='' OR r.project=?1) AND "
        "(r.title LIKE '%'||?2||'%' OR r.name LIKE '%'||?2||'%' OR v.text LIKE '%'||?2||'%')" IN_SCOPE("?3") "ORDER BY r.updated_at DESC LIMIT CASE WHEN ?3='kostas' THEN 10 ELSE -1 END",project,q,person()));
}
void items_today(void) {
    gboolean catchup=EQ(board.path,"/api/catchup");
    const char *project=catchup?"":param("project");
    if(catchup && EQ(board.method,"PUT")) {
        g_autoptr(Json) time=one_sql("SELECT min(datetime(?,'+1 second'),datetime('now','+1 second')) until",s(board.body,"until"));
        if(!*s(time,"until")) { fail("until must be a date and time"); return; }
        APPLY("INSERT INTO settings(key,value) VALUES('catchup.'||?1,json_quote(?2)) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now') WHERE ?2>json_extract(settings.value,'$')",person(),s(time,"until"));
    }
    req.result=catchup?one_sql("SELECT max(datetime('now','-14 days'),coalesce((SELECT json_extract(value,'$') FROM settings WHERE key='catchup.'||?),datetime('now','-1 day'))) since",person()):
      one_sql("SELECT coalesce(datetime(?),datetime('now','-1 day')) since",param("since"));
    if(!req.result || EQ(board.method,"PUT")) return;
    const char *since=s(req.result,"since");
    Json *done=rows_sql("SELECT id,ref,project,title,kind,branch,done_at FROM items WHERE status='done' AND owner='agent' AND done_at>=?1 "
        "AND (project=?2 OR (?2='' AND project IN(SELECT slug FROM projects WHERE archived_at IS NULL))) ORDER BY done_at DESC,id DESC",since,project);
    for(size_t j=0;j<LEN(done);j++) {
        Json *i=AT(done,j);
        g_autoptr(Json) line=one_sql("SELECT text FROM notes WHERE item_id=? AND text<>'created' AND text NOT LIKE '% → %' AND author<>'workbench' ORDER BY id DESC LIMIT 1",s(i,"id"));
        g_autofree char *text=g_utf8_substring(s(line,"text"),0,MIN(200,g_utf8_strlen(s(line,"text"),-1)));
        text[strcspn(text,"\r\n")]=0;
        PUT(i,"outcome",STR(text)); PUT(i,"note",STR(text));
        PUT(i,"pics",rows_sql("SELECT id,caption,width,height FROM images WHERE item_id=? ORDER BY id",s(i,"id")));
    }
    PUT(req.result,"done",done);
    if(catchup) return;
    PUT(req.result,"project",STR(project));
    PUT(req.result,"reports",rows_sql("SELECT r.id,r.project,r.title,r.grp,r.updated_at,(SELECT MAX(n) FROM report_versions WHERE report_id=r.id) version "
        "FROM reports r WHERE r.updated_at>=?1 AND r.name NOT LIKE 'day-%' AND (project=?2 OR (?2='' AND project IN(SELECT slug FROM projects WHERE archived_at IS NULL))) "
        "ORDER BY r.updated_at DESC,r.id DESC",since,project));
}

#include "items_queue.h"

static void queue_entry(Json *i,Json *goals) {
    decorate(i,TRUE,FALSE);
    if(json_object_get_int(GET(i,"unblocks"))>0) {
        g_autoptr(Json) target=one_sql("SELECT w.title FROM item_links l JOIN items w ON w.id=l.item_id"
            " WHERE l.blocker_id=? AND w.project=? ORDER BY l.created_at,w.id LIMIT 1",s(i,"id"),s(i,"project"));
        if(target) PUT(i,"unblocks_title",REF(GET(target,"title")));
    }
    gboolean notice=EQ(s(i,"kind"),"notice");
    PUT(i,"notice",BOOL(notice)); PUT(i,"goal",REF(GET(goals,s(i,"ref"))));
    PUT(i,"group",NULL); PUT(i,"where",NULL); PUT(i,"minutes",NULL);
    const char *raw=s(i,"body");
    g_autofree char *clean=strchr(raw,'\r')?replace_all(raw,"\r\n?","\n"):NULL;
    const char *body=clean?clean:raw;
    if(!notice && !EQ(s(i,"kind"),"review") && !EQ(s(i,"kind"),"decision")) {
        PUT(i,"where",STR(place(s(i,"title"),body)));
        PUT(i,"minutes",duration(body));
    }
    Json *steps=ARRAY();
    if(EQ(s(i,"kind"),"check")) {
        g_auto(GStrv) lines=g_strsplit(body,"\n",-1);
        gboolean fence=FALSE;
        for(int k=0;lines[k];k++) {
            const char *v=lines[k];
            if(g_str_has_prefix(v+strspn(v," \t"),"\x60\x60\x60")) fence=!fence;
            if(fence || !*v || g_ascii_isspace(*v)) continue;
            const char *p=v+strspn(v,"0123456789");
            if(*p && strchr(p==v?"-*":".)",*p) && g_ascii_isspace(p[1])) {
                p+=1;
                while(g_ascii_isspace(*p)) p++;
                if(*p=='[' && p[1] && strchr(" xX",p[1]) && p[2]==']' && g_ascii_isspace(p[3])) p+=4;
                g_autofree char *title=trim(p); ADD(steps,STR(title));
            } else if(LEN(steps)) break;
        }
    }
    PUT(i,"steps",steps);
    brief(i,body);
    DROP(i,"body");
}
#include "items_match.h"

// Queue matches are restricted to this single read transaction. Use
// per-project corpora only on demand (no title scoring for one ask).
static struct {
    Json *ordered;
    GHashTable *matchers;
    GPtrArray *batch;
} queue;

int items_queue_kind(int index) {
    Json *i=AT(queue.ordered,index);
    return GET(i,"group")?0:json_object_get_boolean(GET(i,"notice"))?2:1;
}
int items_queue_score(int first,int candidate) {
    Json *a=AT(queue.ordered,first),*b=AT(queue.ordered,candidate);
    const char *project=s(a,"project");
    if(GET(b,"group") || !EQ(project,s(b,"project")) ||
       !EQ(s(a,"priority"),s(b,"priority")) || !EQ(s(a,"unblocks"),s(b,"unblocks")) ||
       !EQ(s(a,"decide_by"),s(b,"decide_by"))) return 0;
    if(*s(a,"area") && EQ(s(a,"area"),s(b,"area"))) return 2000000;
    Matcher *m=g_hash_table_lookup(queue.matchers,project);
    if(!m) {
        m=new_matcher(project);
        g_hash_table_insert(queue.matchers,g_strdup(project),m);
    }
    return (int)(cosine(title_vector(m,s(a,"title")),title_vector(m,s(b,"title")))*1000000);
}
void items_queue_push(int index) {
    g_ptr_array_add(queue.batch,AT(queue.ordered,index));
}
void items_queue_emit(int id,int area) {
    const char *why=area?s(g_ptr_array_index(queue.batch,0),"area"):"similar titles";
    for(guint j=0;j<queue.batch->len;j++) {
        Json *item=g_ptr_array_index(queue.batch,j);
        if(id) {
            Json *g=NEW();
            PUT(g,"id",NUM(id)); PUT(g,"at",NUM(j+1)); PUT(g,"size",NUM(queue.batch->len));
            PUT(g,"why",STR(why)); PUT(item,"group",g);
        }
        ADD(GET(req.result,"items"),REF(item));
    }
    g_ptr_array_set_size(queue.batch,0);
}
void items_queue_close(void) {
    g_clear_pointer(&queue.ordered,json_object_put);
    g_clear_pointer(&queue.batch,g_ptr_array_unref);
    g_clear_pointer(&queue.matchers,g_hash_table_unref);
}
int items_queue(void) {
    const char *project=param("project"),*who=EQ(param("all"),"1")?"":person();
    #define SCOPE "WHERE (items.project=?1 OR (?1='' AND items.project IN(SELECT slug FROM projects WHERE archived_at IS NULL))) " \
        "AND owner='kostas' AND status IN " OPEN " AND (?2='' OR for_person IN ('*',?2) OR (for_person='' AND ?2='kostas')) "
    g_autoptr(Json) list=rows_sql(GOAL_RANK "SELECT " ITEM_COLS ITEM_FROM SCOPE
        "AND (deferred_until IS NULL OR deferred_until<=datetime('now')) "
        "ORDER BY kind='notice',unblocks DESC,priority,"
        "CASE WHEN decide_by<=datetime('now','+3 days') THEN decide_by ELSE '~' END,"
        "coalesce((SELECT pos FROM ranked WHERE id=goal_id),99),created_at,id",project,who);
    if(!list) { db_fail(); return 0; }
    g_autoptr(Json) goals=goal_index(project);
    int notices=0;
    for(size_t n=0;n<LEN(list);n++) {
        Json *i=AT(list,n);
        if(EQ(s(i,"kind"),"notice")) notices++;
        queue_entry(i,goals);
    }
    req.result=NEW();
    PUT(req.result,"project",STR(project)); PUT(req.result,"person",*who?STR(who):NULL);
    PUT(req.result,"items",ARRAY()); PUT(req.result,"asks",NUM(LEN(list)-notices)); PUT(req.result,"notices",NUM(notices));
    PUT(req.result,"deferred",rows_sql("SELECT id,ref,title,kind,project,deferred_until AS until FROM items " SCOPE
        "AND deferred_until>datetime('now') ORDER BY deferred_until,id",project,who));
    #undef SCOPE
    g_autoptr(Json) people=rows_sql("SELECT id,CASE WHEN id='kostas' THEN " CURRENT_NAME " ELSE name END name FROM people WHERE name<>'Unnamed person' ORDER BY role='owner' DESC,created_at,rowid");
    PUT(req.result,"team",BOOL(LEN(people)>1)); PUT(req.result,"people",LEN(people)>1?REF(people):ARRAY());
    PUT(req.result,"next",rows_sql("SELECT i.id,i.ref,i.project,i.title,i.kind,i.owner,i.status,i.priority FROM projects p JOIN items i ON i.id=("
        "SELECT a.id FROM items a WHERE a.project=p.slug AND a.owner='agent' AND a.status='todo' AND a.kind<>'idea' "
        "AND NOT EXISTS(SELECT 1 FROM runs WHERE item_id=a.id AND ended_at IS NULL) "
        "AND NOT EXISTS(SELECT 1 FROM item_links l JOIN items b ON l.blocker_id=b.id WHERE l.item_id=a.id AND b.status IN " OPEN ") "
        "ORDER BY a.rank IS NULL,a.rank,a.priority,a.id LIMIT 1) WHERE p.archived_at IS NULL AND p.autopilot=0 AND (?1='' OR p.slug=?1) ORDER BY p.sort,p.name COLLATE NOCASE",project));
    queue.ordered=REF(list);
    queue.batch=g_ptr_array_new();
    queue.matchers=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,(GDestroyNotify)matcher_free);
    return LEN(list);
}
