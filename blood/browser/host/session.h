#pragma once
#include "host.h"

typedef struct { GPid pid; int input, output; } Child;
extern Child engine, gateway;
gboolean session_start(int mode, GError **error);
void session_stop(void);
