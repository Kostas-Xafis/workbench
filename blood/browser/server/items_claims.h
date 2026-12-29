// The MCP request and a board launch both acquire BEGIN IMMEDIATE before
// selecting work. Only the session or attempt which claimed it can edit it.
static const char *agent_provider(void) {
    if(!board.capturing) return "board";
    const char *provider=s(board.body,"_provider");
    return EQ(provider,"codex") || EQ(provider,"claude") || EQ(provider,"dsh")?provider:"external";
}
static Json *next_for_agent(const char *project) {
    // The response to a previous start may have been lost. The same
    // identity gets the same assignment back before choosing new work.
    Json *prior=one_sql("SELECT i.* FROM work_attempts a JOIN items i ON i.id=a.item_id"
        " WHERE i.project=?1 AND a.ended_at IS NULL AND (a.run_id=?2 OR (a.run_id IS NULL AND a.person=?3"
        " AND (a.attempt=?4 OR (?4='' AND a.session<>'' AND a.session=?5 AND a.provider=?6))))"
        " ORDER BY a.rowid DESC LIMIT 1",project,s(board.body,"_run"),person(),s(board.body,"attempt"),s(board.body,"_session"),agent_provider());
    if(prior) return prior;
    Json *i=one_sql("SELECT i.* FROM items i JOIN projects p ON p.slug=i.project AND p.archived_at IS NULL"
        " WHERE i.project=? AND i.status='todo' AND i.owner='agent' AND i.kind<>'idea'"
        " AND i.needs_review=0 AND i.member_touched='' AND (i.taken_by IN ('','kostas') OR"
        " max(i.updated_at,coalesce(i.taken_at,''),coalesce(i.alive_at,''))<=datetime('now','-3 days'))"
        " AND NOT EXISTS (SELECT 1 FROM item_links WHERE item_id=i.id)"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.item_id WHERE l.blocker_id=i.id AND b.member_touched<>'')"
        " AND NOT EXISTS (SELECT 1 FROM runs WHERE item_id=i.id AND ended_at IS NULL)"
        " AND NOT EXISTS (SELECT 1 FROM work_attempts WHERE item_id=i.id AND ended_at IS NULL)"
        " AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=(SELECT max(id) FROM runs WHERE item_id=i.id AND kind='run')"
        " AND (r.status IN ('failed','stopped') OR r.incomplete<>0) AND NOT EXISTS"
        " (SELECT 1 FROM resume_requests WHERE item_id=i.id AND state='pending'))"
        " ORDER BY i.rank IS NULL,i.rank,i.priority,i.id LIMIT 1",project);
    if(!i) fail("No eligible task. Check blockers or held attempts.");
    return i;
}

static gboolean guard_agent(Json *i,const char *status,gboolean creating) {
    const char *id=s(i,"id"),*current=s(i,"status"),*run_id=board.capturing?s(board.body,"_run"):"";
    const char *attempt=creating || !board.capturing?"":s(board.body,"attempt");
    const char *session=board.capturing?s(board.body,"_session"):"",*provider=agent_provider();
    g_autoptr(Json) run=one_sql("SELECT * FROM runs WHERE item_id=? AND ended_at IS NULL",id);
    if(run && (!EQ(run_id,s(run,"id")) || !EQ(s(run,"kind"),"run") || EQ(s(run,"status"),"stopped")))
        return fail("This task has a live or stopping run. Wait for it to finish.");
    if(!run && *run_id) {
        g_autoptr(Json) ended=one_sql("SELECT 1 FROM runs WHERE item_id=? AND id=?",id,run_id);
        if(ended) return fail("That run has ended. Read the task again.");
    }
    g_autoptr(Json) a=one_sql("SELECT * FROM work_attempts WHERE item_id=? AND ended_at IS NULL AND"
        " (run_id IS NULL OR run_id IN (SELECT id FROM runs WHERE ended_at IS NULL))",id);
    if(*attempt && !EQ(attempt,s(a,"attempt"))) return fail("That attempt has ended. Read the current task before retrying.");
    gboolean mine=board.capturing?(*attempt || (*session && EQ(session,s(a,"session")) && EQ(provider,s(a,"provider")))):EQ(s(a,"provider"),"board");
    if(a && (*s(a,"run_id")?!EQ(run_id,s(a,"run_id")):!EQ(s(a,"person"),person()) || !mine))
        return fail("Another agent holds this task. Request a handoff before starting.");
    gboolean retry=a && board.capturing && has(board.body,"_start") && EQ(current,"doing") &&
        (!has(board.body,"branch") || EQ(s(i,"branch"),s(board.body,"branch")));
    if(!creating && !retry && has(board.body,"version") && !EQ(s(i,"version"),s(board.body,"version")))
        return fail("The task changed. Read the latest version before retrying.");
    g_autoptr(Json) held=one_sql("SELECT 1 FROM items WHERE id=? AND taken_by<>'' AND taken_by<>?"
        " AND max(updated_at,coalesce(taken_at,''),coalesce(alive_at,''))>datetime('now','-3 days')",id,run?s(run,"person"):person());
    if(held) return fail("Someone else has taken the item.");
    if(*status && !EQ(status,"waiting") && !EQ(status,"dropped")) {
        if(json_object_get_boolean(GET(i,"needs_review"))) return fail("Review the withdrawn answer before continuing.");
        g_autoptr(Json) blocked=one_sql("SELECT 1 FROM item_links WHERE item_id=?",id);
        if(blocked) return fail("Resolve the blockers first.");
    }
    if(*status && (EQ(current,"done") || EQ(current,"dropped")) && !EQ(current,status))
        return fail("Reopen the item explicitly on the board.");
    if(!EQ(status,"doing") || (!board.capturing && !EQ(s(i,"owner"),"agent"))) return TRUE;
    if(!EQ(s(i,"owner"),"agent") || EQ(s(i,"kind"),"idea") || EQ(current,"waiting") ||
        (!creating && !a && !run && !EQ(current,"todo"))) return fail("Choose an available agent task.");
    g_autoptr(Json) archived=one_sql("SELECT 1 FROM projects WHERE slug=? AND archived_at IS NOT NULL",s(i,"project"));
    if(archived) return fail("Reopen the project first.");
    if(*s(run,"session")) session=s(run,"session");
    else if(*s(a,"session")) session=s(a,"session");
    if(*s(run,"provider")) provider=s(run,"provider");
    else if(*s(a,"provider")) provider=s(a,"provider");
    const char *device=*s(run,"computer")?s(run,"computer"):*s(a,"device")?s(a,"device"):g_get_host_name();
    if(strpbrk(session,"\r\n") || strlen(session)>120) return fail("Invalid session.");
    if(!a) {
        g_autofree char *key=g_uuid_string_random();
        APPLY("UPDATE work_attempts SET ended_at=datetime('now') WHERE item_id=? AND ended_at IS NULL",id);
        APPLY("INSERT INTO work_attempts(attempt,item_id,person,provider,session,device,run_id,folder)"
            " VALUES(?,?,?,?,?,?,?,COALESCE((SELECT path FROM projects WHERE slug=?),''))",key,id,person(),provider,session,device,run?s(run,"id"):NULL,s(i,"project"));
        APPLY("UPDATE resume_requests SET state='claimed',attempt=? WHERE item_id=? AND state='pending'",key,id);
        PUT(board.body,"_attempt",STR(key));
    } else PUT(board.body,"_attempt",REF(GET(a,"attempt")));
    APPLY("UPDATE items SET session_provider=?,session_device=?,alive_at=datetime('now') WHERE id=?",provider,device,id);
    if(creating) { APPLY("UPDATE items SET session=? WHERE id=?",session,id); }
    else PUT(board.body,"session",STR(session));
    return !req.failed;
}
