#pragma once

// Called on the Blood host's GLib main context. Both directions use one
// borrowed JSON string (no newline). The sender copies it before returning.
void http_send(const char *json);
int http_open(int port, int lan);
void http_reply(const char *json);
void http_close(void);
