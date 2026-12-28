#pragma once
#include <sqlite3.h>
// Keep the native handle alive after the migration, until storage_close().
sqlite3 *storage_begin(void);
int storage_end(void);
int db_control(const char *sql);
void db_fail(const char *message);
// The Blood loop runs one statement between load and finish. The returned
// envelope excludes the trailing newline and is released with g_free.
void storage_load(const char *request);
char *storage_finish(void);
void storage_close(void);
