// Read git off the main loop, one project at a time. Landing
// notes are committed on the same thread as the rest of the board.
#include "board.h"
#include "jobs.h"

extern int local_current(void);
extern void access_notify(void);

#define SAME(a,b) (!g_strcmp0((a),(b)))
#define PATH_SELECT "coalesce((SELECT f.path FROM project_folders f WHERE f.device='' AND f.project=p.slug ORDER BY f.how='set' DESC LIMIT 1),p.path) path"
#define RECENT_DONE "owner='agent' AND branch<>'' AND status='done' AND done_at>=datetime('now','-60 days') " \
    "AND NOT (kind='decision' AND answer<>'' AND EXISTS(SELECT 1 FROM item_resolutions WHERE blocker_id=items.id AND revoked_at IS NULL))"
#define NOT_LANDED "NOT EXISTS(SELECT 1 FROM notes WHERE item_id=items.id AND author='workbench' AND text LIKE 'Landed: found in %')"

static gint64 last_landing;
static gboolean landing_busy;
int64_t daily_now(void) { return g_get_monotonic_time()/G_TIME_SPAN_SECOND; }
int64_t daily_last(void) { return last_landing; }
static void release(gpointer arg) { json_object_put(arg); }

static void landing_facts(GTask *task,gpointer source,gpointer data,GCancellable *cancel) {
    Json *facts=repository_job("landing",data,NULL);
    g_task_return_pointer(task,facts,release);
}
// Keep evidence only while the project, assignment and both Git tips
// still match. A previous note is history, never a delivery certificate.
static Json *confirmed;
gboolean daily_confirmed(Json *item,Json *repo) {
    if(!confirmed) return FALSE;
    Json *project=GET(confirmed,field(item,"project"));
    const char *base=str(repo,"base"),*branch=field(item,"branch");
    Json *tips=GET(repo,"tips"),*proof=GET(GET(project,"proofs"),field(item,"ref"));
    return proof && *str(tips,base) && SAME(str(project,"base"),base)
        && SAME(str(project,"baseTip"),str(tips,base)) && SAME(str(proof,"branch"),branch)
        && SAME(str(proof,"tip"),str(tips,branch))
        && !g_ascii_strcasecmp(str(proof,"verifiedRevision"),field(item,"revision"));
}
static void landings_ready(GObject *source,GAsyncResult *result,gpointer data) {
    landing_busy=FALSE;
    g_autoptr(Json) facts=g_task_propagate_pointer(G_TASK(result),NULL);
    if(!board.db || !local_current() || !length(facts)) return;
    if(run_sql("BEGIN IMMEDIATE")<0) return;
    int changed=0;
    if(confirmed) json_object_put(confirmed);
    confirmed=OBJ();
    EACH(facts,j) {
        Json *project=AT(facts,j),*items=GET(project,"items");
        if(!json_object_get_boolean(GET(project,"ok"))) continue;
        Json *proofs=OBJ();
        SET(project,"proofs",proofs);
        SET(confirmed,str(project,"project"),REF(project));
        EACH(items,k) {
            Json *i=AT(items,k),*landed=GET(i,"landed");
            if(landed && SAME(str(landed,"into"),str(project,"base"))) SET(proofs,str(i,"ref"),REF(i));
            // Match the board's automatic confirmation rule. An existing
            // branch alone is insufficient proof of a merged change.
            if(!SAME(str(landed,"by"),"ref") || !*str(landed,"short") || !*str(landed,"into")) continue;
            g_autoptr(Json) current=one_sql("SELECT id FROM items WHERE " RECENT_DONE " AND " NOT_LANDED
                " AND project=? AND ref=? AND branch=? AND project IN(SELECT slug FROM projects WHERE archived_at IS NULL)"
                " AND lower(revision)=? AND (merge_target='' OR merge_target=?)",
                str(project,"project"),str(i,"ref"),str(i,"branch"),str(i,"verifiedRevision"),str(project,"base"));
            if(!current) continue;
            const char *id=field(current,"id");
            g_autofree char *msg=g_strdup_printf("Landed: found in %s as %s %s",str(landed,"into"),str(landed,"short"),str(landed,"subject"));
            if(run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench',?)",id,g_strchomp(msg))!=1 ||
                run_sql("UPDATE items SET updated_at=datetime('now') WHERE id=?",id)!=1) {
                run_sql("ROLLBACK"); return;
            }
            changed++;
        }
    }
    if(!local_current() || run_sql("COMMIT")<0) { run_sql("ROLLBACK"); return; }
    if(changed) access_notify();
}
void daily_landed(int64_t at) {
    if(board.demo || landing_busy || !local_current()) return;
    last_landing=at;
    g_autoptr(Json) all=rows_sql("SELECT slug," PATH_SELECT " FROM projects p WHERE archived_at IS NULL AND slug IN(SELECT project FROM items WHERE "
                                 RECENT_DONE ")");
    g_autoptr(Json) payload=OBJ();
    Json *projects=ARR();
    SET(payload,"projects",projects);
    EACH(all,n) {
        Json *p=AT(all,n);
        if(!*str(p,"path")) continue;
        Json *want=rows_sql("SELECT ref,branch,revision FROM items WHERE project=? AND " RECENT_DONE,str(p,"slug"));
        SET(p,"want",want);
        PUSH(projects,REF(p));
    }
    if(!length(projects)) return;
    landing_busy=TRUE;
    g_autoptr(GTask) task=g_task_new(NULL,NULL,landings_ready,NULL);
    g_task_set_task_data(task,g_steal_pointer(&payload),release);
    g_task_run_in_thread(task,landing_facts);
}

// The Agents view polls. Keep its repository checks off the request path
// and reuse evidence for two minutes even if several clients ask at once.
void daily_refresh_landing(void) {
    gint64 now=daily_now();
    if(!last_landing || now-last_landing>=120) daily_landed(now);
}
