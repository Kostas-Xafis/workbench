// Read git off the main loop, one project at a time. Day pages and landing
// notes are committed on the same thread as the rest of the board.
#include "board.h"
#include "jobs.h"
#include "daily.inc"
#include <stdio.h>

extern int local_current(void);
extern void access_notify(void);

#define SAME(a,b) (!g_strcmp0((a),(b)))
#define PATH_SELECT "coalesce((SELECT f.path FROM project_folders f WHERE f.device='' AND f.project=p.slug ORDER BY f.how='set' DESC LIMIT 1),p.path) path"
#define RECENT_DONE "owner='agent' AND branch<>'' AND status='done' AND done_at>=datetime('now','-60 days')"
#define NOT_LANDED "NOT EXISTS(SELECT 1 FROM notes WHERE item_id=items.id AND author='workbench' AND text LIKE 'Landed: found in %')"
#define MARK "<meta name=\"wb-day\" content=\""
#define TIME "%Y-%m-%d %H:%M:%S"
#define ISO "%Y-%m-%dT%H:%M:%S.000Z"
#define KEEP_THREE "SELECT id FROM report_versions WHERE report_id=?1 AND instr(html,'" MARK "')>0 ORDER BY n DESC LIMIT -1 OFFSET 3"

static gint64 last_landing;
static gboolean landing_busy,publishing;
int64_t daily_now(void) { return g_get_monotonic_time()/G_TIME_SPAN_SECOND; }
int64_t daily_last(void) { return last_landing; }
static void release(gpointer arg) { json_object_put(arg); }

static void landing_facts(GTask *task,gpointer source,gpointer data,GCancellable *cancel) {
    Json *facts=repository_job("landing",data,NULL);
    g_task_return_pointer(task,facts,release);
}
// A squash commit may mention only one of several completed items. For
// a deleted branch, retain the newest reference or historical landing note
// as evidence, and never transfer it to a different project or later work.
static void remember_landing(Json *known,const char *branch,Json *l) {
    if(!*branch || !*str(l,"short") || !*str(l,"into") || !*str(l,"at")) return;
    if(strcmp(str(l,"at"),str(GET(known,branch),"at"))>0) SET(known,branch,REF(l));
}
static Json *branch_evidence(const char *project,Json *items) {
    Json *known=OBJ();
    g_autoptr(Json) prior=rows_sql("SELECT i.branch,n.at,n.text FROM items i JOIN notes n ON n.item_id=i.id "
        "WHERE i.project=? AND i.owner='agent' AND i.branch<>'' AND i.status='done' AND i.done_at>=datetime('now','-60 days') "
        "AND n.author='workbench' AND n.text LIKE 'Landed: found in %' ORDER BY n.id",project);
    g_autoptr(GRegex) pattern=g_regex_new("^Landed: found in (.+?) as ([0-9a-f]+) ?(.*)",0,0,NULL);
    EACH(prior,n) {
        Json *row=AT(prior,n);
        g_autoptr(GMatchInfo) m=NULL;
        if(!g_regex_match(pattern,str(row,"text"),0,&m)) continue;
        g_autofree char *into=g_match_info_fetch(m,1),*hash=g_match_info_fetch(m,2),*subject=g_match_info_fetch(m,3);
        g_autoptr(Json) fact=OBJ();
        SET(fact,"into",STR(into)); SET(fact,"short",STR(hash)); SET(fact,"subject",STR(subject));
        SET(fact,"by",STR("ref")); SET(fact,"at",REF(GET(row,"at")));
        remember_landing(known,str(row,"branch"),fact);
    }
    EACH(items,n) {
        Json *i=AT(items,n),*landed=GET(i,"landed");
        if(SAME(str(i,"where"),"gone") && SAME(str(landed,"by"),"ref"))
            remember_landing(known,str(i,"branch"),landed);
    }
    return known;
}
static void landings_ready(GObject *source,GAsyncResult *result,gpointer data) {
    landing_busy=FALSE;
    g_autoptr(Json) facts=g_task_propagate_pointer(G_TASK(result),NULL);
    if(!board.db || !local_current() || !length(facts)) return;
    if(run_sql("BEGIN IMMEDIATE")<0) return;
    int changed=0;
    EACH(facts,j) {
        Json *project=AT(facts,j),*items=GET(project,"items");
        if(!json_object_get_boolean(GET(project,"ok"))) continue;
        g_autoptr(Json) known=branch_evidence(str(project,"project"),items);
        EACH(items,k) {
            Json *i=AT(items,k),*landed=GET(i,"landed");
            gboolean inherited=!landed && SAME(str(i,"where"),"gone");
            if(inherited) landed=GET(known,str(i,"branch"));
            // Match the board's automatic confirmation rule. An existing
            // branch alone is insufficient proof of a merged change.
            if(!SAME(str(landed,"by"),"ref") || !*str(landed,"short") || !*str(landed,"into")) continue;
            g_autoptr(Json) current=one_sql("SELECT id FROM items WHERE " RECENT_DONE " AND " NOT_LANDED
                " AND project=? AND ref=? AND branch=? AND project IN(SELECT slug FROM projects WHERE archived_at IS NULL)"
                " AND (?4 IS NULL OR done_at<=datetime(?4,'+1 hour'))",
                str(project,"project"),str(i,"ref"),str(i,"branch"),inherited?str(landed,"at"):NULL);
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
                                 RECENT_DONE " AND " NOT_LANDED ")");
    g_autoptr(Json) payload=OBJ();
    Json *projects=ARR();
    SET(payload,"projects",projects);
    EACH(all,n) {
        Json *p=AT(all,n);
        if(!*str(p,"path")) continue;
        Json *want=rows_sql("SELECT ref,branch FROM items WHERE project=? AND " RECENT_DONE " AND " NOT_LANDED,str(p,"slug"));
        g_autoptr(Json) branches=rows_sql("SELECT DISTINCT branch FROM items WHERE project=? AND owner='agent' AND branch<>'' AND "
            "(status IN('todo','doing','waiting') OR (status='done' AND done_at>=datetime('now','-60 days')))",str(p,"slug"));
        Json *own=ARR();
        EACH(branches,i) PUSH(own,REF(GET(AT(branches,i),"branch")));
        SET(p,"own",own); SET(p,"want",want);
        PUSH(projects,REF(p));
    }
    if(!length(projects)) return;
    landing_busy=TRUE;
    g_autoptr(GTask) task=g_task_new(NULL,NULL,landings_ready,NULL);
    g_task_set_task_data(task,g_steal_pointer(&payload),release);
    g_task_run_in_thread(task,landing_facts);
}

typedef struct {
    Json *projects,*commits;
    size_t index;
    int day,back,start;
    GDateTime *date;
    char *owner;
} Pass;

static void stop_pass(Pass *pass) {
    publishing=FALSE;
    json_object_put(pass->projects); json_object_put(pass->commits);
    g_date_time_unref(pass->date);
    g_free(pass->owner); g_free(pass);
}
static void history(GTask *task,gpointer source,gpointer data,GCancellable *cancel) {
    const char *path=data;
    Json *out=ARR();
    g_autofree char *dir=local_path(path);
    g_autofree char *dot=g_build_filename(dir,".git",NULL);
    if(!*dir || !g_path_is_absolute(dir) || !g_file_test(dot,G_FILE_TEST_EXISTS)) {
        g_task_return_pointer(task,out,release); return;
    }
    g_autofree char *log=command(dir,"git","log","--all","--source","--reverse","--since=10 days ago",
        "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%S%x1f%s%x1e",NULL);
    if(!log) { json_object_put(out); g_task_return_pointer(task,NULL,NULL); return; }
    g_autofree char *web=remote_of(dir);
    g_auto(GStrv) lines=g_strsplit(log,"\x1e",-1);
    for(char **line=lines;*line;line++) {
        g_auto(GStrv) parts=g_strsplit(g_strstrip(*line),"\x1f",6);
        if(g_strv_length(parts)!=6 || !*parts[0]) continue;
        g_autoptr(GDateTime) stamp=g_date_time_new_from_iso8601(parts[2],NULL);
        if(!stamp) continue;
        g_autoptr(GDateTime) utc=g_date_time_to_utc(stamp);
        g_autofree char *at=g_date_time_format(utc,ISO);
        const char *branch=parts[4];
        if(g_str_has_prefix(branch,"refs/heads/")) branch+=11;
        else if(g_str_has_prefix(branch,"refs/remotes/")) branch+=13;
        g_autofree char *url=g_str_has_prefix(web,"github.com/")?g_strconcat("https://",web,"/commit/",parts[0],NULL):g_strdup("");
        Json *row=OBJ();
        SET(row,"hash",STR(parts[0])); SET(row,"short",STR(parts[1])); SET(row,"at",STR(at));
        SET(row,"author",STR(parts[3])); SET(row,"branch",STR(branch)); SET(row,"subject",STR(parts[5])); SET(row,"url",STR(url));
        PUSH(out,row);
    }
    g_task_return_pointer(task,out,release);
}
static Json *day_items(const char *slug,const char *from,const char *to) {
    Json *items=rows_sql("SELECT i.id,i.ref,i.title,i.kind,i.owner,i.priority,i.branch,i.status,i.status AS statusNow,coalesce(g.title,'') goal "
       "FROM items i JOIN notes n ON n.item_id=i.id LEFT JOIN goals g ON g.id=i.goal_id WHERE i.project=? AND n.at>=? AND n.at<? "
       "GROUP BY i.id ORDER BY min(n.at),i.id",slug,from,to);
    if(!length(items)) return items;
    g_autoptr(GRegex) pattern=g_regex_new("(?:^| · )status: (\\w+) → (\\w+)",0,0,NULL);
    EACH(items,j) {
        Json *i=AT(items,j);
        const char *id=field(i,"id");
        g_autoptr(Json) changes=rows_sql("SELECT at,text FROM notes WHERE item_id=? AND text LIKE '%status: %' ORDER BY at,id",id);
        Json *notes=rows_sql("SELECT strftime('%Y-%m-%dT%H:%M:%SZ',at) AS at,author,text FROM notes "
                            "WHERE item_id=? AND at>=? AND at<? ORDER BY at,id",id,from,to);
        if(!notes || !changes) { json_object_put(notes); json_object_put(items); return NULL; }
        gboolean created=FALSE,found=FALSE;
        EACH(notes,k) if(SAME(str(AT(notes,k),"text"),"created")) created=TRUE;
        EACH(changes,k) {
            Json *entry=AT(changes,k);
            g_autoptr(GMatchInfo) m=NULL;
            if(!g_regex_match(pattern,str(entry,"text"),0,&m)) continue;
            gboolean later=strcmp(str(entry,"at"),to)>=0;
            if(later && found) break;
            g_autofree char *state=g_match_info_fetch(m,later?1:2);
            SET(i,"status",STR(state));
            if(later) break;
            found=TRUE;
        }
        json_object_object_del(i,"id");
        SET(i,"notes",notes); SET(i,"created",BOOL(created));
    }
    return items;
}
// Publish in the same 1M character units the shared reader expects.
static gboolean save_page(const char *slug,const char *day,const char *title,const char *html) {
    g_autoptr(Json) report=one_sql("INSERT INTO reports(project,name,title,grp,icon) VALUES(?,'day-'||?,?,'Days','') "
        "ON CONFLICT(project,name) DO UPDATE SET title=excluded.title,updated_at=datetime('now') RETURNING id",slug,day,title);
    if(!report) return FALSE;
    const char *id=field(report,"id");
    const char *p=html;
    g_autoptr(Json) version=NULL;
    for(int k=0;*p;k++) {
        const char *start=p;
        for(int n=0;*p && n<1000000;n++) p=g_utf8_next_char(p);
        g_autofree char *chunk=g_strndup(start,p-start);
        if(!k) {
            g_auto(GStrv) fields=g_strsplit(day_part_4,"@day-title@",-1);
            g_autofree char *contents=g_strjoinv(title,fields);
            version=one_sql("INSERT INTO report_versions(report_id,n,html,text,author) "
                "VALUES(?1,(SELECT coalesce(max(n),0)+1 FROM report_versions WHERE report_id=?1),?2,?3,'workbench') RETURNING id",id,chunk,contents);
            if(!version) return FALSE;
        } else {
            g_autofree char *index=g_strdup_printf("%d",k);
            if(run_sql("INSERT INTO report_parts(version_id,i,html) VALUES(?,?,?)",field(version,"id"),index,chunk)!=1) return FALSE;
        }
    }
    return run_sql("DELETE FROM report_parts WHERE version_id IN (" KEEP_THREE ")",id)>=0 &&
        run_sql("DELETE FROM report_versions WHERE id IN (" KEEP_THREE ")",id)>=0;
}

static gboolean publish(Pass *pass) {
    Json *project=AT(pass->projects,pass->index);
    const char *slug=str(project,"slug");
    g_autoptr(GDateTime) date=g_date_time_add_days(pass->date,-pass->day);
    g_autofree char *day=g_date_time_format(date,"%Y-%m-%d");
    g_autoptr(Json) previous=one_sql("SELECT r.grp,substr(v.html,1,64000) html FROM reports r JOIN report_versions v ON v.report_id=r.id "
        "WHERE project=? AND name='day-'||? ORDER BY n DESC LIMIT 1",slug,day);
    const char *html=str(previous,"html");
    const char *marker=strstr(html,MARK);
    // Never update a manually published page simply because its name matches.
    if(previous && (!marker || !SAME(str(previous,"grp"),"Days"))) return FALSE;
    if(marker && g_str_has_prefix(marker+strlen(MARK),"final:")) return FALSE;
    int start=pass->start;
    const char *prior=strstr(html,"\"from\":\"");
    if(prior) {
        prior+=strlen("\"from\":\"");
        g_autofree char *stamp=g_strndup(prior,strcspn(prior,"\""));
        g_autoptr(GDateTime) old=g_date_time_new_from_iso8601(stamp,NULL);
        if(old) {
            g_autoptr(GDateTime) local=g_date_time_to_local(old);
            start=g_date_time_get_hour(local);
        }
    }
    g_autoptr(GDateTime) tomorrow=g_date_time_add_days(date,1);
    g_autoptr(GDateTime) begin=g_date_time_new_local(g_date_time_get_year(date),g_date_time_get_month(date),g_date_time_get_day_of_month(date),start,0,0);
    g_autoptr(GDateTime) end=g_date_time_new_local(g_date_time_get_year(tomorrow),g_date_time_get_month(tomorrow),g_date_time_get_day_of_month(tomorrow),start,0,0);
    if(!begin || !end) return FALSE;
    g_autoptr(GDateTime) a=g_date_time_to_utc(begin),b=g_date_time_to_utc(end),now=g_date_time_new_now_utc();
    g_autofree char *from=g_date_time_format(a,TIME),*to=g_date_time_format(b,TIME);
    g_autofree char *first=g_date_time_format(a,ISO),*last=g_date_time_format(b,ISO),*at=g_date_time_format(now,ISO);
    g_autoptr(Json) items=day_items(slug,from,to);
    g_autoptr(Json) reports=rows_sql("SELECT r.id,r.title,v.n,strftime('%Y-%m-%dT%H:%M:%SZ',v.at) at FROM reports r JOIN report_versions v ON v.report_id=r.id "
        "WHERE r.project=? AND v.at>=? AND v.at<? AND r.name NOT LIKE 'day-%' ORDER BY v.at,v.id",slug,from,to);
    g_autoptr(Json) commits=ARR();
    EACH(pass->commits,n) {
        Json *c=AT(pass->commits,n);
        if(strcmp(str(c,"at"),first)>=0 && strcmp(str(c,"at"),last)<0) PUSH(commits,REF(c));
    }
    if(!items || !reports || (!length(items) && !length(commits) && !length(reports))) return FALSE;
    g_autoptr(Json) data=OBJ();
    Json *list=ARR(),*p=OBJ();
    SET(data,"day",STR(day)); SET(data,"from",STR(first)); SET(data,"to",STR(last));
    SET(data,"generated",STR("")); SET(data,"name",STR(pass->owner)); SET(data,"projects",list);
    SET(p,"slug",STR(slug)); SET(p,"name",REF(GET(project,"name")));
    SET(p,"items",REF(items)); SET(p,"commits",REF(commits)); SET(p,"reports",REF(reports));
    if(!pass->commits) SET(p,"error",STR("Git history is unavailable."));
    PUSH(list,p);
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,json(data),-1);
    g_autofree char *sig=g_strdup_printf("%s:%s:%s",g_date_time_compare(now,b)>=0 && pass->commits?"final":"open",day_version,hash);
    if(marker && g_str_has_prefix(marker+strlen(MARK),sig)) return FALSE;
    SET(data,"generated",STR(at));
    g_auto(GStrv) escaped=g_strsplit(json(data),"<",-1);
    g_autofree char *payload=g_strjoinv("\\u003c",escaped);
    static const char *days[]={"Mon","Tue","Wed","Thu","Fri","Sat","Sun"};
    static const char *months[]={"Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"};
    g_autofree char *title=g_strdup_printf("Day · %s, %d %s %d",days[g_date_time_get_day_of_week(date)-1],
        g_date_time_get_day_of_month(date),months[g_date_time_get_month(date)-1],g_date_time_get_year(date));
    g_autofree char *page=g_strconcat(day_part_0,sig,day_part_1,title,day_part_2,payload,day_part_3,NULL);
    return save_page(slug,day,title,page);
}

static void next_project(Pass *pass);
static gboolean write_next(gpointer data) {
    Pass *pass=data;
    if(!board.db || !local_current()) { stop_pass(pass); return G_SOURCE_REMOVE; }
    // Yield to incoming requests between pages. No writer lock spans git I/O.
    if(run_sql("BEGIN IMMEDIATE")>=0) {
        if(publish(pass) && local_current() && run_sql("COMMIT")>=0) access_notify();
        else run_sql("ROLLBACK");
    }
    if(++pass->day<=pass->back) return G_SOURCE_CONTINUE;
    g_clear_pointer(&pass->commits,json_object_put);
    pass->day=0; pass->index++;
    next_project(pass);
    return G_SOURCE_REMOVE;
}
static void history_ready(GObject *source,GAsyncResult *result,gpointer data) {
    Pass *pass=data;
    pass->commits=g_task_propagate_pointer(G_TASK(result),NULL);
    g_idle_add(write_next,pass);
}
static void next_project(Pass *pass) {
    if(pass->index>=length(pass->projects) || !local_current()) { stop_pass(pass); return; }
    g_autoptr(GTask) task=g_task_new(NULL,NULL,history_ready,pass);
    g_task_set_task_data(task,copy_text(AT(pass->projects,pass->index),"path"),g_free);
    g_task_run_in_thread(task,history);
}
void daily_recent(int back) {
    if(publishing || board.demo || !local_current()) return;
    g_autoptr(Json) projects=rows_sql("SELECT slug,name," PATH_SELECT " FROM projects p ORDER BY sort,slug");
    if(!length(projects)) return;
    g_autoptr(Json) settings=catalog_preferences();
    int hour=GET(settings,"day.start")?json_object_get_int(GET(settings,"day.start")):5;
    g_autoptr(GDateTime) now=g_date_time_new_now_local();
    Pass *pass=g_new0(Pass,1);
    pass->start=CLAMP(hour,0,23);
    pass->owner=g_strdup(*str(settings,"name")?str(settings,"name"):"Konstantinos");
    pass->back=back;
    pass->projects=g_steal_pointer(&projects);
    pass->date=g_date_time_add_days(now,g_date_time_get_hour(now)<pass->start?-1:0);
    publishing=TRUE;
    next_project(pass);
}

// The Agents view polls. Keep its repository checks off the request path
// and reuse evidence for two minutes even if several clients ask at once.
void daily_refresh_landing(void) {
    gint64 now=daily_now();
    if(!last_landing || now-last_landing>=120) daily_landed(now);
}
