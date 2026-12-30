// Database operations for the local Jobs and Agents views. The server
// shares only process handling with the helper. Runs remain on this board.
#include "board.h"
#include "jobs.h"
#include "agents.h"
#include <math.h>

#define EQ(a,b) (!strcmp((a),(b)))
#define VAL(k) field(board.body,(k))
#define HAS(k) json_object_object_get_ex(board.body,(k),NULL)
#define BAD(msg) return respond_error(400,(msg))
#define FAIL(msg) return respond_error(500,(msg))
#define DEL json_object_object_del

extern int items_agent_answer(const char *id,int object);
char *activity_resume(const char *command, Json *starts);
const char *activity_command(Json *spec,int variant,Json *prefs);
static void activity_control(int action);
static void deliver_queued(const char *id);
extern const char *access_device_id(void);
extern Json *items_full(const char *id);
int activity_approved(const char *command);
int activity_consent(const char *project,const char *folder,int set);
void activity_ask(const char *command);
static gboolean local_tag(Json *run);
extern Json *repo_state(const char *slug);

static uint64_t copy(char *p,size_t cap,const char *s) {
    size_t n=strlen(s);
    if (n>cap) return 0;
    memcpy(p,s,n);
    return n;
}
uint64_t activity_path(char *p,size_t cap) { return copy(p,cap,board.path); }
uint64_t activity_method(char *p,size_t cap) { return copy(p,cap,board.method); }
static gboolean phone_controls(void) {
    if (!EQ(board.person,"kostas") || !*access_device_id()) return FALSE;
    g_autoptr(Json) prefs=catalog_preferences();
    return json_object_get_boolean(GET(prefs,"agents.phone"));
}
int activity_trusted(void) {
    if (!EQ(board.person,"kostas")) return 0;
    if (board_only()) return 1;
    if (!phone_controls() || EQ(board.path,"/api/runs/test") || g_str_has_suffix(board.path,"/desktop")) return 0;
    return !EQ(VAL("mode"),"danger-full-access") && !EQ(field(GET(board.body,"choices"),"mode"),"danger-full-access") &&
        !EQ(VAL("mode"),"bypassPermissions") && !EQ(field(GET(board.body,"choices"),"mode"),"bypassPermissions");
}
void activity_refuse(int status) {
    respond_error(status,status==403?"Use the local board page for this operation.":
        status==405?"Method not allowed.":"No such agent operation.");
}

static char *clip(const char *raw,int n) {
    return g_utf8_substring(raw,0,MIN(n,g_utf8_strlen(raw,-1)));
}
static char *line(const char *raw,int n) {
    g_autoptr(GRegex) ansi=g_regex_new("\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b\\][^\\x07]*\\x07",0,0,NULL);
    g_autoptr(GRegex) spaces=g_regex_new("[\\x00-\\x1f\\x7f\\s]+",0,0,NULL);
    g_autofree char *uncolored=g_regex_replace_literal(ansi,raw,-1,0,"",0,NULL);
    g_autofree char *flat=g_regex_replace_literal(spaces,uncolored,-1,0," ",0,NULL);
    return clip(g_strstrip(flat),n);
}
static char *segment(const char *prefix,const char *suffix) {
    if (!g_str_has_prefix(board.path,prefix)) return NULL;
    const char *s=board.path+strlen(prefix);
    size_t n=strcspn(s,"/");
    return n && EQ(s+n,suffix)?g_strndup(s,n):NULL;
}
static Json *item(const char *id) {
    if (!id || !*id) return NULL;
    if (*id=='#') id++;
    if (!g_ascii_strncasecmp(id,"wb-",3)) id+=3;
    return one_sql("SELECT * FROM items WHERE ref=lower(?1) OR CAST(id AS TEXT)=?1 ORDER BY ref=lower(?1) DESC LIMIT 1",id);
}
static char *since(void) {
    g_autoptr(Json) r=one_sql("SELECT datetime(coalesce(nullif(?,''),datetime('now','-1 day'))) AS t",param("since"));
    return r && *field(r,"t")?copy_text(r,"t"):NULL;
}

#include "activity_jobs.h"
#include "activity_runs.h"
#include "activity_agents.h"
