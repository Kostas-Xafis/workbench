#pragma once
#include "host.h"

// The private frame socket exists only for opt-in Linux sessions.
char *surface_open(const char *root);
void surface_close(void);
void surface_offer(Json *options);
GdkPixbuf *surface_read(Json *event, gboolean *stale);
