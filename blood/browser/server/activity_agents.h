static gboolean started;
static GHashTable *armed;
static char *fingerprint;
extern void access_notify(void);

static gboolean local_tag(Json *run) {
    return fingerprint && g_str_has_prefix(field(run,"tag"),fingerprint);
}
void activity_init(void) {
    if (started || board.demo) return;
    started=TRUE;
    agents_init();
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA1,helper_db,-1);
    fingerprint=g_strdup_printf("wb-run-%.10s-",hash);
    g_autoptr(Json) welcome=OBJ();
    SET(welcome,"t",STR("welcome"));
    SET(welcome,"runs",rows_sql("SELECT id,pid,unit,tag,started_at FROM runs WHERE ended_at IS NULL AND instr(tag,?)=1",fingerprint));
    agents_message(welcome);
}
void activity_follow(void) { if (started) agents_follow(); }
void activity_shutdown(void) {
    if (started) agents_stop();
    g_clear_pointer(&armed,g_hash_table_unref);
    g_clear_pointer(&fingerprint,g_free);
}

// Acknowledge a completed run only after durable storage. The existing
// helper re-sends its final report until it gets this acknowledgement.
void helper_send(Json *input) {
    g_autoptr(Json) message=input;
    const char *id=field(message,"id");
    gboolean ended=EQ(field(message,"t"),"ended");
    Json *live=GET(message,"live");
    if (!live || !*id) return;
    g_autoptr(Json) run=one_sql("SELECT * FROM runs WHERE id=?",id);
    if (!run || !local_tag(run) || run_sql("BEGIN IMMEDIATE")<0) return;
    Json *events=GET(live,"events"),*lines=GET(live,"lines");
    g_autoptr(GString) tail=g_string_new("");
    EACH(lines,i) g_string_append_printf(tail,"%s%s",i?"\n":"",text(AT(lines,i)));
    gboolean ok=TRUE;
    EACH(events,i) {
        Json *event=AT(events,i);
        g_autoptr(Json) data=OBJ();
        json_object_object_foreach(event,k,v) {
            if (!EQ(k,"n") && !EQ(k,"at") && !EQ(k,"kind") && !EQ(k,"tool") && !EQ(k,"text"))
                SET(data,k,REF(v));
        }
        if (run_sql("INSERT OR IGNORE INTO run_events(run_id,n,at,kind,tool,text,data) VALUES(?,?,?,?,?,?,?)",
                    id,field(event,"n"),field(event,"at"),field(event,"kind"),field(event,"tool"),field(event,"text"),
                    json_object_object_length(data)?json(data):"")<0) ok=FALSE;
    }
    const char *code=GET(message,"code")?field(message,"code"):NULL;
    const char *status=!ended?NULL:EQ(field(run,"status"),"stopped")?"stopped":
        code && EQ(code,"0") && !json_object_get_boolean(GET(live,"isError"))?"done":"failed";
    if (ok) ok=run_sql("UPDATE runs SET tail=?,result=?,cost=coalesce(?,cost),session=coalesce(nullif(?,''),session),"
        "status=coalesce(?5,status),exit_code=?6,ended_at=CASE WHEN ?5 IS NOT NULL THEN datetime('now') END"
        " WHERE id=?7 AND ended_at IS NULL",tail->str,field(live,"result"),GET(live,"cost")?field(live,"cost"):NULL,
        field(live,"session"),status,code,id)>=0;
    if (ok) ok=run_sql("DELETE FROM run_events WHERE run_id=?1 AND n>0 AND n<=("
        "SELECT max(n)-500 FROM run_events WHERE run_id=?1)",id)>=0;
    if (ok && ended && !GET(run,"ended_at")) {
        const char *description=EQ(field(run,"kind"),"explain") && *field(live,"result")?
            field(live,"result"):status;
        ok=run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench','Run #'||?||' · '||?)",
                   field(run,"item_id"),id,description)==1;
    }
    if (!ok || run_sql("COMMIT")<0) { run_sql("ROLLBACK"); return; }
    if (ended) {
        g_autoptr(Json) ack=OBJ();
        SET(ack,"t",STR("ack")); SET(ack,"id",REF(GET(message,"id")));
        agents_message(ack);
    }
    access_notify();
}

void activity_choices(void) {
    g_autofree char *ref=segment("/api/items/","/agent");
    g_autoptr(Json) i=item(ref);
    if (!i) BAD("No such item.");
    const char *keys[]={"model","effort","mode"};
    const char *patterns[]={"^(|fable|opus|sonnet|haiku)\\z","^(|low|medium|high|xhigh|max)\\z",
        "^(auto|acceptEdits|plan|dontAsk|bypassPermissions)\\z"};
    for (size_t j=0;j<G_N_ELEMENTS(keys);j++) {
        const char *key=keys[j];
        if (GET(board.body,key) && (!json_object_is_type(GET(board.body,key),json_type_string) ||
            !g_regex_match_simple(patterns[j],VAL(key),0,0))) BAD("Unknown agent choice.");
    }
    const char *id=field(i,"id");
    if (run_sql("UPDATE items SET agent_model=CASE ? WHEN '1' THEN ? ELSE agent_model END,"
        "agent_effort=CASE ? WHEN '1' THEN ? ELSE agent_effort END,agent_mode=CASE ? WHEN '1' THEN ? ELSE agent_mode END"
        " WHERE id=?",HAS("model")?"1":"0",GET(board.body,"model")?VAL("model"):NULL,
        HAS("effort")?"1":"0",GET(board.body,"effort")?VAL("effort"):NULL,
        HAS("mode")?"1":"0",GET(board.body,"mode")?VAL("mode"):NULL,id)!=1) FAIL("Could not save choices.");
    respond(200,items_full(id));
}

static gboolean overrides(Json *i,Json *prefs) {
    return *field(i,"agent_model") || *field(i,"agent_mode") || *field(i,"agent_effort") ||
        *field(prefs,"agents.mode") || *field(prefs,"agents.model") || *field(prefs,"agents.effort");
}
static void launch_agent(Json *i,const char *land,gboolean automatic) {
    g_autoptr(Json) prefs=catalog_preferences(), today=usage_today();
    if (!i || !prefs) { if (automatic) return; BAD("No such item."); }
    g_autoptr(Json) running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    const char *why=refusal(prefs,today,NUM(GET(running,"n")));
    if (*why) {
        if (automatic) return;
        if (!board.demo && json_object_get_boolean(GET(prefs,"agents.on"))) activity_ask(configured(prefs,0));
        return respond_error(403,why);
    }
    if (overrides(i,prefs)) {
        if (automatic) return;
        return activity_refuse(501);
    }
    const char *item_id=field(i,"id"),*project=field(i,"project");
    g_autoptr(Json) p=one_sql("SELECT coalesce((SELECT path FROM project_folders WHERE device='' AND project=p.slug),"
        "p.path) AS path FROM projects p WHERE slug=? AND archived_at IS NULL",project);
    if (!p || !g_path_is_absolute(field(p,"path"))) {
        if (automatic) return;
        BAD("Set the project folder first.");
    }
    const char *cmd=configured(prefs,0);
    g_autofree char *session=g_uuid_string_random();
    g_autoptr(Json) r=one_sql("INSERT INTO runs(item_id,project,command,session,started_from,kind,started_by) "
        "SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM runs WHERE item_id=?1 AND ended_at IS NULL)"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=?1"
        " AND (b.status NOT IN ('done','dropped') OR b.member_touched<>''))"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.item_id WHERE l.blocker_id=?1"
        " AND b.member_touched<>'') RETURNING id",
        item_id,project,cmd,strstr(cmd,"WB_SESSION")?session:"",automatic?"autopilot":"this computer",
        land?"land":"run",automatic?"board":"kostas");
    if (!r && automatic) return;
    if (!r) BAD("This item has a running agent or a dependency that needs attention.");
    const char *id=field(r,"id");
    g_autofree char *suffix=g_uuid_string_random(), *tag=g_strdup_printf("%s%s-%.6s",fingerprint,id,suffix);
    g_autofree char *ref=g_strconcat("wb-",field(i,"ref"),NULL),*message=land?g_strdup(land):prompt(i);
    g_autoptr(Json) spec=OBJ();
    Json *vars=OBJ();
    SET(vars,"WB_RUN",STR(id)); SET(vars,"WB_PROMPT",STR(message)); SET(vars,"WB_SESSION",STR(session));
    SET(vars,"WB_ITEM",STR(ref)); SET(vars,"WB_TITLE",REF(GET(i,"title"))); SET(vars,"WB_PROJECT",STR(project));
    SET(vars,"WB_KIND",STR(land?"land":"run"));
    SET(spec,"vars",vars); SET(spec,"command",STR(cmd)); SET(spec,"tag",STR(tag));
    SET(spec,"folder",REF(GET(p,"path"))); SET(spec,"id",REF(GET(r,"id")));
    if (run_sql("UPDATE runs SET tag=? WHERE id=?",tag,id)!=1) {
        run_sql("UPDATE runs SET status='failed',ended_at=datetime('now') WHERE id=?",id);
        if (automatic) return;
        FAIL("Could not prepare the run.");
    }
    g_autoptr(GError) error=NULL;
    g_autoptr(Json) launched=agent_job("run",spec,&error);
    if (!launched) {
        run_sql("UPDATE runs SET status='failed',ended_at=datetime('now'),error=? WHERE id=?",
                error?error->message:"Launch failed.",id);
        if (automatic) return;
        BAD(error?error->message:"Launch failed.");
    }
    run_sql("UPDATE runs SET pid=?,unit=?,cwd=? WHERE id=?",field(launched,"pid"),field(launched,"unit"),
        field(launched,"cwd"),id);
    if (land) run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench','Merge run #'||?||' started')",item_id,id);
    if (automatic) { access_notify(); return; }
    Json *out=OBJ();
    SET(out,"run",run_row(one_sql(RUN_ROWS " WHERE r.id=?",id),FALSE)); SET(out,"item",items_full(item_id));
    respond(201,out);
}

void activity_land(Json *i,const char *land) {
    if (!activity_trusted()) return activity_refuse(403);
    if (!i) BAD("No such item.");
    if (*field(i,"member_touched")) return respond_error(403,"Approve this member's changes first.");
    if (!EQ(field(i,"owner"),"agent") || !EQ(field(i,"status"),land?"done":"todo") || *field(i,"taken_by"))
        BAD("Start an agent on an open to-do assigned to agents.");
    Json *choices=GET(board.body,"choices");
    if (HAS("answer") || HAS("object") || json_object_get_boolean(GET(board.body,"explain")) ||
        (choices && (!json_object_is_type(choices,json_type_object) || json_object_object_length(choices))))
        return activity_refuse(501);
    launch_agent(i,land,FALSE);
}

void activity_launch(void) {
    g_autoptr(Json) i=item(VAL("item"));
    activity_land(i,NULL);
}

#include "activity_auto.h"
#include "activity_branch.h"

void activity_agents(void) {
    g_autofree char *start=since();
    if (!start) BAD("Invalid time for since.");
    const char *scope=*param("project")?param("project"):"*";
    g_autoptr(Json) rows=rows_sql("SELECT i.id,i.ref,i.project,i.title,i.kind,i.owner,i.status,i.priority,i.branch,"
        "i.session,i.alive_at,i.updated_at,i.done_at,i.member_touched,"
        "EXISTS(SELECT 1 FROM notes WHERE item_id=i.id AND author='workbench' AND text LIKE 'Landed: found in %') landed,"
        "EXISTS(SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=i.id "
        "AND b.owner='kostas' AND b.status NOT IN ('done','dropped')) waits,"
        "(SELECT text FROM notes WHERE item_id=i.id AND text<>'created' ORDER BY id DESC LIMIT 1) note,"
        "(SELECT id FROM runs WHERE item_id=i.id ORDER BY id DESC LIMIT 1) last_run "
        "FROM items i JOIN projects p ON p.slug=i.project WHERE i.owner='agent' AND "
        "((?1='*' AND p.archived_at IS NULL) OR i.project=?1) AND (i.status IN ('doing','waiting','todo') "
        "OR (i.status='done' AND (i.done_at>=?2 OR (i.branch<>'' AND i.done_at>=datetime('now','-30 days')))))"
        " ORDER BY coalesce(i.done_at,i.updated_at) DESC,i.id DESC",scope,start);
    if (!rows) FAIL("Cannot read agent work.");
    g_autoptr(Json) states=OBJ(),branches=OBJ(),prefs=catalog_preferences(),today=usage_today();
    g_autoptr(Json) running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    const char *why=local_read()?refusal(prefs,today,NUM(GET(running,"n"))):inactive;
    Json *out=OBJ(),*counts=OBJ();
    const char *groups[]={"running","ready","lost","stuck","finished","waits_on_you",NULL};
    for (int k=0;groups[k];k++) SET(out,groups[k],ARR());
    EACH(rows,k) {
        Json *i=AT(rows,k);
        const char *status=field(i,"status"),*branch=field(i,"branch");
        g_autoptr(Json) r=GET(i,"last_run")?run_row(one_sql(RUN_ROWS " WHERE r.id=?",field(i,"last_run")),TRUE):NULL;
        gboolean active=r && !GET(r,"ended_at");
        gboolean stalled=r && (EQ(field(r,"status"),"failed") || EQ(field(r,"status"),"stopped"));
        if (EQ(status,"todo") && !active && !stalled) continue;
        SET(i,"alive",BOOL(active));
        Json *entry=OBJ();
        SET(entry,"item",REF(i)); SET(entry,"note",STR(field(i,"note"))); SET(entry,"branch",STR(branch));
        if (EQ(status,"done")) {
            SET(entry,"outcome",STR(field(i,"note"))); SET(entry,"ahead",NULL); SET(entry,"commits",INT(0));
            SET(entry,"merged",NULL); SET(entry,"done_at",REF(GET(i,"done_at")));
            SET(entry,"pics",rows_sql("SELECT id,caption,width,height FROM images WHERE item_id=? ORDER BY id",field(i,"id")));
            if (strcmp(field(i,"done_at"),start)>=0) PUSH(GET(out,"finished"),REF(entry));
            inspect_branch(out,states,branches,entry,why);
            json_object_put(entry);
        } else if (active || (EQ(status,"doing") && !stalled)) {
            SET(entry,"run",REF(r)); SET(entry,"started_at",REF(GET(r?r:i,r?"started_at":"updated_at")));
            SET(entry,"alive_at",REF(GET(i,"alive_at")));
            SET(entry,"event",r?one_sql("SELECT kind,tool,text,at FROM run_events WHERE run_id=? ORDER BY n DESC LIMIT 1",field(r,"id")):NULL);
            PUSH(GET(out,"running"),entry);
        } else {
            SET(entry,"run",REF(r)); SET(entry,"reason",STR(stalled?field(r,"status"):"waiting"));
            SET(entry,"why",STR(stalled?"The last run ended early.":"Waiting on another item."));
            SET(entry,"since",REF(GET(i,"updated_at")));
            SET(entry,"again",json_tokener_parse("{\"kind\":\"run\",\"allowed\":false,\"why\":\"Review this item first.\"}"));
            if (NUM(GET(i,"waits"))) {
                SET(entry,"reason",STR("waits-on-you")); SET(entry,"why",STR("Waiting on your answer."));
                PUSH(GET(out,"waits_on_you"),entry);
            } else PUSH(GET(out,"stuck"),entry);
        }
    }
    for (int k=0;k<5;k++) SET(counts,groups[k],INT(length(GET(out,groups[k]))));
    SET(out,"project",STR(scope)); SET(out,"since",STR(start)); SET(out,"counts",counts);
    SET(out,"limits",json_tokener_parse("[\"Pull request status has not been verified.\"]"));
    SET(out,"start",permitted(why));
    respond(200,out);
}
