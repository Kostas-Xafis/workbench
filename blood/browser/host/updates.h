#pragma once
#include "host.h"

void updates_init(void);
void updates_command(const char *name, Json *args, Reply r);
void updates_close(void);
