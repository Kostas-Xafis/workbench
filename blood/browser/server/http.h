#pragma once
#include <json-c/json.h>

// Both calls take borrowed events on the GTK-independent server main context.
void http_send(struct json_object *event);
int http_open(int port, int lan);
void http_reply(struct json_object *event);
void http_close(void);
