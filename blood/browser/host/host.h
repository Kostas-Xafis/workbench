#pragma once
#include <gtk/gtk.h>
#include <json-c/json.h>
typedef struct json_object Json;
typedef struct { gint64 context, id; } Reply;
extern GtkWidget *host_window;
extern const char *host_exe, *host_dir, *host_profile, *host_origin, *host_socket;
extern Json *host_info;
extern double host_level;
void host_eval(const char *script);
void host_emit(const char *name, Json *value); // consumes value
void host_reply(Reply r, Json *value); // consumes value
void host_reject(Reply r, const char *error);
void host_go(const char *target);
void host_zoom(double level);
void host_lan(gboolean enabled);
void host_quit(void);
void host_insert(const char *text);
gboolean host_write(const char *path, const char *data);
static inline Json *jget(Json *obj,const char *key){return json_object_object_get(obj,key);}
static inline const char *jstr(Json *obj,const char *key){Json *x=jget(obj,key);return json_object_is_type(x,json_type_string)?json_object_get_string(x):"";}
static inline const char *js(Json *obj){return json_object_to_json_string_ext(obj, JSON_C_TO_STRING_PLAIN);}
gint64 host_context(void);
gboolean host_current(Reply r);
gboolean host_upgrade(const char *executable);
void host_send(const char *method, Json *params);
