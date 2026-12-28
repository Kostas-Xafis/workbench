#pragma once
// The Blood loop runs one statement between load and finish. The returned
// envelope excludes the trailing newline and is released with g_free.
void storage_load(const char *request);
char *storage_finish(void);
void storage_close(void);
