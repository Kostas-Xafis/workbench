#pragma once
#include "board.h"

void access_filter(Json *body,int status);
void access_cleanup(void);

// The declarations below are private to the Access bindings.
#ifdef ACCESS_INTERNAL
#include <string.h>
#define OWNER "kostas"
#define OWNER_NAME "Konstantinos"
#define SAME(a,b) (!strcmp((a),(b)))
#define OBJ() json_object_new_object()
#define ARR() json_object_new_array()
#define SET json_object_object_add
#define GET json_object_object_get
#define STR json_object_new_string
#define ADD json_object_array_add
#define BOOL json_object_new_boolean
#define NUM json_object_new_int64
#define DEL json_object_put
#define KEEP json_object_get
#define EACH(a,i) for (size_t i=0; (a) && i<json_object_array_length(a); ++i)
#define AT json_object_array_get_idx
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)
const char *access_device_id(void);
char *access_label(void);
char *access_owner_name(void);
void access_reset_scope(void);
void access_clear_devices(void);
void access_clear_peers(void);
void access_delay(int code,const char *message);
int access_relevant(const char *person,const char *project);
#endif
