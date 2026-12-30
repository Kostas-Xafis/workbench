// Modes accepted by launch_mode in activity.blood.
enum { RUN=0, ANSWER=1, OBJECT=2, TAKE=4, EXPLAIN=8, LAND=16, CONTINUE=32 };
int activity_options(void) {
    return (HAS("answer")?ANSWER:0) | (HAS("object")?OBJECT:0) |
        (json_object_get_boolean(GET(board.body,"take"))?TAKE:0) |
        (json_object_get_boolean(GET(board.body,"explain"))?EXPLAIN:0);
}
static gboolean session_id(const char *s) {
    return g_uuid_string_is_valid(s) || (g_str_has_prefix(s,"session-") && g_uuid_string_is_valid(s+8));
}
static gboolean restartable(Json *i) {
    g_autoptr(Json) last=one_sql("SELECT status,moved FROM runs WHERE item_id=? ORDER BY id DESC LIMIT 1",field(i,"id"));
    if (last && !NUM(GET(last,"moved")) &&
        (EQ(field(last,"status"),"failed") || EQ(field(last,"status"),"stopped"))) return TRUE;
    g_autoptr(Json) stale=one_sql("SELECT id FROM items WHERE id=? AND status='doing' AND "
        "max(updated_at,coalesce(alive_at,''),coalesce((SELECT max(at) FROM notes WHERE item_id=items.id),'')) "
        "<=datetime('now','-1 day')",field(i,"id"));
    return stale!=NULL;
}
static const char *check_target(Json *i,int mode) {
    if (!i) return "No such item.";
    const char *status=field(i,"status"),*kind=field(i,"kind");
    gboolean own=EQ(field(i,"owner"),"kostas");
    if (mode==CONTINUE) return "";
    if (mode==LAND) return !own && EQ(status,"done")?"":"Only a finished agent item can be merged.";
    if (EQ(status,"done") || EQ(status,"dropped")) return "This item is closed.";
    if (mode==EXPLAIN) return "";
    if (*field(i,"taken_by") && !EQ(field(i,"taken_by"),"kostas")) {
        g_autoptr(Json) held=one_sql("SELECT id FROM items WHERE id=? AND max(updated_at,coalesce(taken_at,''),"
            "coalesce(alive_at,''))>datetime('now','-3 days')",field(i,"id"));
        if (held) return "Someone else has taken the item.";
    }
    if (mode==ANSWER || mode==OBJECT) {
        if (own && (EQ(kind,"review") || EQ(kind,"notice") || (mode==ANSWER && EQ(kind,"decision")))) return "";
        return "Choose an open decision, review or notice. Only reviews and notices accept objections.";
    }
    if (mode==TAKE && ((own && (EQ(kind,"task") || EQ(kind,"bug"))) ||
        (EQ(kind,"idea") && (own || EQ(status,"todo"))))) return "";
    if (!own && !EQ(kind,"idea") && (EQ(status,"todo") || restartable(i))) return "";
    return "Start an agent on a to-do, hand over your task or answer an open ask.";
}

static Json *pick_choices(Json *i,Json *prefs,Json *once) {
    if (once && !json_object_is_type(once,json_type_object)) return NULL;
    g_autoptr(Json) choices=OBJ();
    const char *keys[]={"model","effort","mode"};
    const char *patterns[]={"^(|fable|opus|sonnet|haiku|gpt-6[.]3-astra|gpt-6[.]2-sol|gpt-6-luna)\\z","^(|low|medium|high|xhigh|max)\\z",
        "^(auto|acceptEdits|plan|dontAsk|bypassPermissions)\\z"};
    for (size_t j=0;j<G_N_ELEMENTS(keys);j++) {
        g_autofree char *column=g_strconcat("agent_",keys[j],NULL);
        gboolean codex=EQ(field(prefs,"agents.kind"),"codex");
        if (codex && j==2) continue;
        g_autofree char *pref=g_strconcat(codex?"agents.codex-":"agents.",keys[j],NULL);
        Json *value=GET(once,keys[j]);
        if (!value) value=GET(i,column);
        if (j==0 && value && *text(value) && g_str_has_prefix(text(value),"gpt-")!=codex) {
            if (GET(once,keys[j])) return NULL;
            value=NULL;
        }
        if (!value && *field(prefs,pref)) value=GET(prefs,pref);
        if (!value) continue;
        if (!json_object_is_type(value,json_type_string) ||
            strlen(text(value))!=(size_t)json_object_get_string_len(value) ||
            !g_regex_match_simple(patterns[j],text(value),0,0)) return NULL;
        if (!EQ(field(prefs,"agents.kind"),"dsh")) SET(choices,keys[j],REF(value));
    }
    return g_steal_pointer(&choices);
}

static char *run_prompt(Json *i,const char *kind,const char *msg) {
    if (msg) return g_strdup_printf("%s\n\n(Sent from the Workbench board on wb-%s. %s)",msg,field(i,"ref"),
        EQ(kind,"explain")?"Reply in plain words and change nothing. The board saves your reply as a note.":
        EQ(kind,"land")?"Record the merge result or failure on the original item without a separate blocker. Leave its status as it is.":
        "File questions on the board. Record run or permission failures on the original item without a separate blocker.");
    if (EQ(kind,"explain")) return g_strdup_printf("Explain wb-%s (%s). Read the item, its history and relevant code. "
        "Change nothing. Do not edit files, commit or update the item. Say what is needed and what you recommend "
        "in plain words in under 250 words. The board adds your reply as a note.",field(i,"ref"),field(i,"title"));
    return prompt(i);
}
static gboolean hand_over(Json *i,int mode) {
    const char *id=field(i,"id");
    if (mode==ANSWER || mode==OBJECT) return items_agent_answer(id,mode==OBJECT);
    if (mode!=TAKE || (EQ(field(i,"owner"),"agent") && !EQ(field(i,"kind"),"idea"))) return TRUE;
    return run_sql("UPDATE items SET owner='agent',status='todo',kind=CASE WHEN kind='idea' THEN 'task' ELSE kind END,"
            "decide_by=NULL,deferred_until=NULL,version=version+1,updated_at=datetime('now') WHERE id=?",id)==1 &&
        run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'kostas','Handed to an agent to work on')",id)==1;
}

// A manual request replies synchronously. An automatic launch reports
// failure to its caller, including a continuation from queued messages.
typedef struct {
    int mode;
    Json *parent;
    const char *message, *automatic, *land, *request;
    gboolean tell;
} Launch;
static const char *start_agent(Json *i,Launch l) {
    const char *why=check_target(i,l.mode);
    if (*why) return why;
    Json *source=i;
    if (*field(i,"member_touched")) return "Approve this member's changes first.";
    g_autoptr(Json) version=one_sql("PRAGMA data_version");
    // Reserve a slot on the work released by a decision, never on a closed question.
    g_autoptr(Json) linked=NULL;
    if (l.mode==ANSWER && EQ(field(i,"kind"),"decision")) {
        g_autoptr(Json) waiters=one_sql("SELECT 1 FROM item_links l JOIN items w ON w.id=l.item_id "
            "WHERE l.blocker_id=? AND (w.status='waiting' OR w.needs_review) LIMIT 1",field(i,"id"));
        if (waiters) {
            linked=one_sql("SELECT w.* FROM item_links l JOIN items w ON w.id=l.item_id "
                "WHERE l.blocker_id=?1 AND w.status='waiting' AND w.project=?2 AND w.owner='agent' AND w.kind<>'idea' "
                "AND w.needs_review=0 AND w.member_touched='' AND w.taken_by IN ('','kostas') AND NOT EXISTS "
                "(SELECT 1 FROM item_links b WHERE b.item_id=w.id AND b.blocker_id<>?1) "
                "AND NOT EXISTS (SELECT 1 FROM item_links b WHERE b.item_id=?1) ORDER BY w.priority,w.id LIMIT 1",
                field(i,"id"),field(i,"project"));
            if (!linked) return "No linked task here can run yet. Untick send and save the answer.";
            i=linked;
        }
    }
    const char *item_id=field(i,"id"),*project=field(i,"project");
    g_autoptr(Json) prefs=catalog_preferences(),today=usage_today();
    g_autoptr(Json) running=one_sql("SELECT count(*) n FROM runs WHERE ended_at IS NULL");
    why=limit_reason(prefs,today,NUM(GET(running,"n")));
    if (*why) return why;
    g_autoptr(Json) p=one_sql("SELECT coalesce((SELECT path FROM project_folders WHERE device='' AND project=p.slug),"
        "p.path) AS path FROM projects p WHERE slug=? AND archived_at IS NULL",project);
    const char *folder=field(p,"path");
    if (!g_path_is_absolute(folder) || !g_file_test(folder,G_FILE_TEST_IS_DIR)) return "Set the project folder first.";
    const char *kind=l.parent?field(l.parent,"kind"):l.land?"land":l.mode==EXPLAIN?"explain":"run";
    g_autofree char *uuid=g_uuid_string_random();
    const char *session=l.parent?field(l.parent,"session"):uuid;
    if (l.parent && (!GET(l.parent,"ended_at") || !session_id(session))) return "There is no ended session to continue.";
    if (l.parent) {
        const char *provider=g_str_has_prefix(session,"session-")?"dsh":EQ(field(l.parent,"provider"),"codex")?"codex":"claude";
        if (*field(l.parent,"provider") && !EQ(field(l.parent,"provider"),provider)) return "This session does not match the recorded agent.";
        if (*field(l.parent,"computer") && !EQ(field(l.parent,"computer"),g_get_host_name())) return "Continue on the original computer.";
        if (!EQ(project,field(l.parent,"project"))) return "The item changed projects. Start a fresh run.";
        SET(prefs,"agents.kind",STR(provider));
    }
    Json *choices=pick_choices(i,prefs,l.automatic || l.parent || l.land?NULL:GET(board.body,"choices"));
    if (!choices) return "Invalid model, effort or permission mode.";
    g_autoptr(Json) spec=OBJ();
    SET(spec,"choices",choices);
    gboolean explicit_resume=l.parent && *configured(prefs,1);
    SET(spec,"base",STR(configured(prefs,explicit_resume)));
    const char *approval=activity_command(spec,l.parent?(explicit_resume?0:2):l.mode==EXPLAIN?1:0,prefs);
    if (!approval) return "This command cannot safely take these flags. Check the command in Settings.";
    if (!activity_approved(approval)) {
        if (!l.automatic) activity_ask(approval);
        return "Approve this exact agent command on this computer first.";
    }
    const char *cmd=field(spec,"command"),*cwd=l.parent && *field(l.parent,"cwd")?field(l.parent,"cwd"):folder;
    Json *live=GET(spec,"live"), *uses=GET(spec,"uses");
    const char *flags=GET(live,"ask")?(GET(live,"tell")?"ask,tell":"ask"):GET(live,"tell")?"tell":"";
    const char *origin=l.automatic?(l.parent?"this computer":l.automatic):*access_device_id()?board.device:"this computer";
    // The dependency check, answer, and slot reservation commit together.
    if (run_sql("BEGIN IMMEDIATE")<0) return "The board is busy.";
    // External wb commands can write during the transcript scan. Refuse a
    // stale decision rather than committing it against a different budget.
    g_autoptr(Json) current=one_sql("PRAGMA data_version");
    if (!current || !version || !EQ(field(current,"data_version"),field(version,"data_version"))) {
        run_sql("ROLLBACK");
        return "The board changed during the launch checks. Try again.";
    }
    g_autoptr(Json) fresh=one_sql("SELECT id FROM items WHERE id=? AND version=? AND owner=?",item_id,field(i,"version"),field(i,"owner"));
    if (!fresh || (EQ(kind,"run") && NUM(GET(i,"needs_review")))) {
        run_sql("ROLLBACK");
        return "The item or its answer changed. Review it before starting.";
    }
    if (EQ(kind,"run")) {
        g_autoptr(Json) claim=one_sql("SELECT 1 FROM work_attempts WHERE item_id=? AND run_id IS NULL AND ended_at IS NULL",item_id);
        if (claim) {
            run_sql("ROLLBACK");
            return "Another agent holds this task. Request a handoff before starting.";
        }
    }
    if (linked && !hand_over(source,l.mode)) {
        run_sql("ROLLBACK");
        return "Could not record this answer.";
    }
    if (linked || l.request) {
        g_autoptr(Json) pending=one_sql("SELECT 1 FROM resume_requests q JOIN items i ON i.id=q.item_id "
            "WHERE q.item_id=?1 AND q.state='pending' AND (?2 IS NULL OR (q.id=?2 AND q.auto=1)) "
            "AND i.status='todo' AND i.owner='agent' AND i.member_touched='' AND i.needs_review=0",item_id,l.request);
        if (!pending) {
            run_sql("ROLLBACK");
            return "This handoff is no longer available. Read the task again.";
        }
    }
    g_autoptr(Json) r=one_sql("INSERT INTO runs(item_id,project,command,session,started_from,kind,started_by,"
        "continues,cwd,choices,live) SELECT ?,?,?,?,?,?,?,?,?,?,?"
        " WHERE NOT EXISTS (SELECT 1 FROM runs WHERE ended_at IS NULL AND (item_id=?1 OR (?4<>'' AND session=?4)))"
        " AND (SELECT count(*) FROM runs WHERE ended_at IS NULL)<CAST(?12 AS INTEGER)"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.blocker_id WHERE l.item_id=?1"
        " AND ((?13='1' AND b.status NOT IN ('done','dropped') AND b.answer='') OR b.member_touched<>''))"
        " AND NOT EXISTS (SELECT 1 FROM item_links l JOIN items b ON b.id=l.item_id WHERE l.blocker_id=?1"
        " AND b.member_touched<>'') RETURNING id",
        item_id,project,cmd,l.parent || strstr(cmd,"WB_SESSION")?session:"",origin,kind,
        l.automatic && !l.parent?"board":"kostas",l.parent?field(l.parent,"id"):NULL,cwd,
        json_object_object_length(uses)?json(uses):"",flags,field(prefs,"agents.at-once"),
        EQ(kind,"explain")?"0":"1");
    if (!r || (!linked && !hand_over(i,l.mode))) {
        run_sql("ROLLBACK");
        return r?"Could not record this answer or handoff.":"The item or session is busy, blocked or needs approval.";
    }
    const char *id=field(r,"id");
    g_autofree char *suffix=g_uuid_string_random(), *tag=g_strdup_printf("%s%s-%.6s",fingerprint,id,suffix);
    g_autofree char *attempt=g_uuid_string_random();
    gboolean take=!l.automatic && l.mode!=EXPLAIN && !l.parent && !l.land;
    if (run_sql("UPDATE runs SET tag=?,provider=?,computer=? WHERE id=?",tag,field(prefs,"agents.kind"),g_get_host_name(),id)!=1 ||
        (EQ(kind,"run") && (
            run_sql("UPDATE work_attempts SET ended_at=datetime('now') WHERE item_id=? AND ended_at IS NULL",item_id)<0 ||
            run_sql("INSERT INTO work_attempts(attempt,item_id,person,provider,session,device,run_id,folder)"
                " SELECT ?,item_id,person,provider,session,computer,id,cwd FROM runs WHERE id=?",attempt,id)!=1 ||
            run_sql("UPDATE resume_requests SET state='claimed',attempt=? WHERE item_id=? AND state='pending'",attempt,item_id)<0)) ||
        (take && run_sql("UPDATE items SET taken_by='kostas',taken_at=datetime('now') WHERE id=?",item_id)!=1)) {
        run_sql("ROLLBACK");
        return "Could not reserve the agent slot.";
    }
    g_autoptr(Json) reserved=one_sql("SELECT version,taken_at,(SELECT max(id) FROM notes WHERE item_id=items.id) note FROM items WHERE id=?",item_id);
    if (!reserved || run_sql("COMMIT")<0) {
        run_sql("ROLLBACK");
        return "Could not reserve the agent slot.";
    }
    g_autofree char *ref=g_strconcat("wb-",field(i,"ref"),NULL);
    g_autofree char *message=l.land?g_strdup(l.land):run_prompt(i,kind,l.message);
    Json *vars=OBJ();
    SET(vars,"WB_RUN",STR(id)); SET(vars,"WB_PROMPT",STR(message)); SET(vars,"WB_SESSION",STR(session));
    SET(vars,"WB_ITEM",STR(ref)); SET(vars,"WB_TITLE",REF(GET(i,"title"))); SET(vars,"WB_PROJECT",STR(project));
    SET(vars,"WB_KIND",STR(kind)); SET(spec,"vars",vars);
    if (l.parent) { SET(vars,"WB_RESUME",STR(session)); SET(spec,"resume",STR(session)); }
    SET(spec,"tag",STR(tag)); SET(spec,"cwd",STR(cwd)); SET(spec,"folder",STR(folder)); SET(spec,"id",REF(GET(r,"id")));
    g_autoptr(GError) error=NULL;
    g_autoptr(Json) launched=agent_job("run",spec,&error);
    if (!launched) {
        if (run_sql("BEGIN IMMEDIATE")>=0) {
            gboolean ok=run_sql("UPDATE runs SET status=CASE WHEN status='stopped' THEN status ELSE 'failed' END,"
                "ended_at=datetime('now'),error=? WHERE id=? AND ended_at IS NULL",error?error->message:"Launch failed.",id)>=0 &&
                run_sql("UPDATE work_attempts SET ended_at=datetime('now') WHERE attempt=? AND ended_at IS NULL",attempt)>=0;
            if (ok && take) {
                gboolean restore=l.mode==TAKE;
                int changed=run_sql("UPDATE items SET taken_by=?1,taken_at=nullif(?2,''),"
                    "owner=coalesce(?3,owner),status=coalesce(?4,status),kind=coalesce(?5,kind),"
                    "decide_by=CASE WHEN ?3 IS NULL THEN decide_by ELSE nullif(?6,'') END,"
                    "deferred_until=CASE WHEN ?3 IS NULL THEN deferred_until ELSE nullif(?7,'') END,version=version+1"
                    " WHERE id=?8 AND version=?9 AND taken_by='kostas' AND taken_at=?10 AND"
                    " coalesce((SELECT max(id) FROM notes WHERE item_id=items.id),0)=CAST(?11 AS INTEGER)",
                    field(i,"taken_by"),field(i,"taken_at"),restore?field(i,"owner"):NULL,restore?field(i,"status"):NULL,
                    restore?field(i,"kind"):NULL,field(i,"decide_by"),field(i,"deferred_until"),item_id,
                    field(reserved,"version"),field(reserved,"taken_at"),field(reserved,"note"));
                ok=changed>=0 && (!restore || !changed || run_sql("INSERT INTO notes(item_id,author,text)"
                    " VALUES (?,'workbench','Launch failed. Restored the previous handoff.')",item_id)==1);
            }
            if (!ok || run_sql("COMMIT")<0) run_sql("ROLLBACK");
        }
        return "Launch failed. Check this run's details.";
    }
    run_sql("UPDATE runs SET pid=?,unit=?,cwd=? WHERE id=?",field(launched,"pid"),field(launched,"unit"),
        field(launched,"cwd"),id);
    if (l.parent) {
        g_autofree char *snippet=clip(l.message,4000);
        run_sql("INSERT INTO run_events(run_id,n,at,kind,text,data) VALUES(?,0,datetime('now'),'message',?,"
            "'{\"by\":\"kostas\"}')",id,snippet);
        if (!l.automatic) run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'kostas',?)",item_id,l.message);
    }
    const char *what=l.parent?"Agent continued":l.land?"Merge run started":l.mode==EXPLAIN?
        "Agent asked to explain it":"Agent started";
    run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench',?||' (run #'||?||', from '||?||')')",
            item_id,what,id,origin);
    if (l.automatic) { access_notify(); return ""; }
    Json *out=OBJ();
    SET(out,"run",run_row(one_sql(RUN_ROWS " WHERE r.id=?",id),FALSE)); SET(out,"item",items_full(linked?field(source,"id"):item_id));
    if (l.tell) SET(out,"continued",BOOL(TRUE));
    respond(201,out);
    return "";
}
void activity_land(Json *i,const char *land) {
    if (!activity_trusted()) return activity_refuse(403);
    const char *why=start_agent(i,(Launch){.mode=LAND,.land=land});
    if (*why) respond_error(400,why);
}
void activity_launch(int mode) {
    if (mode<0) BAD("Choose only one of answer, object, take or explain.");
    g_autoptr(Json) i=item(VAL("item"));
    const char *why=start_agent(i,(Launch){.mode=mode});
    if (*why) respond_error(board.demo || g_str_has_prefix(why,"Approve")?403:400,why);
}
