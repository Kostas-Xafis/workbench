#pragma once
#include <gio/gio.h>
#include <json-c/json.h>
#include <libsoup/soup.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef struct json_object Json;
#define JSON(o) json_object_to_json_string_ext(o, JSON_C_TO_STRING_PLAIN | JSON_C_TO_STRING_NOSLASHESCAPE)
#define add json_object_object_add
#define get json_object_object_get
#define string json_object_new_string
#define flag json_object_new_boolean
#define number json_object_new_int
#define is_true(o) json_object_get_boolean(o)
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)

enum { CLOUD = 1, LOCAL, EXPLICIT };
enum { REQUEST = 1, CHECK, LAN_OFF, LAN_ON, INVALID, CONFIRM, RESPONSE };
extern const char *gateway_socket;
extern const char *gateway_origin;
extern char *gateway_cookie;
extern gboolean blocked;
int gw_pairing(void);
void gw_block(int changed);
int gw_ping(void);
int gw_owned(void);
void gw_stop(void);
void gw_announce(int result);
int gateway_error(const char *text);
char *profile_id(const char *database, const char *origin, const char *device);
void queue_control(int code);
void close_peers(void);
void close_relay(void);
