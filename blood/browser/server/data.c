// Files, snapshots and maintenance operations for data.blood.
#include "board.h"
#include "storage.h"
#include "schema.inc"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)
G_DEFINE_AUTOPTR_CLEANUP_FUNC(sqlite3_stmt,sqlite3_finalize)
#define add json_object_object_add
#define obj json_object_new_object
#define number json_object_new_int64
#define text json_object_new_string
#define value json_object_object_get
#define array json_object_new_array
#define BACKUPS "/api/data/backups/"
#define CHUNK (256*1024)

int data_route(void) {
    const char *path=board.path;
    if (!strcmp(path,"/api/data")) return 1;
    if (!strcmp(path,"/api/data/tidy")) return 2;
    if (!strcmp(path,"/api/data/backups")) return 3;
    if (g_str_has_prefix(path,BACKUPS)) return g_str_has_suffix(path,"/restore")?5:4;
    if (!strcmp(path,"/api/data/export")) return 6;
    if (!strcmp(path,"/api/data/compact")) return 7;
    return 0;
}
int data_method(void) {
    if (!strcmp(board.method,"GET") || !strcmp(board.method,"HEAD")) return 0;
    return !strcmp(board.method,"POST")?1:-1;
}
int data_allowed(int write) { return write?board_only():local_read(); }
void data_error(int code) {
    respond_error(code,code==403?"Only the local board page can use these controls.":"Method not allowed.");
}

static char *timestamp(const char *fmt) {
    g_autoptr(GDateTime) now=g_date_time_new_now_utc();
    return g_date_time_format(now,fmt);
}

static const char *db_file(void) { return g_getenv("WB_DB"); }
static char *backup_dir(void) {
    const char *selected=g_getenv("WB_BACKUPS");
    if (selected && *selected) return g_canonicalize_filename(selected,NULL);
    g_autofree char *parent=g_path_get_dirname(db_file());
    return g_build_filename(parent,"backups",NULL);
}
static gboolean valid_name(const char *name) {
    return g_regex_match_simple("\\Aworkbench-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}\\.db\\z",name,0,0);
}

// A transfer owns either a backup file or a separate read-only SQLite
// snapshot. Releasing it immediately on abort unpins the corresponding WAL.
typedef struct {
    gint64 id;
    int fd;
    sqlite3 *db;
    sqlite3_stmt *rows;
    Json *tables, *counts;
    size_t index, sent;
    gint64 count;
    GString *buffer;
    gboolean ended;
} Transfer;
static GHashTable *streams;

static void release(gpointer ptr) {
    Transfer *t=ptr;
    if (t->fd>=0) close(t->fd);
    sqlite3_finalize(t->rows);
    if (t->db) sqlite3_close_v2(t->db);
    json_object_put(t->tables);
    json_object_put(t->counts);
    g_string_free(t->buffer,TRUE);
    g_free(t);
}
static Transfer *transfer(int fd) {
    if (!streams) streams=g_hash_table_new_full(g_int64_hash,g_int64_equal,NULL,release);
    Transfer *t=g_new0(Transfer,1);
    t->id=board.id;
    t->fd=fd;
    t->buffer=g_string_sized_new(CHUNK);
    return t;
}

static void pair(Json *headers,const char *key,const char *val) {
    Json *p=array();
    json_object_array_add(p,text(key));
    json_object_array_add(p,text(val));
    json_object_array_add(headers,p);
}
static void start(Transfer *t,const char *name,const char *mime) {
    g_autofree char *disposition=g_strdup_printf("attachment; filename=\"%s\"",name);
    if (!strcmp(field(board.event,"method"),"HEAD")) {
        set_header("content-disposition",disposition);
        set_header("cache-control","no-store");
        set_header("x-content-type-options","nosniff");
        respond_bytes(200,mime,"",0);
        release(t);
        return;
    }
    Json *event=envelope("stream",board.id);
    Json *headers=array();
    pair(headers,"content-disposition",disposition);
    pair(headers,"content-type",mime);
    pair(headers,"cache-control","no-store");
    pair(headers,"x-content-type-options","nosniff");
    add(event,"headers",headers);
    add(event,"status",number(200));
    g_hash_table_insert(streams,&t->id,t);
    send_event(event);
}

static void line(Transfer *t,Json *json) {
    g_string_append(t->buffer,json_object_to_json_string_ext(json,
        JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE));
    g_string_append_c(t->buffer,'\n');
    json_object_put(json);
}

static sqlite3_stmt *prepare(sqlite3 *db,const char *sql) {
    sqlite3_stmt *s=NULL;
    if (sqlite3_prepare_v2(db,sql,-1,&s,NULL)!=SQLITE_OK) return NULL;
    return s;
}
static sqlite3_stmt *table_statement(sqlite3 *db,const char *name,gboolean empty) {
    char *sql=sqlite3_mprintf("SELECT * FROM \"%w\" %s",name,empty?"LIMIT 0":"ORDER BY rowid");
    sqlite3_stmt *s=prepare(db,sql);
    sqlite3_free(sql);
    return s;
}

// Order by dependency, including tables added by a newer compatible
// board, and always exclude private device credentials and helper queues.
static gboolean visit(Transfer *t,Json *seen,const char *name) {
    Json *state=value(seen,name);
    if (!state || json_object_get_int(state)==2) return TRUE;
    if (json_object_get_int(state)==1) return FALSE;
    json_object_set_int(state,1);
    g_autoptr(sqlite3_stmt) parents=prepare(t->db,"SELECT \"table\" FROM pragma_foreign_key_list(?) ORDER BY id DESC");
    if (!parents) return FALSE;
    sqlite3_bind_text(parents,1,name,-1,SQLITE_TRANSIENT);
    int rc;
    while ((rc=sqlite3_step(parents))==SQLITE_ROW) {
        const char *parent=(const char *)sqlite3_column_text(parents,0);
        if (strcmp(name,parent) && !visit(t,seen,parent)) return FALSE;
    }
    if (rc!=SQLITE_DONE) return FALSE;
    g_autoptr(sqlite3_stmt) fields=table_statement(t->db,name,TRUE);
    if (!fields) return FALSE;
    Json *cols=array();
    for (int i=0;i<sqlite3_column_count(fields);i++)
        json_object_array_add(cols,text(sqlite3_column_name(fields,i)));
    Json *table=obj();
    add(table,"name",text(name));
    add(table,"columns",cols);
    json_object_array_add(t->tables,table);
    json_object_set_int(state,2);
    return TRUE;
}

static gboolean snapshot(Transfer *t) {
    if (sqlite3_open_v2(db_file(),&t->db,SQLITE_OPEN_READONLY,NULL)!=SQLITE_OK) return FALSE;
    sqlite3_busy_timeout(t->db,5000);
    if (sqlite3_exec(t->db,"BEGIN",NULL,NULL,NULL)!=SQLITE_OK) return FALSE;
    g_autoptr(sqlite3_stmt) tables=prepare(t->db,export_tables);
    if (!tables) return FALSE;
    g_autoptr(Json) seen=obj();
    int rc;
    while ((rc=sqlite3_step(tables))==SQLITE_ROW)
        add(seen,(const char *)sqlite3_column_text(tables,0),number(0));
    if (rc!=SQLITE_DONE) return FALSE;
    t->tables=array();
    t->counts=obj();
    json_object_object_foreach(seen,key,state) {
        if (!visit(t,seen,key)) return FALSE;
    }
    g_autofree char *now=timestamp("%Y-%m-%dT%H:%M:%SZ");
    Json *header=obj();
    add(header,"workbench",text("export"));
    add(header,"format",number(2));
    add(header,"app",text(app_version));
    add(header,"exported_at",text(now));
    add(header,"tables",json_object_get(t->tables));
    line(t,header);
    return TRUE;
}

static Json *cell(sqlite3_stmt *s,int i) {
    switch (sqlite3_column_type(s,i)) {
        case SQLITE_INTEGER: return number(sqlite3_column_int64(s,i));
        case SQLITE_FLOAT: return json_object_new_double(sqlite3_column_double(s,i));
        case SQLITE_TEXT: {
            const char *v=(const char *)sqlite3_column_text(s,i);
            return json_object_new_string_len(v,sqlite3_column_bytes(s,i));
        }
        case SQLITE_BLOB: {
            const void *p=sqlite3_column_blob(s,i);
            g_autofree char *b64=g_base64_encode(p,sqlite3_column_bytes(s,i));
            Json *blob=obj();
            add(blob,"b64",text(b64));
            return blob;
        }
        default: return NULL;
    }
}

// Fill up to one chunk plus the last row, then yield until libsoup has
// sent it. A multi-megabyte attachment never requires buffering the table.
static gboolean fill(Transfer *t) {
    g_string_truncate(t->buffer,0);
    t->sent=0;
    if (t->fd>=0) {
        g_string_set_size(t->buffer,CHUNK);
        ssize_t n;
        do n=read(t->fd,t->buffer->str,CHUNK); while (n<0 && errno==EINTR);
        if (n<0) return FALSE;
        g_string_truncate(t->buffer,n);
        t->ended=n==0;
        return TRUE;
    }
    while (t->index<json_object_array_length(t->tables)) {
        const char *name=field(json_object_array_get_idx(t->tables,t->index),"name");
        if (!t->rows) t->rows=table_statement(t->db,name,FALSE);
        if (!t->rows) return FALSE;
        int rc;
        while ((rc=sqlite3_step(t->rows))==SQLITE_ROW) {
            Json *row=obj(), *values=array();
            add(row,"t",text(name));
            add(row,"r",values);
            for (int i=0;i<sqlite3_column_count(t->rows);i++) json_object_array_add(values,cell(t->rows,i));
            line(t,row);
            t->count++;
            if (t->buffer->len>=CHUNK) return TRUE;
        }
        if (rc!=SQLITE_DONE) return FALSE;
        g_clear_pointer(&t->rows,sqlite3_finalize);
        add(t->counts,name,number(t->count));
        t->count=0;
        t->index++;
    }
    Json *final=obj(), *end=obj();
    add(end,"rows",json_object_get(t->counts));
    add(final,"end",end);
    line(t,final);
    t->ended=TRUE;
    return TRUE;
}

void data_cancel(void) {
    if (streams) g_hash_table_remove(streams,&board.id);
}
int data_pull(void) {
    if (!streams || strcmp(field(board.event,"t"),"pull")) return 0;
    Transfer *t=g_hash_table_lookup(streams,&board.id);
    if (!t) return 0;
    if (t->sent==t->buffer->len && !t->ended && !fill(t)) {
        send_event(envelope("abort",t->id));
        return 0;
    }
    if (t->sent==t->buffer->len) {
        send_event(envelope("end",t->id));
        return 0;
    }
    size_t len=MIN(CHUNK,t->buffer->len-t->sent);
    g_autofree char *encoded=g_base64_encode((const guchar *)t->buffer->str+t->sent,len);
    Json *part=envelope("chunk",t->id);
    add(part,"body",text(encoded));
    t->sent+=len;
    send_event(part);
    return 1;
}

void data_export(void) {
    Transfer *t=transfer(-1);
    if (!snapshot(t)) {
        release(t);
        return respond_error(500,"Could not open a consistent snapshot.");
    }
    g_autofree char *name=timestamp("workbench-export-%Y-%m-%d.jsonl");
    start(t,name,"application/x-ndjson; charset=utf-8");
}

void data_close_all(void) {
    g_clear_pointer(&streams,g_hash_table_unref);
    storage_close();
    board.db=NULL;
}

static gboolean is_backup(const char *file,struct stat *st) {
    struct stat db;
    return g_lstat(file,st)==0 && S_ISREG(st->st_mode) && g_stat(db_file(),&db)==0 &&
        (st->st_ino!=db.st_ino || st->st_dev!=db.st_dev);
}

static int newest(const void *a,const void *b) {
    Json *x=*(Json * const *)a,*y=*(Json * const *)b;
    gint64 t=json_object_get_int64(value(x,"at")), u=json_object_get_int64(value(y,"at"));
    return t==u?strcmp(field(y,"name"),field(x,"name")):t<u?1:-1;
}

static Json *backups(void) {
    g_autofree char *dir=backup_dir();
    g_autoptr(GDir) folder=g_dir_open(dir,0,NULL);
    Json *list=array();
    if (!folder) return list;
    const char *name;
    while ((name=g_dir_read_name(folder))) {
        if (!valid_name(name)) continue;
        g_autofree char *path=g_build_filename(dir,name,NULL);
        struct stat st;
        if (!is_backup(path,&st)) continue;
        Json *entry=obj();
        add(entry,"name",text(name));
        add(entry,"at",number(st.st_mtim.tv_sec*1000+st.st_mtim.tv_nsec/1000000));
        add(entry,"bytes",number(st.st_size));
        json_object_array_add(list,entry);
    }
    json_object_array_sort(list,newest);
    return list;
}

static int prune(int keep) {
    g_autofree char *dir=backup_dir();
    g_autoptr(Json) list=backups();
    int n=0;
    for (size_t i=MAX(1,keep);i<json_object_array_length(list);i++) {
        const char *name=field(json_object_array_get_idx(list,i),"name");
        g_autofree char *path=g_build_filename(dir,name,NULL);
        struct stat st;
        if (is_backup(path,&st) && g_unlink(path)==0) n++;
    }
    return n;
}

// Publish a backup only after VACUUM and quick_check have succeeded. A
// previously saved file and the live database remain intact on failure.
static char *save_backup(void) {
    g_autofree char *dir=backup_dir();
    if (g_mkdir_with_parents(dir,0700)<0) return NULL;
    g_autofree char *name=timestamp("workbench-%Y-%m-%d-%H%M%S.db");
    g_autofree char *file=g_build_filename(dir,name,NULL);
    struct stat st;
    if (g_lstat(file,&st)==0) return is_backup(file,&st)?g_steal_pointer(&name):NULL;
    g_autofree char *temp=g_build_filename(dir,".backup-XXXXXX",NULL);
    int fd=g_mkstemp_full(temp,O_RDWR|O_CLOEXEC,0600);
    if (fd<0) return NULL;
    close(fd);
    gboolean ok=FALSE;
    sqlite3 *copy=NULL;
    if (run_sql("VACUUM INTO ?",temp)>=0 &&
        sqlite3_open_v2(temp,&copy,SQLITE_OPEN_READONLY,NULL)==SQLITE_OK) {
        g_autoptr(sqlite3_stmt) check=prepare(copy,"PRAGMA quick_check(1)");
        ok=check && sqlite3_step(check)==SQLITE_ROW && !g_strcmp0((const char *)sqlite3_column_text(check,0),"ok");
    }
    sqlite3_close(copy);
    if (ok) ok=link(temp,file)==0;
    g_unlink(temp);
    return ok?g_steal_pointer(&name):NULL;
}

static void step(Json *steps,const char *label,const char *cmd) {
    Json *s=obj();
    add(s,"text",text(label));
    add(s,"cmd",text(cmd));
    json_object_array_add(steps,s);
}

static Json *restore_steps(const char *backup) {
    g_autofree char *stamp=timestamp("%Y-%m-%d-%H%M%S");
    g_autofree char *stem=g_strdup(db_file());
    if (g_str_has_suffix(stem,".db")) stem[strlen(stem)-3]=0;
    g_autofree char *keep=g_strconcat(stem,"-before-restore-",stamp,".db",NULL);
    g_autofree char *target=g_shell_quote(db_file());
    g_autofree char *saved=g_shell_quote(keep);
    g_autofree char *source=g_shell_quote(backup);
    g_autofree char *exe=g_file_read_link("/proc/self/exe",NULL);
    g_autofree char *server=g_shell_quote(exe?exe:"local-server");
    g_autofree char *stop=g_strdup_printf("kill %d && timeout 30 tail --pid=%d -f /dev/null",getpid(),getpid());
    g_autofree char *copy=g_strdup_printf("cp -- %s %s && { [ ! -f %s-wal ] || cp -- %s-wal %s-wal; }",
                                         target,saved,target,target,saved);
    g_autofree char *install=g_strdup_printf("cp -- %s %s",source,target);
    g_autofree char *clear=g_strdup_printf("rm -f -- %s-wal %s-shm",target,target);
    g_autofree char *folder=backup_dir();
    g_autofree char *qdir=g_shell_quote(folder);
    g_autofree char *restart=g_strdup_printf("WB_DB=%s WB_PORT=%d WB_BACKUPS=%s %s --server%s",
                                 target,board.port,qdir,server,board.lan?" --lan":"");
    Json *steps=array(),*o=obj();
    step(steps,"Stop the board and any other writers before restoring.",stop);
    step(steps,"Keep a copy of the current board and its write-ahead log.",copy);
    step(steps,"Copy the backup to the database path.",install);
    step(steps,"Remove the old database sidecars before reopening.",clear);
    step(steps,"Restart the local server.",restart);
    g_autofree char *all=g_strjoin(" &&\n",stop,copy,install,clear,restart,NULL);
    add(o,"db",text(db_file()));
    add(o,"backup",text(backup));
    add(o,"keep",text(keep));
    add(o,"steps",steps);
    add(o,"all",text(all));
    return o;
}

void data_download(int restore) {
    g_autofree char *dir=backup_dir();
    g_autofree char *name=g_strdup(board.path+strlen(BACKUPS));
    if (restore) {
        char *suffix=strrchr(name,'/');
        if (!suffix) return respond_error(404,"No such backup.");
        *suffix=0;
    }
    if (!valid_name(name)) return respond_error(404,"No such backup.");
    g_autofree char *path=g_build_filename(dir,name,NULL);
    struct stat st,opened;
    if (!is_backup(path,&st)) return respond_error(404,"No such backup.");
    if (restore) return respond(200,restore_steps(path));
    int fd=open(path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
    if (fd<0 || fstat(fd,&opened) || opened.st_ino!=st.st_ino || opened.st_dev!=st.st_dev) {
        if (fd>=0) close(fd);
        return respond_error(404,"No such backup.");
    }
    start(transfer(fd),name,"application/vnd.sqlite3");
}

static gint64 bytes(const char *file) {
    struct stat st;
    return g_stat(file,&st)==0?st.st_size:0;
}
static gint64 wal_bytes(void) {
    g_autofree char *wal=g_strconcat(db_file(),"-wal",NULL);
    return bytes(wal);
}
static Json *stats(void) {
    Json *db=obj();
    add(db,"path",text(db_file()));
    add(db,"bytes",number(bytes(db_file())));
    add(db,"wal",number(wal_bytes()));
    add(db,"items",one_sql("SELECT count(*) n,coalesce(sum(length(title)+length(body)),0) bytes FROM items"));
    add(db,"notes",one_sql("SELECT count(*) n,coalesce(sum(length(text)),0) bytes FROM notes"));
    add(db,"reportVersions",one_sql("SELECT count(*) n,coalesce(sum(length(html)+length(text)),0)"
        "+(SELECT coalesce(sum(length(html)),0) FROM report_parts) bytes FROM report_versions"));
    add(db,"trackerReadings",one_sql("SELECT count(*) n,coalesce(sum(length(reading)),0) bytes FROM tracker_history"));
    add(db,"images",one_sql("SELECT count(*) n,coalesce(sum(size),0) bytes FROM images"));
    add(db,"linkIcons",one_sql("SELECT count(icon) n,coalesce(sum(length(icon)),0) bytes FROM links"));
    return db;
}

static const struct { const char *key,*field; int initial,min,max; } keep_rules[]={
    {"backups.keep","backups",14,1,90},
    {"keep.report-versions","reportVersions",0,0,500},
    {"keep.tracker-history","trackerHistory",2000,100,10000},
    {"keep.closed-items-days","closedItemsDays",0,0,3650}
};

static Json *retention(gboolean preview) {
    g_autoptr(Json) settings=obj();
    for (size_t i=0;i<G_N_ELEMENTS(keep_rules);i++) {
        const char *key=keep_rules[i].key;
        g_autoptr(Json) row=one_sql("SELECT value FROM settings WHERE key=?",key);
        const char *s=preview?param(key):"";
        guint64 n=keep_rules[i].initial;
        if (!*s && row) s=field(row,"value");
        if (*s && !g_ascii_string_to_unsigned(s,10,keep_rules[i].min,keep_rules[i].max,&n,NULL))
            return NULL;
        if (i==3 && n && n<30) return NULL;
        add(settings,keep_rules[i].field,number(n));
    }
    return g_steal_pointer(&settings);
}

#define OLD_ITEMS "SELECT id FROM items WHERE status IN ('done','dropped')" \
    " AND coalesce(done_at,updated_at)<datetime('now','-'||?||' days')"
static const struct { const char *field,*table,*setting,*where; } policies[]={
    {"reportVersions","report_versions","reportVersions",
     "id IN (SELECT id FROM (SELECT id,row_number() OVER (PARTITION BY report_id ORDER BY n DESC) k"
     " FROM report_versions) WHERE k>?)"},
    {"trackerReadings","tracker_history","trackerHistory",
     "id IN (SELECT id FROM (SELECT id,row_number() OVER (PARTITION BY tracker_id ORDER BY id DESC) k"
     " FROM tracker_history) WHERE k>?)"},
    {"notes","notes","closedItemsDays","item_id IN (" OLD_ITEMS ")"},
    {"items","items","closedItemsDays","id IN (" OLD_ITEMS ")"},
    {"jobs","jobs",NULL,"status!='running' AND ended_at<datetime('now','-'||?||' days')"}
};

static Json *tidy_counts(Json *keep,gboolean apply,int files) {
    g_autoptr(Json) counts=obj();
    if (!keep || (apply && run_sql("BEGIN IMMEDIATE")<0)) return NULL;
    for (size_t i=0;i<G_N_ELEMENTS(policies);i++) {
        int n=policies[i].setting?json_object_get_int(value(keep,policies[i].setting)):JOB_KEEP_DAYS;
        int count=0;
        if (n>0) {
            g_autofree char *sql=g_strdup_printf("%s FROM %s WHERE %s",
                apply?"DELETE":"SELECT count(*)",policies[i].table,policies[i].where);
            g_autoptr(sqlite3_stmt) stmt=prepare(board.db,sql);
            if (!stmt || sqlite3_bind_int(stmt,1,n)!=SQLITE_OK ||
                sqlite3_step(stmt)!=(apply?SQLITE_DONE:SQLITE_ROW)) goto failed;
            count=apply?sqlite3_changes(board.db):sqlite3_column_int(stmt,0);
        }
        add(counts,policies[i].field,number(count));
    }
    if (apply && run_sql("COMMIT")<0) goto failed;
    int limit=json_object_get_int(value(keep,"backups"));
    add(counts,"backups",number(apply?prune(limit):MAX(0,files-limit)));
    return g_steal_pointer(&counts);
failed:
    if (apply) run_sql("ROLLBACK");
    return NULL;
}

static Json *overview(void) {
    g_autofree char *dir=backup_dir();
    Json *info=obj(), *copies=obj(), *keep=retention(FALSE), *list=backups();
    add(info,"db",stats());
    add(copies,"dir",text(dir));
    add(copies,"list",list);
    add(info,"backups",copies);
    add(info,"keep",keep);
    add(info,"tidy",tidy_counts(keep,FALSE,json_object_array_length(list)));
    return info;
}

void data_overview(void) { respond(200,overview()); }

void data_preview(void) {
    g_autoptr(Json) list=backups(),keep=retention(TRUE);
    if (!keep) return respond_error(400,"Invalid retention setting.");
    Json *info=obj();
    add(info,"counts",tidy_counts(keep,FALSE,json_object_array_length(list)));
    add(info,"keep",g_steal_pointer(&keep));
    respond(200,info);
}

void data_tidy(void) {
    g_autoptr(Json) keep=retention(FALSE),counts=tidy_counts(keep,FALSE,0);
    if (!counts) return respond_error(400,"Cannot calculate retention.");
    g_autofree char *saved=NULL;
    for (size_t i=0;i<G_N_ELEMENTS(policies);i++) {
        if (json_object_get_int(value(counts,policies[i].field))<1) continue;
        saved=save_backup();
        if (!saved) return respond_error(400,"Cannot back up the board before tidying.");
        break;
    }
    Json *removed=tidy_counts(keep,TRUE,0);
    if (!removed) return respond_error(400,"Could not apply retention settings.");
    Json *result=overview();
    add(result,"removed",removed);
    add(result,"backup",saved?text(saved):NULL);
    respond(200,result);
}

void data_save(void) {
    g_autoptr(Json) keep=retention(FALSE);
    if (!keep) return respond_error(400,"Invalid backup retention setting.");
    g_autofree char *name=save_backup();
    if (!name) return respond_error(400,"Could not write a verified backup.");
    int removed=prune(json_object_get_int(value(keep,"backups")));
    Json *result=overview();
    add(result,"name",text(name));
    add(result,"pruned",number(removed));
    respond(201,result);
}

int data_due(void) {
    g_autoptr(Json) list=backups();
    if (!json_object_array_length(list)) return 1;
    gint64 newest_ms=json_object_get_int64(value(json_object_array_get_idx(list,0),"at"));
    return g_get_real_time()/1000-newest_ms>=23*3600000;
}
int data_nightly(void) {
    g_autofree char *name=save_backup();
    if (!name) {
        g_printerr("Could not save an automatic board backup. Retention was skipped.\n");
        return 0;
    }
    g_autoptr(Json) keep=retention(FALSE),gone=tidy_counts(keep,TRUE,0);
    if (!gone) g_printerr("Could not apply board retention settings.\n");
    return gone!=NULL;
}
void data_prune_days(void) {
    static gboolean done;
    if (done) return;
    done=run_sql("DELETE FROM report_versions WHERE id IN (SELECT id FROM ("
        " SELECT v.id,row_number() OVER(PARTITION BY v.report_id ORDER BY v.n DESC) AS k"
        " FROM report_versions v JOIN reports r ON r.id=v.report_id WHERE r.grp='Days'"
        " AND r.name GLOB 'day-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"
        " AND instr(v.html,'<meta name=\"wb-day\" content=\"')>0) WHERE k>3)")>=0;
}
void data_compact(void) {
    gint64 before=bytes(db_file())+wal_bytes();
    if (run_sql("PRAGMA wal_checkpoint(TRUNCATE)")<0 || run_sql("VACUUM")<0 ||
        run_sql("PRAGMA wal_checkpoint(TRUNCATE)")<0) {
        int rc=sqlite3_errcode(board.db);
        if (rc==SQLITE_BUSY || rc==SQLITE_LOCKED)
            return respond_error(409,"The database is busy. Try again in a moment.");
        return respond_error(400,"Could not compact the database.");
    }
    Json *result=overview();
    add(result,"before",number(before));
    add(result,"after",number(bytes(db_file())+wal_bytes()));
    respond(200,result);
}
