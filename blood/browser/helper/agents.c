// Desktop-only implementation of the helper's Linux run and tracker protocol.
// Agent processes survive a helper restart. Never treat a remote pid, path,
// shell fragment or environment key as evidence that an action is authorized.
#include "agents.h"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json, json_object_put)

static GMutex runs_lock;
static GHashTable *runs;
// A Stop may arrive while the command awaits local approval. Keep it through the approval timeout.
static GHashTable *cancelled;
static char *run_dir, *policy_file;
static gint stopping;

static inline Json *field(Json *o, const char *key) { return json_object_object_get(o,key); }
static inline Json *obj(void) { return json_object_new_object(); }
static inline Json *arr(void) { return json_object_new_array(); }
static inline Json *num(gint64 n) { return json_object_new_int64(n); }
static inline Json *str(const char *s) { return json_object_new_string(s ? s : ""); }
static inline Json *yes(gboolean b) { return json_object_new_boolean(b); }
static inline Json *ref(Json *o) { return json_object_get(o); }
static inline void put(Json *o, const char *k, Json *v) { json_object_object_add(o,k,v); }
static inline void add(Json *a, Json *v) { json_object_array_add(a,v); }
static inline guint len(Json *a) { return json_object_is_type(a,json_type_array) ? json_object_array_length(a) : 0; }
static inline Json *at(Json *a, guint n) { return json_object_array_get_idx(a,n); }
static inline const char *json(Json *o) {
    return json_object_to_json_string_ext(o, JSON_C_TO_STRING_PLAIN | JSON_C_TO_STRING_NOSLASHESCAPE);
}
static const char *string(Json *v) {
    if (!json_object_is_type(v,json_type_string)) return NULL;
    const char *s = json_object_get_string(v);
    return g_utf8_validate(s,json_object_get_string_len(v),NULL) ? s : NULL;
}
static const char *text(Json *o, const char *k) {
    const char *s = string(field(o,k));
    return s ? s : "";
}
static gint64 integer(Json *o, const char *k) {
    Json *v = field(o,k);
    return json_object_is_type(v,json_type_int) ? json_object_get_int64(v) : 0;
}
static gboolean flag(Json *o, const char *k) {
    Json *v = field(o,k);
    return json_object_is_type(v,json_type_boolean) && json_object_get_boolean(v);
}
static Json *parse(const char *s) {
    if (!s || !*s) return NULL;
    struct json_tokener *t = json_tokener_new();
    json_tokener_set_flags(t,JSON_TOKENER_VALIDATE_UTF8);
    size_t n = strlen(s);
    Json *v = json_tokener_parse_ex(t,s,n+1);
    if (json_tokener_get_parse_end(t) < n) { json_object_put(v); v = NULL; }
    json_tokener_free(t);
    return v;
}
static gboolean contains(Json *a, const char *s) {
    for (guint i = 0; i < len(a); i++) if (!g_strcmp0(s,string(at(a,i)))) return TRUE;
    return FALSE;
}
static Json *problem(GError **error, const char *message) {
    g_set_error_literal(error,G_IO_ERROR,G_IO_ERROR_FAILED,message);
    return NULL;
}
static char *cut(const char *s, glong n) {
    if (g_utf8_strlen(s,-1) <= n) return g_strdup(s);
    return g_utf8_substring(s,0,n);
}

#include "agents.policy.inc"
#include "agents.trackers.inc"
#include "agents.logs.inc"

static gboolean private_run_dir(void) {
    struct stat st;
    return run_dir && g_path_is_absolute(run_dir) && !g_mkdir_with_parents(run_dir,0700) &&
           !g_lstat(run_dir,&st) && S_ISDIR(st.st_mode) && st.st_uid == geteuid() && !(st.st_mode & 0077);
}

static char *resume_cwd(const char *session) {
    if (!g_uuid_string_is_valid(session)) return NULL;
    const char *config = g_getenv("CLAUDE_CONFIG_DIR");
    g_autofree char *root = config ? g_build_filename(config,"projects",NULL) :
                                    g_build_filename(g_get_home_dir(),".claude","projects",NULL);
    g_autoptr(GDir) projects = g_dir_open(root,0,NULL);
    if (!projects) return NULL;
    g_autofree char *filename = g_strconcat(session,".jsonl",NULL);
    const char *entry;
    while ((entry = g_dir_read_name(projects))) {
        g_autofree char *path = g_build_filename(root,entry,filename,NULL);
        int fd = open(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
        if (fd < 0) continue;
        struct stat st;
        g_autofree char *buf = g_malloc(256*1024+1);
        ssize_t n = !fstat(fd,&st) && S_ISREG(st.st_mode) ? read(fd,buf,256*1024) : -1;
        close(fd);
        if (n <= 0) continue;
        buf[n] = 0;
        g_auto(GStrv) lines = g_strsplit(buf,"\n",-1);
        for (char **s = lines; *s; s++) {
            if (!strstr(*s,"\"cwd\"")) continue;
            g_autoptr(Json) record = parse(*s);
            const char *cwd = text(record,"cwd");
            if (g_path_is_absolute(cwd) && g_file_test(cwd,G_FILE_TEST_IS_DIR)) return g_strdup(cwd);
        }
    }
    return NULL;
}

static char *run_cwd(Json *spec) {
    g_autofree char *cwd = resume_cwd(text(spec,"resume"));
    if (cwd && (!*text(spec,"cwd") || !strcmp(text(spec,"cwd"),text(spec,"folder")))) return g_steal_pointer(&cwd);
    const char *keys[] = {"cwd","folder"};
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++) {
        if (i && *text(spec,"resume") && *text(spec,"cwd")) break;
        const char *folder = text(spec,keys[i]);
        if (!*folder) continue;
        g_autofree char *local = local_path(folder);
        if (local && g_path_is_absolute(local) && g_file_test(local,G_FILE_TEST_IS_DIR))
            return g_steal_pointer(&local);
    }
    return NULL;
}

static char *user_line(const char *s) {
    g_autoptr(Json) msg = obj();
    Json *content = obj();
    put(msg,"type",str("user"));
    put(content,"role",str("user"));
    put(content,"content",str(s));
    put(msg,"message",content);
    put(msg,"parent_tool_use_id",NULL);
    return g_strdup(json(msg));
}

static char **run_env(Run *r, Json *vars, gboolean tell) {
    char **env = environment();
    const char *nested[] = {
        "CLAUDECODE","CLAUDE_CODE_ENTRYPOINT","CLAUDE_CODE_SSE_PORT","CLAUDE_CODE_HOST_SESSION_ID",
        "CLAUDE_CODE_SESSION_ID","CLAUDE_CODE_CHILD_SESSION","CLAUDE_CODE_CHILD_NOTES_DIR",
        "CLAUDE_CODE_SESSION_ATTENDED","CLAUDE_CODE_MESSAGING_SOCKET","CLAUDE_CODE_MESSAGING_TOKEN",
        "CLAUDE_CODE_SIMPLE","CLAUDE_CODE_DISABLE_CRON","CLAUDE_PID","CLAUDE_EFFORT","WB_AUTHOR",
        "WB_RUN_EXIT","WB_RUN_IN","WB_RUN_FIRST","WB_BROWSER_SOCKET","WB_HELPER_ASK",NULL
    };
    for (int i=0; nested[i]; i++) env = g_environ_unsetenv(env,nested[i]);
    for (guint i=0; env[i];) {
        if (g_str_has_prefix(env[i],"CLAUDE_AGENT_SDK_") || g_str_has_prefix(env[i],"CLAUDE_DESKTOP_")) {
            g_autofree char *key = g_strndup(env[i],strcspn(env[i],"="));
            env = g_environ_unsetenv(env,key);
        } else i++;
    }
    const char *keys[] = {"WB_PROMPT","WB_ITEM","WB_TITLE","WB_PROJECT","WB_SESSION","WB_RESUME","WB_RUN","WB_KIND",NULL};
    for (int i=0; keys[i]; i++) {
        const char *value = string(field(vars,keys[i]));
        env = value ? g_environ_setenv(env,keys[i],value,TRUE) : g_environ_unsetenv(env,keys[i]);
    }
    env = g_environ_setenv(env,"WB_RUN_EXIT",r->exit,TRUE);
    if (tell) {
        g_autofree char *first = user_line(text(vars,"WB_PROMPT"));
        env = g_environ_setenv(env,"WB_RUN_IN",r->in,TRUE);
        env = g_environ_setenv(env,"WB_RUN_FIRST",first,TRUE);
    }
    return env;
}

static gpointer can_scope(gpointer data) {
    if (!g_strcmp0(g_getenv("WB_RUNS_SCOPE"),"0") ||
        !g_file_test("/usr/bin/systemd-run",G_FILE_TEST_IS_EXECUTABLE)) return NULL;
    char *argv[] = {"/usr/bin/systemd-run","--user","--scope","--quiet","/bin/true",NULL};
    g_auto(GStrv) env = g_get_environ();
    g_autofree char *result = capture(argv,g_get_home_dir(),env,5,NULL);
    return GINT_TO_POINTER(result != NULL);
}

#define END_INPUT "{\"type\":\"wb_end\"}"
static char *run_script(const char *command, gboolean tell) {
    const char *record = "printf '%s' \"$?\" > \"$WB_RUN_EXIT\"";
    if (!tell) return g_strconcat(command,"\n",record,NULL);
    // Keep a writer open even when the desktop goes away. Only serialized
    // user messages enter the FIFO. The private sentinel closes the stream.
    return g_strconcat(
        "wb_feed() {\n"
        "  exec 3<>\"$WB_RUN_IN\" || return 1\n"
        "  printf '%s\\n' \"$BASHPID\" > \"$WB_RUN_IN.pid\"\n"
        "  printf '%s\\n' \"$WB_RUN_FIRST\"\n"
        "  while IFS= read -r line <&3; do\n"
        "    [ \"$line\" = '" END_INPUT "' ] && return 0\n"
        "    printf '%s\\n' \"$line\"\n"
        "  done\n"
        "}\n"
        "exec 4< <(wb_feed)\n"
        "wb_feeder=$!\n",
        command," <&4\n"
        "wb_status=$?\n"
        "kill \"$wb_feeder\" 2>/dev/null\n"
        "rm -f -- \"$WB_RUN_IN\" \"$WB_RUN_IN.pid\"\n"
        "printf '%s' \"$wb_status\" > \"$WB_RUN_EXIT\"",NULL);
}

static Json *launch(Json *spec, GError **error) {
    const char *command = text(spec,"command");
    gint64 id = integer(spec,"id");
    g_autoptr(Run) r = new_run(id,text(spec,"tag"));
    Json *vars = field(spec,"vars");
    if (!r || !*command || strlen(command) > 65536 || !json_object_is_type(vars,json_type_object))
        return problem(error,"Invalid run specification.");
    const char *what = *text(spec,"resume") ? "the command that continues agents" : "the command that starts agents";
    if (!strcmp(text(field(spec,"choices"),"mode"),"bypassPermissions")) what = "the agent command in Bypass permissions mode";
    if (!strcmp(text(field(spec,"choices"),"mode"),"danger-full-access")) what = "the agent command with full access to this computer";
    if (!allowed(approval_text(spec),what,0,error)) return NULL;
    g_autofree char *cwd = run_cwd(spec);
    if (!cwd) return problem(error,"No project folder is available on this computer.");
    gboolean tell = flag(field(spec,"live"),"tell");
    g_auto(GStrv) env = run_env(r,vars,tell);
    static GOnce can = G_ONCE_INIT;
    r->scoped = GPOINTER_TO_INT(g_once(&can,can_scope,NULL));
    g_autofree char *body = run_script(command,tell);
    g_autofree char *script = g_strconcat("printf '%s' \"$$\" > \"$WB_RUN_EXIT.pid\"\n",body,NULL);
    g_autofree char *unit = g_strconcat("--unit=",r->tag,NULL);
    char *args[] = {"/usr/bin/systemd-run","--user","--scope","--quiet","--collect",unit,
                    "/bin/bash","-c",script,r->tag,NULL};
    g_autofree char *remote = board_path(cwd);
    g_autoptr(GMutexLocker) locked = g_mutex_locker_new(&runs_lock);
    if (g_atomic_int_get(&stopping)) return problem(error,"The helper is stopping.");
    if (g_hash_table_contains(cancelled,r->tag)) return problem(error,"Stop was requested before launch.");
    if (!private_run_dir()) return problem(error,"A private local run directory is required.");
    if (g_hash_table_contains(runs,&id)) return problem(error,"This run is already being followed.");
    int log = open(r->log,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
    if (log < 0) return problem(error,"Cannot create a new run log.");
    if (tell && mkfifo(r->in,0600)) {
        close(log);
        unlink(r->log);
        return problem(error,"Cannot create the input pipe.");
    }
    gboolean ok = g_spawn_async_with_fds(cwd,r->scoped ? args : args+6,env,G_SPAWN_DO_NOT_REAP_CHILD,
                                          detach,NULL,&r->pid,-1,log,log,error);
    close(log);
    if (!ok) {
        if (tell) unlink(r->in);
        unlink(r->log);
        return NULL;
    }
    r->child = TRUE;
    Json *out = obj();
    put(out,"pid",num(r->pid));
    put(out,"unit",str(r->scoped ? r->tag : ""));
    put(out,"cwd",str(remote ? remote : cwd));
    Run *owned = g_steal_pointer(&r);
    g_hash_table_insert(runs,&owned->id,owned);
    return out;
}

static int exit_code(Run *r) {
    int fd = open(r->exit,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat st;
    char buf[16] = {0};
    ssize_t n = !fstat(fd,&st) && S_ISREG(st.st_mode) && st.st_uid == geteuid() ? read(fd,buf,15) : -1;
    close(fd);
    if (n <= 0 || !g_regex_match_simple("^[0-9]{1,3}\\s*$",buf,0,0)) return -1;
    return atoi(buf);
}

static gboolean alive(Run *r) {
    if (r->pid < 2) return FALSE;
    if (r->child && waitpid(r->pid,NULL,WNOHANG) == r->pid) {
        r->child = FALSE;
        return FALSE;
    }
    if (getpgid(r->pid) != r->pid) return FALSE;
    g_autofree char *file = g_strdup_printf("/proc/%d/cmdline",r->pid);
    g_autofree char *cmdline = NULL;
    gsize n;
    if (!g_file_get_contents(file,&cmdline,&n,NULL)) return FALSE;
    // Require a workbench shell tag in its own argv slot, not a match
    // somewhere in a prompt, path or another process's command string.
    for (gsize pos=0; pos<n; pos+=strlen(cmdline+pos)+1)
        if (!strcmp(cmdline+pos,r->tag)) return TRUE;
    return FALSE;
}

static const char *write_input(Run *r, const char *line) {
    if (g_file_test(r->closed,G_FILE_TEST_EXISTS)) return "closed";
    int fd = open(r->in,O_WRONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    if (fd < 0) return "gone";
    struct stat st;
    gboolean ok = !fstat(fd,&st) && S_ISFIFO(st.st_mode) && st.st_uid == geteuid();
    g_autofree char *buffer = g_strconcat(line,"\n",NULL);
    gsize left = strlen(buffer);
    const char *p = buffer;
    gint64 deadline = g_get_monotonic_time()+G_TIME_SPAN_SECOND;
    while (ok && left && g_get_monotonic_time()<deadline) {
        ssize_t n = write(fd,p,left);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN) {
            struct pollfd poller = {fd,POLLOUT,0};
            poll(&poller,1,25);
        } else if (n <= 0) ok = FALSE;
        else { p+=n; left-=n; }
    }
    close(fd);
    return !left ? "sent" : "gone";
}

static void close_idle_input(Run *r) {
    Json *events = field(r->live,"events");
    if (!len(events) || strcmp(text(at(events,len(events)-1),"kind"),"result")) return;
    const char *option = g_getenv("WB_INPUT_IDLE_MS");
    gint64 ms = option ? g_ascii_strtoll(option,NULL,10) : 0;
    if (g_get_real_time()/1000-r->grew < (ms > 0 ? ms : 15000)) return;
    if (!strcmp(write_input(r,END_INPUT),"sent")) {
        int fd = open(r->closed,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
        if (fd >= 0) close(fd);
    }
}

static Json *run_notice(const char *type, gint64 id) {
    Json *msg = obj();
    put(msg,"t",str(type));
    put(msg,"id",num(id));
    return msg;
}

static void reaped(GPid child, gint status, gpointer unused) {
    g_spawn_close_pid(child);
}

// Return a detached copy. json-c objects are reference counted, but not safe
// for mutation or concurrent serialization by the network thread.
static Json *detached_copy(Json *message) {
    Json *copy = NULL;
    json_object_deep_copy(message,&copy,NULL);
    return copy;
}

static Json *follow(Run *r) {
    if (r->ending) return detached_copy(r->ending);
    read_log(r);
    close_idle_input(r);
    gboolean running = alive(r);
    int status = exit_code(r);
    if (running && status < 0) {
        if (r->offset == r->sent && g_get_monotonic_time()-r->last_report < 30*G_TIME_SPAN_SECOND) return NULL;
        g_autoptr(Json) msg = run_notice("run",r->id);
        put(msg,"tag",str(r->tag));
        put(msg,"pid",num(r->pid));
        put(msg,"unit",str(r->scoped ? r->tag : ""));
        put(msg,"live",wire(r,FALSE));
        r->last_report = g_get_monotonic_time();
        r->sent = r->offset;
        r->sent_seq = r->seq;
        return detached_copy(msg);
    }
    read_log(r);
    if (r->partial->len || r->oversized) consume(r);
    r->ending = run_notice("ended",r->id);
    put(r->ending,"tag",str(r->tag));
    put(r->ending,"code",status < 0 ? NULL : num(status));
    put(r->ending,"live",wire(r,TRUE));
    if (r->child) {
        // The shell recorded its status but may still be unwinding.
        g_child_watch_add(r->pid,reaped,NULL);
        r->child = FALSE;
    }
    return detached_copy(r->ending);
}

static gboolean adopt(Json *spec, gboolean orphan) {
    gint64 id = integer(spec,"id");
    if (g_hash_table_contains(runs,&id)) return FALSE;
    g_autoptr(Run) r = new_run(id,text(spec,"tag"));
    if (!r) return FALSE;
    gint64 pid = integer(spec,"pid");
    r->pid = pid > 1 && pid <= G_MAXINT ? (GPid)pid : 0;
    r->scoped = !strcmp(text(spec,"unit"),r->tag);
    if (!r->pid) {
        g_autofree char *path = g_strconcat(r->exit,".pid",NULL);
        g_autofree char *saved = NULL;
        if (g_file_get_contents(path,&saved,NULL,NULL)) {
            gint64 n = g_ascii_strtoll(saved,NULL,10);
            if (n > 1 && n <= G_MAXINT) r->pid = (GPid)n;
        }
    }
    if (!r->pid) {
        g_autofree char *when = g_strconcat(text(spec,"started_at"),"Z",NULL);
        g_autoptr(GDateTime) started = g_date_time_new_from_iso8601(when,NULL);
        if (!g_hash_table_contains(cancelled,r->tag) && (!started || g_get_real_time()/1000 - g_date_time_to_unix(started)*1000 < 30000)) return FALSE;
    }
    if (orphan && !alive(r) && exit_code(r) < 0) {
        struct stat st;
        if (g_lstat(r->log,&st) || !S_ISREG(st.st_mode) || st.st_size <= 0) return FALSE;
    }
    Run *owned = g_steal_pointer(&r);
    g_hash_table_insert(runs,&owned->id,owned);
    return TRUE;
}

static void signal_run(Run *r, int signal_number) {
    if (!alive(r)) return;
    if (r->scoped) {
        g_autofree char *scope = g_strconcat(r->tag,".scope",NULL);
        char *args[] = {"/usr/bin/systemctl","--user","kill",signal_number == SIGTERM ?
                        "--signal=SIGTERM" : "--signal=SIGKILL",scope,NULL};
        g_spawn_sync(NULL,args,NULL,G_SPAWN_STDOUT_TO_DEV_NULL|G_SPAWN_STDERR_TO_DEV_NULL,
                     NULL,NULL,NULL,NULL,NULL,NULL);
    }
    if (alive(r)) kill(-r->pid,signal_number);
}

static void stop_one(Json *spec, gboolean job) {
    gint64 id = integer(spec,"id");
    g_mutex_lock(&runs_lock);
    const char *tag=text(spec,"tag");
    if (*tag) {
        gint64 *expires=g_new(gint64,1);
        *expires=g_get_monotonic_time()+360*G_TIME_SPAN_SECOND;
        g_hash_table_replace(cancelled,g_strdup(tag),expires);
    }
    if (job && private_run_dir()) adopt(spec,FALSE);
    Run *r = g_hash_table_lookup(runs,&id);
    Json *msg = NULL;
    if (r && !r->ending && (!*tag || !strcmp(tag,r->tag))) {
        signal_run(r,SIGTERM);
        for (int i = 0; i < 30 && alive(r); i++) g_usleep(100000);
        signal_run(r,SIGKILL);
        for (int i = 0; i < 10 && alive(r); i++) g_usleep(100000);
        msg = follow(r);
    }
    g_mutex_unlock(&runs_lock);
    if (msg) helper_send(msg);
}

static void forget(Run *r) {
    g_autofree char *marker = g_strconcat(r->exit,".pid",NULL);
    unlink(marker);
    unlink(r->log);
    unlink(r->exit);
    unlink(r->in);
    unlink(r->closed);
    g_autofree char *pidfile = g_strconcat(r->in,".pid",NULL);
    unlink(pidfile);
    g_hash_table_remove(runs,&r->id);
}

void agents_init(void) {
    g_mutex_lock(&runs_lock);
    const char *override = g_getenv("WB_RUNS_DIR"), *runtime = g_getenv("XDG_RUNTIME_DIR");
    g_autofree char *fallback = g_strdup_printf("%s/workbench-%u",g_get_tmp_dir(),(unsigned)geteuid());
    run_dir = override ? g_strdup(override) : g_build_filename(runtime && *runtime ? runtime : fallback,"workbench-runs",NULL);
    policy_file = g_strconcat(helper_db,".helper.json",NULL);
    asking = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    g_mutex_lock(&policy_lock);
    prompt_cancel = g_cancellable_new();
    g_mutex_unlock(&policy_lock);
    runs = g_hash_table_new_full(g_int64_hash,g_int64_equal,NULL,free_run);
    cancelled = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    g_mutex_unlock(&runs_lock);
    policy_init();
}

Json *agent_job(const char *kind, Json *payload, GError **error) {
    if (g_atomic_int_get(&stopping)) return problem(error,"Helper is stopping.");
    if (!strcmp(kind,"run")) return launch(payload,error);
    if (!strcmp(kind,"tracker")) return tracker_job(payload,error);
    if (!strcmp(kind,"test")) return test_command(text(payload,"command"));
    if (!strcmp(kind,"stop")) {
        stop_one(payload,TRUE);
        Json *out = obj();
        put(out,"ok",yes(TRUE));
        return out;
    }
    if (!strcmp(kind,"tell")) {
        gint64 id = integer(payload,"id");
        g_autoptr(GMutexLocker) locked = g_mutex_locker_new(&runs_lock);
        Run *r = g_hash_table_lookup(runs,&id);
        if (!r || r->ending || !alive(r)) return str("gone");
        const char *message = text(payload,"text");
        g_autofree char *copy = g_strdup(message);
        if (!*g_strstrip(copy) || g_utf8_strlen(message,-1) > 20000)
            return problem(error,"Expected a message of 1–20,000 characters.");
        g_autofree char *line = user_line(message);
        const char *result = write_input(r,line);
        if (!strcmp(result,"sent")) r->grew = g_get_real_time()/1000;
        return str(result);
    }
    return problem(error,"Unknown agent job.");
}

void agents_message(Json *msg) {
    const char *type = text(msg,"t");
    if (!strcmp(type,"stop")) return stop_one(msg,FALSE);
    g_autoptr(GPtrArray) adopted = g_ptr_array_new();
    g_mutex_lock(&runs_lock);
    if (!strcmp(type,"welcome") && private_run_dir()) {
        Json *known = field(msg,"runs"), *orphans = field(msg,"orphans");
        for (guint i=0; i<len(known); i++) adopt(at(known,i),FALSE);
        for (guint i=0; i<len(orphans); i++) {
            Json *r = at(orphans,i);
            if (adopt(r,TRUE)) g_ptr_array_add(adopted,run_notice("adopt",integer(r,"id")));
        }
    } else if (!strcmp(type,"ack")) {
        gint64 id = integer(msg,"id");
        Run *r = g_hash_table_lookup(runs,&id);
        if (r && r->ending) forget(r);
    }
    g_mutex_unlock(&runs_lock);
    for (guint i=0; i<adopted->len; i++) helper_send(g_ptr_array_index(adopted,i));
    if (!strcmp(type,"welcome")) {
        Json *known=field(msg,"runs");
        for (guint i=0; i<len(known); i++)
            if (!strcmp(text(at(known,i),"status"),"stopped")) stop_one(at(known,i),TRUE);
    }
}

void agents_follow(void) {
    g_autoptr(GPtrArray) messages = g_ptr_array_new();
    g_mutex_lock(&runs_lock);
    if (runs) {
        GHashTableIter iter;
        gpointer value;
        g_hash_table_iter_init(&iter,cancelled);
        while (g_hash_table_iter_next(&iter,NULL,&value))
            if (*(gint64 *)value <= g_get_monotonic_time()) g_hash_table_iter_remove(&iter);
        g_hash_table_iter_init(&iter,runs);
        while (g_hash_table_iter_next(&iter,NULL,&value)) {
            Json *msg = follow(value);
            if (msg) g_ptr_array_add(messages,msg);
        }
    }
    g_mutex_unlock(&runs_lock);
    for (guint i=0; i<messages->len; i++) helper_send(g_ptr_array_index(messages,i));
}

void agents_stop(void) {
    // The shell and its log must survive a desktop restart for adoption.
    g_atomic_int_set(&stopping,TRUE);
    g_mutex_lock(&policy_lock);
    if (prompt_cancel) g_cancellable_cancel(prompt_cancel);
    g_cond_broadcast(&policy_changed);
    g_mutex_unlock(&policy_lock);
}
