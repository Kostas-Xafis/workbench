// Repository reads run outside the listener thread. Only the main context
// owns the cache, SQLite handle and request envelopes.
#include "board.h"
#include "http.h"
#include "jobs.h"

#define SAME(a,b) (!g_strcmp0((a),(b)))
typedef struct {
    Json *project,*data;
    gint64 expires;
    int code,busy,idle;
    GSList *waiting;
} Snapshot;
typedef struct { Json *event; int remaining; } Pending;
static GHashTable *cache;
static GThreadPool *pool;
static int queued;
static Json *selected;
static void forget(gpointer value) {
    Snapshot *s=value;
    json_object_put(s->data);
    json_object_put(s->project);
    g_free(s);
}
static const char *status_of(Json *r) {
    const char *state=str(r,"status"),*end=str(r,"conclusion");
    if (!g_ascii_strcasecmp(state,"in_progress")) return "running";
    if (g_ascii_strcasecmp(state,"completed")) return "queued";
    if (!g_ascii_strcasecmp(end,"success")) return "done";
    if (!g_ascii_strcasecmp(end,"cancelled")) return "cancelled";
    const char *failure[]={"failure","timed_out","startup_failure","action_required",NULL};
    for (int i=0;failure[i];i++) if (!g_ascii_strcasecmp(end,failure[i])) return "failed";
    return "skipped";
}
static gboolean live(const char *state) { return SAME(state,"running") || SAME(state,"queued"); }
typedef struct { Snapshot *snapshot; Json *data; } Read;
static gboolean finish(gpointer arg) {
    Read *read=arg;
    Snapshot *s=read->snapshot;
    json_object_put(s->data);
    s->data=read->data;
    g_free(read);
    Json *runs=GET(s->data,"runs");
    int ttl=s->idle;
    EACH(runs,k) if (live(status_of(AT(runs,k)))) { ttl=s->busy; break; }
    s->expires=g_get_monotonic_time()+ttl*G_TIME_SPAN_SECOND;
    for (GSList *l=s->waiting;l;l=l->next) {
        Pending *p=l->data;
        if (--p->remaining) continue;
        // A slow group of repositories can take longer than the shortest
        // cache lifetime. Never suspend the same exchange a second time.
        SET(p->event,"repositoriesReady",BOOL(TRUE));
        http_send(p->event);
        json_object_put(p->event);
        g_free(p);
        queued--;
    }
    g_clear_pointer(&s->waiting,g_slist_free);
    return G_SOURCE_REMOVE;
}
static void load(gpointer arg,gpointer unused) {
    Snapshot *s=arg;
    g_autoptr(Json) payload=OBJ();
    Json *projects=ARR();
    SET(payload,"projects",projects);
    PUSH(projects,REF(s->project));
    g_autoptr(Json) result=repository_job(s->code?"code":"ghruns",payload,NULL);
    Read *read=g_new0(Read,1);
    read->snapshot=s;
    read->data=s->code?REF(result):(length(result)?REF(AT(result,0)):NULL);
    // Always post, even when the main context isn't currently running.
    g_idle_add(finish,read);
}
static gboolean expired(gpointer key,gpointer value,gpointer now) {
    Snapshot *s=value;
    return !s->waiting && s->expires<=*(gint64 *)now;
}
int external_prepare(int code,int busy,int idle) {
    g_clear_pointer(&selected,json_object_put);
    selected=OBJ();
#ifdef TEST_BOARD_EVENTS
    return 0;
#endif
    if (board.demo) return 0;
    gboolean resumed=GET(board.event,"repositoriesReady")!=NULL;
    if (!resumed && queued>=64) { respond_error(503,"Too many pending repository reads."); return 1; }
    if (!pool) pool=g_thread_pool_new(load,NULL,4,FALSE,NULL);
    if (!pool) return 0;
    if (!cache) cache=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,forget);
    gint64 now=g_get_monotonic_time();
    if (!resumed) g_hash_table_foreach_remove(cache,expired,&now);
    const char *scope=code && *param("project")?param("project"):"*";
    g_autoptr(Json) list=rows_sql("SELECT slug,coalesce((SELECT f.path FROM project_folders f WHERE f.device='' "
        "AND f.project=p.slug ORDER BY f.how='set' DESC LIMIT 1),p.path) path FROM projects p "
        "WHERE ((?1='*' AND archived_at IS NULL) OR slug=?1) AND (?2='kostas' OR p.org IN "
        "(SELECT org FROM people_orgs WHERE person=?2 AND org!='')) AND (?3='0' OR EXISTS "
        "(SELECT 1 FROM items WHERE project=p.slug AND owner='agent' AND status='done' AND branch!='' "
        "AND done_at>=datetime('now','-30 days'))) ORDER BY slug",scope,board.person,code?"1":"0");
    Pending *p=NULL;
    EACH(list,i) {
        Json *project=AT(list,i);
        if (!*str(project,"path")) continue;
        g_autofree char *key=g_strdup_printf("%d%s",code,json(project));
        Snapshot *s=g_hash_table_lookup(cache,key);
        if (resumed && (!s || s->waiting)) continue;
        if (!s) {
            s=g_new0(Snapshot,1);
            s->project=json_tokener_parse(json(project));
            s->code=code; s->busy=busy; s->idle=idle;
            g_hash_table_insert(cache,g_steal_pointer(&key),s);
            if (!g_thread_pool_push(pool,s,NULL)) continue;
        } else if (!s->waiting) {
            if (s->data) SET(selected,str(project,"slug"),REF(s->data));
            continue;
        }
        if (!p) {
            p=g_new0(Pending,1);
            p->event=REF(board.event);
            queued++;
        }
        p->remaining++;
        s->waiting=g_slist_prepend(s->waiting,p);
    }
    return p!=NULL;
}
void external_close(void) {
    g_clear_pointer(&selected,json_object_put);
    if (pool) g_thread_pool_free(pool,TRUE,FALSE);
    // In-flight reads belong to this process until the last worker exits.
    if (!queued) g_clear_pointer(&cache,g_hash_table_unref);
}
static Json *pull(Json *item) {
    Json *code=GET(selected,str(item,"project"));
    Json *prs=GET(GET(code,str(item,"ref")),"prs");
    EACH(prs,k) if (SAME(str(AT(prs,k),"state"),"OPEN")) return AT(prs,k);
    return length(prs)?AT(prs,0):NULL;
}
void external_pulls(Json *out) {
    const char *lists[]={"ready","lost",NULL};
    for (int k=0;lists[k];k++) {
        Json *entries=GET(out,lists[k]);
        EACH(entries,j) {
            Json *e=AT(entries,j),*also=GET(e,"also"),*pr=pull(GET(e,"item"));
            EACH(also,i) {
                Json *other=pull(AT(also,i));
                if (!pr || (!SAME(str(pr,"state"),"OPEN") && SAME(str(other,"state"),"OPEN"))) pr=other;
            }
            if (pr) SET(e,"pr",json_tokener_parse(json(pr)));
        }
    }
    SET(out,"limits",ARR());
}

static gint64 stamp(const char *iso) {
    g_autoptr(GDateTime) time=g_date_time_new_from_iso8601(iso,NULL);
    return time?MAX(0,g_date_time_to_unix(time)):0;
}
static gint64 started(Json *run) {
    gint64 t=stamp(str(run,"startedAt"));
    return t?t:stamp(str(run,"createdAt"));
}
static Json *utc(gint64 n) {
    g_autoptr(GDateTime) t=n>0?g_date_time_new_from_unix_utc(n):NULL;
    if (!t) return NULL;
    g_autofree char *s=g_date_time_format(t,"%F %T");
    return STR(s);
}
static gint64 duration(Json *runs,const char *name) {
    // Median of the five most recent successful builds of this workflow.
    gint64 end[5]={0},seconds[5]={0};
    int count=0;
    EACH(runs,k) {
        Json *run=AT(runs,k);
        if (!SAME(str(run,"workflowName"),name) || !SAME(status_of(run),"done")) continue;
        gint64 start=started(run),stop=stamp(str(run,"updatedAt"));
        if (!start || stop<start) continue;
        int idx=count;
        while (idx>0 && end[idx-1]<stop) {
            if (idx<5) { end[idx]=end[idx-1]; seconds[idx]=seconds[idx-1]; }
            idx--;
        }
        if (idx<5) { end[idx]=stop; seconds[idx]=stop-start; if (count<5) count++; }
    }
    if (!count) return -1;
    for (int i=1;i<count;i++) for (int j=i;j>0 && seconds[j]<seconds[j-1];j--) {
        gint64 tmp=seconds[j]; seconds[j]=seconds[j-1]; seconds[j-1]=tmp;
    }
    return (seconds[(count-1)/2]+seconds[count/2])/2;
}
static Json *linked(const char *slug,Json *run) {
    g_autofree char *message=g_strconcat(str(run,"displayTitle"),"\n",str(run,"headBranch"),NULL);
    g_autoptr(GRegex) pattern=g_regex_new("\\bwb-([2-9a-hjkmnp-z]{4})\\b",G_REGEX_CASELESS,0,NULL);
    g_autoptr(GMatchInfo) hits=NULL;
    g_regex_match(pattern,message,0,&hits);
    while (g_match_info_matches(hits)) {
        g_autofree char *ref=g_match_info_fetch(hits,1);
        Json *item=one_sql("SELECT id,ref,title FROM items WHERE project=? AND ref=lower(?)",slug,ref);
        if (item) return item;
        g_match_info_next(hits,NULL);
    }
    return NULL;
}
static Json *describe(Json *read,Json *run) {
    Json *r=OBJ();
    const char *state=status_of(run),*slug=str(read,"project"),*name=str(run,"workflowName");
    gint64 now=NUM(GET(read,"at"))/1000,start=started(run),end=stamp(str(run,"updatedAt")),eta=0;
    if (!start) start=now;
    const char *from="";
    Json *steps=NULL;
    if (SAME(state,"running")) {
        steps=GET(GET(read,"steps"),field(run,"databaseId"));
        double p=json_object_get_double(GET(steps,"progress"));
        gint64 past=duration(GET(read,"runs"),name);
        if (past>=0) { eta=start+past; from="history"; }
        else if (p>=0.05 && now>start) { eta=start+(now-start)/p; from="progress"; }
    }
    g_autofree char *sha=g_strndup(str(run,"headSha"),7);
    SET(r,"id",INT(NUM(GET(run,"databaseId")))); SET(r,"project",STR(slug));
    SET(r,"title",STR(str(run,"displayTitle"))); SET(r,"workflow",STR(name));
    SET(r,"branch",STR(str(run,"headBranch"))); SET(r,"sha",STR(sha)); SET(r,"event",STR(str(run,"event")));
    SET(r,"number",INT(NUM(GET(run,"number")))); SET(r,"status",STR(state));
    SET(r,"started_at",utc(start)); SET(r,"ended_at",live(state)?NULL:utc(end?end:start));
    SET(r,"progress",REF(GET(steps,"progress"))); SET(r,"step",STR(str(steps,"step")));
    SET(r,"eta_at",utc(eta)); SET(r,"eta_from",STR(from));
    SET(r,"url",STR(str(run,"url"))); SET(r,"item",linked(slug,run));
    return r;
}
static int order(const void *p,const void *q) {
    Json *a=*(Json * const *)p,*b=*(Json * const *)q;
    gboolean ended=GET(a,"ended_at")!=NULL;
    const char *key=ended?"ended_at":"started_at";
    int cmp=strcmp(str(a,key),str(b,key));
    gint64 x=NUM(GET(a,"id")),y=NUM(GET(b,"id"));
    if (!cmp) cmp=(x>y)-(x<y);
    return ended?-cmp:cmp;
}
static int project_order(const void *p,const void *q) {
    Json *a=*(Json * const *)p,*b=*(Json * const *)q;
    int cmp=!!length(GET(b,"running"))-!!length(GET(a,"running"));
    return cmp?cmp:g_utf8_collate(str(a,"project"),str(b,"project"));
}
Json *external_workflows(const char *since) {
    Json *out=OBJ(),*projects=ARR(),*limits=ARR(),*counts=OBJ();
    int total=0;
    gboolean absent=FALSE,auth=FALSE;
    if (selected) {
        json_object_object_foreach(selected,slug,read) {
            const char *error=str(read,"error"),*repo=str(read,"repo");
            if (SAME(error,"no-gh")) absent=TRUE;
            else if (SAME(error,"signed-out")) auth=TRUE;
            else if (*error) {
                g_autofree char *why=g_strdup_printf("%s: %s",slug,error);
                PUSH(limits,STR(why));
            }
            Json *runs=GET(read,"runs");
            if (!*repo || !length(runs)) continue;
            Json *project=OBJ(),*running=ARR(),*recent=ARR();
            SET(project,"running",running); SET(project,"recent",recent);
            EACH(runs,k) {
                Json *r=describe(read,AT(runs,k));
                const char *state=str(r,"status");
                if (live(state)) PUSH(running,r);
                else if (!SAME(state,"skipped") && strcmp(str(r,"ended_at"),since)>=0) PUSH(recent,r);
                else json_object_put(r);
            }
            if (!length(running) && !length(recent)) { json_object_put(project); continue; }
            json_object_array_sort(running,order);
            json_object_array_sort(recent,order);
            if (length(recent)>10) json_object_array_del_idx(recent,10,length(recent)-10);
            total+=length(running);
            g_autofree char *url=g_strdup_printf("https://github.com/%s/actions",repo);
            SET(project,"project",STR(slug)); SET(project,"repo",STR(repo)); SET(project,"url",STR(url));
            PUSH(projects,project);
        }
    }
    if (absent) PUSH(limits,STR("gh isn't installed on this computer, so GitHub runs aren't read"));
    if (auth) PUSH(limits,STR("gh isn't signed in on this computer (gh auth login), so GitHub runs aren't read"));
    json_object_array_sort(projects,project_order);
    SET(counts,"running",INT(total));
    SET(out,"counts",counts); SET(out,"projects",projects); SET(out,"limits",limits);
    return out;
}
