#pragma once
#include "helper.h"
#include <string.h>
#define OBJ() json_object_new_object()
#define ARR() json_object_new_array()
#define STR(s) json_object_new_string(s)
#define INT(n) json_object_new_int64(n)
#define BOOL(v) json_object_new_boolean(v)
#define NUM(v) json_object_get_int64(v)
#define DBL(v) json_object_new_double(v)
#define GET(o,k) json_object_object_get(o,k)
#define SET(o,k,v) json_object_object_add(o,k,v)
#define PUSH(a,x) json_object_array_add(a,x)
#define AT(a,i) json_object_array_get_idx(a,i)
#define REF(o) json_object_get(o)
#define EACH(a,i) for (size_t i=0, i##_len=length(a); i<i##_len; i++)
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)
static inline size_t length(Json *a) { return json_object_is_type(a,json_type_array) ? json_object_array_length(a) : 0; }
static inline const char *text(Json *v) {
    if (!json_object_is_type(v,json_type_string)) return "";
    const char *s = json_object_get_string(v);
    return strlen(s)==(size_t)json_object_get_string_len(v) ? s : "";
}
static inline const char *str(Json *v, const char *key) { return text(GET(v,key)); }
static inline const char *json(Json *v) { return json_object_to_json_string_ext(v,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE); }
static inline char *copy_text(Json *v, const char *key) { return g_strdup(str(v,key)); }
static inline Json *error_msg(GError **e, const char *msg) {
    g_set_error_literal(e,G_IO_ERROR,G_IO_ERROR_FAILED,msg);
    return NULL;
}
Json *discover(Json *projects);
Json *folder_job(const char *kind,Json *data,GError **err);
Json *repository_job(const char *kind,Json *data,GError **err);
Json *usage_job(const char *kind,Json *data,GError **err);
char *command(const char *folder, const char *tool, ...) G_GNUC_NULL_TERMINATED;
char *remote_of(const char *dir);
static inline gboolean within(const char *p,const char *prefix) {
    return *prefix && g_str_has_prefix(p,prefix) && (!p[strlen(prefix)] || p[strlen(prefix)]=='/');
}
