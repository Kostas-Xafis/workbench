// Parameterized queries for the native board bindings. Neither statements
// nor connection handles cross the HTTP boundary.
#include "board.h"
#include <stdarg.h>

enum Result { FIRST, ALL, CHANGES };
static Json *query(const char *sql,va_list args,enum Result kind,int *changes) {
    sqlite3_stmt *st=NULL;
    if (sqlite3_prepare_v2(board.db,sql,-1,&st,NULL)!=SQLITE_OK) goto error;
    for (int i=1;i<=sqlite3_bind_parameter_count(st);i++) {
        const char *value=va_arg(args,const char *);
        if (sqlite3_bind_text(st,i,value,-1,SQLITE_STATIC)!=SQLITE_OK) goto error;
    }
    Json *result=kind==ALL ? json_object_new_array() : NULL;
    int rc;
    while ((rc=sqlite3_step(st))==SQLITE_ROW) {
        if (kind==CHANGES || (kind==FIRST && result)) continue;
        Json *row=json_object_new_object();
        for (int i=0;i<sqlite3_column_count(st);i++) {
            Json *cell=NULL;
            switch (sqlite3_column_type(st,i)) {
            case SQLITE_INTEGER: cell=json_object_new_int64(sqlite3_column_int64(st,i)); break;
            case SQLITE_FLOAT: cell=json_object_new_double(sqlite3_column_double(st,i)); break;
            case SQLITE_TEXT: {
                const char *text=(const char *)sqlite3_column_text(st,i);
                cell=json_object_new_string_len(text,sqlite3_column_bytes(st,i));
                break;
            }
            default: break; // Read binary data only via explicit attachment handlers.
            }
            json_object_object_add(row,sqlite3_column_name(st,i),cell);
        }
        if (kind==FIRST) {
            result=row;
            if (sqlite3_stmt_readonly(st)) { rc=SQLITE_DONE; break; }
        } else json_object_array_add(result,row);
    }
    if (rc!=SQLITE_DONE) { json_object_put(result); goto error; }
    if (changes) *changes=sqlite3_changes(board.db);
    sqlite3_finalize(st);
    return result;
error:
    if (sqlite3_errcode(board.db)==SQLITE_ERROR)
        g_printerr("Board SQL: %s\n",sqlite3_errmsg(board.db));
    sqlite3_finalize(st);
    return NULL;
}
Json *rows_sql(const char *sql,...) {
    va_list args;
    va_start(args,sql);
    Json *rows=query(sql,args,ALL,NULL);
    va_end(args);
    return rows;
}
Json *one_sql(const char *sql,...) {
    va_list args;
    va_start(args,sql);
    Json *row=query(sql,args,FIRST,NULL);
    va_end(args);
    return row;
}
int run_sql(const char *sql,...) {
    int changes=-1;
    va_list args;
    va_start(args,sql);
    query(sql,args,CHANGES,&changes);
    va_end(args);
    return changes;
}
