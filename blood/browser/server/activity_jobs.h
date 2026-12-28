// Preserve the job report contract used by wb job run and Settings.
static gboolean minutes(const char *s,double *out) {
    g_autofree char *t=g_ascii_strdown(s,-1);
    g_strstrip(t);
    if (!*t) return FALSE;
    char *end=NULL;
    double m=g_ascii_strtod(t,&end);
    if (*end) {
        g_autoptr(GRegex) re=g_regex_new("^(?:([0-9.]+)h)?(?:([0-9.]+)m(?:in)?)?(?:([0-9]+)s)?$",0,0,NULL);
        g_autoptr(GMatchInfo) match=NULL;
        if (!g_regex_match(re,t,0,&match)) return FALSE;
        m=0;
        for (int i=1;i<=3;i++) {
            g_autofree char *part=g_match_info_fetch(match,i);
            if (!part || !*part) continue;
            double n=g_ascii_strtod(part,&end);
            if (*end) return FALSE;
            m+=i==1?n*60:i==2?n:n/60;
        }
    }
    *out=m;
    return m>0 && m<=86400;
}
static Json *job(Json *r) {
    const char *id=field(r,"id");
    SET(r,"item",one_sql("SELECT id,ref,title FROM items WHERE id=?",field(r,"item_id")));
    DEL(r,"pid"); DEL(r,"item_id"); DEL(r,"k");
    const char *from="";
    if (!EQ(field(r,"status"),"running")) SET(r,"eta_at",NULL);
    else if (GET(r,"eta_at")) from="given";
    else {
        g_autoptr(Json) eta=NULL;
        if (json_object_get_double(GET(r,"progress"))>=0.02) {
            eta=one_sql("SELECT datetime(unixepoch(started_at)+(unixepoch('now')-unixepoch(started_at))/progress,"
                "'unixepoch') t FROM jobs WHERE id=?",id);
            from="progress";
        } else {
            eta=one_sql("WITH recent AS (SELECT unixepoch(ended_at)-unixepoch(started_at) n FROM jobs"
                " WHERE status='done' AND title=? AND device=? AND project=? ORDER BY ended_at DESC LIMIT 3),"
                " ranked AS (SELECT n,row_number() OVER (ORDER BY n) r,count(*) OVER () c FROM recent WHERE n>=0)"
                " SELECT datetime(unixepoch(?)+avg(n),'unixepoch') t FROM ranked WHERE r BETWEEN (c+1)/2 AND (c+2)/2",
                field(r,"title"),field(r,"device"),field(r,"project"),field(r,"started_at"));
            if (eta && GET(eta,"t")) from="history";
        }
        if (eta) SET(r,"eta_at",REF(GET(eta,"t")));
    }
    SET(r,"eta_from",STR(from));
    SET(r,"lost",BOOL(NUM(GET(r,"quiet"))>600));
    return r;
}
#define JOB_SELECT "SELECT *,CASE WHEN status='running' THEN max(0,unixepoch('now')-unixepoch(alive_at)) ELSE 0 END quiet FROM jobs "
static int device_order(const void *p,const void *q) {
    Json *x=*(Json * const *)p,*y=*(Json * const *)q;
    int a=!!length(GET(x,"running")), b=!!length(GET(y,"running"));
    return a!=b?b-a:g_utf8_collate(field(x,"device"),field(y,"device"));
}
static void jobs_view(void) {
    g_autofree char *start=since();
    if (!start) BAD("Invalid time for since.");
    g_autoptr(Json) rows=rows_sql(JOB_SELECT
        "WHERE (status='running' OR ended_at>=?) AND (?2='kostas' OR project IN "
        "(SELECT p.slug FROM projects p JOIN people_orgs m ON p.org=m.org WHERE m.person=?2))"
        " ORDER BY coalesce(ended_at,started_at) DESC,id DESC",start,board.person);
    if (!rows) FAIL("Cannot read jobs.");
    Json *out=OBJ(), *devices=ARR(), *counts=OBJ();
    g_autoptr(Json) map=OBJ();
    int running=0;
    EACH(rows,k) {
        Json *row=AT(rows,k);
        const char *name=field(row,"device");
        Json *group=GET(map,name);
        if (!group) {
            group=OBJ();
            SET(group,"device",STR(name)); SET(group,"running",ARR()); SET(group,"recent",ARR());
            SET(map,name,group);
            PUSH(devices,REF(group));
        }
        gboolean live=EQ(field(row,"status"),"running");
        Json *list=GET(group,live?"running":"recent");
        if (!live && length(list)>=20) continue;
        if (live) running++;
        PUSH(list,REF(job(row)));
    }
    json_object_array_sort(devices,device_order);
    SET(counts,"running",INT(running));
    SET(out,"devices",devices); SET(out,"counts",counts);
    SET(out,"github",json_tokener_parse("{\"projects\":[],\"counts\":{\"running\":0},\"limits\":[\"External workflow runs are unavailable in standalone mode.\"]}"));
    respond(200,out);
}

static gboolean whole(const char *s,gint64 min) {
    gint64 v;
    return g_ascii_string_to_signed(s,10,min,G_MAXINT64,&v,NULL);
}

void activity_jobs(int action) {
    if (action==0) return jobs_view();
    g_autofree char *id=segment("/api/jobs/",action==4?"/end":"");
    g_autoptr(Json) prior=id?one_sql(JOB_SELECT "WHERE id=?",id):NULL;
    if (action!=1 && !prior) return respond_error(404,"no such job");
    if (action==2) return respond(200,job(g_steal_pointer(&prior)));
    if (prior && !EQ(board.person,"kostas") && !EQ(board.author,field(prior,"by"))) return activity_refuse(403);
    if (prior && !EQ(field(prior,"status"),"running")) return respond(200,job(g_steal_pointer(&prior)));
    double mins=0;
    char eta[64];
    if (action!=4 && GET(board.body,"eta_minutes") && !minutes(VAL("eta_minutes"),&mins))
        BAD("Give a positive estimate in minutes or a duration such as 1h30m.");
    g_ascii_dtostr(eta,sizeof eta,mins*60);
    g_autofree char *note=line(VAL("note"),300);
    int rc;
    if (action==1) {
        gboolean owner=EQ(board.person,"kostas");
        g_autofree char *title=line(VAL("title"),200);
        g_autofree char *device=line(owner && *VAL("device")?VAL("device"):board.device,80);
        g_autofree char *by=line(owner?VAL("by"):board.author,40);
        g_autofree char *cmd=clip(VAL("command"),2000);
        if (!*title) BAD("A job needs a title.");
        g_autoptr(Json) work=item(VAL("item")), project=NULL;
        if (*VAL("item") && !work) BAD("No such item.");
        if (*VAL("project")) {
            project=one_sql("SELECT slug FROM projects WHERE slug=?",VAL("project"));
            if (!project) BAD("No such project.");
        } else if (!work && owner && *VAL("cwd")) {
            project=one_sql("SELECT slug FROM projects WHERE path<>'' AND (?1=path OR instr(?1,path||'/')=1)"
                            " ORDER BY length(path) DESC LIMIT 1",VAL("cwd"));
        }
        const char *pid=GET(board.body,"pid")?VAL("pid"):NULL;
        if (pid && !whole(pid,1)) BAD("Invalid process id.");
        const char *slug=project?field(project,"slug"):work?field(work,"project"):"";
        rc=run_sql("INSERT INTO jobs(device,project,item_id,title,command,status,eta_at,pid,by)"
            " VALUES(?,?,?,?,?,'running',datetime('now',?||' seconds'),?,?)",
            *device?device:g_get_host_name(),slug,work?field(work,"id"):NULL,title,cmd,mins?eta:NULL,pid,*by?by:"agent");
        id=g_strdup_printf("%lld",sqlite3_last_insert_rowid(board.db));
    } else if (action==3) {
        char fraction[64];
        const char *p=NULL;
        if (GET(board.body,"progress")) {
            char *end;
            const char *input=VAL("progress");
            double n=g_ascii_strtod(input,&end);
            if (end==input || (*end && !EQ(end,"%")) || !(n>=0 && n<=100)) BAD("Invalid progress.");
            p=g_ascii_dtostr(fraction,sizeof fraction,n>1?n/100:n);
        }
        rc=run_sql("UPDATE jobs SET alive_at=datetime('now'),"
            "progress=CASE WHEN ?='1' THEN ? ELSE progress END,note=coalesce(?,note),"
            "eta_at=CASE WHEN ?='1' THEN datetime('now',?||' seconds') ELSE eta_at END"
            " WHERE id=? AND status='running'",HAS("progress")?"1":"0",p,HAS("note")?note:NULL,
            HAS("eta_minutes")?"1":"0",mins?eta:NULL,id);
    } else {
        const char *code=GET(board.body,"exit_code")?VAL("exit_code"):NULL;
        if (code && !whole(code,G_MININT32)) BAD("Invalid exit code.");
        const char *state=GET(board.body,"status")?VAL("status"):code && atoi(code)?"failed":"done";
        if (!EQ(state,"done") && !EQ(state,"failed") && !EQ(state,"stopped")) BAD("Invalid final job state.");
        rc=run_sql("UPDATE jobs SET alive_at=datetime('now'),ended_at=datetime('now'),status=?,exit_code=?,"
            "note=coalesce(?,note) WHERE id=? AND status='running'",state,code,*note?note:NULL,id);
    }
    if (rc<0) FAIL("Could not save this job.");
    Json *saved=one_sql(JOB_SELECT "WHERE id=?",id);
    if (!saved) FAIL("Could not retrieve this job.");
    respond(action==1?201:200,job(saved));
}
