#pragma once
#include "host.h"

// Register before spawning the gateway. A second launch activates the owner.
gboolean desk_existing(gboolean hidden);
int desk_launcher(gboolean install);
void desk_init(gboolean hidden);
void desk_present(void);
void desk_count(int count);  // negative if the board is unreachable
void desk_update(const char *version);
void desk_lan(gboolean enabled);
void desk_command(const char *name, Json *args, Reply r);
void desk_adjust(int step);
void desk_close(void);
gboolean desk_upgrade(const char *executable);
void input_init(GtkWidget *area);
void input_cancel_move(void);
void input_begin_move(void);
