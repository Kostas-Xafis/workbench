#pragma once
#include <gio/gio.h>
#include <json-c/json.h>
typedef struct json_object Json;
extern const char *helper_db, *helper_name;
char *local_path(const char *board_path);
char *board_path(const char *local);
void helper_send(Json *msg); // takes ownership from any thread
Json *cloud_call(const char *method,const char *path,Json *body,GError **err);
