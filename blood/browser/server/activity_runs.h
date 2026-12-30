#define RUN_ROWS "SELECT r.*,i.title,i.ref FROM runs r JOIN items i ON i.id=r.item_id "
#define PERM_ROWS "SELECT p.*,r.item_id,i.ref,i.title,i.project FROM run_permissions p " \
    " JOIN runs r ON r.id=p.run_id JOIN items i ON i.id=r.item_id "
static const char *inactive="Use the local board page with an approved command to start an agent.";

// Keep the event loop free while a local permission relay waits. Limit
// pending calls and expire disconnected clients even if no answer arrives.
extern void local_release_reply(gint64 id, Json *value);
typedef struct { gint64 request,permission,until; } PermissionWait;
static PermissionWait waits[64];

static void permission_replies(void) {
    for (size_t j=0;j<G_N_ELEMENTS(waits);j++) {
        PermissionWait *w=&waits[j];
        if (!w->until) continue;
        g_autofree char *id=g_strdup_printf("%" G_GINT64_FORMAT,w->permission);
        g_autoptr(Json) p=one_sql(PERM_ROWS " WHERE p.id=?",id);
        if (p && !*field(p,"answer") && g_get_monotonic_time()<w->until) continue;
        Json *out=OBJ(); SET(out,"permission",g_steal_pointer(&p));
        local_release_reply(w->request,out);
        w->until=0;
    }
}

void activity_expire(void) {
    run_sql("UPDATE run_permissions SET answer='timeout',answered_at=datetime('now'),answered_by='board',"
        "message='Nobody answered within 10 minutes.' WHERE answer='' AND asked_at<=datetime('now','-10 minutes')");
    run_sql("UPDATE run_permissions SET answer='deny',answered_at=datetime('now'),answered_by='board',"
        "message='The run is stopping or has ended.' WHERE answer='' AND run_id IN (SELECT id FROM runs WHERE ended_at IS NOT NULL OR status='stopped')");
    permission_replies();
}
static Json *pending(void) { return rows_sql(PERM_ROWS " WHERE p.answer='' ORDER BY p.id"); }

void activity_permissions(int action) {
    activity_expire();
    if (!action) return respond(200,pending());
    g_autofree char *id=action==3?segment("/api/runs/","/permissions"):segment("/api/permissions/","");
    if (!id || !whole(id,1)) BAD("Invalid permission or run number.");
    if (action==3) {
        g_autoptr(Json) run=one_sql("SELECT id,ended_at,status FROM runs WHERE id=?",id);
        g_autofree char *tool=line(VAL("tool_name"),200);
        if (!run || !*tool) BAD("A run and tool name are required.");
        Json *input=GET(board.body,"input");
        const char *cmd=input?field(input,"command"):"";
        g_autofree char *detail=clip(*cmd?cmd:input?json(input):"{}",12000);
        g_autofree char *what=line(*detail?detail:tool,250);
        g_autoptr(Json) prior=one_sql("SELECT answer FROM run_permissions WHERE run_id=? AND "
            "((answer='allow' AND scope='run' AND tool=?) OR answer='timeout') ORDER BY id DESC LIMIT 1",id,tool);
        const char *answer=GET(run,"ended_at") || EQ(field(run,"status"),"stopped")?"deny":!prior?"":EQ(field(prior,"answer"),"allow")?"allow":"deny";
        if (run_sql("INSERT INTO run_permissions(run_id,tool,what,detail,tool_use_id,answer,answered_at,answered_by)"
            " VALUES(?,?,?,?,?,?6,CASE WHEN ?6<>'' THEN datetime('now') END,CASE WHEN ?6<>'' THEN 'board' ELSE '' END)",
            id,tool,what,detail,VAL("tool_use_id"),answer)!=1) FAIL("Cannot record permission.");
        g_free(id); id=g_strdup_printf("%lld",sqlite3_last_insert_rowid(board.db));
    }
    if (action==2) {
        const char *answer=VAL("answer");
        if (!EQ(answer,"run") && !EQ(answer,"allow") && !EQ(answer,"deny")) BAD("Answer allow, run or deny.");
        if (run_sql("UPDATE run_permissions SET answer=?, scope=?, answered_at=datetime('now'),"
            "answered_by='kostas', message=? WHERE id=? AND answer='' AND EXISTS"
            "(SELECT 1 FROM runs WHERE runs.id=run_permissions.run_id AND ended_at IS NULL AND status<>'stopped')",
            EQ(answer,"deny")?"deny":"allow",EQ(answer,"run")?"run":"",EQ(answer,"deny")?"Denied on the board.":"",id)!=1)
            BAD("The permission has already been answered or its run ended.");
        run_sql("INSERT INTO notes(item_id,author,text) SELECT r.item_id,'kostas','Permission '||p.answer||' for '||p.tool"
                " FROM run_permissions p JOIN runs r ON r.id=p.run_id WHERE p.id=?",id);
    }
    Json *permission=one_sql(PERM_ROWS " WHERE p.id=?",id);
    if (!permission) BAD("No such permission.");
    if (action==2) permission_replies();
    if (action==1 && !*field(permission,"answer") && !board.capturing && !board.guest &&
        EQ(board.person,"kostas") && EQ(field(board.event,"method"),"GET") && local_read()) {
        double seconds=g_ascii_strtod(param("wait"),NULL);
        if (isfinite(seconds) && seconds>0) {
            for (size_t j=0;j<G_N_ELEMENTS(waits);j++) if (!waits[j].until) {
                waits[j]=(PermissionWait){board.id,NUM(GET(permission,"id")),
                    g_get_monotonic_time()+(gint64)(MIN(seconds,25.)*G_TIME_SPAN_SECOND)};
                json_object_put(permission);
                return;
            }
        }
    }
    Json *out=OBJ(); SET(out,"permission",permission);
    respond(action==3?201:200,out);
}

static const char *choice_name(const char *v) {
    static const char *labels[][2]={{"fable","Fable"},{"opus","Opus"},{"sonnet","Sonnet"},{"haiku","Haiku"},
        {"read-only","Read only"},{"workspace-write","Workspace"},{"danger-full-access","Full access"},
        {"xhigh","extra high"},{"auto","Auto"},{"acceptEdits","Accept edits"},{"plan","Plan only"},
        {"dontAsk","Don't ask"},{"bypassPermissions","Bypass permissions"},{"default","Manual"},{"manual","Manual"}};
    for (size_t j=0;j<G_N_ELEMENTS(labels);j++) if (EQ(v,labels[j][0])) return labels[j][1];
    return v;
}
static Json *run_row(Json *r,gboolean strip) {
    if (!r) return NULL;
    if (strip) { DEL(r,"tail"); DEL(r,"command"); }
    const char *session=field(r,"session");
    g_autofree char *url=GET(r,"ended_at") && !EQ(field(r,"provider"),"codex") && g_uuid_string_is_valid(session)?
        g_strconcat("claude://resume?session=",session,NULL):g_strdup("");
    SET(r,"desktop",STR(url));
    g_autoptr(Json) choices=json_tokener_parse(field(r,"choices"));
    g_autoptr(GString) label=g_string_new("");
    const char *keys[]={"model","effort","mode",NULL};
    for (int k=0;choices && keys[k];k++) {
        const char *s=field(choices,keys[k]);
        if (*s) g_string_append_printf(label,"%s%s",label->len?" · ":"",choice_name(s));
    }
    SET(r,"uses",STR(label->str));
    return r;
}
static Json *decorate(Json *list,gboolean strip) {
    EACH(list,k) run_row(AT(list,k),strip);
    return list;
}
static char *prompt(Json *row) {
    return g_strdup_printf("Work on wb-%s (%s) from the workbench. Read the item, answer and notes with get_item or wb show. "
        "Start it, follow this project's AGENTS.md or CLAUDE.md, then finish the item with a summary and your branch. "
        "Record run or permission failures with add_note on the original task without creating a blocker item. "
        "If you need a decision, file it independently. Never block one item on another.",field(row,"ref"),field(row,"title"));
}
static const char *configured(Json *prefs,int resume) {
    if (EQ(field(prefs,"agents.kind"),"codex")) return resume?"":field(prefs,"agents.codex-command");
    gboolean dsh=EQ(field(prefs,"agents.kind"),"dsh");
    return field(prefs,resume?(dsh?"agents.dsh-continue-command":"agents.continue-command"):
                              (dsh?"agents.dsh-command":"agents.command"));
}
// A continued session may span several runs. Compare its total against
// the transcript once, before rounding anything for display.
static Json *usage_today(void) {
    g_autoptr(Json) day=one_sql("SELECT unixepoch(date('now','localtime','-'||h||' hours'),"
        "h||' hours','utc')*1000 AS since FROM (SELECT coalesce((SELECT cast(value AS int)"
        " FROM settings WHERE key='day.start'),5) h)");
    if (!GET(day,"since")) return NULL;
    g_autoptr(Json) costs=rows_sql("SELECT session,count(*) n,sum(max(0,coalesce(cost,0))) spent"
        " FROM runs WHERE started_at>=datetime(?/1000,'unixepoch') GROUP BY session",field(day,"since"));
    if (!costs) return NULL;
    Json *sessions=ARR();
    SET(day,"sessions",sessions);
    EACH(costs,k) if (*field(AT(costs,k),"session")) PUSH(sessions,REF(GET(AT(costs,k),"session")));
    g_autoptr(Json) measured=board.demo?OBJ():usage_job("costs",day,NULL);
    double spent=0;
    int count=0;
    EACH(costs,k) {
        Json *row=AT(costs,k);
        count+=NUM(GET(row,"n"));
        spent+=MAX(json_object_get_double(GET(row,"spent")),json_object_get_double(GET(measured,field(row,"session"))));
    }
    Json *r=OBJ();
    SET(r,"today",INT(count)); SET(r,"spent",DBL(spent));
    if (!measured) SET(r,"usageUnavailable",BOOL(TRUE));
    return r;
}
static const char *limit_reason(Json *prefs, Json *today,int running) {
    if (board.demo) return "The disposable demo cannot launch agents.";
    if (!json_object_get_boolean(GET(prefs,"agents.on"))) return "Agents are turned off in Settings.";
    if (running>=NUM(GET(prefs,"agents.at-once"))) return "All agent slots are occupied.";
    if (!today || NUM(GET(today,"today"))>=NUM(GET(prefs,"agents.per-day"))) return "The daily run limit is reached.";
    double cap=json_object_get_double(GET(prefs,"agents.day-dollars"));
    if (cap>0 && GET(today,"usageUnavailable")) return "Cannot verify today's usage against the daily spending limit.";
    if (cap>0 && json_object_get_double(GET(today,"spent"))>=cap) return "The daily spending limit is reached.";
    return "";
}
static const char *refusal(Json *prefs,Json *today,int running) {
    const char *reason=limit_reason(prefs,today,running);
    if (!*reason && !activity_approved(configured(prefs,0))) return "Approve the configured agent command on this computer first.";
    return reason;
}
static void runs_view(void) {
    if (*param("item")) {
        g_autoptr(Json) i=item(param("item"));
        if (!i) BAD("No such item.");
        return respond(200,decorate(rows_sql(RUN_ROWS " WHERE r.item_id=? ORDER BY r.id DESC LIMIT 10",field(i,"id")),FALSE));
    }
    g_autoptr(Json) prefs=catalog_preferences();
    Json *result=usage_today();
    if (!result || !prefs) { json_object_put(result); FAIL("Cannot read run settings."); }
    const char *names[]={"on","phone","atOnce","perDay","cap","kind"};
    const char *config[]={"agents.on","agents.phone","agents.at-once","agents.per-day","agents.day-dollars","agents.kind"};
    for (size_t i=0;i<G_N_ELEMENTS(names);i++) SET(result,names[i],REF(GET(prefs,config[i])));
    Json *active=decorate(rows_sql(RUN_ROWS " WHERE r.ended_at IS NULL ORDER BY r.id"),TRUE);
    const char *why=(local_read() || phone_controls())?refusal(prefs,result,length(active)):inactive;
    gboolean allowed=!board.demo && (local_read() || phone_controls()) &&
        json_object_get_boolean(GET(prefs,"agents.on")) && activity_approved(configured(prefs,0));
    SET(result,"allowed",BOOL(allowed)); SET(result,"limited",BOOL(allowed && *why)); SET(result,"why",STR(why));
    SET(result,"running",INT(length(active))); SET(result,"active",active); SET(result,"desktop",BOOL(local_read() && EQ(board.person,"kostas") && !board.demo));
    SET(result,"spent",DBL(round(json_object_get_double(GET(result,"spent"))*100)/100));
    SET(result,"command",STR(configured(prefs,0)));
    SET(result,"prompt",STR("Read the item, answer and notes on Workbench, follow this project's instructions and record the result."));
    Json *starts=OBJ(), *defaults=OBJ(), *folders=ARR();
    gboolean codex=EQ(field(prefs,"agents.kind"),"codex");
    SET(defaults,"model",REF(GET(prefs,codex?"agents.codex-model":"agents.model")));
    SET(defaults,"effort",REF(GET(prefs,codex?"agents.codex-effort":"agents.effort")));
    SET(defaults,"mode",REF(GET(prefs,codex?"agents.codex-mode":"agents.mode")));
    SET(starts,"board",defaults); g_autofree char *derived=activity_resume(configured(prefs,0),starts);
    SET(result,"continueCommand",STR(*configured(prefs,1)?configured(prefs,1):derived));
    SET(result,"starts",starts);
    SET(result,"permissions",pending());
    SET(result,"runs",decorate(rows_sql(RUN_ROWS " ORDER BY r.id DESC LIMIT 30"),TRUE));
    g_autoptr(Json) projects=rows_sql("SELECT slug,path FROM projects WHERE path<>''");
    EACH(projects,k) if (g_file_test(field(AT(projects,k),"path"),G_FILE_TEST_IS_DIR))
        PUSH(folders,REF(GET(AT(projects,k),"slug")));
    SET(result,"folders",folders);
    respond(200,result);
}
static void event_view(Json *r,const char *id) {
    gint64 after=-1;
    g_ascii_string_to_signed(param("after"),10,-1,G_MAXINT32,&after,NULL);
    g_autofree char *n=g_strdup_printf("%" G_GINT64_FORMAT,after);
    Json *events=rows_sql("SELECT n,at,kind,tool,text,data FROM run_events WHERE run_id=? AND n>? ORDER BY n LIMIT 501",id,n);
    EACH(events,k) {
        Json *e=AT(events,k);
        if (!*field(e,"tool")) DEL(e,"tool");
        g_autoptr(Json) more=json_tokener_parse(field(e,"data"));
        if (json_object_is_type(more,json_type_object)) {
            json_object_object_foreach(more,key,v) SET(e,key,REF(v));
        }
        DEL(e,"data");
        after=NUM(GET(e,"n"));
    }
    Json *out=OBJ();
    SET(out,"run",run_row(r,TRUE)); SET(out,"events",events); SET(out,"next",INT(after));
    SET(out,"permissions",rows_sql("SELECT * FROM (" PERM_ROWS " WHERE p.run_id=? ORDER BY p.id DESC LIMIT 20) ORDER BY id",id));
    respond(200,out);
}

void activity_runs(int action) {
    if (action==0) return runs_view();
    if (action==1) {
        g_autoptr(Json) i=item(board.path+strlen("/api/runs/prompt/"));
        if (!i) BAD("No such item.");
        g_autofree char *s=prompt(i);
        Json *out=OBJ(); SET(out,"prompt",STR(s));
        return respond(200,out);
    }
    if (action==6) {
        g_autoptr(Json) prefs=catalog_preferences(),spec=OBJ();
        const char *cmd=*VAL("command")?VAL("command"):configured(prefs,0);
        if (board.demo || !board_only()) return activity_refuse(403);
        if (!activity_approved(cmd)) {
            activity_ask(cmd);
            return respond_error(403,"Review all pending commands with wb helper. If you trust all of them, run wb helper allow on this computer, then test again.");
        }
        SET(spec,"command",STR(cmd));
        g_autoptr(GError) err=NULL;
        Json *out=agent_job("test",spec,&err);
        if (!out) BAD("Testing the configured command failed.");
        return respond(200,out);
    }
    if (action>=4) return activity_control(action);
    g_autofree char *id=segment("/api/runs/",action==2?"/events":"");
    g_autoptr(Json) run=id?one_sql(RUN_ROWS " WHERE r.id=?",id):NULL;
    if (!run) return respond_error(404,"No such run.");
    if (action==2) return event_view(g_steal_pointer(&run),id);
    if (action==3) return respond(200,run_row(g_steal_pointer(&run),FALSE));
}
