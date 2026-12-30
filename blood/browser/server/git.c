// Repository metadata is read by the same helper bindings as on a paired
// computer. A landing request can only launch an approved Workbench run.
#include "board.h"
#include "jobs.h"

extern void activity_land(Json *item,const char *prompt);
#define SAME(a,b) (!g_strcmp0((a),(b)))
#define PATH_SELECT "coalesce((SELECT f.path FROM project_folders f WHERE f.device='' AND f.project=p.slug ORDER BY f.how='set' DESC LIMIT 1),p.path) path"
#define PROJECTS "SELECT slug," PATH_SELECT " FROM projects p "
#define BAD(msg) return respond_error(400,(msg))

static uint64_t copy(char *p,size_t cap,const char *s) {
    size_t n=strlen(s);
    if(n>cap) return 0;
    memcpy(p,s,n);
    return n;
}
uint64_t repo_path(char *p,size_t cap) { return copy(p,cap,board.path); }
uint64_t repo_method(char *p,size_t cap) { return copy(p,cap,board.method); }
int repo_trusted(void) { return board_only() && SAME(board.person,"kostas") && !board.demo && !board.guest; }
void repo_deny(void) { respond_error(403,"Start a merge run from the local board on this computer."); }

static Json *item(const char *id) {
    if(!g_ascii_strncasecmp(id,"wb-",3)) id+=3;
    return one_sql("SELECT * FROM items WHERE ref=lower(?1) OR CAST(id AS TEXT)=?1 ORDER BY ref=lower(?1) DESC LIMIT 1",id);
}
static Json *selected(void) {
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    return item(parts[3]);
}
static Json *project_list(const char *slug) {
    return rows_sql(PROJECTS "WHERE (?1='' AND archived_at IS NULL) OR slug=?1 ORDER BY sort,slug",slug);
}
static Json *read_jobs(const char *kind,Json *projects) {
    g_autoptr(Json) payload=OBJ();
    SET(payload,"projects",REF(projects));
    return repository_job(kind,payload,NULL);
}

// The Agents view polls. Reuse an immutable snapshot briefly within a
// project, keyed by its resolved folder. Explicit Git reads are always fresh.
Json *repo_state(const char *slug) {
    static GHashTable *cache;
    static gint64 until;
    gint64 now=g_get_monotonic_time();
    if(!cache) cache=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    if(now>=until) {
        g_hash_table_remove_all(cache);
        until=now+120*G_TIME_SPAN_SECOND;
    }
    g_autoptr(Json) projects=project_list(slug);
    if(length(projects)!=1 || !*slug || !*str(AT(projects,0),"path")) return NULL;
    const char *key=json(projects);
    const char *hit=g_hash_table_lookup(cache,key);
    if(hit) return json_tokener_parse(hit);
    g_autoptr(Json) states=read_jobs("git",projects);
    if(!length(states)) return NULL;
    Json *state=AT(states,0);
    if(g_hash_table_size(cache)<100) g_hash_table_insert(cache,g_strdup(key),g_strdup(json(state)));
    return REF(state);
}
void repo_status(void) {
    g_autoptr(Json) projects=project_list(param("project"));
    if(!projects) return respond_error(500,"Could not read projects.");
    respond(200,read_jobs("git",projects));
}
void repo_code(void) {
    const char *ref=param("item"),*slug=param("project");
    g_autoptr(Json) row=NULL;
    if(*ref) {
        row=item(ref);
        if(!row) {
            g_autofree char *msg=g_strconcat("no item ",g_ascii_strncasecmp(ref,"wb-",3)?ref:ref+3,NULL);
            return respond_error(404,msg);
        }
        slug=str(row,"project");
    }
    if(!*slug) return respond_error(404,"ask for one item's code (?item=wb-…) or one project's (?project=…)");
    g_autoptr(Json) projects=project_list(slug);
    if(!length(projects)) {
        g_autofree char *msg=g_strdup_printf("unknown project \"%s\"",slug);
        return respond_error(404,msg);
    }
    g_autoptr(Json) code=read_jobs("code",projects);
    if(!row) return respond(200,g_steal_pointer(&code));
    const char *pick=str(row,"ref");
    Json *out=OBJ();
    SET(out,pick,GET(code,pick)?REF(GET(code,pick)):json_tokener_parse("{\"commits\":[],\"prs\":[]}"));
    respond(200,out);
}
void repo_diff(void) {
    g_autoptr(Json) row=selected();
    if(!row) BAD("No such item.");
    if(!*str(row,"branch")) BAD("This item names no branch.");
    g_autoptr(Json) p=one_sql(PROJECTS "WHERE slug=?",str(row,"project"));
    if(!*str(p,"path")) BAD("Set the project folder in Settings → Projects.");
    g_autoptr(Json) data=OBJ();
    SET(data,"project",REF(p)); SET(data,"branch",REF(GET(row,"branch")));
    g_autoptr(GError) err=NULL;
    Json *result=repository_job("diffstat",data,&err);
    if(!result) BAD(err?err->message:"Could not read branch changes.");
    respond(200,result);
}


// Require an observed, unmerged ref. Unknown, gone or ambiguous histories
// remain for manual inspection. The server itself never writes to the repo.
static Json *inspect(Json *row) {
    const char *slug=str(row,"project");
    g_autoptr(Json) p=one_sql(PROJECTS "WHERE slug=? AND archived_at IS NULL",slug);
    if(!p || !g_path_is_absolute(str(p,"path"))) return NULL;
    g_autoptr(Json) own=rows_sql("SELECT DISTINCT branch FROM items WHERE project=? AND owner='agent' AND branch<>'' AND "
        "(status IN('todo','doing','waiting') OR (status='done' AND done_at>=datetime('now','-60 days')))",slug);
    if(!own) return NULL;
    Json *branches=ARR(),*want=ARR(),*request=OBJ();
    EACH(own,n) PUSH(branches,REF(GET(AT(own,n),"branch")));
    SET(p,"own",branches);
    SET(request,"branch",REF(GET(row,"branch"))); SET(request,"ref",REF(GET(row,"ref")));
    SET(request,"revision",REF(GET(row,"revision")));
    PUSH(want,request); SET(p,"want",want);
    g_autoptr(Json) projects=ARR();
    PUSH(projects,REF(p));
    g_autoptr(Json) facts=read_jobs("landing",projects);
    return length(facts)?REF(AT(facts,0)):NULL;
}
static gboolean branch_ok(const char *branch) {
    // Limit merge prompts to plain branch names. The diff endpoint can
    // display any branch the helper has resolved against the ref list.
    return strlen(branch)<250 && g_regex_match_simple("^[a-zA-Z0-9_][a-zA-Z0-9._/-]*\\z",branch,0,0)
        && !strstr(branch,"..") && !strstr(branch,"//") && !g_str_has_suffix(branch,".lock");
}
static char *merge_prompt(Json *i,Json *mates,const char *base) {
    g_autoptr(GString) ids=g_string_new("wb-");
    g_string_append(ids,str(i,"ref"));
    EACH(mates,j) g_string_append_printf(ids,", wb-%s",str(AT(mates,j),"ref"));
    return g_strdup_printf("Land the finished work on %s into %s for %s.\n"
        "Read each item and its notes using Workbench get_item or wb show. Verify the branch still holds the intended changes. "
        "Use this project's rules to merge locally or open a pull request, naming all of the items. "
        "Only merge locally into a clean checkout. Preserve other work. Never force-push or rewrite the target branch. "
        "Run the project's checks on the merged result. Record the branch and commit or pull request in a note on each item, "
        "leaving its status done. If the merge fails, record the error and next step on the original item without creating a blocker item.",
        str(i,"branch"),base,ids->str);
}
void repo_land(void) {
    g_autoptr(Json) i=selected();
    if(!i) BAD("No such item.");
    const char *slug=str(i,"project"),*branch=str(i,"branch");
    if(!SAME(str(i,"status"),"done") || !SAME(str(i,"owner"),"agent"))
        BAD("Merge runs are for finished agent work.");
    if(*str(i,"member_touched")) return respond_error(403,"Approve this member's changes first.");
    if(!branch_ok(branch)) BAD("A valid branch is required to start a merge run.");
    g_autoptr(Json) facts=inspect(i);
    const char *base=str(facts,"base");
    Json *items=GET(facts,"items"),*f=length(items)==1?AT(items,0):NULL;
    if(!f || !json_object_get_boolean(GET(facts,"ok")) || !branch_ok(base) || !SAME(str(f,"branch"),branch))
        BAD("Could not verify this branch in the project folder.");
    if(GET(f,"landed") || SAME(base,branch)) BAD("This work has already landed.");
    if(*str(i,"merge_target") && !SAME(str(i,"merge_target"),base)) BAD("Verify the merge target first.");
    if(g_ascii_strcasecmp(str(i,"revision"),str(f,"verifiedRevision"))) BAD("Could not verify the finished revision on this branch.");
    if(SAME(str(f,"where"),"gone") || NUM(GET(f,"ahead"))<1)
        BAD("No unmerged branch was found on this computer.");
    g_autoptr(Json) state=one_sql("SELECT "
        "EXISTS(SELECT 1 FROM items WHERE id=?1 AND status='done' AND owner='agent' AND project=?2 AND branch=?3 AND member_touched='') valid,"
        "EXISTS(SELECT 1 FROM items x WHERE x.project=?2 AND x.branch=?3 AND x.owner='agent' AND "
        "(x.status IN('todo','doing','waiting') OR (x.status='done' AND x.member_touched<>'') OR "
        "EXISTS(SELECT 1 FROM runs r WHERE r.item_id=x.id AND r.ended_at IS NULL))) busy",field(i,"id"),slug,branch);
    if(!state || !NUM(GET(state,"valid"))) BAD("This item is no longer ready to merge.");
    if(NUM(GET(state,"busy"))) BAD("Finish or approve the other work on this branch before merging.");
    g_autoptr(Json) mates=rows_sql("SELECT ref FROM items WHERE project=? AND branch=? AND id<>? AND owner='agent' AND status='done' "
        "AND done_at>=datetime('now','-60 days') AND NOT EXISTS(SELECT 1 FROM notes WHERE item_id=items.id AND author='workbench' "
        "AND text LIKE 'Landed: found in %') ORDER BY done_at DESC,id DESC",slug,branch,field(i,"id"));
    if(!mates) BAD("Could not check the other items on this branch.");
    g_autofree char *message=merge_prompt(i,mates,base);
    activity_land(i,message);
}
