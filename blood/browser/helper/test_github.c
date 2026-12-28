// No external commands. A fake GitHub CLI exercises the helper's wire format.
#include "jobs.h"
#include <stdarg.h>

#define ITEM "wb-" "az99"
#define SECOND "wb-" "23jb"
static gint views;
static int exit_status;
static gboolean malformed;
static const char *repo = "github.com/acme/widgets";

char *remote_of(const char *dir) { return g_strdup(repo); }

char *command(const char *dir,const char *tool,...) {
    va_list args;
    va_start(args,tool);
    const char *action = va_arg(args,const char *);
    va_end(args);
    if (!strcmp(tool,"git")) {
        g_assert_cmpstr(action,==,"log");
        return g_strdup("aabbcc\037aabb\0372026-01-02\037Subject " ITEM
                        "\037Body WB-" "AZ99 and " SECOND "\036\n"
                        "aabbdd\037aabd\0372026-01-03\037Ignored wb-" "0abc\037\036");
    }
    g_assert_cmpstr(action,==,"pr");
    return g_strdup("[{\"number\":7,\"title\":\"Fix\",\"body\":\"Private " ITEM "\","
                    "\"headRefName\":\"review/" SECOND "/" ITEM "\",\"isDraft\":true,"
                    "\"reviewDecision\":\"APPROVED\",\"state\":\"OPEN\","
                    "\"statusCheckRollup\":[{\"status\":\"QUEUED\"},{\"conclusion\":\"failure\"}]}]");
}

static char *execute(const char *dir,const char *tool,const char *objects,const char *alternate,
                     int *status,va_list args) {
    g_assert_cmpstr(va_arg(args,const char *),==,"run");
    const char *action = va_arg(args,const char *);
    if (!strcmp(action,"list")) {
        g_assert_cmpstr(va_arg(args,const char *),==,"-R");
        g_assert_cmpstr(va_arg(args,const char *),==,"acme/widgets");
        g_assert_cmpstr(va_arg(args,const char *),==,"--limit");
        g_assert_cmpstr(va_arg(args,const char *),==,"30");
        *status = exit_status;
        if (exit_status) return NULL;
        if (malformed) return g_strdup("{}");
        g_autoptr(Json) list = ARR();
        for (int i = 1; i <= 8; i++) {
            Json *r = OBJ();
            SET(r,"status",STR(i == 8 ? "completed" : "in_progress"));
            SET(r,"databaseId",INT(i));
            g_autofree char *start = g_strdup_printf("2026-01-02T00:00:%02dZ",i);
            SET(r,i % 2 ? "createdAt" : "startedAt",STR(start));
            PUSH(list,r);
        }
        return g_strdup(json(list));
    }
    g_assert_cmpstr(action,==,"view");
    gint64 id = g_ascii_strtoll(va_arg(args,const char *),NULL,10);
    g_assert_cmpint(id,>=,2);
    g_assert_cmpint(id,<=,7);
    g_atomic_int_inc(&views);
    if (id == 2) return NULL;
    if (id == 3) return g_strdup("{\"jobs\":[]}");
    return g_strdup("{\"jobs\":[{\"name\":\"Build\",\"steps\":[{\"status\":\"completed\"},"
                    "{\"status\":\"in_progress\",\"name\":\"Make\"}]}]}");
}
#include "github.inc"

int main(void) {
    g_autoptr(Json) links = code_links("/demo");
    g_assert_cmpint(json_object_object_length(links),==,2);
    g_assert_null(strstr(json(links),"Private"));
    Json *first = GET(links,"az99"), *second = GET(links,"23jb");
    g_assert_cmpuint(length(GET(first,"commits")),==,1);
    g_assert_cmpuint(length(GET(first,"prs")),==,1);
    g_assert_cmpstr(str(AT(GET(first,"commits"),0),"url"),==,"https://github.com/acme/widgets/commit/aabbcc");
    g_assert_cmpstr(str(AT(GET(second,"prs"),0),"checks"),==,"failing");
    g_assert_cmpstr(str(AT(GET(second,"prs"),0),"review"),==,"APPROVED");
    g_assert_true(json_object_get_boolean(GET(AT(GET(first,"prs"),0),"draft")));

    g_autoptr(Json) result = gh_runs("/demo","widgets");
    Json *steps = GET(result,"steps");
    g_assert_cmpuint(length(GET(result,"runs")),==,8);
    g_assert_cmpint(NUM(GET(AT(GET(result,"runs"),0),"databaseId")),==,1);
    g_assert_cmpstr(str(result,"repo"),==,"acme/widgets");
    g_assert_cmpint(views,==,6);
    g_assert_cmpint(json_object_object_length(steps),==,5);
    g_assert_null(GET(steps,"2"));
    g_assert_null(GET(GET(steps,"3"),"progress"));
    g_assert_cmpstr(str(GET(steps,"7"),"step"),==,"Build · Make");
    g_assert_cmpfloat(json_object_get_double(GET(GET(steps,"4"),"progress")),==,0.5);

    int codes[] = {4,124,127,1,0};
    const char *why[] = {"signed-out","gh took too long to answer","no-gh","gh exited with 1",
                         "gh's answer wasn't a list of runs"};
    malformed = TRUE;
    for (guint i = 0; i < G_N_ELEMENTS(codes); i++) {
        exit_status = codes[i];
        g_autoptr(Json) failed = gh_runs("/demo","widgets");
        g_assert_cmpstr(str(failed,"error"),==,why[i]);
        g_assert_cmpuint(length(GET(failed,"runs")),==,0);
    }
    repo = "other.example/acme/widgets";
    g_autoptr(Json) local = code_links("/demo");
    g_assert_cmpuint(length(GET(GET(local,"az99"),"prs")),==,0);
    g_assert_cmpstr(str(AT(GET(GET(local,"az99"),"commits"),0),"url"),==,"");
    g_autoptr(Json) skipped = gh_runs("/demo","widgets");
    g_assert_null(GET(skipped,"error"));
    g_assert_cmpstr(str(skipped,"repo"),==,"");
    g_print("Verified local code links, pull request checks and GitHub job summaries using mock commands.\n");
    return 0;
}
