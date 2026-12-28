#pragma once
// Run steps are one-based on the wire and zero-based on disk.
#include "items_parse.h"

static char *run_summary(const char *id,const char *run,size_t total,int failed) {
    if(failed) return g_strdup_printf("%d step%s failed",failed,failed==1?"":"s");
    g_autoptr(Json) devices=rows_sql("SELECT device FROM check_runs WHERE item_id=? AND run=? AND device<>'' GROUP BY device ORDER BY MIN(step)",id,run);
    g_autoptr(GString) names=g_string_new(NULL);
    for(size_t n=0;n<LEN(devices);n++) {
        if(n) g_string_append(names," and ");
        g_string_append(names,s(AT(devices,n),"device"));
    }
    return g_strdup_printf("All %zu step%s passed on %s",total,total==1?"":"s",names->len?names->str:"the phone");
}
static char *check_device(void) {
    const char *device=board.device?board.device:"";
    return EQ(person(),"kostas")?g_strdup(device):g_strdup_printf("%s's %s",req.author,device);
}
static void complete_check(Json *i,const char *run,Json *state) {
    const char *id=s(i,"id");
    Json *steps=GET(state,"steps");
    g_autoptr(Json) bugs=ARRAY();
    g_autoptr(Json) patch=NEW();
    for(size_t n=0;n<LEN(steps);n++) {
        g_autofree char *index=g_strdup_printf("%zu",n);
        g_autoptr(Json) r=one_sql("SELECT * FROM check_runs WHERE item_id=? AND run=? AND step=?",id,run,index);
        if(!*s(r,"result")) { fail("finish every step first"); return; }
        if(!EQ(s(r,"result"),"fail")) continue;
        Json *step=AT(steps,n);
        g_autofree char *title=g_strdup_printf("%s: step %zu fails",s(i,"title"),n+1);
        g_autoptr(Json) owner=one_sql("SELECT " CURRENT_NAME " AS owner");
        g_autofree char *name=check_device();
        const char *device=*s(r,"device")?s(r,"device"):name;
        g_autofree char *quote=replace_all(s(r,"words"),"\n","\n> ");
        g_autofree char *body=g_strdup_printf("Found by running the check wb-%s (%s) on %s.\n\n**Step %zu of %zu:** %s%s%s"
            "\n\n**What should happen**\n%s\n\n**What %s saw**\n%s%s",
            s(i,"ref"),s(i,"title"),*device?device:"a device",n+1,LEN(steps),s(step,"title"),
            *s(step,"detail")?"\n":"",s(step,"detail"),*s(state,"right")?s(state,"right"):"As the step above says.",
            s(owner,"owner"),*quote?"> ":"",*quote?quote:"No words: see the photo.");
        g_autoptr(Json) bug=NEW();
        PUT(bug,"project",REF(GET(i,"project"))); PUT(bug,"priority",REF(GET(i,"priority"))); PUT(bug,"area",REF(GET(i,"area")));
        PUT(bug,"title",STR(title)); PUT(bug,"body",STR(body)); PUT(bug,"kind",STR("bug")); PUT(bug,"owner",STR("agent"));
        g_autoptr(Json) created=create(bug);
        if(!created) return;
        const char *bid=s(created,"id");
        APPLY("UPDATE items SET member_touched=coalesce(nullif((SELECT member_touched FROM items WHERE id=?),''),member_touched) WHERE id=?",id,bid);
        APPLY("INSERT INTO images(item_id,caption,type,size,width,height,data,author) SELECT ?,caption,type,size,width,height,data,? FROM images WHERE item_id=? AND id IN(SELECT value FROM json_each(?))",
            bid,req.author,id,s(r,"images"));
        APPLY("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)",id,bid);
        Json *brief=one_sql("SELECT id,ref,title FROM items WHERE id=?",bid);
        if(!brief) { db_fail(); return; }
        PUT(brief,"step",NUM(n+1)); ADD(bugs,brief);
        g_autofree char *message=g_strdup_printf("Step %zu failed: wb-%s filed",n+1,s(brief,"ref"));
        note(id,req.author,message);
    }
    PUT(patch,"status",STR(LEN(bugs)?"waiting":"done")); update(i,patch);
    APPLY("UPDATE check_run_log SET finished_at=datetime('now'),outcome=?,bugs=? WHERE item_id=? AND run=?",LEN(bugs)?"failed":"passed",encoded(bugs),id,run);
    if(!LEN(bugs)) {
        g_autofree char *text=run_summary(id,run,LEN(steps),0);
        note(id,req.author,text);
    } else waits_note(id);
}
static void write_step(Json *i,const char *run,Json *state,const char *action) {
    const char *id=s(i,"id");
    const char *raw=req.p[6];
    Json *steps=GET(state,"steps");
    guint64 n=g_ascii_strtoull(raw,NULL,10);
    if(!n || n>LEN(steps) || strspn(raw,"0123456789")!=strlen(raw)) { fail("no such step"); return; }
    Json *step=AT(steps,n-1);
    g_autofree char *index=g_strdup_printf("%zu",(size_t)n-1);
    g_autoptr(Json) before=one_sql("SELECT * FROM check_runs WHERE item_id=? AND run=? AND step=?",id,run,index);
    g_autoptr(Json) photos=parsed_array(s(before,"images"));
    Json *row=EQ(action,"step")?board.body:before;
    const char *result=s(row,"result");
    g_autofree char *words=trim(s(row,"words"));
    if(g_utf8_strlen(words,-1)>2000) *g_utf8_offset_to_pointer(words,2000)=0;
    if(*result && !EQ(result,"pass") && !EQ(result,"fail")) { fail("result is pass or fail"); return; }
    if(EQ(action,"step") && EQ(result,"fail") && !*words && !LEN(photos)) { fail("Say what went wrong, or add a photo"); return; }
    g_autofree char *title=first_words(s(step,"title"),6),*long_title=first_words(s(step,"title"),12);
    g_autofree char *short_words=replace_all(words,"\\s+"," ");
    if(g_utf8_strlen(short_words,-1)>160) *g_utf8_offset_to_pointer(short_words,160)=0;
    g_autofree char *caption=EQ(result,"fail")?g_strdup_printf("Step %s: %s — failed%s%s",raw,title,*short_words?": ":"",short_words):
        g_strdup_printf("Step %s: %s",raw,title);
    if(EQ(action,"photo")) {
        sqlite3_int64 image=put_image(id,caption);
        if(!image) return;
        ADD(photos,NUM(image));
    } else if(EQ(action,"unphoto")) {
        size_t k=0;
        while(k<LEN(photos) && !EQ(json_object_get_string(AT(photos,k)),req.p[8])) ++k;
        if(k==LEN(photos)) { fail("photo is not on this step"); return; }
        json_object_array_del_idx(photos,k,1);
        APPLY("DELETE FROM images WHERE id=? AND item_id=?",req.p[8],id);
        note(id,req.author,"image removed");
    } else {
        APPLY("UPDATE images SET caption=? WHERE item_id=? AND id IN (SELECT value FROM json_each(?))",caption,id,encoded(photos));
    }
    if(!EQ(req.author,"kostas")) { APPLY("UPDATE items SET member_touched=? WHERE id=?",req.author,id); }
    g_autofree char *device=check_device();
    APPLY("INSERT INTO check_runs(item_id,run,step,result,words,images,step_text,device) VALUES(?,?,?,?,?,?,?,?) "
        "ON CONFLICT(item_id,run,step) DO UPDATE SET result=excluded.result,words=excluded.words,images=excluded.images,step_text=excluded.step_text,"
        "device=coalesce(nullif(excluded.device,''),check_runs.device),at=datetime('now')",id,run,index,result,words,encoded(photos),long_title,EQ(action,"unphoto")?"":device);
}
void items_check(const char *arg,size_t size) {
    g_autofree char *action=g_strndup(arg,size);
    g_autoptr(Json) i=item(req.p[3]);
    if(!i || !EQ(s(i,"kind"),"check")) { fail("expected a check"); return; }
    const char *id=s(i,"id");
    Json *state=req.result=parse_check(i);
    const char *latest="SELECT * FROM check_run_log WHERE item_id=? ORDER BY run DESC LIMIT 1";
    g_autoptr(Json) log=one_sql(latest,id);
    if(log && *s(log,"finished_at") && EQ(s(i,"status"),"todo") && !EQ(action,"reset")) g_clear_pointer(&log,json_object_put);
    if(!EQ(action,"check")) {
        gboolean reset=EQ(action,"reset"),finish=EQ(action,"finish");
        if(!reset && ((finish && !log) || *s(log,"finished_at") || EQ(s(i,"status"),"done") || EQ(s(i,"status"),"dropped"))) { fail("no open run"); return; }
        gboolean restart=reset && log && !*s(log,"finished_at");
        if((!log && !reset) || (reset && *s(log,"finished_at"))) {
            APPLY("INSERT INTO check_run_log(item_id,run) SELECT ?1,coalesce(max(run),0)+1 FROM check_run_log WHERE item_id=?1",id);
            g_clear_pointer(&log,json_object_put); log=one_sql(latest,id);
        }
        const char *run=s(log,"run");
        if(restart) {
            APPLY("DELETE FROM images WHERE item_id=?1 AND id IN(SELECT value FROM check_runs,json_each(images) WHERE item_id=?1 AND run=?2)",id,run);
            APPLY("DELETE FROM check_runs WHERE item_id=? AND run=?",id,run);
            APPLY("UPDATE check_run_log SET started_at=datetime('now') WHERE item_id=? AND run=?",id,run);
            note(id,req.author,"Check run: started over");
        } else if(finish) complete_check(i,run,state);
        else if(!reset) write_step(i,run,state,action);
        g_clear_pointer(&log,json_object_put); log=one_sql(latest,id);
    }
    if(req.failed) return;
    Json *steps=GET(state,"steps"),*results=ARRAY();
    int failed=0; gboolean started=FALSE;
    for(size_t n=0;n<LEN(steps);n++) {
        Json *step=AT(steps,n);
        g_autofree char *index=g_strdup_printf("%zu",n);
        g_autoptr(Json) row=one_sql("SELECT * FROM check_runs WHERE item_id=? AND run=? AND step=?",id,s(log,"run"),index);
        Json *r=NEW(); ADD(results,r);
        PUT(r,"step",NUM(n)); PUT(r,"n",NUM(n+1)); PUT(r,"title",REF(GET(step,"title")));
        if(GET(step,"group")) PUT(r,"group",REF(GET(step,"group")));
        PUT(r,"result",STR(s(row,"result"))); PUT(r,"words",STR(s(row,"words"))); PUT(r,"device",STR(s(row,"device"))); PUT(r,"at",STR(s(row,"at")));
        Json *photos=row?rows_sql("SELECT id,caption,width,height FROM images WHERE item_id=? AND id IN(SELECT value FROM json_each(?)) ORDER BY id",id,s(row,"images")):ARRAY();
        PUT(r,"images",photos);
        if(LEN(photos) || *s(row,"result") || *s(row,"words")) started=TRUE;
        if(EQ(s(row,"result"),"fail")) failed++;
    }
    PUT(state,"results",results);
    PUT(state,"item",one_sql("SELECT id,ref,title,kind,status,project FROM items WHERE id=?",id));
    PUT(state,"references",rows_sql("SELECT id,caption,width,height FROM images WHERE item_id=?1 AND id NOT IN "
        "(SELECT value FROM check_runs,json_each(images) WHERE item_id=?1) ORDER BY id",id));
    PUT(state,"run",log?REF(GET(log,"run")):NUM(0)); PUT(state,"started",BOOL(started)); PUT(state,"finished",BOOL(*s(log,"finished_at")));
    PUT(state,"finished_at",log?REF(GET(log,"finished_at")):NULL); PUT(state,"bugs",parsed_array(s(log,"bugs"))); PUT(state,"outcome",STR(s(log,"outcome")));
    g_autofree char *summary=*s(log,"finished_at")?run_summary(id,s(log,"run"),LEN(steps),failed):NULL;
    PUT(state,"summary",STR(*s(log,"finished_at")?summary:""));
}
