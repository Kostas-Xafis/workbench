#pragma once
// Run steps are one-based on the wire and zero-based on disk.
static Json *parse_check(Json *i) {
    Json *state=NEW(),*steps=ARRAY(),*step=NULL;
    PUT(state,"steps",steps); PUT(state,"right",STR("")); PUT(state,"wrong",STR(""));
    g_auto(GStrv) lines=g_strsplit(s(i,"body"),"\n",-1);
    g_autoptr(GRegex) marker=g_regex_new("^(?:#+ *)?(?:what +)?(right|wrong)(?: +(?:looks? +)?like)? *:?(.*)$",G_REGEX_CASELESS,0,NULL);
    g_autoptr(GRegex) number=g_regex_new("^ {0,3}[0-9]+[.)] +(.+)$",0,0,NULL);
    gboolean fence=FALSE;
    const char *section=NULL;
    for(int k=0;lines[k];k++) {
        char *v=g_strchomp(lines[k]);
        if(g_str_has_prefix(v,"\x60\x60\x60")) { fence=!fence; continue; }
        if(fence || !*v) continue;
        g_auto(GStrv) parts=g_strsplit(v,"**",-1);
        g_autofree char *plain=g_strjoinv("",parts);
        g_autoptr(GMatchInfo) m=NULL;
        if(g_regex_match(marker,plain,0,&m)) {
            g_autofree char *label=g_match_info_fetch(m,1),*text=g_match_info_fetch(m,2);
            section=!g_ascii_strcasecmp(label,"right")?"right":"wrong";
            PUT(state,section,STR(g_strstrip(text))); step=NULL;
        } else {
            g_autoptr(GMatchInfo) num=NULL;
            if(g_regex_match(number,v,0,&num)) {
                g_autofree char *title=g_match_info_fetch(num,1);
                step=NEW(); PUT(step,"n",NUM(LEN(steps)+1)); PUT(step,"title",STR(g_strstrip(title)));
                PUT(step,"detail",STR("")); ADD(steps,step); section=NULL;
            } else if(*v=='#') { section=NULL; step=NULL; }
            else if(step || section) {
                Json *dest=step?step:state;
                const char *key=step?"detail":section,*old=s(dest,key);
                g_autofree char *text=g_strconcat(old,*old?"\n":"",g_strstrip(v),NULL);
                PUT(dest,key,STR(text));
            }
        }
    }
    if(!LEN(steps)) {
        step=NEW(); PUT(step,"n",NUM(1)); PUT(step,"title",STR(s(i,"title"))); PUT(step,"detail",STR(s(i,"body"))); ADD(steps,step);
    }
    return state;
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
        g_autofree char *body=g_strdup_printf("Found by running check wb-%s on %s.\n\n**Step %zu of %zu:** %s\n%s\n\n**What should happen**\n%s\n\n**Observed**\n%s",
            s(i,"ref"),s(r,"device"),n+1,LEN(steps),s(step,"title"),s(step,"detail"),s(state,"right"),s(r,"words"));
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
    if(!LEN(bugs)) note(id,req.author,"All steps passed");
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
    g_autofree char *caption=g_strdup_printf("Step %s: %s%s%s",raw,s(step,"title"),*result?" · ":"",result);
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
    APPLY("INSERT INTO check_runs(item_id,run,step,result,words,images,step_text,device) VALUES(?,?,?,?,?,?,?,?) "
        "ON CONFLICT(item_id,run,step) DO UPDATE SET result=excluded.result,words=excluded.words,images=excluded.images,step_text=excluded.step_text,"
        "device=excluded.device,at=datetime('now')",id,run,index,result,words,encoded(photos),s(step,"title"),board.device?board.device:"");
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
        if((!log && !reset) || (reset && *s(log,"finished_at"))) {
            APPLY("INSERT INTO check_run_log(item_id,run) SELECT ?1,coalesce(max(run),0)+1 FROM check_run_log WHERE item_id=?1",id);
            g_clear_pointer(&log,json_object_put); log=one_sql(latest,id);
        }
        const char *run=s(log,"run");
        if(reset && log) {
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
    g_autofree char *summary=failed?g_strdup_printf("%d step%s failed",failed,failed==1?"":"s"):g_strdup_printf("All %zu steps passed",LEN(steps));
    PUT(state,"summary",STR(*s(log,"finished_at")?summary:""));
}
