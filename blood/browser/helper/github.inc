// Included by repository.c. The board receives links and status, never git or
// gh credentials, pull request bodies or raw command diagnostics.
#include <stdarg.h>

static char *github_repo(const char *dir) {
    if (!dir || !*dir) return NULL;
    g_autofree char *remote = remote_of(dir);
    if (!remote || !g_str_has_prefix(remote, "github.com/")) return NULL;
    const char *repo = remote + strlen("github.com/");
    // Only use normalized owner/repo names. Never pass an arbitrary URL or flag.
    if (!g_regex_match_simple("^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+\\z", repo, 0, 0))
        return NULL;
    return g_strdup(repo);
}

static const char *check_state(Json *checks) {
    if (!length(checks)) return "";
    gboolean pending = FALSE;
    EACH(checks,i) {
        Json *c = AT(checks,i);
        const char *status = str(c,"conclusion");
        if (!*status) status = str(c,"state");
        if (!*status) status = str(c,"status");
        g_autofree char *s = g_ascii_strup(status,-1);
        const char *bad[] = {"FAILURE","ERROR","TIMED_OUT","CANCELLED","ACTION_REQUIRED",NULL};
        const char *waiting[] = {"","PENDING","QUEUED","IN_PROGRESS","EXPECTED","WAITING",NULL};
        if (g_strv_contains(bad,s)) return "failing";
        if (g_strv_contains(waiting,s)) pending = TRUE;
    }
    return pending ? "pending" : "passing";
}

// One link per distinct item mentioned anywhere in a commit or pull request.
static void mention(Json *links, GRegex *refs, const char *content, const char *list, Json *value) {
    g_autoptr(GHashTable) seen = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    g_autoptr(GMatchInfo) hits = NULL;
    g_regex_match(refs,content,0,&hits);
    while (g_match_info_matches(hits)) {
        g_autofree char *match = g_match_info_fetch(hits,1);
        char *key = g_ascii_strdown(match,-1);
        if (g_hash_table_add(seen,key)) {
            Json *entry = GET(links,key);
            if (!entry) {
                entry = OBJ();
                SET(entry,"commits",ARR());
                SET(entry,"prs",ARR());
                SET(links,key,entry);
            }
            PUSH(GET(entry,list),REF(value));
        }
        g_match_info_next(hits,NULL);
    }
}

static Json *code_links(const char *dir) {
    Json *out = OBJ();
    if (!dir || !*dir) return out;
    g_autofree char *repo = github_repo(dir);
    g_autoptr(GRegex) refs = g_regex_new("\\bwb-([2-9a-hjkmnp-z]{4})\\b",G_REGEX_CASELESS|G_REGEX_RAW,0,NULL);
    g_autofree char *log = command(dir,"git","log","--all","-i","--grep=wb-","-n","2000",
        "--format=%H%x1f%h%x1f%cs%x1f%s%x1f%b%x1e",NULL);
    g_auto(GStrv) records = g_strsplit(log ? log : "", "\036", -1);
    for (char **line = records; *line; line++) {
        g_auto(GStrv) parts = g_strsplit(g_strstrip(*line),"\037",5);
        if (g_strv_length(parts) < 4 || !*parts[0]) continue;
        g_autofree char *content = g_strconcat(parts[3],"\n",parts[4] ? parts[4] : "",NULL);
        g_autofree char *url = repo ? g_strconcat("https://github.com/",repo,"/commit/",parts[0],NULL) : NULL;
        g_autoptr(Json) commit = OBJ();
        SET(commit,"hash",STR(parts[0]));
        SET(commit,"short",STR(parts[1]));
        SET(commit,"date",STR(parts[2]));
        SET(commit,"subject",STR(parts[3]));
        SET(commit,"url",STR(url ? url : ""));
        mention(out,refs,content,"commits",commit);
    }
    if (!repo) return out;
    g_autofree char *raw = command(dir,"gh","pr","list","--state","all","--limit","200","--json",
        "number,title,body,headRefName,headRefOid,baseRefName,state,isDraft,reviewDecision,statusCheckRollup,url,mergedAt",NULL);
    g_autoptr(Json) pulls = raw ? json_tokener_parse(raw) : NULL;
    EACH(pulls,i) {
        Json *p = AT(pulls,i);
        if (!json_object_is_type(GET(p,"number"),json_type_int)) continue;
        g_autofree char *content = g_strconcat(str(p,"title"),"\n",str(p,"body"),"\n",str(p,"headRefName"),NULL);
        g_autoptr(Json) pr = OBJ();
        SET(pr,"number",REF(GET(p,"number")));
        SET(pr,"title",STR(str(p,"title")));
        SET(pr,"state",STR(str(p,"state")));
        SET(pr,"draft",BOOL(json_object_get_boolean(GET(p,"isDraft"))));
        SET(pr,"review",STR(str(p,"reviewDecision")));
        SET(pr,"checks",STR(check_state(GET(p,"statusCheckRollup"))));
        SET(pr,"url",STR(str(p,"url")));
        SET(pr,"branch",STR(str(p,"headRefName")));
        SET(pr,"head",STR(str(p,"headRefOid")));
        SET(pr,"base",STR(str(p,"baseRefName")));
        SET(pr,"merged_at",STR(str(p,"mergedAt")));
        mention(out,refs,content,"prs",pr);
    }
    return out;
}

static char *gh_read(const char *dir, int *status, ...) {
    const char *gh = g_getenv("WB_GH");
    va_list args;
    va_start(args,status);
    char *result = execute(dir,gh && *gh ? gh : "gh",NULL,NULL,status,args);
    va_end(args);
    return result;
}

static Json *job_steps(Json *jobs) {
    guint all = 0, done = 0;
    g_autofree char *step = NULL;
    EACH(jobs,i) {
        Json *job = AT(jobs,i), *steps = GET(job,"steps");
        EACH(steps,j) {
            Json *s = AT(steps,j);
            all++;
            if (!strcmp(str(s,"status"),"completed")) done++;
            else if (!step && !strcmp(str(s,"status"),"in_progress")) {
                g_autofree char *label = g_strconcat(str(job,"name")," · ",str(s,"name"),NULL);
                step = g_utf8_substring(label,0,MIN(120,g_utf8_strlen(label,-1)));
            }
        }
    }
    Json *out = OBJ();
    SET(out,"progress",all ? DBL((double)done/all) : NULL);
    SET(out,"step",STR(step ? step : ""));
    return out;
}

typedef struct {
    const char *dir, *repo;
    gint64 time, id;
    Json *result;
} RunDetail;

static gpointer read_steps(gpointer data) {
    RunDetail *r = data;
    g_autofree char *id = g_strdup_printf("%" G_GINT64_FORMAT,r->id);
    g_autofree char *raw = gh_read(r->dir,NULL,"run","view",id,"-R",r->repo,"--json","jobs",NULL);
    g_autoptr(Json) detail = raw ? json_tokener_parse(raw) : NULL;
    if (json_object_is_type(detail,json_type_object)) r->result = job_steps(GET(detail,"jobs"));
    return NULL;
}

// Match the helper's wire contract. The board computes display states and ETAs.
static Json *gh_runs(const char *dir, const char *slug) {
    Json *out = OBJ(), *steps = OBJ();
    SET(out,"project",STR(slug));
    SET(out,"at",INT(g_get_real_time()/1000));
    SET(out,"runs",ARR());
    SET(out,"steps",steps);
    g_autofree char *repo = github_repo(dir);
    SET(out,"repo",STR(repo ? repo : ""));
    if (!repo) return out;
    int status = -1;
    g_autofree char *raw = gh_read(dir,&status,"run","list","-R",repo,"--limit","30","--json",
        "databaseId,workflowName,displayTitle,headBranch,headSha,event,status,conclusion,"
        "createdAt,startedAt,updatedAt,url,number",NULL);
    if (!raw) {
        g_autofree char *message = g_strdup_printf("gh exited with %d",status);
        SET(out,"error",STR(status < 0 || status == 127 ? "no-gh" : status == 4 ? "signed-out" :
            status == 124 ? "gh took too long to answer" : message));
        return out;
    }
    g_autoptr(Json) runs = json_tokener_parse(raw);
    if (!json_object_is_type(runs,json_type_array)) {
        SET(out,"error",STR("gh's answer wasn't a list of runs"));
        return out;
    }
    SET(out,"runs",REF(runs));

    // Keep at most the six most recently started active runs, preserving
    // GitHub's original order in the returned list. Query three at a time.
    RunDetail live[6] = {0};
    guint count = 0;
    EACH(runs,i) {
        Json *r = AT(runs,i);
        if (g_ascii_strcasecmp(str(r,"status"),"in_progress")) continue;
        if (!json_object_is_type(GET(r,"databaseId"),json_type_int) || NUM(GET(r,"databaseId")) <= 0) continue;
        const char *start = str(r,"startedAt");
        if (!*start) start = str(r,"createdAt");
        g_autoptr(GDateTime) date = g_date_time_new_from_iso8601(start,NULL);
        gint64 t = date ? g_date_time_to_unix(date)*1000 + g_date_time_get_microsecond(date)/1000 : 0;
        guint pos = 0;
        while (pos < count && live[pos].time >= t) pos++;
        if (pos == G_N_ELEMENTS(live)) continue;
        if (count < G_N_ELEMENTS(live)) count++;
        memmove(&live[pos+1],&live[pos],(count-pos-1)*sizeof(*live));
        live[pos] = (RunDetail){dir,repo,t,NUM(GET(r,"databaseId")),NULL};
    }
    for (guint start = 0; start < count; start += 3) {
        GThread *workers[3] = {0};
        guint end = MIN(start+3,count);
        for (guint i = start; i < end; i++) {
            workers[i-start] = g_thread_try_new("gh-view",read_steps,&live[i],NULL);
            if (!workers[i-start]) read_steps(&live[i]);
        }
        for (guint i = start; i < end; i++) {
            if (workers[i-start]) g_thread_join(workers[i-start]);
            if (!live[i].result) continue;
            g_autofree char *id = g_strdup_printf("%" G_GINT64_FORMAT,live[i].id);
            SET(steps,id,live[i].result);
        }
    }
    return out;
}
