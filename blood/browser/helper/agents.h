#pragma once
#include "helper.h"

// Called on worker threads. Replies transfer ownership to the caller.
void agents_init(void);
Json *agent_job(const char *kind, Json *payload, GError **error);
void agents_message(Json *message);
void agents_follow(void);
void agents_stop(void);
