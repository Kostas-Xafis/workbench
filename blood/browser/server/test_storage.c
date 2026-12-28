// Launch the shared database tests with the same private fd as the desktop.
#include "storage.h"
#include <assert.h>
#include <glib.h>
#include <json-c/json.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

// Shared test suites create separate board files at runtime. Select only
// files below this harness's disposable home before each open. The production
// process pins one WB_DB for its lifetime and never receives this override.
static void use_fixture(const char *line) {
    struct json_object *msg = json_tokener_parse(line);
    const char *path = json_object_get_string(json_object_object_get(msg,"file"));
    if (path) {
        const char *home = g_getenv("WB_STORAGE_TEST");
        g_autofree char *root = g_strconcat(home,"/",NULL);
        g_autofree char *canonical = g_canonicalize_filename(path,NULL);
        assert(home && !strcmp(g_getenv("HOME"),home));
        assert(!strcmp(canonical,path) && g_str_has_prefix(path,root));
        assert(g_setenv("WB_DB",path,TRUE));
    }
    json_object_put(msg);
}

static FILE *input;
static pid_t pid;
static int pair[2];
static gboolean fixture;
static char *line;
static size_t size;

void fixture_open(const char *file,size_t length,int shared) {
    fixture=shared;
    g_autofree char *path=g_strndup(file,length);
    assert(socketpair(AF_UNIX,SOCK_STREAM,0,pair)==0);
    pid=fork();
    assert(pid>=0);
    if (!pid) {
        close(pair[0]);
        assert(dup2(pair[1],3)==3);
        if (pair[1]!=3) close(pair[1]);
        if (fixture) execlp("bun","bun","test",path,NULL);
        else execlp("node","node",path,NULL);
        _exit(127);
    }
    close(pair[1]);
    input=fdopen(pair[0],"r");
    assert(input);
}
int fixture_next(void) {
    if (getline(&line,&size,input)<0) return 0;
    if (fixture) use_fixture(line);
    storage_load(line);
    return 1;
}
void fixture_reply(void) {
    char *reply=storage_finish();
    assert(dprintf(pair[0],"%s\n",reply)>0);
    g_free(reply);
}
int fixture_close(void) {
    int status;
    free(line);
    fclose(input);
    storage_close();
    assert(waitpid(pid,&status,0)==pid);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
