// The standalone server uses a native SQLite handle. The SQL envelope
// parser exercises shared database tests in a separate fixture binary.
#include "storage.h"
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <glib.h>
#include <glib/gstdio.h>
#include <json-c/json.h>
#include <sqlite3.h>
#include <string.h>
#include <unistd.h>

typedef struct json_object Json;
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)

typedef struct {
    sqlite3 *db;
    GHashTable *statements;
    gint64 previous;
} Connection;
static GHashTable *connections;
static guint next_id;

static const char *string(Json *o) {
    if (!json_object_is_type(o, json_type_string)) return NULL;
    const char *s = json_object_get_string(o);
    return strlen(s) == (size_t)json_object_get_string_len(o) ? s : NULL;
}

static Json *get(Json *o, const char *key) { return json_object_object_get(o,key); }
static void set(Json *o, const char *key, Json *value) { json_object_object_add(o,key,value); }
static void problem(Json *out, const char *message) {
    set(out, "error", json_object_new_string(message));
}
static void failure(Json *out, sqlite3 *db) {
    problem(out, db ? sqlite3_errmsg(db) : "Cannot open the local board.");
    if (db) set(out,"errno",json_object_new_int(sqlite3_extended_errcode(db)));
}

static void finalize_statement(gpointer ptr) { sqlite3_finalize(ptr); }
static void free_connection(gpointer ptr) {
    Connection *c = ptr;
    g_hash_table_destroy(c->statements);
    sqlite3_close_v2(c->db); // Also rolls back a disconnected writer.
    g_free(c);
}
void storage_close(void) {
    g_clear_pointer(&connections, g_hash_table_destroy);
}

// Reject unrelated SQLite files before WAL mode or the first schema write.
// A pre-people board may contain only the original devices and settings
// tables. Recognize it by its token and pairing columns as well.
static gboolean board_or_empty(sqlite3 *db) {
    sqlite3_stmt *stmt = NULL;
    const char *sql =
        "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*') "
        "OR ((SELECT count(*) FROM pragma_table_info('projects') WHERE name IN ('slug','name','path'))=3 "
        "AND (SELECT count(*) FROM pragma_table_info('items') WHERE name IN ('id','title','project'))=3) "
        "OR ((SELECT count(*) FROM pragma_table_info('devices') WHERE name IN ('id','paired_at','token_hash'))=3 "
        "AND (SELECT count(*) FROM pragma_table_info('settings') WHERE name IN ('key','value'))=2)";
    gboolean ok = sqlite3_prepare_v2(db,sql,-1,&stmt,NULL)==SQLITE_OK &&
                  sqlite3_step(stmt)==SQLITE_ROW && sqlite3_column_int(stmt,0);
    sqlite3_finalize(stmt);
    return ok;
}

static void open_connection(Json *in, Json *out) {
    const char *file = string(get(in,"file"));
    const char *board = g_getenv("WB_DB");
    if (!file || !board || !g_path_is_absolute(board) || strcmp(file,board))
        return problem(out,"Database path is not the selected board.");
    if (!connections) connections = g_hash_table_new_full(g_direct_hash,g_direct_equal,NULL,free_connection);
    if (g_hash_table_size(connections)>=64) return problem(out,"Too many open board snapshots.");
    gboolean readonly = json_object_get_boolean(get(in,"readonly"));
    int flags = readonly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE;
    if (!readonly && json_object_get_boolean(get(in,"create"))) flags |= SQLITE_OPEN_CREATE;
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(file,&db,flags,NULL);
    if (rc!=SQLITE_OK) { failure(out,db); sqlite3_close(db); return; }
    sqlite3_busy_timeout(db,5000);
    if (!board_or_empty(db)) {
        problem(out,"The file is not a readable Workbench database.");
        sqlite3_close(db);
        return;
    }
    const char *setup = readonly ? "PRAGMA foreign_keys=ON; PRAGMA query_only=ON"
                                 : "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL";
    if (sqlite3_exec(db, setup, NULL, NULL, NULL)!=SQLITE_OK) {
        failure(out,db);
        sqlite3_close(db);
        return;
    }
    Connection *c = g_new0(Connection,1);
    c->db = db;
    c->previous = -2;
    c->statements = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,finalize_statement);
    do { ++next_id; } while (!next_id || g_hash_table_contains(connections,GUINT_TO_POINTER(next_id)));
    g_hash_table_insert(connections,GUINT_TO_POINTER(next_id),c);
    set(out,"result",json_object_new_int64(next_id));
}

// The migration holds BEGIN IMMEDIATE. A second connection still sees the
// last committed schema and rows, including pages that are only in the WAL.
static void recovery_copy(Connection *c, Json *out) {
    if (sqlite3_get_autocommit(c->db) || sqlite3_db_readonly(c->db,"main"))
        return problem(out,"Expected an active migration.");
    const char *file = sqlite3_db_filename(c->db,"main");
    g_autofree char *copy = g_strconcat(file,".before-upgrade-XXXXXX",NULL);
    int fd = g_mkstemp_full(copy,O_RDWR | O_CLOEXEC,0600);
    if (fd<0) {
        g_autofree char *reason = g_strdup_printf("Could not create the pre-upgrade backup: %s",g_strerror(errno));
        return problem(out,reason);
    }
    close(fd);
    sqlite3 *src = NULL, *dst = NULL;
    sqlite3_stmt *check = NULL;
    gboolean ok = FALSE;
    if (sqlite3_open_v2(file,&src,SQLITE_OPEN_READONLY,NULL)!=SQLITE_OK ||
        sqlite3_open_v2(copy,&dst,SQLITE_OPEN_READWRITE,NULL)!=SQLITE_OK) goto done;
    sqlite3_busy_timeout(src,5000);
    sqlite3_backup *backup = sqlite3_backup_init(dst,"main",src,"main");
    if (!backup) goto done;
    int rc = sqlite3_backup_step(backup,-1);
    if (sqlite3_backup_finish(backup)!=SQLITE_OK || rc!=SQLITE_DONE) goto done;
    if (sqlite3_prepare_v2(dst,"PRAGMA quick_check(1)",-1,&check,NULL)!=SQLITE_OK) goto done;
    if (sqlite3_step(check)==SQLITE_ROW) {
        const unsigned char *text = sqlite3_column_text(check,0);
        ok = text && !strcmp((const char *)text,"ok");
    }
done:
    sqlite3_finalize(check);
    sqlite3_close(src);
    sqlite3_close(dst);
    if (!ok) {
        g_unlink(copy);
        return problem(out,"Could not verify the pre-upgrade backup. Schema changes were rolled back.");
    }
    set(out,"result",json_object_new_string(copy));
}

static int bind_cell(sqlite3_stmt *stmt, int index, Json *v) {
    switch (json_object_get_type(v)) {
    case json_type_null: return sqlite3_bind_null(stmt,index);
    case json_type_boolean: return sqlite3_bind_int(stmt,index,json_object_get_boolean(v));
    case json_type_int: return sqlite3_bind_int64(stmt,index,json_object_get_int64(v));
    case json_type_double: return sqlite3_bind_double(stmt,index,json_object_get_double(v));
    case json_type_string:
        return sqlite3_bind_text(stmt,index,json_object_get_string(v),json_object_get_string_len(v),SQLITE_STATIC);
    case json_type_object: {
        const char *integer = string(get(v,"integer"));
        if (integer) {
            gint64 n;
            if (!g_ascii_string_to_signed(integer,10,G_MININT64,G_MAXINT64,&n,NULL)) return SQLITE_RANGE;
            return sqlite3_bind_int64(stmt,index,n);
        }
        const char *real = string(get(v,"real"));
        if (real) {
            char *end;
            double n = g_ascii_strtod(real,&end);
            if (end==real || *end) return SQLITE_MISMATCH;
            return sqlite3_bind_double(stmt,index,n);
        }
        const char *s = string(get(v,"bytes"));
        if (!s) return SQLITE_MISMATCH;
        if (!*s) return sqlite3_bind_zeroblob(stmt,index,0);
        gsize n;
        guchar *data = g_base64_decode(s,&n);
        return sqlite3_bind_blob64(stmt,index,data,n,g_free);
    }
    default: return SQLITE_MISMATCH;
    }
}

static gboolean bind_all(sqlite3_stmt *stmt, Json *args, Json *out) {
    int count = sqlite3_bind_parameter_count(stmt);
    gboolean named = json_object_is_type(args,json_type_object);
    if (!named && (!json_object_is_type(args,json_type_array) ||
        json_object_array_length(args)!=(size_t)count)) {
        problem(out,"Unexpected number of SQL parameters.");
        return FALSE;
    }
    for (int i=1;i<=count;++i) {
        Json *v;
        if (named) {
            const char *key = sqlite3_bind_parameter_name(stmt,i);
            if (!key || !strchr("$:@",*key) ||
                (!json_object_object_get_ex(args,key+1,&v) && !json_object_object_get_ex(args,key,&v))) {
                problem(out,"Missing named SQL parameter.");
                return FALSE;
            }
        } else v = json_object_array_get_idx(args,i-1);
        int rc = bind_cell(stmt,i,v);
        if (rc!=SQLITE_OK) { problem(out,sqlite3_errstr(rc)); return FALSE; }
    }
    return TRUE;
}

static Json *cell(sqlite3_stmt *stmt, int i) {
    switch (sqlite3_column_type(stmt,i)) {
    case SQLITE_INTEGER: return json_object_new_int64(sqlite3_column_int64(stmt,i));
    case SQLITE_FLOAT: {
        double n = sqlite3_column_double(stmt,i);
        if (isfinite(n)) return json_object_new_double(n);
        Json *special = json_object_new_object();
        set(special,"$real",json_object_new_string(n<0?"-Infinity":"Infinity"));
        return special;
    }
    case SQLITE_TEXT: {
        const char *text = (const char *)sqlite3_column_text(stmt,i);
        return json_object_new_string_len(text,sqlite3_column_bytes(stmt,i));
    }
    case SQLITE_BLOB: {
        const void *data = sqlite3_column_blob(stmt,i);
        int size = sqlite3_column_bytes(stmt,i);
        g_autofree char *encoded = size ? g_base64_encode(data,size) : g_strdup("");
        Json *blob = json_object_new_object();
        set(blob,"$binary",json_object_new_string(encoded));
        return blob;
    }
    default: return NULL;
    }
}

static Json *read_row(sqlite3_stmt *stmt, gboolean values) {
    Json *row = values ? json_object_new_array() : json_object_new_object();
    for (int i=0;i<sqlite3_column_count(stmt);i++) {
        Json *v = cell(stmt,i);
        if (values) json_object_array_add(row,v);
        else set(row,sqlite3_column_name(stmt,i),v);
    }
    return row;
}

static Json *summary(sqlite3 *db) {
    Json *info = json_object_new_object();
    set(info,"changes",json_object_new_int64(sqlite3_changes64(db)));
    set(info,"lastInsertRowid",json_object_new_int64(sqlite3_last_insert_rowid(db)));
    return info;
}

// One request at a time on the main context. Reset every statement before
// releasing the JSON values backing its SQLITE_STATIC text parameters.
static Json *in, *out;
static Connection *current;
static sqlite3_stmt *stmt;

sqlite3 *storage_begin(void) {
    g_autoptr(Json) options=json_object_new_object();
    const char *path=g_getenv("WB_DB");
    if (path) set(options,"file",json_object_new_string(path));
    set(options,"create",json_object_new_boolean(1));
    out=json_object_new_object();
    open_connection(options,out);
    if (!get(out,"error"))
        current=g_hash_table_lookup(connections,GUINT_TO_POINTER(json_object_get_int(get(out,"result"))));
    return current ? current->db : NULL;
}

int storage_end(void) {
    const char *error=string(get(out,"error"));
    int ok=current && !error && sqlite3_get_autocommit(current->db);
    if (!ok) {
        g_printerr("Local database: %s\n",error ? error : "Upgrade did not finish.");
        storage_close();
    }
    current=NULL;
    g_clear_pointer(&out,json_object_put);
    return ok;
}

void storage_load(const char *request) {
    in = json_tokener_parse(request);
    out = json_object_new_object();
}

uint64_t db_operation(char *dest,size_t cap) {
    const char *op = string(get(in,"op"));
    if (!op || strlen(op)>cap) return 0;
    memcpy(dest,op,strlen(op));
    return strlen(op);
}
void db_fail(const char *message) { problem(out,message); }
void db_open(void) { open_connection(in,out); }
int db_select(void) {
    gint64 id = json_object_get_int64(get(in,"db"));
    if (connections && id>0 && id<=G_MAXUINT)
        current = g_hash_table_lookup(connections,GUINT_TO_POINTER((guint)id));
    if (!current) problem(out,"Missing or closed database connection.");
    return current != NULL;
}
void db_close(void) {
    g_hash_table_remove(connections,GUINT_TO_POINTER(json_object_get_int(get(in,"db"))));
    current = NULL;
}

int db_control(const char *sql) {
    if (sqlite3_exec(current->db,sql,NULL,NULL,NULL)==SQLITE_OK) return 1;
    if (!get(out,"error")) failure(out,current->db);
    return 0;
}
int64_t db_version(void) {
    const char *sql = "SELECT CASE WHEN EXISTS(SELECT 1 FROM sqlite_schema WHERE "
        "type='table' AND name NOT GLOB 'sqlite_*') THEN schema_version ELSE -1 END "
        "FROM pragma_schema_version";
    sqlite3_stmt *version=NULL;
    gint64 n=-2;
    if (sqlite3_prepare_v2(current->db,sql,-1,&version,NULL)==SQLITE_OK && sqlite3_step(version)==SQLITE_ROW)
        n=sqlite3_column_int64(version,0);
    if (n < -1) failure(out,current->db);
    sqlite3_finalize(version);
    return n;
}
int64_t db_previous(void) { return current->previous; }
void db_remember(int64_t before) { current->previous=before; }
int db_backup(void) {
    recovery_copy(current,out);
    return !get(out,"error");
}
void db_changes(void) { set(out,"result",summary(current->db)); }
void db_exec(void) {
    const char *sql=string(get(in,"sql"));
    if (!sql) return problem(out,"Missing SQL statement.");
    if (db_control(sql)) db_changes();
}

int db_prepare(void) {
    const char *sql=string(get(in,"sql"));
    if (!sql) { problem(out,"Missing SQL statement."); return 0; }
    stmt=g_hash_table_lookup(current->statements,sql);
    if (!stmt) {
        const char *tail;
        if (sqlite3_prepare_v3(current->db,sql,-1,SQLITE_PREPARE_PERSISTENT,&stmt,&tail)!=SQLITE_OK) {
            failure(out,current->db);
            return 0;
        }
        while (g_ascii_isspace(*tail)) ++tail;
        if (!stmt || *tail) {
            sqlite3_finalize(stmt);
            stmt=NULL;
            problem(out,"Expected one SQL statement.");
            return 0;
        }
        if (g_hash_table_size(current->statements)>=128) g_hash_table_remove_all(current->statements);
        g_hash_table_insert(current->statements,g_strdup(sql),stmt);
    }
    return bind_all(stmt,get(in,"args"),out);
}
int db_readonly(void) { return sqlite3_stmt_readonly(stmt); }
int db_step(void) {
    int rc=sqlite3_step(stmt);
    if (rc==SQLITE_ROW) return 1;
    if (rc==SQLITE_DONE) return 0;
    failure(out,current->db);
    return -1;
}
void db_list(void) { set(out,"result",json_object_new_array()); }
void db_row(int values,int single) {
    Json *row=read_row(stmt,values);
    if (single) set(out,"result",row);
    else json_object_array_add(get(out,"result"),row);
}
char *storage_finish(void) {
    if (stmt) {
        sqlite3_reset(stmt);
        sqlite3_clear_bindings(stmt);
        stmt=NULL;
    }
    if (current) {
        set(out,"active",json_object_new_boolean(!sqlite3_get_autocommit(current->db)));
        if (sqlite3_get_autocommit(current->db)) current->previous=-2;
        current=NULL;
    }
    if (get(out,"error")) json_object_object_del(out,"result");
    else if (!get(out,"result")) set(out,"result",NULL);
    char *result=g_strdup(json_object_to_json_string_ext(out, JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE));
    json_object_put(out);
    json_object_put(in);
    out=in=NULL;
    return result;
}
