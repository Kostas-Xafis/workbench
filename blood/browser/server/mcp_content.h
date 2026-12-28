// Content shared by read-only tools, resource reads and prompts.
#define REPORTS "SELECT r.*,(SELECT MAX(n) FROM report_versions WHERE report_id=r.id) version FROM reports r "
#define REPORT_PAGE "SELECT n,html||coalesce((SELECT group_concat(html,'') FROM (SELECT html FROM report_parts WHERE version_id=v.id ORDER BY i)),'') html FROM report_versions v WHERE report_id=?1 AND (?2='' OR n=?2) ORDER BY n DESC LIMIT 1"
#define PROJECTS "SELECT * FROM projects ORDER BY sort,name COLLATE NOCASE"
static char *replace(const char *s,const char *pattern,const char *replacement) {
    g_autoptr(GRegex) regex=g_regex_new(pattern,G_REGEX_CASELESS|G_REGEX_DOTALL,0,NULL);
    return g_regex_replace_literal(regex,s,-1,0,replacement,0,NULL);
}
static char *visible_html(const char *html) {
    TMP *plain=replace(html,"<(script|style)\\b[^>]*>.*?</\\1>"," ");
    TMP *text=replace(plain,"<[^>]*>"," ");
    return replace(text,"\\s+"," ");
}
static gboolean valid_icon(const char *v) {
    if(!*v || strlen(v)>8192) return FALSE;
    if(*v=='<') return g_regex_match_simple("^<svg\\b.*\\bviewBox\\s*=.*</svg>\\z",v,G_REGEX_CASELESS|G_REGEX_DOTALL,0) &&
        !g_regex_match_simple("<(script|foreignObject)|currentColor|\\bon\\w+\\s*=|javascript:",v,G_REGEX_CASELESS,0);
    return g_regex_match_simple("^\\X\\z",v,0,0)&&g_regex_match_simple("[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\x{20E3}]",v,0,0);
}
static int publish(void) {
    TMP *name=g_utf8_strdown(ARG("name"),-1),*title=g_strdup(ARG("title")),*icon=g_strdup(ARG("icon")),*group=g_strdup(ARG("group"));
    g_strstrip(name); g_strstrip(title); g_strstrip(icon); g_strstrip(group);
    const char *html=ARG("html"),*project=ARG("project");
    if(HAS(m.args,"icon")&&!valid_icon(icon)) return fail("Use one emoji or a small SVG with a viewBox and its own colours.");
    if(!*title) {
        g_autoptr(GRegex) re=g_regex_new("<title[^>]*>(.*?)</title>",G_REGEX_CASELESS|G_REGEX_DOTALL,0,NULL);
        g_autoptr(GMatchInfo) info=NULL;
        if(g_regex_match(re,html,0,&info)) { g_free(title); title=g_match_info_fetch(info,1); g_strstrip(title); }
    }
    TMP *plain=visible_html(html);
    if(g_utf8_strlen(plain,-1)>1000000) *g_utf8_offset_to_pointer(plain,1000000)=0;
    if(run_sql("BEGIN IMMEDIATE")<0) return fail("The board is busy.");
    AUT r=one_sql("INSERT INTO reports(project,name,title,grp,icon) VALUES(?1,?2,?3,coalesce(?4,''),coalesce(?5,''))"
        " ON CONFLICT(project,name) DO UPDATE SET title=?3,grp=coalesce(?4,grp),icon=coalesce(?5,icon) RETURNING id,icon",
        project,name,*title?title:name,HAS(m.args,"group")?group:NULL,*icon?icon:NULL);
    if(!r||(!*field(r,"icon")&&!g_str_has_prefix(name,"day-"))) {
        run_sql("ROLLBACK"); return fail("Every report needs its own icon in the sidebar. Pass icon. Nothing was published.");
    }
    const char *id=field(r,"id");
    AUT before=one_sql(REPORT_PAGE,id,"");
    int n=NUM(GET(before,"n"));
    gboolean changed=!before||!EQ(field(before,"html"),html), ok=TRUE;
    if(changed) {
        n++;
        TMP *version=g_strdup_printf("%d",n);
        const char *start=html;
        AUT saved=NULL;
        for(int i=0;ok&&*start;i++) {
            const char *end=start;
            for(int j=0;*end&&j<1000000;) {
                int width=g_utf8_get_char(end)>65535?2:1;
                if(j+width>1000000) break;
                end=g_utf8_next_char(end); j+=width;
            }
            TMP *chunk=g_strndup(start,end-start);
            if(i==0) {
                saved=one_sql("INSERT INTO report_versions(report_id,n,html,text,author) VALUES(?,?,?,?,'agent') RETURNING id",id,version,chunk,plain);
                ok=saved!=NULL;
            } else {
                TMP *index=g_strdup_printf("%d",i);
                ok=run_sql("INSERT INTO report_parts(version_id,i,html) VALUES(?,?,?)",field(saved,"id"),index,chunk)==1;
            }
            start=end;
        }
        ok=ok&&run_sql("UPDATE reports SET updated_at=datetime('now') WHERE id=?",id)==1;
    }
    if(!ok||run_sql("COMMIT")<0) { run_sql("ROLLBACK"); return fail("Report publication failed."); }
    Json *out=box("id",REF(GET(r,"id")));
    SET(out,"version",INT(n)); SET(out,"changed",BOOL(changed)); fmt(out,"url","http://localhost:%d/#report/%s",board.port,id);
    TMP *text=g_strdup_printf("report #%s v%d%s in %s: %s",id,n,changed?"":" (unchanged)",project,field(out,"url"));
    link_to("report",id,name,"text/html",NULL); return success(text,out);
}
static int report(void) {
    const char *key=ARG("report"); if(*key=='#') key++;
    gboolean by_id=*key&&key[strspn(key,"0123456789")]==0;
    if(!by_id&&!project_arg(!DO("list"),TRUE)) return 0;
    if(DO("publish")) return publish();
    if(DO("list")) {
        AUT list=rows_sql(REPORTS "WHERE (?1='' OR project=?1) AND (?2='1' OR name NOT LIKE 'day-%') ORDER BY project,grp,title",ARG("project"),YES(GET(m.args,"include_days"))?"1":"0");
        g_autoptr(GString) t=g_string_new(COUNT(list)?"":"no reports");
        EACH(list,i) {
            Json *r=AT(list,i);
            fmt(r,"url","http://localhost:%d/#report/%s",board.port,field(r,"id"));
            g_string_append_printf(t,"%s#%s %s/%s: %s v%s · %s",i?"\n":"",field(r,"id"),field(r,"project"),field(r,"name"),field(r,"title"),field(r,"version"),field(r,"url"));
        }
        return success(t->str,box("reports",REF(list)));
    }
    AUT r=by_id?one_sql(REPORTS "WHERE id=?",key):one_sql(REPORTS "WHERE project=? AND name=trim(?) COLLATE NOCASE",ARG("project"),key);
    if(!r) return fail("no report %s",key);
    const char *id=field(r,"id");
    if(DO("icon")) {
        TMP *icon=g_strdup(ARG("icon")); g_strstrip(icon);
        if(!valid_icon(icon)||run_sql("UPDATE reports SET icon=? WHERE id=?",icon,id)!=1) return fail("Use one emoji or a valid SVG icon.");
        Json *out=box("id",REF(GET(r,"id"))); SET(out,"icon",STR(icon));
        TMP *t=g_strdup_printf("report #%s: icon set",id); return success(t,out);
    }
    AUT page=one_sql(REPORT_PAGE,id,ARG("version"));
    if(!page) return fail("no report #%s v%s",id,ARG("version"));
    TMP *body=EQ(ARG("format"),"html")?g_strdup(field(page,"html")):visible_html(field(page,"html"));
    gboolean cut=g_utf8_strlen(body,-1)>60000;
    if(cut) *g_utf8_offset_to_pointer(body,60000)=0;
    TMP *t=g_strdup_printf("#%s %s · %s · v%s of %s · http://localhost:%d/#report/%s\n\n%s%s",id,field(r,"title"),field(r,"project"),field(page,"n"),field(r,"version"),board.port,id,body,cut?"\n\n[cut at 60000 characters]":"");
    link_to("report",id,field(r,"name"),"text/html",field(r,"title")); return success(t,NULL);
}

static Json *resource(const char *kind,const char *id,const char *name,const char *title,const char *description,const char *mime) {
    Json *v=box("name",STR(name));
    fmt(v,"uri","wb://%s%s%s",kind,*id?"/":"",id);
    SET(v,"description",STR(description)); SET(v,"mimeType",STR(mime));
    if(structured()) SET(v,"title",STR(title));
    return v;
}
void mcp_resources(void) {
    AUT list=ARR(),projects=rows_sql(PROJECTS),items=rows_sql("SELECT ref,title,project,kind,status,owner FROM items WHERE status IN " OPEN " ORDER BY priority,id"),
        reports=rows_sql(REPORTS "WHERE name NOT LIKE 'day-%' ORDER BY project,grp,title");
    ADD(list,resource("projects","","projects","Projects","Every project with its folder.","application/json"));
    ADD(list,resource("trackers","","trackers","Status trackers","Every tracker with its reading.","application/json"));
    EACH(projects,i) {
        Json *p=AT(projects,i); const char *slug=field(p,"slug"),*name=field(p,"name");
        TMP *heading=g_strconcat(name," overview",NULL),*desc=g_strdup_printf("Open items, trackers, git, reports and links of %s.",name);
        ADD(list,resource("project",slug,slug,heading,desc,"text/markdown"));
        TMP *label=g_strconcat(slug,"/rulings",NULL),*title=g_strconcat(name," rulings",NULL),*line=g_strdup_printf("The standing answers in %s.",name);
        ADD(list,resource("rulings",slug,label,title,line,"text/markdown"));
    }
    EACH(items,i) {
        Json *item=AT(items,i);
        TMP *ref=g_strconcat("wb-",field(item,"ref"),NULL),*desc=g_strdup_printf("%s · %s for %s · %s",field(item,"project"),field(item,"kind"),EQ(field(item,"owner"),"agent")?"agent":owner(),field(item,"status"));
        ADD(list,resource("item",ref,ref,field(item,"title"),desc,"text/markdown"));
    }
    EACH(reports,i) {
        Json *r=AT(reports,i); TMP *name=g_strconcat(field(r,"project"),"/",field(r,"name"),NULL);
        TMP *desc=g_strdup_printf("Report in %s, v%s",field(r,"project"),field(r,"version"));
        ADD(list,resource("report",field(r,"id"),name,field(r,"title"),desc,"text/html"));
    }
    guint64 start=0;
    const char *cursor=field(m.params,"cursor");
    if(*cursor) {
        TMP *padded=g_strconcat(cursor,"===",NULL); gsize n=0;
        g_autofree guchar *buf=g_base64_decode(padded,&n);
        TMP *num=g_strndup((char*)buf,n);
        if(!g_ascii_string_to_unsigned(num,10,0,COUNT(list),&start,NULL)) { invalid("Invalid cursor"); return; }
    }
    Json *page=ARR(),*out=box("resources",page);
    for(size_t i=start;i<COUNT(list)&&i<start+200;i++) ADD(page,REF(AT(list,i)));
    if(start+200<COUNT(list)) {
        TMP *num=g_strdup_printf("%lu",start+200),*base=g_base64_encode((guchar*)num,strlen(num));
        base[strcspn(base,"=")]=0; SET(out,"nextCursor",STR(base));
    }
    result(out,30000);
}
void mcp_complete(void) {
    Json *ref=GET(m.params,"ref"),*arg=GET(m.params,"argument");
    const char *type=field(ref,"type"),*name=field(arg,"name"),*uri=field(ref,"uri");
    gboolean p=EQ(type,"ref/prompt");
    if(!p&&!EQ(type,"ref/resource")) { invalid("ref must be ref/prompt or ref/resource"); return; }
    AUT pool=NULL;
    if(p?EQ(name,"ref"):EQ(uri,"wb://item/{ref}")) pool=rows_sql("SELECT 'wb-'||ref value FROM items WHERE status IN " OPEN " ORDER BY project=? DESC,priority,id",m.project);
    else if(p?EQ(name,"project"):(EQ(uri,"wb://project/{project}")||EQ(uri,"wb://trackers/{project}")||EQ(uri,"wb://rulings/{project}")))
        pool=rows_sql("SELECT slug value FROM projects ORDER BY sort,name");
    else if(!p&&EQ(uri,"wb://report/{id}")) pool=rows_sql("SELECT id value FROM reports WHERE name NOT LIKE 'day-%' ORDER BY project,grp,title");
    TMP *want=g_utf8_strdown(field(arg,"value"),-1);
    Json *values=ARR(),*out=box("values",values);
    int total=0;
    for(int pass=0;pass<2;pass++) {
        EACH(pool,i) {
            const char *v=field(AT(pool,i),"value"); TMP *fold=g_utf8_strdown(v,-1);
            if(strstr(fold,want)&&g_str_has_prefix(fold,want)==!pass && total++<100) ADD(values,STR(v));
        }
    }
    SET(out,"total",INT(total)); SET(out,"hasMore",BOOL(total>100)); result(box("completion",out),-1);
}

static int overview(void);
int mcp_resource(void);
int mcp_prompt(void);


static int resource_reply(const char *text,const char *type) {
    Json *value=box("text",STR(text)),*list=ARR();
    SET(value,"uri",STR(m.uri)); SET(value,"mimeType",STR(type));
    ADD(list,value); return result(box("contents",list),0);
}
static int prompt_reply(const char *text) {
    Json *out=pick(m.prompt,"description"),*list=ARR(),*msg=box("role",STR("user")),*content=box("type",STR("text"));
    SET(content,"text",STR(text)); SET(msg,"content",content);
    ADD(list,msg); SET(out,"messages",list); return result(out,-1);
}
static Json *rules(const char *slug) {
    return rows_sql("SELECT id,text FROM rulings WHERE project=? AND retired_at IS NULL ORDER BY updated_at DESC,id DESC",slug);
}
static void print_rules(GString *t,const char *slug) {
    AUT rows=rules(slug);
    EACH(rows,i) g_string_append_printf(t,"\n- #%s %s",field(AT(rows,i),"id"),field(AT(rows,i),"text"));
    if(!COUNT(rows)) g_string_append(t,"\nnone yet");
}
static int overview(void) {
    gboolean integrate=TOOL("integration_guide")||TOOL("integrate"),today=TOOL("today");
    if(!m.uri && !project_arg(!integrate&&!today,!today)) return 0;
    const char *slug=ARG("project");
    AUT p=one_sql("SELECT * FROM projects WHERE slug=?",slug),tracking=personal(meta_tracking);
    g_autoptr(GString) t=g_string_new(NULL);
    if(integrate) {
        const char *dir=*ARG("folder")?ARG("folder"):field(p,"path");
        if(!g_path_is_absolute(dir)) return fail("which folder? Pass folder (the project's absolute path) or project");
        TMP *agent=g_build_filename(dir,"AGENTS.md",NULL),*claude=g_build_filename(dir,"CLAUDE.md",NULL),*server=g_build_filename(dir,".mcp.json",NULL);
        g_string_append_printf(t,"Workbench integration for %s\nProject: %s\nAGENTS.md: %s\nCLAUDE.md: %s\n.mcp.json: %s\n"
            "Ask before adding a project, changing agent settings or moving to-dos. Run wb integrate in this folder to check the rules block and install it. "
            "Register wb mcp as the workbench server and verify list_projects. Keep approvals for local commands.\n\n%s",dir,p?slug:"not connected",
            g_file_test(agent,G_FILE_TEST_IS_REGULAR)?"present":"absent",g_file_test(claude,G_FILE_TEST_IS_REGULAR)?"present":"absent",g_file_test(server,G_FILE_TEST_IS_REGULAR)?"present":"absent",str(tracking));
    } else {
        gboolean next=TOOL("next");
        AUT goal=one_sql("SELECT id,title,due FROM goals WHERE project=? AND status='open' ORDER BY active DESC,sort,id LIMIT 1",slug);
        AUT list=rows_sql("SELECT i.*,(SELECT count(*) FROM item_links l JOIN items w ON w.id=l.item_id WHERE l.blocker_id=i.id AND w.status='waiting') unblocks"
            " FROM items i WHERE (?1='' OR project=?1) AND (?2='0' OR owner='agent') AND (status IN " OPEN " OR (?3='1' AND done_at>=coalesce(nullif(?4,''),datetime('now','-1 day'))))"
            " ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 WHEN 'waiting' THEN 2 ELSE 3 END,rank IS NULL,rank,goal_id=?5 DESC,priority,unblocks DESC,id",slug,next?"1":"0",today?"1":"0",ARG("since"),field(goal,"id"));
        if(next) g_string_append_printf(t,"Pick the next open agent task in %s, in order. Read it with get_item before starting.\n",slug);
        else if(today) g_string_append(t,"Here is today's brief. Summarize what needs attention and what agents finished.\n");
        else if(m.prompt) g_string_append_printf(t,"Write a short status of %s. Include decisions that unblock the most work, stalled work and git loose ends.\n",slug);
        if(p) g_string_append_printf(t,"# %s (%s) · %s",field(p,"name"),slug,field(p,"path"));
        if(goal) g_string_append_printf(t,"\nActive goal: #%s %s %s",field(goal,"id"),field(goal,"title"),field(goal,"due"));
        if(!COUNT(list)) g_string_append(t,"\n(nothing open)");
        EACH(list,i) { g_string_append(t,"\n- "); item_line(t,AT(list,i)); }
        if(next) g_string_append_printf(t,"\n\n%s",str(tracking));
        else {
            if(p) { g_string_append(t,"\n\nRulings"); print_rules(t,slug); }
            AUT reports=rows_sql("SELECT id,title FROM reports WHERE (?1='' OR project=?1) AND name NOT LIKE 'day-%' ORDER BY updated_at DESC LIMIT 20",slug);
            AUT trackers=rows_sql("SELECT title,reading,error FROM trackers WHERE ?1='' OR project IN('',?1)",slug);
            AUT links=rows_sql("SELECT label,url FROM links WHERE ?1='' OR project IN('',?1)",slug);
            EACH(trackers,i) g_string_append_printf(t,"\nTracker: %s %s %s",field(AT(trackers,i),"title"),field(AT(trackers,i),"reading"),field(AT(trackers,i),"error"));
            EACH(reports,i) g_string_append_printf(t,"\nReport #%s %s",field(AT(reports,i),"id"),field(AT(reports,i),"title"));
            EACH(links,i) g_string_append_printf(t,"\n%s: %s",field(AT(links,i),"label"),field(AT(links,i),"url"));
        }
    }
    if(m.uri) return resource_reply(t->str,"text/markdown");
    if(m.prompt) return prompt_reply(t->str);
    if(!integrate) link_to("project",slug,slug,"text/markdown",NULL);
    return success(t->str,NULL);
}
int mcp_resource(void) {
    if(!IS(GET(m.params,"uri"),string)) return invalid("uri is required");
    m.uri=field(m.params,"uri"); m.args=OBJ();
    if(EQ(m.uri,"wb://projects")) {
        AUT rows=rows_sql(PROJECTS); return resource_reply(stringify(rows),"application/json");
    }
    if(g_str_has_prefix(m.uri,"wb://")) {
        g_auto(GStrv) bits=g_strsplit(m.uri+5,"/",2);
        const char *kind=bits[0]?bits[0]:"";
        TMP *arg=bits[0]&&bits[1]?g_uri_unescape_string(bits[1],NULL):NULL;
        if(EQ(kind,"item")&&arg) {
            AUT row=resolve(arg),item=row?items_full(field(row,"id")):NULL;
            if(item) {
                g_autoptr(GString) t=g_string_new(NULL); item_text(t,item);
                return resource_reply(t->str,"text/markdown");
            }
        } else if(EQ(kind,"report")&&arg&&*arg&&!arg[strspn(arg,"0123456789")]) {
            AUT version=one_sql(REPORT_PAGE,arg,"");
            if(version) return resource_reply(field(version,"html"),"text/html");
        } else {
            AUT p=arg?one_sql("SELECT 1 FROM projects WHERE slug=?",arg):NULL;
            if(p) SET(m.args,"project",STR(arg));
            if(EQ(kind,"trackers")&&(p||EQ(m.uri,"wb://trackers"))) {
                m.name="tracker"; return route(3,"GET","/api/trackers",REF(m.args));
            }
            if(p&&EQ(kind,"project")) return overview();
            if(p&&EQ(kind,"rulings")) {
                g_autoptr(GString) t=g_string_new("# Rulings in "); g_string_append(t,arg);
                print_rules(t,arg); return resource_reply(t->str,"text/markdown");
            }
        }
    }
    TMP *msg=g_strconcat("Resource not found: ",m.uri,NULL);
    return reply(200,m.modern?-32602:-32002,msg,box("uri",STR(m.uri)),0);
}
int mcp_prompt(void) {
    AUT prompts=personal(meta_prompts);
    m.name=field(m.params,"name");
    EACH(prompts,i) if(TOOL(field(AT(prompts,i),"name"))) m.prompt=REF(AT(prompts,i));
    if(!m.prompt) { TMP *msg=g_strconcat("Unknown prompt: ",m.name,NULL); return invalid(msg); }
    Json *args=GET(m.params,"arguments");
    m.args=IS(args,object)?REF(args):OBJ();
    if(!TOOL("work-on")) return overview();
    if(!*ARG("ref")) return invalid("ref is required");
    AUT row=resolve(ARG("ref"));
    if(!row) return fail("no item \"%s\"",ARG("ref"));
    AUT item=items_full(field(row,"id")),tracking=personal(meta_tracking);
    g_autoptr(GString) t=g_string_new("Work on this item. Its body and notes are the brief.\n");
    item_text(t,item); g_string_append(t,"\n\nRulings"); print_rules(t,field(row,"project"));
    g_string_append_printf(t,"\n\n%s",str(tracking)); return prompt_reply(t->str);
}
