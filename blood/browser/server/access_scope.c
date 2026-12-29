// Member requests use the board's build-time route classification. Resolve
// both IDs in the request and IDs nested in returned records against current
// organization membership. Refuse an unclassified route by default.
#define ACCESS_INTERNAL
#include "access.h"

typedef struct {
    const char *method,*path,*kind,*id,*out;
    int guest,raw,required;
} Rule;
#include "access.inc"

static const Rule *scope;
static GHashTable *visible,*checked;
static GRegex *refs;

void access_reset_scope(void) {
    scope=NULL;
    g_clear_pointer(&visible,g_hash_table_unref);
    g_clear_pointer(&checked,g_hash_table_unref);
    g_clear_pointer(&refs,g_regex_unref);
}
int access_relevant(const char *person,const char *project) {
    if (!project || !*project) return 0;
    if (SAME(person,OWNER)) return 1;
    g_autoptr(Json) ok=one_sql("SELECT 1 FROM people_orgs m JOIN projects p ON m.org=p.org WHERE p.org!='' AND m.person=? AND p.slug=?",person,project);
    return ok!=NULL;
}
static gboolean sees(const char *project) {
    return project && *project && g_hash_table_contains(visible,project);
}

static gboolean named(const char *kind,const char *id) {
    if (!id || !*id) return FALSE;
    if (SAME(kind,"project")) return sees(id);
    g_autofree char *key=g_strconcat(kind,":",id,NULL);
    gpointer previous=g_hash_table_lookup(checked,key);
    if (previous) return GPOINTER_TO_INT(previous)==1;
    const char *query=NULL;
    g_autofree char *normalized=NULL;
    if (SAME(kind,"item")) {
        normalized=g_ascii_strdown(id,-1);
        id=g_strstrip(normalized);
        if (g_str_has_prefix(id,"wb-")) id+=3;
        if (*id=='#') id++;
        query="SELECT project FROM items WHERE ref=?1 OR (?1<>'' AND ?1 NOT GLOB '*[^0-9]*' AND id=?1) ORDER BY ref=?1 DESC LIMIT 1";
    } else if (SAME(kind,"item_id")) query="SELECT project FROM items WHERE id=?";
    else if (SAME(kind,"ref")) query="SELECT project FROM items WHERE ref=lower(?)";
    else if (SAME(kind,"run")) query="SELECT r.project FROM runs r JOIN items i ON i.id=r.item_id AND i.project=r.project WHERE r.id=?";
    else if (SAME(kind,"report")) query="SELECT project FROM reports WHERE id=?";
    else if (SAME(kind,"image")) query="SELECT i.project FROM images m JOIN items i ON i.id=m.item_id WHERE m.id=?";
    else if (SAME(kind,"job")) query="SELECT project FROM jobs WHERE id=?";
    else if (SAME(kind,"tracker")) query="SELECT project FROM trackers WHERE id=?";
    else if (SAME(kind,"link")) query="SELECT project FROM links WHERE id=?";
    else if (SAME(kind,"goal")) query="SELECT project FROM goals WHERE id=?";
    else if (SAME(kind,"ruling")) query="SELECT project FROM rulings WHERE id=?";
    else if (SAME(kind,"permission")) query="SELECT r.project FROM run_permissions p JOIN runs r ON r.id=p.run_id JOIN items i ON i.id=r.item_id AND i.project=r.project WHERE p.id=?";
    if (!query) return FALSE;
    if (*id=='#' && !SAME(kind,"item")) id++;
    g_autoptr(Json) row=one_sql(query,id);
    gboolean ok=row && sees(field(row,"project"));
    g_hash_table_insert(checked,g_steal_pointer(&key),GINT_TO_POINTER(ok?1:2));
    return ok;
}
static gboolean body_ok(const char *kind,Json *x) {
    if (json_object_is_type(x,json_type_array)) {
        EACH(x,i) if (!body_ok(kind,AT(x,i))) return FALSE;
        return TRUE;
    }
    if (!x) return TRUE;
    if (!json_object_is_type(x,json_type_string) && !json_object_is_type(x,json_type_int)) return FALSE;
    const char *raw=json_object_get_string(x);
    if (json_object_is_type(x,json_type_string) && strlen(raw)!=(size_t)json_object_get_string_len(x)) return FALSE;
    g_autofree char *s=g_strstrip(g_strdup(raw));
    if (!*s || (SAME(s,"none") && SAME(kind,"goal"))) return TRUE;
    if (SAME(kind,"goal") && !g_regex_match_simple("^#?[0-9]+$",s,0,0)) return TRUE;
    return named(kind,s);
}
static int scope_check(void) {
    if (SAME(scope->kind,"owner")) return 403;
    if (SAME(scope->kind,"member")) return 0;
    if (!SAME(board.method,"GET") && board.guest && !scope->guest) return 403;
    // Local agent commands never run as a member. A member can file a job
    // but cannot change a different person's running job.
    if (!SAME(board.method,"GET") && g_str_has_prefix(board.path,"/api/runs")) return 403;
    if (*param("project") && !SAME(param("project"),"*") && !sees(param("project"))) return 404;
    if (*param("item") && !named("item",param("item"))) return 404;
    if (*param("goal") && !SAME(param("goal"),"none") && !named("goal",param("goal"))) return 404;
    if (SAME(board.method,"GET") || scope->raw) return 0;
    const char *privileged[]={"branch","session","default_answer","recommended","decide_by","approval",NULL};
    for (int i=0;privileged[i];i++) if (json_object_object_get_ex(board.body,privileged[i],NULL)) return 403;
    if (scope->required && !GET(board.body,"project")) return 400;
    if (json_object_object_get_ex(board.body,"project",NULL) && (!json_object_is_type(GET(board.body,"project"),json_type_string) || !sees(field(board.body,"project")))) return 404;
    const char *items[]={"item","item_id","items","blocks","on","waits_on","not_on","not-on","refs","blocker","blocker_id",NULL};
    for (int i=0;items[i];i++) if (!body_ok("item",GET(board.body,items[i]))) return 404;
    const char *kinds[]={"goal","report","run","link",NULL};
    for (int i=0;kinds[i];i++) {
        g_autofree char *key=g_strconcat(kinds[i],"_id",NULL);
        if (!body_ok(kinds[i],GET(board.body,kinds[i])) || !body_ok(kinds[i],GET(board.body,key))) return 404;
    }
    return 0;
}
int access_scope(void) {
    visible=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    checked=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    g_autoptr(Json) projects=rows_sql("SELECT p.slug FROM people_orgs m JOIN projects p ON m.org=p.org WHERE p.org!='' AND m.person=?",board.person);
    EACH(projects,i) g_hash_table_add(visible,g_strdup(field(AT(projects,i),"slug")));
    refs=g_regex_new("wb-([a-z0-9]{4})",G_REGEX_CASELESS,0,NULL);
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    guint n=g_strv_length(parts);
    for (size_t i=0;i<G_N_ELEMENTS(rules);i++) {
        const Rule *rule=&rules[i];
        if (!SAME(rule->method,board.method) && !SAME(rule->method,"*")) continue;
        g_auto(GStrv) pattern=g_strsplit(rule->path,"/",-1);
        if (n!=g_strv_length(pattern)) continue;
        gboolean match=TRUE;
        const char *id="";
        for (guint j=0;j<n;j++) {
            if (*pattern[j]==':') {
                if (!*parts[j]) { match=FALSE; break; }
                if (SAME(pattern[j],":id") || SAME(pattern[j],":slug")) id=parts[j];
            } else if (!SAME(pattern[j],parts[j])) { match=FALSE; break; }
        }
        if (!match) continue;
        scope=rule;
        if (*rule->id && !named(rule->id,id)) return 404;
        if (SAME(rule->id,"job") && !SAME(board.method,"GET")) {
            g_autoptr(Json) own=one_sql("SELECT 1 FROM jobs WHERE id=? AND by=?",id,board.author);
            if (!own) return 403;
        }
        return scope_check();
    }
    return 403;
}
static gboolean setting(const char *k) {
    const char *keys[]={"name","day.start","asks.days","asks.cap","agents.on","agents.phone","agents.model","agents.effort","agents.mode",NULL};
    return g_str_has_prefix(k,"owner.") || g_strv_contains(keys,k);
}
static gboolean keep(Json *x) {
    if (!json_object_is_type(x,json_type_object)) return TRUE;
    Json *project;
    if (json_object_object_get_ex(x,"project",&project) && (!project || json_object_is_type(project,json_type_string)) && !sees(field(x,"project"))) return FALSE;
    if (*field(x,"ref") && (GET(x,"title")||GET(x,"status")) && !named("ref",field(x,"ref"))) return FALSE;
    if (GET(x,"item_id") && !named("item_id",field(x,"item_id"))) return FALSE;
    if (GET(x,"run_id") && !named("run",field(x,"run_id"))) return FALSE;
    return keep(GET(x,"item")) && keep(GET(x,"run")) && keep(GET(x,"report"));
}
static gboolean hidden(const char *s) {
    g_autoptr(GMatchInfo) matches=NULL;
    g_regex_match(refs,s,0,&matches);
    while (g_match_info_matches(matches)) {
        g_autofree char *ref=g_match_info_fetch(matches,1);
        if (!named("ref",ref)) return TRUE;
        g_match_info_next(matches,NULL);
    }
    return FALSE;
}
#define MASK "Something you don't see changed this."
// Redact embedded JSON strings first (a day page can carry all its notes
// on a single line), then visible text. If a hidden ref still occurs in
// markup, withhold that line rather than attempting to rewrite the tag.
static gboolean redact_piece(const GMatchInfo *m,GString *out,gpointer unused) {
    g_autofree char *s=g_match_info_fetch(m,0);
    g_string_append(out,hidden(s)?(*s=='"'?"\"" MASK "\"":">" MASK):s);
    return FALSE;
}
void access_report(GString *html) {
    if (!scope || !refs || !hidden(html->str)) return;
    g_autoptr(GString) out=g_string_new(NULL);
    g_autoptr(GRegex) quoted=g_regex_new("\"(?:[^\"\\\\\n]++|\\\\.)*+\"",0,0,NULL);
    g_autoptr(GRegex) between=g_regex_new(">[^<\\n]*",0,0,NULL);
    g_auto(GStrv) lines=g_strsplit(html->str,"\n",-1);
    for (char **line=lines;*line;line++) {
        if (line!=lines) g_string_append_c(out,'\n');
        if (!hidden(*line)) g_string_append(out,*line);
        else {
            g_autofree char *strings=g_regex_replace_eval(quoted,*line,-1,0,0,redact_piece,NULL,NULL);
            g_autofree char *clean=strings?g_regex_replace_eval(between,strings,-1,0,0,redact_piece,NULL,NULL):NULL;
            g_string_append(out,!clean || hidden(clean)?MASK:clean);
        }
    }
    g_string_assign(html,out->str);
}
static gboolean top_row(Json *row) {
    if (SAME(scope->out,"projects") || SAME(scope->out,"slugs")) return sees(field(row,"slug"));
    if (!SAME(scope->out,"orgs")) return TRUE;
    g_autoptr(Json) org=one_sql("SELECT 1 FROM people_orgs WHERE person=? AND org=?",board.person,field(row,"slug"));
    if (!org) return FALSE;
    Json *list=GET(row,"projects");
    if (json_object_is_type(list,json_type_array)) {
        for (size_t i=json_object_array_length(list);i>0;i--)
            if (!sees(json_object_get_string(AT(list,i-1)))) json_object_array_del_idx(list,i-1,1);
    }
    return TRUE;
}

static size_t count(Json *v) {
    return json_object_is_type(v,json_type_array)?json_object_array_length(v):0;
}
static void recount(Json *row) {
    if (!GET(row,"ref") || !GET(row,"id")) return;
    if (json_object_get_int(GET(row,"waiting_on"))>0 || json_object_get_int(GET(row,"unblocks"))>0) {
        g_autoptr(Json) n=one_sql("WITH seen AS (SELECT i.id,i.status FROM items i JOIN projects p ON p.slug=i.project "
            "JOIN people_orgs m ON p.org=m.org WHERE m.person=? AND p.org!='') "
            "SELECT (SELECT count(*) FROM item_links l JOIN seen s ON s.id=l.blocker_id WHERE l.item_id=?2) AS waiting_on, "
            "(SELECT count(*) FROM item_links l JOIN seen s ON s.id=l.item_id WHERE l.blocker_id=?2 AND s.status='waiting') AS unblocks",
            board.person,field(row,"id"));
        if (json_object_get_int(GET(row,"waiting_on"))>0) SET(row,"waiting_on",NUM(json_object_get_int(GET(n,"waiting_on"))));
        if (json_object_get_int(GET(row,"unblocks"))>0) SET(row,"unblocks",NUM(json_object_get_int(GET(n,"unblocks"))));
    }
}
static void walk(Json *v,gboolean top) {
    if (json_object_is_type(v,json_type_array)) {
        for (size_t i=json_object_array_length(v);i>0;i--) {
            Json *x=AT(v,i-1);
            if ((top && !top_row(x)) || !keep(x)) json_object_array_del_idx(v,i-1,1);
            else if (json_object_is_type(x,json_type_string) && hidden(json_object_get_string(x)))
                json_object_array_put_idx(v,i-1,STR(MASK));
            else walk(x,FALSE);
        }
        return;
    }
    if (!json_object_is_type(v,json_type_object)) return;
    const char *sensitive[]={"command","continueCommand","cwd","pid","tag","started_from","session","session_device","computer","desktop","here",NULL};
    const char *runs[]={"permissions","active","runs",NULL};
    json_object_object_foreach(v,k,x) {
        if (g_strv_contains(sensitive,k) || (top && (
            (SAME(scope->out,"settings") && !setting(k)) ||
            (SAME(scope->out,"runs") && !g_strv_contains(runs,k)) ||
            (SAME(scope->out,"keys-ref") && !named("ref",k)) ||
            (SAME(scope->out,"keys-project") && !sees(k))))) {
            json_object_object_del(v,k);
        } else if (!keep(x)) SET(v,k,NULL);
        else if (json_object_is_type(x,json_type_string) && hidden(json_object_get_string(x)))
            SET(v,k,STR(MASK));
        else walk(x,FALSE);
    }
    if (GET(v,"slug") && GET(v,"path")) SET(v,"path",STR(""));
    recount(v);
    if (top && SAME(scope->out,"runs")) {
        g_autoptr(GDateTime) now=g_date_time_new_now_utc();
        g_autofree char *day=g_date_time_format(now,"%F");
        Json *recent=GET(v,"runs");
        int today=0;
        for (size_t i=0;i<count(recent);i++) today+=g_str_has_prefix(field(AT(recent,i),"started_at"),day);
        SET(v,"on",BOOL(FALSE)); SET(v,"allowed",BOOL(FALSE)); SET(v,"limited",BOOL(FALSE));
        SET(v,"why",STR("Agents are started by the board's owner.")); SET(v,"desktop",BOOL(FALSE));
        SET(v,"running",NUM(count(GET(v,"active")))); SET(v,"today",NUM(today)); SET(v,"folders",ARR());
    }
    if ((*field(v,"item_ref") && !named("ref",field(v,"item_ref"))) ||
        (GET(v,"item_id") && !named("item_id",field(v,"item_id")))) {
        SET(v,"item_ref",STR("")); SET(v,"item_id",NULL); SET(v,"question",STR(""));
    }
    Json *devices=GET(v,"devices"),*counts=GET(v,"counts");
    for (size_t i=count(devices);i>0;i--) {
        Json *group=AT(devices,i-1);
        if (!count(GET(group,"running")) && !count(GET(group,"recent"))) json_object_array_del_idx(devices,i-1,1);
    }
    if (json_object_is_type(counts,json_type_object)) {
        json_object_object_foreach(counts,key,value) {
            (void)value;
            size_t total=count(GET(v,key));
            for (size_t i=0;i<count(devices);i++) total+=count(GET(AT(devices,i),key));
            Json *projects=GET(v,"projects");
            for (size_t i=0;i<count(projects);i++) total+=count(GET(AT(projects,i),key));
            SET(counts,key,NUM(total));
        }
    }
    Json *items=GET(v,"items");
    if (GET(v,"asks") && GET(v,"notices") && json_object_is_type(items,json_type_array)) {
        int notices=0;
        EACH(items,i) notices+=json_object_get_boolean(GET(AT(items,i),"notice"));
        SET(v,"notices",NUM(notices)); SET(v,"asks",NUM(json_object_array_length(items)-notices));
    }
}
// The SQL candidate set is project-limited. Recheck matches against the
// text actually visible to this member before taking the first 10/15.
static gboolean match(GRegex *term,const char *s) {
    return !SAME(s,MASK) && g_regex_match(term,s,0,NULL);
}
static gboolean report_match(Json *row,GRegex *term) {
    g_autoptr(Json) version=one_sql("SELECT text FROM report_versions WHERE report_id=? ORDER BY n DESC LIMIT 1",field(row,"id"));
    g_auto(GStrv) lines=g_strsplit(field(version,"text"),"\n",-1);
    SET(row,"snippet",STR(""));
    for (char **s=lines;*s;s++) {
        g_autoptr(GMatchInfo) info=NULL;
        if (hidden(*s) || !g_regex_match(term,*s,0,&info)) continue;
        int at,end;
        g_match_info_fetch_pos(info,0,&at,&end);
        const char *from=*s+at,*to=*s+end;
        for (int n=0;n<60 && from>*s;n++) from=g_utf8_prev_char(from);
        for (int n=0;n<80 && *to;n++) to=g_utf8_next_char(to);
        SET(row,"snippet",json_object_new_string_len(from,to-from));
        return TRUE;
    }
    return match(term,field(row,"title")) || match(term,field(row,"name"));
}
static gboolean matches(Json *row,GRegex *term) {
    if (GET(row,"snippet")) return report_match(row,term);
    const char *fields[]={"title","name","text","body","area","question","label","url","grp",NULL};
    for (int k=0;fields[k];k++) if (match(term,field(row,fields[k]))) return TRUE;
    const char *ref=GET(row,"ref")?field(row,"ref"):field(row,"item_ref");
    if (!*ref) return FALSE;
    g_autofree char *full=g_strconcat("wb-",ref,NULL);
    if (match(term,full)) return TRUE;
    if (!GET(row,"ref")) return FALSE;
    g_autoptr(Json) notes=rows_sql("SELECT text FROM notes WHERE item_id=?",field(row,"id"));
    EACH(notes,i) {
        const char *s=field(AT(notes,i),"text");
        if (!hidden(s) && match(term,s)) return TRUE;
    }
    return FALSE;
}
static void sift_matches(Json *rows,GRegex *term,size_t limit) {
    for (size_t i=count(rows);i>0;i--)
        if (!term || !matches(AT(rows,i-1),term)) json_object_array_del_idx(rows,i-1,1);
    if (count(rows)>limit) json_object_array_del_idx(rows,limit,count(rows)-limit);
}
void access_filter(Json *body,int status) {
    if (!scope || !board.person || SAME(board.person,OWNER)) return;
    if (status>=400) {
        if (GET(body,"error")) SET(body,"error",STR(status==403?"This needs the board's owner.":"not found"));
    } else if (!scope->raw) {
        walk(body,TRUE);
        if (*param("q") && (SAME(board.path,"/api/search") || SAME(board.path,"/api/items"))) {
            g_autofree char *word=g_strstrip(g_strdup(param("q")));
            if (!*word) return;
            g_autofree char *literal=g_regex_escape_string(word,-1);
            g_autoptr(GRegex) term=g_regex_new(literal,G_REGEX_CASELESS,0,NULL);
            if (SAME(board.path,"/api/items")) sift_matches(body,term,G_MAXSIZE);
            else {
                const char *lists[]={"items","reports","links","rulings","goals",NULL};
                for (int k=0;lists[k];k++) sift_matches(GET(body,lists[k]),term,k?10:15);
            }
        }
    }
}
