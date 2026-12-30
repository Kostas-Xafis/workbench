// Messages waiting for a closed input channel stay on the run so they
// survive a server restart. Claim the queue once, in arrival order.
static void deliver_queued(const char *id) {
    g_autoptr(Json) r=one_sql("SELECT * FROM runs WHERE id=? AND ended_at IS NOT NULL AND queued<>''",id);
    if (!r || !local_tag(r)) return;
    g_autoptr(Json) queue=json_tokener_parse(field(r,"queued"));
    if (!length(queue) || run_sql("UPDATE runs SET queued='' WHERE id=? AND queued=?",id,field(r,"queued"))!=1) return;
    g_autoptr(GString) messages=g_string_new(NULL);
    EACH(queue,k) {
        if (k) g_string_append(messages,"\n\n");
        g_string_append(messages,field(AT(queue,k),"text"));
    }
    const char *why=NULL;
    if (NUM(GET(r,"moved"))) why="The run moved to Claude Desktop.";
    else if (!EQ(field(r,"status"),"done")) why="The run stopped or failed.";
    else if (!messages->len || g_utf8_strlen(messages->str,-1)>20000) why="The combined message is too long.";
    else {
        g_autoptr(Json) i=one_sql("SELECT * FROM items WHERE id=?",field(r,"item_id"));
        why=start_agent(i,(Launch){.mode=CONTINUE,.parent=r,.message=messages->str,.automatic="queued"});
    }
    if (*why) run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench',"
        "'Queued messages did not reach run #'||?||'. '||?||' Send them again with Tell the agent.'||char(10)||?)",
        field(r,"item_id"),id,why,messages->str);
}

static void tell_running(Json *r,const char *msg) {
    const char *id=field(r,"id"),*item_id=field(r,"item_id");
    gboolean ok=FALSE;
    if (strstr(field(r,"live"),"tell") && !*field(r,"queued")) {
        g_autoptr(GError) error=NULL;
        SET(r,"text",STR(msg));
        g_autoptr(Json) sent=agent_job("tell",r,&error);
        ok=EQ(text(sent),"sent");
        DEL(r,"text");
    }
    if (run_sql("BEGIN IMMEDIATE")<0) FAIL("Cannot record the message.");
    if ((!ok && run_sql("UPDATE runs SET queued=json_insert(coalesce(nullif(queued,''),'[]'),'$[#]',"
        "json_object('text',?,'by','kostas','where','local','label','this computer','at',datetime('now'))) "
        "WHERE id=? AND ended_at IS NULL",msg,id)!=1) ||
        run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'kostas',?)",item_id,msg)!=1 ||
        run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench',?||' (run #'||?||')')",item_id,
            ok?"Sent to the agent while it runs":"Queued for the agent when this run ends",id)!=1 ||
        run_sql("COMMIT")<0) {
        run_sql("ROLLBACK");
        FAIL("Cannot record the message.");
    }
    Json *out=OBJ();
    SET(out,"item",items_full(item_id));
    SET(out,"run",run_row(one_sql(RUN_ROWS " WHERE r.id=?",id),FALSE));
    SET(out,"continued",BOOL(FALSE));
    if (!ok) SET(out,"queued",BOOL(TRUE));
    respond(ok?200:202,out);
}

static void activity_control(int action) {
    const char *suffix=action==4?"/stop":action==5?"/tell":action==7?"/continue":action==8?"/move":"/desktop";
    g_autofree char *id=segment("/api/runs/",suffix);
    g_autoptr(Json) r=id?one_sql(RUN_ROWS " WHERE r.id=?",id):NULL;
    if (!r) return respond_error(404,"No such run.");
    if (board.demo) return activity_refuse(403);
    gboolean ended=GET(r,"ended_at")!=NULL;
    const char *session=field(r,"session");
    if (action==9) {
        if (!board_only()) return activity_refuse(403);
        if (!ended || EQ(field(r,"provider"),"codex") || !g_uuid_string_is_valid(session)) BAD("An ended Claude Code session is required.");
        g_autofree char *link=g_strconcat("claude://resume?session=",session,NULL);
        char *argv[]={"xdg-open",link,NULL};
        if (!g_spawn_async(NULL,argv,NULL,G_SPAWN_SEARCH_PATH|G_SPAWN_STDOUT_TO_DEV_NULL|
            G_SPAWN_STDERR_TO_DEV_NULL,NULL,NULL,NULL,NULL)) BAD("Cannot open Claude Desktop.");
        return respond(200,run_row(g_steal_pointer(&r),FALSE));
    }
    if (!ended && !local_tag(r)) return activity_refuse(403);
    if (action==4 || action==8) {
        if (action==8 && (ended || EQ(field(r,"provider"),"codex") || !g_uuid_string_is_valid(session))) BAD("Move needs a running Claude Code session.");
        if (!ended) {
            if (run_sql("UPDATE runs SET status='stopped',moved=? WHERE id=? AND ended_at IS NULL",action==8?"1":"0",id)!=1)
                FAIL("Could not record stop.");
            g_autoptr(GError) error=NULL;
            g_autoptr(Json) stopped=agent_job("stop",r,&error);
            if (!stopped) BAD("Stop was requested. Wait for confirmation before retrying.");
        }
        Json *updated=run_row(one_sql(RUN_ROWS " WHERE r.id=?",id),FALSE);
        return respond(GET(updated,"ended_at")?200:202,updated);
    }
    if (!ended && EQ(field(r,"status"),"stopped")) BAD("Stop was requested. Wait for the run to end.");
    g_autofree char *msg=g_strdup(str(board.body,"message"));
    if (!*g_strstrip(msg) || g_utf8_strlen(msg,-1)>20000) BAD("Send a message of 1–20,000 characters.");
    if (action==5 && !ended) return tell_running(r,msg);
    g_autoptr(Json) i=one_sql("SELECT * FROM items WHERE id=?",field(r,"item_id"));
    const char *why=start_agent(i,(Launch){.mode=CONTINUE,.parent=r,.message=msg,.tell=action==5});
    if (*why) respond_error(g_str_has_prefix(why,"Approve")?403:400,why);
}
