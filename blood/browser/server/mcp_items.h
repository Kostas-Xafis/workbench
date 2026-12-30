// Item references are resolved once to board ids. No user-provided segment
// is interpolated into an internal path.
extern Json *items_full(const char *id);
extern Json *items_similar(const char *id);
#define OPEN "('todo','doing','waiting')"
static Json *resolve(const char *key) {
    TMP *buf=g_ascii_strdown(key,-1);
    char *id=g_strstrip(buf);
    if(g_str_has_prefix(id,"wb-")) id+=3;
    if(*id=='#') id++;
    return one_sql("SELECT * FROM items WHERE ref=?1 OR (?1<>'' AND ?1 NOT GLOB '*[^0-9]*' AND id=?1) ORDER BY ref=?1 DESC LIMIT 1",id);
}
static gboolean project_arg(gboolean required,gboolean fallback) {
    const char *asked=ARG("project");
    if(!*asked && fallback) asked=m.project;
    if(!*asked || EQ(asked,"*")) {
        DEL(m.args,"project");
        if(required) { fail("which project? Pass project as a slug."); return FALSE; }
        return TRUE;
    }
    AUT p=one_sql("SELECT slug FROM projects WHERE slug=?1 OR slug=trim(?1) COLLATE NOCASE OR name=trim(?1) COLLATE NOCASE ORDER BY slug=?1 DESC LIMIT 1",asked);
    if(!p) { fail("no project \"%s\"",asked); return FALSE; }
    SET(m.args,"project",REF(GET(p,"slug")));
    return TRUE;
}
static gboolean goal_arg(const char *project,gboolean allow_none) {
    if(!HAS(m.args,"goal")) return TRUE;
    TMP *g=g_strdup(ARG("goal")); g_strstrip(g);
    if(allow_none && (!*g || !g_ascii_strcasecmp(g,"none") || !g_ascii_strcasecmp(g,"no"))) {
        SET(m.args,"goal",TOOL("list_items")?STR("none"):NULL); return TRUE;
    }
    AUT list=rows_sql("SELECT id FROM goals WHERE (?1='' OR project=?1) AND (id=?2 OR title=?2 COLLATE NOCASE) ORDER BY id=?2 DESC LIMIT 2",project,*g=='#'?g+1:g);
    if(COUNT(list)!=1) { fail("no unique goal \"%s\"; use its number",g); return FALSE; }
    SET(m.args,"goal",REF(GET(AT(list,0),"id"))); return TRUE;
}
static gboolean image_arg(Json *image) {
    const char *path=field(image,"path"),*data=field(image,"data");
    if(!!*path==!!*data) { fail("Provide exactly one image path or base64 data."); return FALSE; }
    if(!*path) return TRUE;
    if(!g_path_is_absolute(path) || *header("origin") || *header("sec-fetch-site")) {
        fail("File paths require a local MCP client and an absolute path."); return FALSE;
    }
    int fd=open(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    struct stat st;
    if(fd<0||fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_size<=0||st.st_size>20*1024*1024) {
        if(fd>=0) close(fd);
        fail("Expected a readable image file up to 20 MiB."); return FALSE;
    }
    g_autofree guchar *buf=g_malloc(st.st_size);
    ssize_t offset=0;
    while(offset<st.st_size) {
        ssize_t got=read(fd,buf+offset,st.st_size-offset);
        if(got<=0) break;
        offset+=got;
    }
    close(fd);
    if(offset!=st.st_size) { fail("Image read failed."); return FALSE; }
    TMP *base=g_base64_encode(buf,offset);
    SET(image,"data",STR(base)); DEL(image,"path"); return TRUE;
}
static gboolean links_arg(const char *key) {
    Json *refs=GET(m.args,key);
    if(!refs) return TRUE;
    AUT ids=ARR();
    for(size_t i=0;i<(IS(refs,array)?COUNT(refs):1);i++) {
        const char *key_ref=IS(refs,array)?str(AT(refs,i)):str(refs);
        AUT item=resolve(key_ref);
        if(!item) { fail("no item \"%s\"",key_ref); return FALSE; }
        ADD(ids,REF(GET(item,"id")));
    }
    SET(m.args,key,REF(ids)); return TRUE;
}
static const char *after(const char *key) { return HAS(m.args,key)?ARG(key):field(m.entry,key); }
static gboolean brief(void) {
    const char *kind=after("kind");
    if(!*kind) {
        kind=COUNT(GET(m.args,"options"))?"decision":"task";
        SET(m.args,"kind",STR(kind));
    }
    TMP *key=g_strconcat("owner.",kind,NULL);
    const char *who=*after("owner")?after("owner"):OPT(key),*body=after("body"),*title=after("title");
    if(!m.entry && HAS(m.args,"blocks") && EQ(kind,"setup") &&
        (g_regex_match_simple(RUN_ACCESS_FAILURE,title,G_REGEX_CASELESS,0) || g_regex_match_simple(RUN_ACCESS_FAILURE,body,G_REGEX_CASELESS,0))) {
        fail("%s",RUN_ACCESS_MESSAGE); return FALSE;
    }
    gboolean mine=EQ(who,"kostas"),urgent=EQ(after("priority"),"1");
    gboolean changed=!m.entry || !EQ(kind,field(m.entry,"kind")) || !EQ(who,field(m.entry,"owner"));
    if(mine && !m.entry && !g_regex_match_simple("\\S",body,0,0)) {
        fail("This is for %s. Write the body with what this is and what you need. Nothing was filed.",owner()); return FALSE;
    }
    if(mine && !urgent && !EQ(field(m.entry,"owner"),"kostas") && g_regex_match_simple("^(decision|check|review|setup)$",kind,0,0)) {
        int cap=NUM(GET(m.prefs,"asks.cap"));
        AUT n=one_sql("SELECT count(*) n FROM items i WHERE project=? AND owner='kostas' AND status IN " OPEN
            " AND kind IN ('decision','check','review','setup') AND (SELECT author FROM notes WHERE item_id=i.id ORDER BY id LIMIT 1)='agent'",after("project"));
        if(cap && NUM(GET(n,"n"))>=cap) { fail("This project already has %d open asks from agents. Bundle related questions. Nothing was filed.",cap); return FALSE; }
    }
    if(mine && changed && !*after("default_answer")) {
        if(EQ(kind,"review")) SET(m.args,"default_answer",STR("No objections"));
        if(EQ(kind,"decision") && EQ(after("approval"),"routine")) {
            Json *rec=GET(HAS(m.args,"recommended")?m.args:m.entry,"recommended");
            if(rec && (IS(rec,array)?COUNT(rec)>0:*str(rec)!=0)) SET(m.args,"default_answer",REF(rec));
            else {
                fail("A routine decision needs recommended or default. Use explicit approval to wait for an answer."); return FALSE;
            }
        }
    }
    if(m.entry && !changed && !HAS(m.args,"body")&&!HAS(m.args,"title")) return TRUE;
    m.warnings=ARR();
    if(!*body && !EQ(kind,"idea")) ADD(m.warnings,STR("It has no body. Say what this is and why."));
    const char *patterns[]={"\\b[MR]\\d{1,3}\\b|\\b[A-Z]{2,5}-\\d+\\b","[\\w./*-]+\\.md\\b|\\bPLAN\\s*§|§\\s*\\d"};
    for(int i=0;i<2;i++) {
        g_autoptr(GRegex) regex=g_regex_new(patterns[i],0,0,NULL);
        g_autoptr(GMatchInfo) match=NULL;
        if(g_regex_match(regex,i?body:title,0,&match)) {
            TMP *value=g_match_info_fetch(match,0);
            TMP *msg=g_strdup_printf(i?"It points at %s. Copy the relevant text into the brief.":"The title has an internal code (%s). Use plain words.",value);
            ADD(m.warnings,STR(msg));
        }
    }
    if(mine && g_regex_match_simple("(?m)^.{501}",body,0,0)) ADD(m.warnings,STR("It has a long paragraph. Break it into a list."));
    if(mine && g_regex_match_simple("^(decision|review|notice)$",kind,0,0)) {
        g_auto(GStrv) words=g_strsplit_set(body," \t\r\n",-1);
        int n=0;
        for(char **w=words;*w;w++) n+=**w!=0;
        if(n>350) { TMP *line=g_strdup_printf("It's long (%d words). Move background details to a note.",n); ADD(m.warnings,STR(line)); }
    }
    if(EQ(kind,"decision")&&!g_regex_match_simple("recommend",body,G_REGEX_CASELESS,0)) ADD(m.warnings,STR("A decision needs your recommendation and why."));
    if(EQ(kind,"check")&&!g_regex_match_simple("(?m)^\\s*1[.)]\\s",body,0,0)) ADD(m.warnings,STR("A check needs numbered steps."));
    if(mine && !COUNT(GET(m.args,"images")) && g_regex_match_simple("\\b(screens?|buttons?|menus?|toolbar|dialogs?|layout|icons?|sidebar|toasts?|popups?|modal|onboarding|UI)\\b",body,G_REGEX_CASELESS,0))
        ADD(m.warnings,STR("Show the screen with attach_image and a caption."));
    return TRUE;
}
static int item_prepare(void) {
    if(TOOL("list_items")||TOOL("search")) {
        if(!project_arg(FALSE,TRUE)||!goal_arg(ARG("project"),TRUE)) return 0;
        Json *status=GET(m.args,"status");
        if(IS(status,array)) {
            g_autoptr(GString) opts=g_string_new(NULL);
            EACH(status,i) g_string_append_printf(opts,"%s%s",i?",":"",str(AT(status,i)));
            SET(m.args,"status",STR(opts->str));
        } else if(!status||EQ(str(status),"open")) SET(m.args,"status",STR("todo,waiting,doing"));
        else if(EQ(str(status),"all")) DEL(m.args,"status");
        return route(1,"GET",TOOL("search")?"/api/search":"/api/items",REF(m.args));
    }
    if(TOOL("image")) {
        m.entry=one_sql("SELECT * FROM images WHERE id=?",ARG("id"));
        if(!m.entry) return fail("no image %s",ARG("id"));
        if(DO("remove")) return route_id(1,"DELETE","/api/images/",ARG("id"),"");
        sqlite3_stmt *st=NULL;
        if(sqlite3_prepare_v2(board.db,"SELECT data FROM images WHERE id=?",-1,&st,NULL)!=SQLITE_OK) return fail("Cannot read image");
        sqlite3_bind_text(st,1,ARG("id"),-1,SQLITE_STATIC);
        if(sqlite3_step(st)==SQLITE_ROW) {
            TMP *base=g_base64_encode(sqlite3_column_blob(st,0),sqlite3_column_bytes(st,0));
            m.image=box("type",STR("image"));
            SET(m.image,"mimeType",REF(GET(m.entry,"type"))); SET(m.image,"data",STR(base));
        }
        sqlite3_finalize(st);
        return m.image?success(field(m.entry,"caption"),NULL):fail("no image %s",ARG("id"));
    }
    if(TOOL("start_item") && EQ(ARG("ref"),"next")) {
        if(!project_arg(TRUE,TRUE)) return 0;
        // Selection runs in the same transaction as the claim.
        SET(m.args,"_next",REF(GET(m.args,"project")));
    } else if(!TOOL("add_item")) {
        m.entry=resolve(ARG("ref"));
        if(!m.entry) return fail("no item \"%s\"",ARG("ref"));
    }
    const char *id=HAS(m.args,"_next")?"0":field(m.entry,"id");
    if(TOOL("get_item")) return route_id(1,"GET","/api/items/",id,"");
    if(TOOL("add_note")) return route_id(1,"POST","/api/items/",id,"/notes");
    if(TOOL("answer_decision")) return route_id(1,"POST","/api/items/",id,"/answer");
    if(TOOL("attach_image")) return image_arg(m.args)?route_id(1,"POST","/api/items/",id,"/images"):0;
    if(TOOL("start_item")) {
        SET(m.args,"status",STR("doing"));
        SET(m.args,"_start",BOOL(TRUE));
        DEL(m.args,"project");
    } else if(TOOL("wait_item")) {
        const char *why=ARG("reason");
        if(!GET(m.args,"on") && (g_regex_match_simple("\\b(merg(e|ed|ing)|pull request|land(s|ed)?|landing(?! page)|rebas(e|ed|ing))\\b",why,G_REGEX_CASELESS,0) ||
            g_regex_match_simple("\\b(PRs?|CI)\\b",why,0,0)) && !g_regex_match_simple("\\b(conflicts?|fail(s|ed|ing|ure)?|broken|red)\\b",why,G_REGEX_CASELESS,0))
            return fail("The work is finished. Use finish_item to finish it and name the branch.");
        rename_arg("on","waits_on"); rename_arg("reason","note"); SET(m.args,"status",STR("waiting"));
    } else if(TOOL("finish_item")) SET(m.args,"status",STR("done"));
    else if(TOOL("drop_item")) { SET(m.args,"status",STR("dropped")); rename_arg("reason","note"); }
    else {
        if(!project_arg(!m.entry,!m.entry)||!goal_arg(after("project"),TRUE)) return 0;
        rename_arg("goal","goal_id"); rename_arg("default","default_answer"); rename_arg("source","sources");
        if(HAS(m.args,"for")) {
            AUT person=one_sql("SELECT id FROM people WHERE name=?1 COLLATE NOCASE OR id=?1",ARG("for"));
            if(person) SET(m.args,"for_person",REF(GET(person,"id")));
            else rename_arg("for","for_person");
        }
        if(!brief()) return 0;
        Json *images=GET(m.args,"images");
        EACH(images,i) if(!image_arg(AT(images,i))) return 0;
    }
    if(TOOL("update_item") && EQ(ARG("status"),"doing") && !*m.session && !*ARG("attempt") && !*m.run)
        return fail("Use start_item to claim work.");
    if(COUNT(GET(m.args,"waits_on")) && *ARG("status") && !EQ(ARG("status"),"waiting") && !TOOL("add_item"))
        return fail("Cannot add a blocker and leave waiting together.");
    SET(m.args,"_session",STR(TOOL("start_item") && HAS(m.args,"session")?ARG("session"):m.session));
    SET(m.args,"_provider",STR(TOOL("start_item") && HAS(m.args,"provider")?ARG("provider"):header("x-wb-provider")));
    SET(m.args,"_run",STR(m.run));
    if(!links_arg("waits_on")||!links_arg("not_waiting_on")||!links_arg("blocks")) return 0;
    if(TOOL("add_item")) return route(1,"POST","/api/items",REF(m.args));
    return route_id(1,"PATCH","/api/items/",id,"");
}

static Json *linked(Json *list) {
    Json *out=ARR();
    EACH(list,i) {
        Json *row=AT(list,i),*obj=pick(row,"title kind owner status why");
        SET(obj,"ref",prefix(field(row,"ref")));
        if(*field(row,"answer")) SET(obj,"answer",REF(GET(row,"answer")));
        ADD(out,obj);
    }
    return out;
}
static Json *ruling_json(Json *r) {
    Json *result=pick(r,"id project text created_at updated_at");
    if(*field(r,"item_ref")) SET(result,"item",prefix(field(r,"item_ref")));
    if(*field(r,"question")) SET(result,"question",REF(GET(r,"question")));
    if(GET(r,"retired_at")) SET(result,"retired_at",REF(GET(r,"retired_at")));
    SET(result,"drafted",BOOL(YES(GET(r,"drafted"))));
    return result;
}
static Json *item_json(Json *r,gboolean detail) {
    Json *o=pick(r,"project title kind owner status priority stale created_at updated_at version");
    if(YES(GET(r,"needs_review"))) SET(o,"needs_review",BOOL(TRUE));
    SET(o,"ref",prefix(field(r,"ref")));
    if(EQ(field(r,"kind"),"decision")) SET(o,"approval",REF(GET(r,"approval")));
    const char *keys[]={"area","branch","session","session_provider","session_device","answer","answer_source","decide_by","done_at","goal_id","rank","acceptance","revision","merge_target","verification","remaining"};
    for(size_t n=0;n<G_N_ELEMENTS(keys);n++) if(*field(r,keys[n])) SET(o,keys[n],REF(GET(r,keys[n])));
    if(NUM(GET(r,"unblocks"))) SET(o,"unblocks",REF(GET(r,"unblocks")));
    if(EQ(field(r,"pick"),"many")) SET(o,"pick",STR("many"));
    const char *arrays[]={"options","recommended","picks"};
    for(size_t n=0;n<G_N_ELEMENTS(arrays);n++) {
        const char *s=field(r,arrays[n]);
        if(!*s) continue;
        AUT a=json_tokener_parse(s);
        if(!IS(a,array)) { Json *v=ARR(); ADD(v,STR(s)); SET(o,arrays[n],v); }
        else if(COUNT(a)||n==2) SET(o,arrays[n],REF(a));
    }
    if(*field(r,"default_answer")) SET(o,"default",REF(GET(r,"default_answer")));
    gboolean mine=EQ(field(r,"owner"),"kostas");
    SET(o,"waits_on_kostas",BOOL(mine&&!EQ(field(r,"kind"),"notice")&&!GET(r,"done_at")&&!EQ(field(r,"status"),"dropped")));
    if(mine&&*field(r,"for_person")) SET(o,"for",STR(*field(r,"for_name")?field(r,"for_name"):field(r,"for_person")));
    if(*field(r,"member_touched")) fmt(o,"member","A member wrote here (%s)",field(r,"member_touched"));
    if(!detail) {
        if(NUM(GET(r,"image_count"))) SET(o,"images",REF(GET(r,"image_count")));
        return o;
    }
    SET(o,"body",REF(GET(r,"body")));
    if(*field(r,"sources")) SET(o,"sources",REF(GET(r,"sources")));
    Json *notes=ARR();
    EACH(GET(r,"notes"),i) ADD(notes,pick(AT(GET(r,"notes"),i),"at author text"));
    SET(o,"notes",notes);
    if(COUNT(GET(r,"images"))) {
        Json *pics=ARR();
        EACH(GET(r,"images"),i) ADD(pics,pick(AT(GET(r,"images"),i),"id caption width height"));
        SET(o,"images",pics);
    }
    if(COUNT(GET(r,"blocks"))) SET(o,"blocks",linked(GET(r,"blocks")));
    if(COUNT(GET(r,"waits_on"))) SET(o,"waits_on",linked(GET(r,"waits_on")));
    Json *run=one_sql("SELECT id,status,started_at,ended_at,error FROM runs WHERE item_id=? ORDER BY id DESC LIMIT 1",field(r,"id"));
    if(run) SET(o,"run",run);
    return o;
}
static void item_line(GString *t,Json *i) {
    g_string_append_printf(t,"wb-%s P%s %s %s [%s] %s: %s",field(i,"ref"),field(i,"priority"),EQ(field(i,"owner"),"agent")?"agent":owner(),field(i,"kind"),field(i,"status"),field(i,"project"),field(i,"title"));
    if(*field(i,"branch")) g_string_append_printf(t," · branch %s",field(i,"branch"));
    if(NUM(GET(i,"unblocks"))) g_string_append_printf(t," · unblocks %s",field(i,"unblocks"));
}
static void item_text(GString *t,Json *i) {
    item_line(t,i);
    g_string_append_printf(t,"\n\n%s",field(i,"body"));
    const char *keys[]={"sources","options","recommended","answer","answer_source","approval","decide_by","default_answer","waits_on","blocks","images"};
    for(size_t n=0;n<G_N_ELEMENTS(keys);n++) {
        const char *k=keys[n],*s=field(i,k);
        if(*s&&!EQ(s,"[]")&&!EQ(s,"[ ]")) g_string_append_printf(t,"\n%s: %s",k,s);
    }
    EACH(GET(i,"notes"),n) {
        Json *note=AT(GET(i,"notes"),n);
        g_string_append_printf(t,"\n%s %s: %s",field(note,"at"),field(note,"author"),field(note,"text"));
    }
}
static Json *handoff(Json *i) {
    const char *id=field(i,"id");
    Json *brief=pick(i,"version branch revision merge_target verification remaining");
    SET(brief,"ref",prefix(field(i,"ref")));
    SET(brief,"objective",REF(GET(i,"title")));
    TMP *body=g_utf8_substring(field(i,"body"),0,MIN(1800,g_utf8_strlen(field(i,"body"),-1)));
    SET(brief,"brief",STR(body));
    SET(brief,"goal",one_sql("SELECT title,substr(body,1,640) AS body FROM goals WHERE id=?",field(i,"goal_id")));
    SET(brief,"acceptance",STR(*field(i,"acceptance")?field(i,"acceptance"):"See the brief. Report what you checked and any remaining risk."));
    AUT rules=rows_sql("SELECT substr(text,1,300) AS text FROM rulings WHERE project=? AND drafted=0 AND retired_at IS NULL"
        " ORDER BY updated_at DESC,id DESC",field(i,"project"));
    Json *lines=ARR();
    EACH(rules,j) if(j<6) ADD(lines,REF(GET(AT(rules,j),"text")));
    SET(brief,"rulings",lines);
    SET(brief,"more_rulings",INT(COUNT(rules)>6?COUNT(rules)-6:0));
    SET(brief,"blockers",ARR());
    if(*field(i,"answer")) {
        SET(brief,"answer",REF(GET(i,"answer")));
        if(*field(i,"answer_source")) SET(brief,"answer_source",REF(GET(i,"answer_source")));
    }
    AUT resolved=rows_sql("SELECT answer FROM item_resolutions WHERE item_id=? AND revoked_at IS NULL"
        " AND outcome='answered' ORDER BY id DESC LIMIT 3",id);
    Json *decisions=ARR();
    EACH(resolved,k) ADD(decisions,REF(GET(AT(resolved,k),"answer")));
    SET(brief,"decisions",decisions);
    SET(brief,"latest",rows_sql("SELECT author AS 'by',substr(text,1,480) AS text FROM"
        " (SELECT * FROM notes WHERE item_id=? AND text<>'created' AND text NOT LIKE 'status:%' AND text NOT LIKE 'branch:%'"
        " AND text NOT LIKE 'session:%' AND text NOT LIKE 'body edited%' ORDER BY id DESC LIMIT 3) ORDER BY id",id));
    SET(brief,"evidence",rows_sql("SELECT id,caption FROM (SELECT * FROM images WHERE item_id=? ORDER BY id DESC LIMIT 4) ORDER BY id",id));
    SET(brief,"next",STR(*field(i,"remaining")?field(i,"remaining"):"Work through the acceptance checks"));
    return brief;
}
static void item_finish(Json *r) {
    g_autoptr(GString) t=g_string_new(NULL);
    if(TOOL("list_items")||TOOL("search")) {
        Json *rows=TOOL("search")?GET(r,"items"):r,*items=ARR(),*out=box("items",items);
        size_t limit=GET(m.args,"limit")?(size_t)NUM(GET(m.args,"limit")):50;
        if(TOOL("list_items")) SET(out,"total",INT(COUNT(rows)));
        g_string_append_printf(t,"%zu item%s",COUNT(rows),COUNT(rows)==1?"":"s");
        EACH(rows,i) {
            if(i>=limit) break;
            ADD(items,item_json(AT(rows,i),FALSE));
            g_string_append(t,"\n- "); item_line(t,AT(rows,i));
        }
        if(TOOL("search")) {
            const char *keys[]={"goals","reports","links"};
            for(size_t k=0;k<G_N_ELEMENTS(keys);k++) {
                Json *list=GET(r,keys[k]);
                SET(out,keys[k],REF(list));
                EACH(list,i) {
                    Json *v=AT(list,i);
                    g_string_append_printf(t,"\n- %s %s",field(v,k==2?"label":"title"),field(v,k==2?"url":"snippet"));
                }
            }
        }
        success(t->str,out); return;
    }
    const char *id=TOOL("image")?field(m.entry,"item_id"):m.entry?field(m.entry,"id"):field(r,"id");
    AUT item=items_full(id);
    if(!item) { fail("Could not read the item."); return; }
    Json *out=box("item",item_json(item,TOOL("get_item")));
    TMP *ref=g_strconcat("wb-",field(item,"ref"),NULL);
    link_to("item",ref,ref,"text/markdown",field(item,"title"));
    if(TOOL("get_item")) item_text(t,item);
    else {
        run_sql("UPDATE items SET alive_at=datetime('now') WHERE id=? AND (alive_at IS NULL OR alive_at<=datetime('now','-60 seconds'))",id);
        const char *verb=TOOL("add_item")?"Added":TOOL("start_item")?"Started":TOOL("drop_item")?"Dropped:":TOOL("finish_item")?"Done:":TOOL("wait_item")?"Waiting:":TOOL("answer_decision")?"Answered":TOOL("add_note")?"Noted on":"Updated";
        g_string_append_printf(t,"%s ",verb); item_line(t,item);
        if(*ARG("_attempt")) {
            SET(out,"attempt",REF(GET(m.args,"_attempt")));
            g_string_append_printf(t,"\nAttempt %s · pass as attempt on writes.",ARG("_attempt"));
            if(TOOL("start_item")) {
                Json *brief=handoff(item);
                SET(out,"brief",brief);
                g_string_append_printf(t,"\n%s",stringify(brief));
            }
        }
        if(COUNT(m.warnings)) {
            SET(out,"warnings",REF(m.warnings));
            g_string_append(t,"\n\nIt's saved, but this could be clearer. Use update_item:");
            EACH(m.warnings,i) g_string_append_printf(t,"\n- %s",str(AT(m.warnings,i)));
        }
        if(TOOL("add_item")&&EQ(field(item,"owner"),"kostas")) {
            if(EQ(field(item,"kind"),"decision") && !EQ(field(item,"approval"),"routine")) g_string_append(t,"\nExplicit answer required.");
            else if(*field(item,"decide_by")) {
                fmt(out,"goes_ahead","%s goes ahead at %s UTC unless %s objects.",field(item,"default_answer"),field(item,"decide_by"),owner());
                g_string_append_printf(t,"\n%s",field(out,"goes_ahead"));
            }
            AUT rivals=items_similar(id);
            if(COUNT(rivals)) {
                Json *list=ARR();
                EACH(rivals,i) {
                    Json *v=AT(rivals,i),*rule=ruling_json(GET(v,"ruling"));
                    SET(rule,"score",REF(GET(v,"score"))); ADD(list,rule);
                    g_string_append_printf(t,"\nAlready ruled: #%s %s",field(rule,"id"),field(rule,"text"));
                }
                SET(out,"already_ruled",list);
            }
        }
        if(TOOL("answer_decision")) {
            AUT rule=one_sql("SELECT id,text FROM rulings WHERE item_id=? AND origin='answer' AND retired_at IS NULL",id);
            if(rule) g_string_append_printf(t,"\nIts ruling: #%s %s. Rewrite it with update_ruling.",field(rule,"id"),field(rule,"text"));
        }
    }
    success(t->str,out);
}
