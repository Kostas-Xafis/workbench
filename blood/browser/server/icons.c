#include "board.h"
#include "http.h"
#include "jobs.h"
#include "icon_discovery.h"

typedef struct {
    char *id,*url,*icon;
    Json *event;
    GBytes *found;
    guint generation;
} Lookup;
static guint generation;
static int pending;
static void fetch_icon(GTask *task,gpointer unused,gpointer data,GCancellable *cancel) {
    Lookup *q=data;
    g_autoptr(GPtrArray) set=g_ptr_array_new_with_free_func(discard);
    if (*q->icon) add(set,g_strdup(q->icon),0);
    else {
        g_autofree char *base=NULL,*mime=NULL;
        g_autoptr(GBytes) page=download(q->url,4,&base,&mime);
        if (page && strstr(mime,"html")) {
            gsize n;
            const char *html=g_bytes_get_data(page,&n);
            g_autofree char *valid=g_utf8_make_valid(html,n);
            discover_icons(set,valid,base);
        }
        if (set->len>6) g_ptr_array_set_size(set,6);
        if (base) add(set,g_uri_resolve_relative(base,"/favicon.ico",G_URI_FLAGS_ENCODED,NULL),0);
        if (!base || strcmp(base,q->url)) add(set,g_uri_resolve_relative(q->url,"/favicon.ico",G_URI_FLAGS_ENCODED,NULL),0);
    }
    for (guint i=0;i<set->len;i++) {
        Candidate *candidate=g_ptr_array_index(set,i);
        g_autoptr(GBytes) bytes=image(candidate->url);
        if (bytes && g_bytes_get_size(bytes)<=MAX_ICON && sniff(bytes)) {
            q->found=g_steal_pointer(&bytes);
            break;
        }
    }
    g_task_return_boolean(task,TRUE);
}
extern int local_current(void);
static void store_icon(GObject *source,GAsyncResult *result,gpointer data) {
    Lookup *q=data;
    sqlite3_stmt *st=NULL;
    if (q->generation==generation && local_current() &&
        sqlite3_prepare_v2(board.db,"UPDATE links SET icon=?,icon_type=?,icon_checked_at=datetime('now') "
            "WHERE id=? AND url=? AND icon_url=? AND icon IS NULL",-1,&st,NULL)==SQLITE_OK) {
        if (q->found) sqlite3_bind_blob(st,1,g_bytes_get_data(q->found,NULL),g_bytes_get_size(q->found),SQLITE_STATIC);
        sqlite3_bind_text(st,2,q->found?sniff(q->found):"",-1,SQLITE_STATIC);
        sqlite3_bind_text(st,3,q->id,-1,SQLITE_STATIC);
        sqlite3_bind_text(st,4,q->url,-1,SQLITE_STATIC);
        sqlite3_bind_text(st,5,q->icon,-1,SQLITE_STATIC);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }
    pending--;
    SET(q->event,"iconAttempted",BOOL(TRUE));
    http_send(q->event);
    json_object_put(q->event);
    g_clear_pointer(&q->found,g_bytes_unref);
    g_free(q->id); g_free(q->url); g_free(q->icon); g_free(q);
}
void external_clear_icons(void) { generation++; }
void external_icon(void) {
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    const char *id=parts[3];
    g_autoptr(Json) row=one_sql("SELECT url,icon_url,icon IS NULL AND (icon_checked_at IS NULL OR "
        "icon_checked_at<datetime('now','-1 day')) AS due FROM links WHERE id=?",id);
    if (!row) return respond_error(404,"No such link");
#ifndef TEST_BOARD_EVENTS
    if (!board.demo && NUM(GET(row,"due")) && !GET(board.event,"iconAttempted")) {
        if (pending>=16) return respond_error(503,"Too many pending icons");
        Lookup *q=g_new0(Lookup,1);
        q->event=REF(board.event); q->generation=generation;
        q->id=g_strdup(id); q->url=copy_text(row,"url"); q->icon=copy_text(row,"icon_url");
        pending++;
        g_autoptr(GTask) task=g_task_new(NULL,NULL,store_icon,q);
        g_task_set_task_data(task,q,NULL);
        g_task_run_in_thread(task,fetch_icon);
        return;
    }
#endif
    sqlite3_stmt *st=NULL;
    if (sqlite3_prepare_v2(board.db,"SELECT icon FROM links WHERE id=? AND icon IS NOT NULL",-1,&st,NULL)==SQLITE_OK) {
        sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC);
        if (sqlite3_step(st)==SQLITE_ROW && sqlite3_column_bytes(st,0)>0) {
            g_autoptr(GBytes) bytes=g_bytes_new(sqlite3_column_blob(st,0),sqlite3_column_bytes(st,0));
            const char *mime=sniff(bytes);
            if (mime) {
                set_header("content-security-policy","default-src 'none'; sandbox");
                set_header("x-content-type-options","nosniff");
                set_header("cache-control","private, max-age=86400");
                respond_bytes(200,mime,g_bytes_get_data(bytes,NULL),g_bytes_get_size(bytes));
                sqlite3_finalize(st);
                return;
            }
        }
        sqlite3_finalize(st);
    }
    set_header("cache-control","no-store");
    respond_bytes(404,"text/plain","no icon",7);
}
