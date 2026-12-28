#pragma once
#include <glib.h>
#include <json-c/json.h>
#include <sqlite3.h>
typedef struct json_object Json;

// Borrowed until the current event returns. The server is single-threaded.
typedef struct {
    sqlite3 *db;
    int port, demo, lan;
    const char *person, *author, *device;
    int guest;
    gint64 id;
    Json *event, *body;
    Json *result;
    int capturing, code;
    const char *path, *method, *ip;
} Board;
extern Board board;
const char *header(const char *name);  // "" for absent
const char *param(const char *name);   // "" for absent
const char *field(Json *obj, const char *key); // "" for null or absent
void set_header(const char *name, const char *value);
void respond(int status, Json *value); // consumes value; NULL for empty
void respond_error(int status, const char *message);
void respond_bytes(int status, const char *type, const void *data, gsize size);
void send_event(Json *envelope); // raw http_reply or emulator, consumes envelope
Json *envelope(const char *type, gint64 id); // new owned
// SQL helpers, positional text bindings; NULL is SQL NULL. No varargs terminator.
Json *rows_sql(const char *sql, ...); // owned array of objects, NULL for error
Json *one_sql(const char *sql, ...);  // owned object or NULL
int run_sql(const char *sql, ...);    // changes or -1 on failure
// Generated at build time.
extern const char *app_version;

int local_read(void);
int board_only(void);
Json *catalog_presets(void);
Json *catalog_preferences(void);
void access_report(GString *html);
Json *external_workflows(const char *since);
void external_pulls(Json *out);
