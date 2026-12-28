#include "board.h"
#include "jobs.h"
#include "assets.inc"
#include <unistd.h>

#define EQ(a,b) (!strcmp((a),(b)))
#define VAL(k) field(board.body,(k))
#define HAS(k) json_object_object_get_ex(board.body,(k),NULL)
#define BAD(msg) return respond_error(400,(msg))
#define OK() respond(200,json_tokener_parse("{\"ok\":true}"))
Json *catalog_presets(void) { return json_tokener_parse(presets_json); }

void catalog_ping(void) {
    Json *r=OBJ();
    SET(r,"app",STR("workbench")); SET(r,"version",STR(app_version));
    SET(r,"pid",INT(getpid())); SET(r,"db",STR(g_getenv("WB_DB"))); SET(r,"lan",BOOL(board.lan));
    respond(200,r);
}
int catalog_page(void) {
    for (size_t i=0;i<G_N_ELEMENTS(files);i++) {
        if (!EQ(board.path,files[i].path)) continue;
        size_t n;
        g_autofree guchar *data=g_base64_decode(files[i].data,&n);
        if (EQ(board.path,"/")) {
            g_autoptr(GString) html=g_string_new_len((char *)data,n);
            const char *tag=strstr(html->str,"<html");
            if (!tag) return 0;
            g_autofree char *person=g_markup_escape_text(board.person,-1);
            g_autofree char *attrs=g_strdup_printf(" data-person=\"%s\"%s%s",person,
                EQ(board.person,"kostas")?"":" data-member=\"1\"",board.guest?" data-guest=\"1\"":"");
            g_string_insert(html,tag-html->str+5,attrs);
            set_header("cache-control","no-cache");
            respond_bytes(200,files[i].mime,html->str,html->len);
            return 1;
        }
        if (EQ(board.path,"/pair")) {
            set_header("cache-control","no-store");
            set_header("content-security-policy","default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        } else if (g_str_has_prefix(board.path,"/ui/"))
            set_header("cache-control",*param("v")?"private, max-age=31536000, immutable":"no-cache");
        else set_header("cache-control",g_str_has_prefix(board.path,"/icons/")?"max-age=86400":"max-age=3600");
        respond_bytes(200,files[i].mime,data,n);
        return 1;
    }
    return 0;
}

static gboolean contains(Json *array,Json *v) {
    EACH(array,i) if (json_object_equal(AT(array,i),v)) return TRUE;
    return FALSE;
}
static Json *normalize(const char *key,Json *value,Json *defs,Json *choices) {
    Json *def=GET(GET(defs,key),"default");
    if (!def || !value) return NULL;
    if (GET(choices,key)) return contains(GET(choices,key),value)?REF(value):NULL;
    if (json_object_is_type(def,json_type_int)) {
        const struct { const char *key; int min,max; } limits[]={
            {"day.start",0,23},{"asks.days",0,60},{"asks.cap",0,500},{"backups.keep",1,90},
            {"keep.report-versions",0,500},{"keep.tracker-history",100,10000},
            {"keep.closed-items-days",30,3650},{"vault.lock-minutes",1,60},{"vault.show-seconds",5,120},
            {"agents.at-once",1,10},{"agents.per-day",1,200},{"agents.day-dollars",0,10000}
        };
        gint64 n;
        if (!g_ascii_string_to_signed(json_object_get_string(value),10,0,G_MAXINT,&n,NULL)) return NULL;
        if (!n && EQ(key,"keep.closed-items-days")) return INT(0);
        for (size_t i=0;i<G_N_ELEMENTS(limits);i++)
            if (EQ(key,limits[i].key) && n>=limits[i].min && n<=limits[i].max) return INT(n);
        return NULL;
    }
    if (json_object_get_type(def)!=json_object_get_type(value)) return NULL;
    if (EQ(key,"setup")) {
        Json *steps=GET(value,"steps");
        if (steps && !json_object_is_type(steps,json_type_object)) return NULL;
        if (steps) {
            json_object_object_foreach(steps,k,step) {
                g_autoptr(Json) id=STR(k);
                if (!contains(GET(choices,"setup.steps"),id) ||
                    (!EQ(text(step),"done") && !EQ(text(step),"skipped"))) return NULL;
            }
        }
        if (g_utf8_strlen(str(value,"seen"),-1)>40) return NULL;
        Json *o=OBJ();
        SET(o,"steps",steps?REF(steps):OBJ()); SET(o,"seen",STR(str(value,"seen")));
        SET(o,"dismissed",BOOL(json_object_get_boolean(GET(value,"dismissed"))));
        SET(o,"finished",BOOL(json_object_get_boolean(GET(value,"finished"))));
        return o;
    }
    if (json_object_is_type(def,json_type_boolean)) return REF(value);
    g_autoptr(GRegex) spaces=g_regex_new("\\s+",0,0,NULL);
    g_autofree char *s=g_regex_replace_literal(spaces,text(value),-1,0," ",0,NULL);
    g_strstrip(s);
    if (!*s && (EQ(key,"name") || EQ(key,"agents.command") || EQ(key,"agents.dsh-command"))) return NULL;
    if (g_utf8_strlen(s,-1)>(EQ(key,"org")?60:g_str_has_suffix(key,"command")?2000:40)) return NULL;
    if (*s && EQ(key,"updates.skip")) {
        if (!g_regex_match_simple("^v?[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9a-zA-Z.-]+)?$",s,0,0)) return NULL;
        return STR(*s=='v'?s+1:s);
    }
    if (*s && EQ(key,"agents.autopilot-zone")) {
        g_autoptr(GTimeZone) zone=g_time_zone_new_identifier(s);
        if (!zone) return NULL;
    }
    if (*s && EQ(key,"agents.autopilot-hours") &&
        !g_regex_match_simple("^([01]?[0-9]|2[0-3]):[0-5][0-9]-([01]?[0-9]|2[0-3]):[0-5][0-9]$",s,0,0)) return NULL;
    return STR(s);
}
static Json *settings(void) {
    g_autoptr(Json) defs=json_tokener_parse(settings_json), choices=json_tokener_parse(choices_json);
    g_autoptr(Json) stored=rows_sql("SELECT key,value FROM settings");
    Json *result=OBJ();
    json_object_object_foreach(defs,k,v) { SET(result,k,REF(GET(v,"default"))); }
    EACH(stored,i) {
        const char *key=str(AT(stored,i),"key");
        g_autoptr(Json) raw=json_tokener_parse(str(AT(stored,i),"value"));
        Json *value=normalize(key,raw,defs,choices);
        if (value) SET(result,key,value);
    }
    return result;
}
static gboolean complete(gboolean ok) {
    if (ok && run_sql("COMMIT")>=0) return TRUE;
    run_sql("ROLLBACK");
    return FALSE;
}
void catalog_settings(int action) {
    if (action==2) return respond(200,json_tokener_parse(settings_json));
    if (action==1) {
        g_autoptr(Json) defs=json_tokener_parse(settings_json), choices=json_tokener_parse(choices_json);
        if (run_sql("BEGIN IMMEDIATE")<0) BAD("Database busy");
        gboolean ok=TRUE;
        json_object_object_foreach(board.body,key,v) {
            g_autoptr(Json) value=normalize(key,v,defs,choices);
            if (!GET(defs,key) || (v && !value)) { ok=FALSE; break; }
            ok=value?run_sql("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET "
                "value=excluded.value,updated_at=datetime('now')",key,json(value))>=0:
                run_sql("DELETE FROM settings WHERE key=?",key)>=0;
            if (!ok) break;
        }
        if (!complete(ok)) BAD("Invalid setting or value");
    }
    respond(200,settings());
}

static Json *projects(void) {
    return rows_sql("SELECT p.*,coalesce(f.path,'') AS here,"
        "count(i.id) AS open,"
        "count(i.id) FILTER(WHERE i.owner='kostas' AND i.kind!='notice' AND "
        "(i.for_person IN ('*',?1) OR (i.for_person='' AND ?1='kostas'))) AS mine,"
        "count(i.id) FILTER(WHERE i.owner='kostas' AND i.kind='notice' AND "
        "(i.for_person IN ('*',?1) OR (i.for_person='' AND ?1='kostas'))) AS notices "
        "FROM projects p LEFT JOIN items i ON i.project=p.slug AND i.status IN ('todo','doing','waiting') "
        "LEFT JOIN project_folders f ON f.project=p.slug AND f.device='' AND f.how='set' "
        "GROUP BY p.slug ORDER BY p.sort,p.name COLLATE NOCASE",board.person);
}
static Json *orgs(void) {
    Json *all=rows_sql("SELECT slug,name,sort FROM orgs ORDER BY sort,name COLLATE NOCASE");
    EACH(all,i) {
        Json *org=AT(all,i),*slugs=ARR();
        g_autoptr(Json) list=rows_sql("SELECT slug FROM projects WHERE org=? ORDER BY sort,name COLLATE NOCASE",str(org,"slug"));
        EACH(list,j) PUSH(slugs,REF(GET(AT(list,j),"slug")));
        SET(org,"projects",slugs);
    }
    return all;
}
static const char *pick(Json *prior,const char *key) {
    return HAS(key)?str(board.body,key):str(prior,key);
}
static char *project_path(Json *old) {
    g_autofree char *path=g_strdup(pick(old,"path"));
    g_strstrip(path);
    if (!*path || EQ(path,str(old,"path"))) return g_steal_pointer(&path);
    g_autofree char *expanded=g_str_has_prefix(path,"~/")?g_build_filename(g_get_home_dir(),path+2,NULL):g_strdup(path);
    if (!g_path_is_absolute(expanded) || !g_file_test(expanded,G_FILE_TEST_IS_DIR)) return NULL;
    return g_canonicalize_filename(expanded,NULL);
}
void catalog_projects(int action) {
    if (action==1) return respond(200,projects());
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    const char *slug=action==2?VAL("slug"):parts[3];
    if (!g_regex_match_simple("^[a-z0-9][a-z0-9-]{0,39}$",slug,0,0) || EQ(slug,"folder")) BAD("Invalid project slug");
    g_autoptr(Json) old=one_sql("SELECT * FROM projects WHERE slug=?",slug);
    if (action!=2 && !old) return respond_error(404,"No such project");
    if (action==4) {
        if (run_sql("BEGIN IMMEDIATE")<0) BAD("Database busy");
        g_autoptr(Json) used=one_sql("SELECT 1 FROM (SELECT project FROM items UNION ALL SELECT project FROM reports "
            "UNION ALL SELECT project FROM links UNION ALL SELECT project FROM secrets UNION ALL SELECT project FROM trackers "
            "UNION ALL SELECT project FROM sources UNION ALL SELECT project FROM analytics_days UNION ALL SELECT project FROM rulings) WHERE project=? LIMIT 1",slug);
        if (!complete(!used && run_sql("DELETE FROM report_state WHERE project=?",slug)>=0 &&
            run_sql("DELETE FROM goals WHERE project=?",slug)>=0 && run_sql("DELETE FROM project_folders WHERE project=?",slug)>=0 &&
            run_sql("DELETE FROM projects WHERE slug=?",slug)==1)) BAD("Project is still in use. Archive it instead.");
        return OK();
    }
    g_autofree char *path=project_path(action==5?NULL:old);
    if (!path || (action!=5 && !*path)) BAD("The folder must exist on this computer");
    if (action==5) {
        int n=*path?run_sql("INSERT INTO project_folders(project,device,path,how) VALUES(?,'',?,'set') "
            "ON CONFLICT(project,device) DO UPDATE SET path=excluded.path,how='set',at=datetime('now')",slug,path):
            run_sql("DELETE FROM project_folders WHERE project=? AND device=''",slug);
        if (n<0) BAD("Unable to set this folder");
        Json *reply=OBJ(); SET(reply,"project",STR(slug)); SET(reply,"device",STR("")); SET(reply,"path",STR(path));
        return respond(200,reply);
    }
    g_autofree char *name=g_strdup(pick(old,"name"));
    if (!*g_strstrip(name)) BAD("The project needs a name");
    const char *org=pick(old,"org");
    if (EQ(org,"personal")) org="";
    if (*org) {
        g_autoptr(Json) found=one_sql("SELECT 1 FROM orgs WHERE slug=?",org);
        if (!found) BAD("Unknown organization");
    }
    if (action==2) {
        if (old || run_sql("INSERT INTO projects(slug,name,path,icon,org,sort) VALUES(?,?,?,?,?,"
                "(SELECT coalesce(max(sort),0)+1 FROM projects))",slug,name,path,VAL("icon"),org)!=1)
            BAD("The project slug is already in use");
    } else {
        const char *flag=HAS("archived")?(json_object_get_boolean(GET(board.body,"archived"))?"yes":"no"):"";
        if (run_sql("UPDATE projects SET name=?,path=?,icon=?,org=?,archived_at=CASE ? WHEN 'yes' THEN coalesce(archived_at,datetime('now')) "
            "WHEN 'no' THEN NULL ELSE archived_at END WHERE slug=?",name,path,pick(old,"icon"),org,flag,slug)!=1)
            BAD("Unable to update project");
    }
    respond(action==2?201:200,one_sql("SELECT * FROM projects WHERE slug=?",slug));
}

static char *org_slug(const char *name) {
    g_autofree char *normalized=g_utf8_normalize(name,-1,G_NORMALIZE_NFKD);
    GString *s=g_string_new(NULL);
    gboolean dash=FALSE;
    for (const char *p=normalized;*p && s->len<40;p=g_utf8_next_char(p)) {
        if (g_unichar_ismark(g_utf8_get_char(p))) continue;
        if (!g_ascii_isalnum(*p)) { dash=s->len>0; continue; }
        if (dash) {
            if (s->len>=39) break;
            g_string_append_c(s,'-');
            dash=FALSE;
        }
        g_string_append_c(s,g_ascii_tolower(*p));
    }
    return g_string_free(s,FALSE);
}
void catalog_orgs(int action) {
    if (action==1) return respond(200,orgs());
    g_autofree char *name=g_strdup(VAL("name"));
    g_strstrip(name);
    g_autofree char *slug=action==2?org_slug(name):g_path_get_basename(board.path);
    if (action==4) {
        if (run_sql("BEGIN IMMEDIATE")<0) BAD("Database busy");
        int n=run_sql("UPDATE projects SET org='' WHERE org=?",slug);
        if (!complete(n>=0 && run_sql("DELETE FROM people_orgs WHERE org=?",slug)>=0 &&
                run_sql("DELETE FROM orgs WHERE slug=?",slug)==1)) BAD("Unknown organization");
        Json *reply=OBJ(); SET(reply,"moved",INT(n));
        return respond(200,reply);
    }
    g_autoptr(Json) clash=one_sql("SELECT 1 FROM orgs WHERE name=? COLLATE NOCASE AND slug<>?",name,slug);
    if (!*slug || EQ(slug,"personal") || !*name || g_utf8_strlen(name,-1)>60 || clash) BAD("Choose a different organization name");
    int n=action==2?run_sql("INSERT INTO orgs(slug,name,sort) VALUES(?,?,(SELECT coalesce(max(sort),0)+1 FROM orgs))",slug,name):
        run_sql("UPDATE orgs SET name=? WHERE slug=?",name,slug);
    if (n!=1) BAD("Unable to save organization");
    respond(action==2?201:200,one_sql("SELECT * FROM orgs WHERE slug=?",slug));
}

static Json *unique_strings(Json *values) {
    if (!json_object_is_type(values,json_type_array)) return NULL;
    Json *out=ARR();
    EACH(values,i) {
        Json *v=AT(values,i);
        if (!json_object_is_type(v,json_type_string)) { json_object_put(out); return NULL; }
        g_autofree char *s=g_strdup(text(v));
        if (!*g_strstrip(s)) continue;
        g_autoptr(Json) key=STR(s);
        if (!contains(out,key)) PUSH(out,REF(key));
    }
    return out;
}
static Json *reorder_items(const char *slug,Json *refs) {
    g_autoptr(Json) all=rows_sql("SELECT id,ref,rank FROM items WHERE project=? AND owner='agent' AND "
        "status IN ('todo','doing','waiting') ORDER BY rank IS NULL,rank,id",slug);
    g_autoptr(Json) chosen=ARR(),ranked=ARR(),order=ARR();
    if (!all) return NULL;
    gboolean in_place=TRUE;
    EACH(all,i) if (GET(AT(all,i),"rank")) PUSH(ranked,REF(GET(AT(all,i),"id")));
    EACH(refs,i) {
        const char *ref=text(AT(refs,i));
        if (g_str_has_prefix(ref,"wb-")) ref+=3;
        Json *id=NULL;
        EACH(all,j) if (EQ(str(AT(all,j),"ref"),ref)) { id=GET(AT(all,j),"id"); break; }
        if (!id) return NULL;
        if (!contains(ranked,id)) in_place=FALSE;
        if (!contains(chosen,id)) PUSH(chosen,REF(id));
    }
    if (!in_place) { EACH(chosen,i) PUSH(order,REF(AT(chosen,i))); }
    size_t pos=0;
    EACH(ranked,i) {
        Json *id=AT(ranked,i);
        if (!contains(chosen,id)) PUSH(order,REF(id));
        else if (in_place) PUSH(order,REF(AT(chosen,pos++)));
    }
    EACH(order,i) {
        g_autofree char *rank=g_strdup_printf("%zu",i+1);
        if (run_sql("UPDATE items SET rank=? WHERE id=?",rank,json(AT(order,i)))!=1) return NULL;
    }
    g_autoptr(Json) list=rows_sql("SELECT 'wb-'||ref AS ref FROM items WHERE project=? AND owner='agent' AND "
        "status IN ('todo','doing','waiting') ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,"
        "rank IS NULL,rank,priority,id",slug);
    Json *out=ARR();
    EACH(list,i) PUSH(out,REF(GET(AT(list,i),"ref")));
    return out;
}
void catalog_order(int action) {
    const char *key=action==3?"groups":action==4?"refs":"slugs";
    g_autoptr(Json) values=unique_strings(GET(board.body,key));
    if (!values || (action==3 && length(values)>500)) BAD("Expected a list of names");
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    if (action>=3) {
        if (action==3) {
            if (run_sql("UPDATE projects SET report_order=? WHERE slug=?",json(values),parts[3])!=1) BAD("Unknown project");
        } else {
            if (run_sql("BEGIN IMMEDIATE")<0) BAD("Database busy");
            Json *list=reorder_items(parts[3],values);
            if (!complete(list!=NULL)) { json_object_put(list); BAD("Expected open agent items in this project"); }
            json_object_put(values); values=list;
        }
        Json *out=OBJ(); SET(out,key,REF(values)); return respond(200,out);
    }
    // Compute the new order from one materialized snapshot, leaving all
    // unmentioned slugs after the supplied ones in their existing order.
    g_autofree char *sql=g_strdup_printf("WITH ordering AS MATERIALIZED (SELECT slug,row_number() OVER "
        "(ORDER BY j.key IS NULL,j.key,sort,name COLLATE NOCASE) AS n FROM %s LEFT JOIN json_each(?) j ON j.value=slug) "
        "UPDATE %s AS t SET sort=(SELECT n FROM ordering WHERE ordering.slug=t.slug)",
        action==1?"projects":"orgs",action==1?"projects":"orgs");
    if (run_sql(sql,json(values))<0) BAD("Cannot change order");
    respond(200,action==1?projects():orgs());
}

static Json *links(void) {
    return rows_sql("SELECT id,project,label,url,sort,grp,icon_url,icon IS NOT NULL AS has_icon FROM links ORDER BY project!='',project,grp,sort,id");
}
void catalog_links(int action) {
    if (action==1) return respond(200,links());
    g_autofree char *id=g_path_get_basename(board.path);
    if (action==4) {
        if (run_sql("DELETE FROM links WHERE id=?",id)!=1) BAD("No such link");
        return respond(200,links());
    }
    g_autoptr(Json) prior=action==2?NULL:one_sql("SELECT * FROM links WHERE id=?",id);
    const char *url=pick(prior,"url"),*icon=pick(prior,"icon_url"),*project=pick(prior,"project");
    if (!*pick(prior,"label") || !g_regex_match_simple("^https?://",url,0,0) ||
        (*icon && !g_regex_match_simple("^https?://",icon,0,0))) BAD("Supply a label and an HTTP or HTTPS address");
    if (*project) {
        g_autoptr(Json) found=one_sql("SELECT 1 FROM projects WHERE slug=?",project);
        if (!found) BAD("Unknown project");
    }
    if (action==2) {
        Json *created=one_sql("INSERT INTO links(project,label,url,sort,icon_url,grp) "
            "VALUES(?1,?2,?3,(SELECT coalesce(max(sort),0)+1 FROM links WHERE project=?1),?4,?5) RETURNING id",
            project,VAL("label"),url,icon,VAL("grp"));
        if (!created) BAD("Unable to add link");
        return respond(201,created);
    }
    if (!prior || run_sql("UPDATE links SET project=?1,label=?2,url=?3,icon_url=?4,grp=?5,sort=?6,"
        "icon=CASE WHEN url=?3 AND icon_url=?4 THEN icon END WHERE id=?7",project,pick(prior,"label"),
        url,icon,pick(prior,"grp"),HAS("sort")?VAL("sort"):field(prior,"sort"),id)!=1) BAD("No such link");
    respond(200,links());
}

static GString *report_html(Json *report,const char *version) {
    g_autoptr(Json) page=one_sql("SELECT n,html||coalesce((SELECT group_concat(html,'') FROM "
        "(SELECT html FROM report_parts WHERE version_id=v.id ORDER BY i)),'') AS html "
        "FROM report_versions v WHERE report_id=?1 AND (?2='' OR n=?2) ORDER BY n DESC LIMIT 1",
        field(report,"id"),version);
    if (!page) return NULL;
    SET(report,"version",REF(GET(page,"n")));
    // JSON in the report iframe must never be able to end the bridge script.
    g_auto(GStrv) tokens=g_strsplit(json(report),"<",-1);
    g_autofree char *meta=g_strjoinv("\\u003c",tokens);
    const char *html=str(page,"html");
    int at=0;
    for (int i=0;i<2;i++) {
        g_autoptr(GRegex) pattern=g_regex_new(i?"^\\s*<!doctype[^>]*>":"<head\\b[^>]*>",G_REGEX_CASELESS,0,NULL);
        g_autoptr(GMatchInfo) info=NULL;
        if (g_regex_match(pattern,html,0,&info)) { g_match_info_fetch_pos(info,0,NULL,&at); break; }
    }
    g_autoptr(GString) out=g_string_new_len(html,at);
    g_string_append(out,bridge_start);
    g_string_append(out,meta);
    g_string_append(out,bridge_end);
    g_string_append(out,html+at);
    return g_steal_pointer(&out);
}
#define REPORTS "SELECT r.*,(SELECT MAX(n) FROM report_versions WHERE report_id=r.id) AS version FROM reports r "
void catalog_reports(int action) {
    if (action==1) {
        Json *list=rows_sql(REPORTS "WHERE ?1='' OR project=?1 ORDER BY project,grp,title COLLATE NOCASE",param("project"));
        g_autoptr(Json) day=one_sql("SELECT date('now','localtime','-'||coalesce((SELECT value FROM settings WHERE key='day.start'),5)||' hours','-7 days') AS d");
        EACH(list,i) {
            Json *r=AT(list,i);
            const char *name=str(r,"name");
            SET(r,"archived",BOOL(strlen(name)==14 && g_str_has_prefix(name,"day-") && strcmp(name+4,str(day,"d"))<=0));
        }
        return respond(200,list);
    }
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    const char *id=parts[action==2?2:3];
    g_autoptr(Json) r=one_sql(REPORTS "WHERE r.id=?",id);
    if (!r) return respond_error(404,"No such report");
    if (action==2) {
        g_autoptr(GString) out=report_html(r,param("v"));
        if (!out) return respond_error(404,"No such report version");
        access_report(out);
        set_header("content-security-policy",report_csp);
        set_header("cache-control","no-store");
        return respond_bytes(200,"text/html; charset=utf-8",out->str,out->len);
    }
    if (action==3) {
        SET(r,"versions",rows_sql("SELECT n,at,author,length(html)+coalesce((SELECT sum(length(html)) FROM report_parts "
            "WHERE version_id=v.id),0) AS bytes FROM report_versions v WHERE report_id=? ORDER BY n DESC",id));
        return respond(200,REF(r));
    }
    const char *project=str(r,"project"),*name=str(r,"name");
    if (action==4) {
        g_autoptr(Json) row=one_sql("SELECT json FROM report_state WHERE project=? AND name=?",project,name);
        const char *data=row?str(row,"json"):"null";
        set_header("cache-control","no-store");
        return respond_bytes(200,"application/json",data,strlen(data));
    }
    if (action==5) {
        if (strlen(json(board.body))>256*1024) BAD("Report state exceeds 256 KiB");
        if (run_sql("INSERT INTO report_state(project,name,json) VALUES(?,?,?) ON CONFLICT(project,name) "
                    "DO UPDATE SET json=excluded.json,updated_at=datetime('now')",project,name,json(board.body))<0) BAD("Cannot save report state");
    } else if (run_sql("DELETE FROM report_state WHERE project=? AND name=?",project,name)<0) BAD("Cannot clear report state");
    OK();
}
static Json *sources(void) {
    Json *list=rows_sql("SELECT project,name,base_url,write,header_names,created_at,updated_at "
        "FROM sources WHERE ?1='' OR project=?1 ORDER BY project,name",param("project"));
    EACH(list,i) {
        Json *o=AT(list,i),*names=ARR();
        g_auto(GStrv) fields=g_strsplit(str(o,"header_names"),"\n",-1);
        for (char **s=fields;*s;s++) if (**s) PUSH(names,STR(*s));
        SET(o,"write",BOOL(NUM(GET(o,"write")))); SET(o,"header_names",names);
    }
    return list;
}
static void icon(const char *id) {
    sqlite3_stmt *st=NULL;
    if (sqlite3_prepare_v2(board.db,"SELECT icon_type,icon FROM links WHERE id=? AND icon IS NOT NULL",-1,&st,NULL)==SQLITE_OK) {
        sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC);
        if (sqlite3_step(st)==SQLITE_ROW) {
            const char *mime=(const char *)sqlite3_column_text(st,0);
            if (mime && g_str_has_prefix(mime,"image/")) {
                set_header("content-security-policy","default-src 'none'; sandbox");
                respond_bytes(200,mime,sqlite3_column_blob(st,1),sqlite3_column_bytes(st,1));
                sqlite3_finalize(st);
                return;
            }
        }
    }
    sqlite3_finalize(st);
    respond_error(404,"No stored icon");
}

static void helper_read(const char *kind,const char *slug) {
    g_autoptr(Json) payload=OBJ();
    g_autoptr(GError) error=NULL;
    const char *project=slug?slug:param("project");
    Json *list=rows_sql("SELECT p.*,coalesce(f.path,p.path) AS path FROM projects p LEFT JOIN project_folders f "
        "ON p.slug=f.project AND f.device='' AND f.how='set' WHERE (?1='' AND p.archived_at IS NULL) OR p.slug=?1 ORDER BY sort",project);
    SET(payload,"projects",list);
    if (length(list)) SET(payload,"project",REF(AT(list,0)));
    Json *out=NULL;
    if (EQ(kind,"usage")) out=usage_job(kind,payload,&error);
    else if (EQ(kind,"folders") || EQ(kind,"logo")) out=folder_job(kind,payload,&error);
    else return respond_error(400,"Unknown local tool");
    if (error || !out) {
        json_object_put(out);
        return respond_error(error?400:404,error?error->message:"Not found");
    }
    if (EQ(kind,"logo")) {
        size_t n;
        g_autofree guchar *data=g_base64_decode(str(out,"b64"),&n);
        set_header("content-security-policy","default-src 'none'; sandbox");
        respond_bytes(200,str(out,"type"),data,n);
        json_object_put(out);
    } else respond(200,out);
}

#include "status.h"

int catalog_features(void) {
    const char *path=board.path;
    if (EQ(path,"/api/update/check") && EQ(board.method,"POST") && board_only()) { if (checking) current_update(); else local_release(1); return 1; }
    if (!EQ(board.method,"GET")) return 0;
    g_auto(GStrv) parts=g_strsplit(path,"/",-1);
    guint count=g_strv_length(parts);
    if (EQ(path,"/api/setup")) status_info(1);
    else if (EQ(path,"/api/settings/projects")) status_info(2);
    else if (EQ(path,"/api/settings/health")) status_info(3);
    else if (EQ(path,"/api/settings/privacy")) privacy();
    else if (EQ(path,"/api/sources")) respond(200,sources());
    else if (EQ(path,"/api/update")) current_update();
    else if (EQ(path,"/api/settings/folders")) helper_read("folders",NULL);
    else if (EQ(path,"/api/usage")) helper_read("usage",NULL);
    else if (EQ(path,"/usage")) { set_header("location","/#usage"); respond(302,NULL); }
    else if (count==5 && g_str_has_prefix(path,"/api/projects/") && EQ(parts[4],"logo")) helper_read("logo",parts[3]);
    else if (count==5 && g_str_has_prefix(path,"/api/links/") && EQ(parts[4],"icon")) icon(parts[3]);
    else return 0;
    return 1;
}
Json *catalog_preferences(void) { return settings(); }
#include "sharing.h"
