static gboolean started;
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
    SET(welcome,"runs",rows_sql("SELECT id,pid,unit,tag,started_at,status FROM runs WHERE ended_at IS NULL AND instr(tag,?)=1",fingerprint));
    agents_message(welcome);
    g_autoptr(Json) pending=rows_sql("SELECT id FROM runs WHERE ended_at IS NOT NULL AND queued<>'' AND instr(tag,?)=1",fingerprint);
    EACH(pending,k) deliver_queued(field(AT(pending,k),"id"));
}
void activity_follow(void) { if (started) agents_follow(); }
void activity_shutdown(void) {
    if (started) agents_stop();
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
    if (!run || !local_tag(run) || (*field(message,"tag") && !EQ(field(message,"tag"),field(run,"tag"))) ||
        run_sql("BEGIN IMMEDIATE")<0) return;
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
        "status=coalesce(?5,status),exit_code=?6,ended_at=CASE WHEN ?5 IS NOT NULL THEN datetime('now') END,"
        "cwd=coalesce(nullif(?8,''),cwd)"
        " WHERE id=?7 AND ended_at IS NULL",tail->str,field(live,"result"),GET(live,"cost")?field(live,"cost"):NULL,
        field(live,"session"),status,code,id,field(live,"cwd"))>=0;
    if (ok) ok=run_sql("DELETE FROM run_events WHERE run_id=?1 AND n>0 AND n<=("
        "SELECT max(n)-500 FROM run_events WHERE run_id=?1)",id)>=0;
    if (ok && ended && !GET(run,"ended_at")) {
        const char *item_id=field(run,"item_id");
        gboolean moved=NUM(GET(run,"moved"))!=0;
        ok=run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench','Run #'||?||' · '||?)",
                   item_id,id,moved?"moved to Claude Desktop":status)==1;
        if (EQ(field(run,"kind"),"explain")) {
            if (ok && EQ(status,"done") && *field(live,"result"))
                ok=run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'agent',substr(?,1,12000))",
                    item_id,field(live,"result"))==1;
        } else if (ok && !moved) {
            int reset=run_sql("UPDATE items SET status='todo',version=version+1,updated_at=datetime('now') WHERE id=? AND (status='doing' OR "
                "(status='waiting' AND NOT EXISTS(SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id"
                " WHERE l.item_id=items.id AND b.status NOT IN ('done','dropped') AND b.answer='')))",item_id);
            ok=reset==0 || (reset==1 && run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench',"
                "'Run #'||?||' left this unfinished. Returned to to-do.')",item_id,id)==1);
            if (ok && EQ(status,"done") && EQ(field(run,"kind"),"run"))
                ok=run_sql("UPDATE runs SET incomplete=1 WHERE id=? AND EXISTS "
                    "(SELECT 1 FROM items WHERE id=runs.item_id AND status='todo')",id)>=0;
        }
        if (ok) ok=run_sql("UPDATE work_attempts SET ended_at=datetime('now'),session=(SELECT session FROM runs WHERE id=?1)"
            " WHERE run_id=?1 AND item_id=?2 AND ended_at IS NULL",id,item_id)>=0;
    }
    if (!ok || run_sql("COMMIT")<0) { run_sql("ROLLBACK"); return; }
    if (ended) {
        g_autoptr(Json) ack=OBJ();
        SET(ack,"t",STR("ack")); SET(ack,"id",REF(GET(message,"id")));
        agents_message(ack);
        deliver_queued(id);
    }
    access_notify();
}

void activity_choices(void) {
    g_autofree char *ref=segment("/api/items/","/agent");
    g_autoptr(Json) i=item(ref);
    if (!i) BAD("No such item.");
    const char *keys[]={"model","effort","mode"};
    const char *patterns[]={"^(|fable|opus|sonnet|haiku|gpt-6[.]3-astra|gpt-6[.]2-sol|gpt-6-luna)\\z","^(|low|medium|high|xhigh|max)\\z",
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

#include "activity_launch.h"
#include "activity_control.h"
#include "activity_auto.h"
#include "activity_branch.h"

void activity_agents(void) {
    extern void daily_refresh_landing(void);
    daily_refresh_landing();
    g_autofree char *start=since();
    if (!start) BAD("Invalid time for since.");
    const char *scope=*param("project")?param("project"):"*";
    g_autoptr(Json) rows=rows_sql("SELECT i.id,i.ref,i.project,i.title,i.kind,i.owner,i.status,i.priority,i.branch,"
        "i.session,i.session_device,i.session_provider,i.revision,i.merge_target,i.verification,i.remaining,i.needs_review,"
        "i.alive_at,i.updated_at,i.done_at,i.member_touched,"
        "coalesce(i.alive_at>datetime('now','-5 minutes'),0) recent,"
        "max(i.updated_at,coalesce(i.alive_at,'')) last_seen,"
        "max(i.updated_at,coalesce(i.alive_at,''))<=datetime('now','-1 day') quiet_day,"
        "i.updated_at<=datetime('now','-7 days') waiting_week,"
        "EXISTS(SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=i.id "
        "AND b.owner='kostas' AND b.status NOT IN ('done','dropped')) waits,"
        "(SELECT text FROM notes WHERE item_id=i.id AND text<>'created' AND author!='workbench' AND text NOT LIKE 'status: %' ORDER BY id DESC LIMIT 1) note,"
        "(SELECT id FROM runs WHERE item_id=i.id AND (kind!='explain' OR ended_at IS NULL) ORDER BY ended_at IS NULL DESC,id DESC LIMIT 1) last_run "
        "FROM items i JOIN projects p ON p.slug=i.project WHERE i.owner='agent' AND "
        "((?1='*' AND p.archived_at IS NULL) OR i.project=?1) AND (i.status IN ('doing','waiting','todo') "
        "OR (i.status='done' AND NOT (i.kind='decision' AND i.answer<>'' AND EXISTS(SELECT 1 FROM item_resolutions "
        "WHERE blocker_id=i.id AND revoked_at IS NULL)) AND (i.done_at>=?2 OR (i.branch<>'' AND i.done_at>=datetime('now','-60 days')))))"
        " ORDER BY coalesce(i.done_at,i.updated_at) DESC,i.id DESC",scope,start);
    if (!rows) FAIL("Cannot read agent work.");
    g_autoptr(Json) states=OBJ(),branches=OBJ(),prefs=catalog_preferences(),today=usage_today();
    g_autoptr(Json) running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    const char *why=(local_read() || phone_controls())?refusal(prefs,today,NUM(GET(running,"n"))):inactive;
    Json *out=OBJ(),*counts=OBJ();
    const char *groups[]={"running","ready","lost","stuck","finished","waits_on_you","quiet","blocked",NULL};
    for (int k=0;groups[k];k++) SET(out,groups[k],ARR());
    EACH(rows,k) {
        Json *i=AT(rows,k);
        const char *status=field(i,"status"),*branch=field(i,"branch");
        g_autoptr(Json) r=GET(i,"last_run")?run_row(one_sql(RUN_ROWS " WHERE r.id=?",field(i,"last_run")),TRUE):NULL;
        gboolean active=r && !GET(r,"ended_at");
        gboolean incomplete=r && NUM(GET(r,"incomplete"));
        gboolean stalled=r && !NUM(GET(r,"moved")) && (incomplete || EQ(field(r,"status"),"failed") || EQ(field(r,"status"),"stopped"));
        gboolean review=NUM(GET(i,"needs_review"))!=0;
        if (EQ(status,"todo") && !active && !stalled && !review) continue;
        gboolean recent=EQ(status,"doing") && NUM(GET(i,"recent"));
        SET(i,"alive",BOOL(active || recent));
        Json *entry=OBJ();
        SET(entry,"item",REF(i)); SET(entry,"note",STR(field(i,"note"))); SET(entry,"branch",STR(branch));
        if (EQ(status,"done") && !active) {
            SET(entry,"outcome",STR(field(i,"note"))); SET(entry,"ahead",NULL); SET(entry,"commits",INT(0));
            SET(entry,"merged",NULL); SET(entry,"done_at",REF(GET(i,"done_at")));
            SET(entry,"pics",rows_sql("SELECT id,caption,width,height FROM images WHERE item_id=? ORDER BY id",field(i,"id")));
            if (strcmp(field(i,"done_at"),start)>=0) PUSH(GET(out,"finished"),REF(entry));
            inspect_branch(out,states,branches,entry,why);
            json_object_put(entry);
        } else if (active || recent) {
            SET(entry,"run",REF(r)); SET(entry,"started_at",REF(GET(r?r:i,r?"started_at":"updated_at")));
            SET(entry,"alive_at",REF(GET(i,"alive_at")));
            SET(entry,"event",active?one_sql("SELECT kind,tool,text,at FROM run_events WHERE run_id=? AND kind!='message' ORDER BY n DESC LIMIT 1",field(r,"id")):NULL);
            PUSH(GET(out,"running"),entry);
        } else {
            const char *lane="stuck",*reason="waiting",*message="Waiting at least a week";
            Json *blocker=EQ(status,"waiting")?one_sql("SELECT b.id,b.project,b.title,b.kind,b.owner FROM item_links l "
                "JOIN items b ON b.id=l.blocker_id WHERE l.item_id=? AND b.answer='' AND b.status NOT IN ('done','dropped') "
                "ORDER BY b.owner='kostas' DESC,l.created_at,b.id LIMIT 1",field(i,"id")):NULL;
            if (review) {
                reason="review"; message="An answer was withdrawn";
            } else if (blocker && EQ(field(blocker,"owner"),"kostas")) {
                lane="waits_on_you"; reason="waits-on-you"; message="Waiting on your answer.";
            } else if (blocker) {
                lane=reason="blocked"; message="Waiting for another item";
            } else if (stalled) {
                reason=incomplete?"incomplete":field(r,"status");
                message=incomplete?"Run ended without a result or blocker":"The last run ended early.";
            } else if (EQ(status,"doing")) {
                if (NUM(GET(i,"quiet_day"))) { reason="no-sign-of-life"; message="No activity for at least a day"; }
                else { lane=reason="quiet"; message="Activity unconfirmed"; }
            } else if (!NUM(GET(i,"waiting_week"))) {
                lane=reason="blocked"; message="Waiting for an update";
            }
            SET(entry,"blocker",blocker); SET(entry,"run",REF(r));
            SET(entry,"reason",STR(reason)); SET(entry,"why",STR(message));
            SET(entry,"since",REF(GET(i,"last_seen")));
            Json *again=permitted(!EQ(lane,"stuck") || review?message:*why?why:check_target(i,RUN));
            SET(again,"kind",STR("run"));
            SET(entry,"again",again);
            PUSH(GET(out,lane),entry);
        }
    }
    for (int k=0;groups[k];k++) SET(counts,groups[k],INT(length(GET(out,groups[k]))));
    SET(out,"project",STR(scope)); SET(out,"since",STR(start)); SET(out,"counts",counts);
    external_pulls(out);
    SET(out,"start",permitted(why));
    respond(200,out);
}
