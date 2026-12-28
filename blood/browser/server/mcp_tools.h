// Match only contract names and fixed verbs. Aliases overwrite conflicting
// action fields before schema checks so reads cannot be redirected to writes.
extern Json *helper_reading(const char *,GError **);
static int tracker_prepare(void) {
    if(DO("presets")) { AUT text=json_tokener_parse(meta_presets); return success(str(text),NULL); }
    if(YES(GET(m.args,"global"))&&DO("define")) SET(m.args,"project",STR(""));
    else if(!project_arg(DO("define"),TRUE)) return 0;
    if(DO("list")||(DO("refresh")&&!*ARG("tracker"))) return route(3,"GET","/api/trackers",REF(m.args));
    if(DO("define")) {
        TMP *name=g_ascii_strdown(ARG("name"),-1); g_strstrip(name);
        AUT old=one_sql("SELECT id FROM trackers WHERE project=? AND name=?",ARG("project"),name);
        Json *params=GET(m.args,"params");
        if(params) {
            json_object_object_foreach(params,key,val) {
                if(!IS(val,string)) return fail("params.%s must be a string",key);
            }
            rename_arg("params","options");
        }
        if(IS(GET(m.args,"every"),string)) {
            const char *s=ARG("every"); char *end=NULL;
            double n=g_ascii_strtod(s,&end);
            if(EQ(s,"off")) n=0;
            else if(end==s||!isfinite(n)||n<0) return fail("Invalid tracker interval.");
            else if(EQ(end,"m")) n*=60;
            else if(EQ(end,"h")) n*=3600;
            else if(EQ(end,"d")) n*=86400;
            else if(*end&&!EQ(end,"s")) return fail("Invalid tracker interval.");
            if(n>2592000) return fail("Invalid tracker interval.");
            SET(m.args,"every",INT(n));
        }
        if(old) return route_id(3,"PATCH","/api/trackers/",field(old,"id"),"");
        return route(3,"POST","/api/trackers",REF(m.args));
    }
    AUT ids=rows_sql("SELECT id,project FROM trackers WHERE (name=?1 OR project||'/'||name=?1)"
        " ORDER BY project=?2 DESC,project='' DESC LIMIT 2",ARG("tracker"),ARG("project"));
    if(!COUNT(ids)) return fail("no tracker \"%s\"",ARG("tracker"));
    if(COUNT(ids)>1 && *field(AT(ids,0),"project") && !EQ(field(AT(ids,0),"project"),ARG("project"))) return fail("Name the tracker as project/name.");
    const char *id=field(AT(ids,0),"id");
    if(DO("record")) {
        Json *v=GET(m.args,"reading");
        AUT reading=IS(v,array)?box("meters",REF(v)):helper_reading(ARG("reading"),NULL);
        if(!reading) return fail("Invalid tracker reading.");
        if(GET(m.args,"note")) SET(reading,"note",REF(GET(m.args,"note")));
        if(GET(m.args,"resets_at")) SET(reading,"resets_at",REF(GET(m.args,"resets_at")));
        SET(m.args,"reading",REF(reading)); return route_id(3,"POST","/api/trackers/",id,"/reading");
    }
    return route_id(3,DO("get")?"GET":DO("remove")?"DELETE":"POST","/api/trackers/",id,DO("refresh")?"/refresh":"");
}
extern Json *tracker_lookup(const char *id);
extern int tracker_recheck(const char *id);
static void tracker_result(Json *r,Consent *c) {
    if(!c&&DO("remove")) { success("Tracker removed.",NULL); return; }
    AUT list=IS(r,array)?REF(r):ARR();
    if(!IS(r,array)) ADD(list,REF(r));
    Json *out=OBJ(),*trackers=ARR();
    g_autoptr(GString) t=g_string_new(NULL);
    EACH(list,i) {
        Json *v=AT(list,i);
        if(!c&&DO("refresh") && IS(r,array) && EQ(field(v,"kind"),"manual")) continue;
        if(!c&&DO("get")) {
            int n=HAS(m.args,"history")?NUM(GET(m.args,"history")):20;
            Json *history=GET(v,"history");
            if(COUNT(history)>(size_t)n) json_object_array_del_idx(history,0,COUNT(history)-n);
            SET(out,"history",REF(history)); DEL(v,"history");
        }
        DEL(v,"id"); DEL(v,"sort");
        SET(v,"source",STR(EQ(field(v,"kind"),"command")?field(v,"command"):field(v,"kind")));
        g_string_append_printf(t,"%s%s · %s: %s",t->len?"\n":"",field(v,"ref"),field(v,"title"),field(v,"reading"));
        ADD(trackers,REF(v));
    }
    if(!c&&m.uri) { resource_reply(stringify(trackers),"application/json"); json_object_put(trackers); json_object_put(out); return; }
    if(IS(r,array)||(!c&&DO("refresh"))) SET(out,"trackers",trackers);
    else { SET(out,"tracker",REF(r)); json_object_put(trackers); }
    const char *text=t->len?t->str:"no trackers (tracker define adds one)";
    if(c) { deliver(c,text,out,FALSE); json_object_put(out); }
    else success(text,out);
}
// If a refresh needs more than three jobs, submit another as soon as a
// slot opens. Never block the context used by their completion callbacks.
static gboolean poll_trackers(gpointer data) {
    Consent *c=data;
    gboolean waiting=FALSE;
    AUT list=ARR();
    EACH(c->info,i) {
        Json *record=AT(c->info,i);
        const char *id=field(record,"id");
        AUT t=tracker_lookup(id);
        if(!t) continue;
        if(!YES(GET(record,"started"))) {
            if(YES(GET(t,"running"))||tracker_recheck(id)) SET(record,"started",BOOL(TRUE));
            waiting=TRUE;
        }
        if(YES(GET(t,"running"))) waiting=TRUE;
        ADD(list,REF(t));
    }
    if(waiting&&g_get_monotonic_time()<c->until) return G_SOURCE_CONTINUE;
    c->timer=0;
    if(c->list) tracker_result(list,c);
    else if(COUNT(list)) tracker_result(AT(list,0),c);
    else deliver(c,"Tracker removed during refresh.",NULL,TRUE);
    return G_SOURCE_REMOVE;
}
static void tracker_finish(Json *r) {
    if(board.demo && DO("refresh") && IS(r,array)) {
        EACH(r,i) if(!EQ(field(AT(r,i),"kind"),"manual")) { fail("Automatic refresh is unavailable on the demo board."); return; }
    }
    if(!m.batch && !board.demo && (DO("refresh")||(DO("define")&&!EQ(field(r,"kind"),"manual")&&!GET(r,"checked_at")))) {
        Consent *c=save_exchange();
        c->list=DO("refresh"); c->until=g_get_monotonic_time()+120*G_TIME_SPAN_SECOND;
        c->info=ARR();
        if(IS(r,array)) {
            EACH(r,i) if(!EQ(field(AT(r,i),"kind"),"manual")) ADD(c->info,pick(AT(r,i),"id"));
        } else {
            Json *row=pick(r,"id"); SET(row,"started",BOOL(TRUE)); ADD(c->info,row);
        }
        c->timer=g_timeout_add(150,poll_trackers,c);
        return;
    }
    tracker_result(r,NULL);
}
static void goals(Json *rows) {
    g_autoptr(GString) text=g_string_new(NULL);
    AUT list=ARR();
    const char *status=*ARG("status")?ARG("status"):"open";
    int wanted=DO("add")?sqlite3_last_insert_rowid(board.db):NUM(GET(m.args,"goal"));
    EACH(rows,i) {
        Json *r=AT(rows,i),*stats=GET(r,"stats");
        if(DO("list")?(!EQ(status,"all")&&!EQ(field(r,"status"),status)):NUM(GET(r,"id"))!=wanted) continue;
        Json *v=pick(r,"id project title status");
        if(*field(r,"body")) SET(v,"description",REF(GET(r,"body")));
        if(*field(r,"due")) SET(v,"due",REF(GET(r,"due")));
        SET(v,"active",REF(GET(r,"is_active"))); SET(v,"items",REF(GET(stats,"total")));
        SET(v,"done",REF(GET(stats,"done"))); SET(v,"open",REF(GET(stats,"open")));
        SET(v,"waiting_on_kostas",REF(GET(stats,"mine"))); SET(v,"blocked_by",linked(GET(stats,"blockers")));
        ADD(list,v);
        g_string_append_printf(text,"%s#%s %s [%s] %s/%s done",i?"\n":"",field(v,"id"),field(v,"title"),field(v,"status"),field(v,"done"),field(v,"items"));
    }
    if(!DO("list")&&!COUNT(list)) { fail("The goal could not be read."); return; }
    success(text->len?text->str:"0 goals",DO("list")?box("goals",REF(list)):box("goal",REF(AT(list,0))));
}
static void list_projects(void) {
    AUT rows=rows_sql("SELECT p.slug,p.name,p.path,p.archived_at IS NOT NULL archived,coalesce(sum(i.owner='kostas' AND i.kind<>'notice'),0) open_for_kostas,"
        "coalesce(sum(i.owner='kostas' AND i.kind='notice'),0) notices_for_kostas,coalesce(sum(i.owner='agent'),0) open_for_agents FROM projects p LEFT JOIN items i ON i.project=p.slug AND i.status IN " OPEN " GROUP BY p.slug ORDER BY p.sort,p.name");
    g_autoptr(GString) t=g_string_new(NULL);
    EACH(rows,i) {
        Json *p=AT(rows,i);
        SET(p,"current",BOOL(EQ(m.project,field(p,"slug")))); SET(p,"archived",BOOL(YES(GET(p,"archived"))));
        g_string_append_printf(t,"%s%s%s: %s · %s · %s for %s, %s for agents",i?"\n":"",field(p,"slug"),YES(GET(p,"current"))?" (current)":"",field(p,"name"),field(p,"path"),field(p,"open_for_kostas"),owner(),field(p,"open_for_agents"));
    }
    success(t->str,box("projects",REF(rows)));
}
static int tool_dispatch(void) {
    if(TOOL("list_projects")) { list_projects(); return 0; }
    if(TOOL("project_overview")||TOOL("integration_guide")) return overview();
    if(TOOL("list_rulings")) {
        if(!project_arg(FALSE,TRUE)) return 0;
        AUT rows=rows_sql("SELECT * FROM rulings WHERE (?1='' OR project=?1) AND (retired_at IS NOT NULL)=CAST(?2 AS INTEGER)"
            " AND instr(lower(text||' '||question||' wb-'||item_ref),lower(?3))>0 ORDER BY updated_at DESC,id DESC",ARG("project"),YES(GET(m.args,"retired"))?"1":"0",ARG("q"));
        Json *list=ARR(); g_autoptr(GString) t=g_string_new(NULL);
        EACH(rows,i) { Json *v=AT(rows,i); ADD(list,ruling_json(v)); g_string_append_printf(t,"#%s %s\n",field(v,"id"),field(v,"text")); }
        return success(t->len?t->str:"0 rulings",box("rulings",list));
    }
    if(TOOL("add_ruling")||TOOL("update_ruling")) {
        if(!project_arg(TOOL("add_ruling"),TOOL("add_ruling"))) return 0;
        if(TOOL("add_ruling")) return route(1,"POST","/api/rulings",REF(m.args));
        if(YES(GET(m.args,"retire"))) {
            Json *patch=box("retired",BOOL(TRUE));
            TMP *path=g_strconcat("/api/rulings/",ARG("id"),NULL);
            return route(1,"PATCH",path,patch);
        }
        return route_id(1,"PATCH","/api/rulings/",ARG("id"),"");
    }
    if(TOOL("goal")) {
        if(!project_arg(DO("add"),TRUE)) return 0;
        rename_arg("description","body");
        if(DO("update")) {
            if(!goal_arg(ARG("project"),FALSE)) return 0;
            return route_id(1,"PATCH","/api/goals/",ARG("goal"),"");
        }
        return route(1,DO("list")?"GET":"POST","/api/goals",REF(m.args));
    }
    if(TOOL("report")) return report();
    if(TOOL("add_link")) {
        if(!project_arg(!EQ(ARG("project"),"*"),TRUE)) return 0;
        rename_arg("group","grp");
        return route(2,"POST","/api/links",REF(m.args));
    }
    if(TOOL("tracker")) return tracker_prepare();
    if(TOOL("job")) {
        if(DO("start")) {
            if(!project_arg(FALSE,!*ARG("ref"))) return 0;
            rename_arg("ref","item"); SET(m.args,"by",STR("agent"));
            return route(4,"POST","/api/jobs",REF(m.args));
        }
        return route_id(4,DO("update")?"PATCH":"POST","/api/jobs/",ARG("id"),DO("finish")?"/end":"");
    }
    if(TOOL("permission")) return route_id(4,"POST","/api/runs/",m.run,"/permissions");
    if(TOOL("vault_get")||TOOL("vault_list")) return vault_request_mcp();
    return item_prepare();
}
int mcp_tool(void) {
    if(!schemas) { schemas=json_tokener_parse(meta_schemas); aliases=json_tokener_parse(meta_aliases); }
    const char *name=field(m.params,"name");
    Json *alias=GET(aliases,name),*args=GET(m.params,"arguments");
    m.name=alias?field(alias,"tool"):name;
    Json *schema=GET(schemas,m.name);
    if(!schema||(TOOL("permission")&&!*m.run)) {
        TMP *message=g_strconcat("Unknown tool: ",name,NULL); return invalid(message);
    }
    if(args&&!IS(args,object)) return fail("arguments must be an object");
    m.args=args?REF(args):OBJ();
    if(alias) {
        Json *fields=GET(alias,"args");
        json_object_object_foreach(fields,k,v) { SET(m.args,k,REF(v)); }
    }
    TMP *err=check(m.args,schema,"");
    if(err) return fail("%s",err);
    m.action=ARG("action");
    const char *required=TOOL("goal")?(DO("add")?"title":DO("update")?"goal":""):
        TOOL("report")?(DO("publish")?"name html":DO("read")?"report":DO("icon")?"report icon":""):
        TOOL("tracker")?(DO("define")?"name":DO("record")?"tracker reading":DO("get")||DO("remove")?"tracker":""):
        TOOL("job")?(DO("start")?"title":"id"):"";
    g_auto(GStrv) fields=g_strsplit(required," ",-1);
    for(char **k=fields;*k;k++) if(!HAS(m.args,*k)) return fail("%s is required for action %s",*k,m.action);
    if(*m.session) run_sql("UPDATE items SET alive_at=datetime('now') WHERE session=? AND status='doing' AND (alive_at IS NULL OR alive_at<=datetime('now','-60 seconds'))",m.session);
    return tool_dispatch();
}
void mcp_finish(void) {
    AUT raw=board.result,body=board.body;
    int status=board.code;
    g_free((char *)board.path); board=previous;
    if(!raw||status>=400) { fail("%s",raw?field(raw,"error"):"Could not complete the request."); return; }
    if(TOOL("goal")) goals(raw);
    else if(TOOL("add_ruling")||TOOL("update_ruling")) {
        TMP *msg=g_strdup_printf("%s ruling #%s %s",TOOL("add_ruling")?"Added":YES(GET(m.args,"retire"))?"Retired":"Updated",field(raw,"id"),field(raw,"text"));
        success(msg,box("ruling",ruling_json(raw)));
    } else if(TOOL("tracker")) tracker_finish(raw);
    else if(TOOL("job")) {
        TMP *line=g_strdup_printf("Job #%s: %s · %s",field(raw,"id"),field(raw,"title"),field(raw,"status"));
        success(line,box("job",REF(raw)));
    } else if(TOOL("permission")) permission_finish(GET(raw,"permission"));
    else if(TOOL("add_link")) {
        TMP *line=g_strdup_printf("link #%s added: %s",field(raw,"id"),ARG("label"));
        success(line,REF(raw));
    } else item_finish(raw);
}
