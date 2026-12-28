#pragma once
#include "host.h"

void transfer_init(void);
void transfer_gesture(void);
gboolean transfer_require(void);
void transfer_paste(void);
void transfer_command(const char *name, Json *args, Reply r);
void transfer_close(void);
