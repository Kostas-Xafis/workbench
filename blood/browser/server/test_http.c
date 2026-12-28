#include "http.h"
#include <stdio.h>
#include <glib-unix.h>
#include <unistd.h>
#include <signal.h>
static GMainLoop *loop;
void http_send(struct json_object *msg) {
    puts(json_object_to_json_string_ext(msg, JSON_C_TO_STRING_PLAIN));
    fflush(stdout);
}
static gboolean input(int fd, GIOCondition condition, gpointer data) {
    static GString *buffer;
    if (!buffer) buffer = g_string_new(NULL);
    char bytes[65536];
    ssize_t n = read(fd, bytes, sizeof bytes);
    if (n <= 0) {
        g_main_loop_quit(loop);
        g_string_free(buffer, TRUE);
        return G_SOURCE_REMOVE;
    }
    int start = 0;
    for (int i = 0; i < n; i++) {
        if (bytes[i] != '\n') continue;
        g_string_append_len(buffer, bytes + start, i - start);
        struct json_object *reply = json_tokener_parse(buffer->str);
        http_reply(reply);
        json_object_put(reply);
        g_string_truncate(buffer, 0);
        start = i+1;
    }
    g_string_append_len(buffer, bytes + start, n - start);
    return G_SOURCE_CONTINUE;
}
int main(void) {
    signal(SIGPIPE, SIG_IGN);
    loop = g_main_loop_new(NULL,FALSE);
    int assigned = http_open(0,0);
    if (assigned < 1) return 1;
    printf("%d\n",assigned);
    fflush(stdout);
    g_unix_fd_add(STDIN_FILENO, G_IO_IN|G_IO_HUP|G_IO_ERR, input, NULL);
    g_main_loop_run(loop);
    http_close();
    g_main_loop_unref(loop);
    return 0;
}
