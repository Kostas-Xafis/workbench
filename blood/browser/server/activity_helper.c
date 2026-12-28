// Reuse the packaged helper's run supervision and tracker parser. A local
// board has no cloud endpoint. An empty initial policy means no commands
// are granted approval based on an imported database.
#include "agents.c"

Json *helper_reading(char *output,GError **error) { return parse_reading(output,error); }

Json *cloud_call(const char *method,const char *path,Json *body,GError **error) {
    (void)body;
    if (!strcmp(method,"GET") && !strcmp(path,"/api/trackers")) return arr();
    if (!strcmp(method,"GET") && !strcmp(path,"/api/settings")) return obj();
    return problem(error,"This computer is using a local board.");
}

// Avoid blocking the server's event loop on a graphical approval prompt.
// The helper also rechecks the policy at launch.
int activity_approved(const char *command) {
    if (!policy_file || !command || !*command) return 0;
    g_autoptr(GMutexLocker) locked=g_mutex_locker_new(&policy_lock);
    g_autoptr(Json) policy=policy_read();
    if (!policy) return 0;
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,command,-1);
    return !contains(field(policy,"denied"),hash) && contains(field(policy,"allowed"),hash);
}

// Record a local request for "wb helper allow" without waiting for a
// graphical prompt on the board's request-processing thread.
void activity_ask(const char *command) {
    if (!policy_file || !command || !*command) return;
    g_autoptr(GMutexLocker) locked=g_mutex_locker_new(&policy_lock);
    g_autoptr(Json) policy=policy_read();
    if (!policy) return;
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,command,-1);
    Json *asked=field(policy,"asked");
    if (contains(field(policy,"denied"),hash) || contains(field(policy,"allowed"),hash) || field(asked,hash)) return;
    Json *pending=obj();
    g_autoptr(GDateTime) now=g_date_time_new_now_utc();
    g_autofree char *when=g_date_time_format_iso8601(now);
    put(pending,"at",str(when));
    put(pending,"text",str(command));
    put(pending,"what",str("the command that starts agents"));
    put(asked,hash,pending);
    policy_save(policy);
}

// The same shell parser and derivation used by the paired helper. All
// interpolated flags come from fixed choices. Prompt text is only in env.
static gboolean has_flag(GPtrArray *w,const char *name) {
    size_t n=strlen(name);
    for (guint i=0;w && i<w->len;i++) {
        const char *s=word(w,i);
        if (!strncmp(s,name,n) && (!s[n] || s[n]=='=')) return TRUE;
    }
    return FALSE;
}
static char *flag_value(GPtrArray *w,const char *name) {
    size_t n=strlen(name);
    for (guint i=w?w->len:0;i>0;i--) {
        const char *s=word(w,i-1);
        if (!strcmp(s,name) && i<w->len) return g_shell_unquote(word(w,i),NULL);
        if (!strncmp(s,name,n) && s[n]=='=') return g_shell_unquote(s+n+1,NULL);
    }
    return NULL;
}
static Json *command_choices(GPtrArray *words) {
    Json *out=obj();
    const char *keys[]={"model","effort","mode"},*names[]={"--model","--effort","--permission-mode"};
    for (guint i=0;i<G_N_ELEMENTS(keys);i++) {
        g_autofree char *value=flag_value(words,names[i]);
        if (value) put(out,keys[i],str(value));
    }
    return out;
}
char *activity_resume(const char *cmd,Json *starts) {
    g_autoptr(GPtrArray) words=split_command(cmd);
    if (starts) {
        put(starts,"command",command_choices(words));
        put(starts,"splits",yes(words!=NULL));
    }
    if (!words || !without_worktree(words,TRUE)) return g_strdup("");
    g_ptr_array_add(words,NULL);
    return g_strjoinv(" ",(char **)words->pdata);
}

// Return the exact command whose hash the launch path checks. The local
// server preflights approval before committing an answer or taking a task.
const char *activity_command(Json *spec,int variant,Json *prefs) {
    const char *base=text(spec,"base");
    gboolean changes=json_object_object_length(field(spec,"choices"))!=0;
    g_autoptr(GPtrArray) raw=split_command(base);
    if (variant==1 && (!has_flag(raw,"-w") && !has_flag(raw,"--worktree"))) variant=0;
    g_autofree char *cmd=changes || variant ? derive_command(spec,variant,TRUE) : g_strdup(base);
    if (!cmd || !*cmd) return NULL;
    g_autoptr(GPtrArray) w=split_command(cmd);
    Json *uses=command_choices(w);
    put(spec,"uses",uses);
    Json *live=obj();
    put(spec,"live",live);
    if (has_flag(w,"-p") || has_flag(w,"--print")) {
        g_autofree char *format=flag_value(w,"--output-format");
        if (flag(prefs,"agents.tell") && !g_strcmp0(format,"stream-json") &&
            !has_flag(w,"--input-format") && !has_flag(w,"--replay-user-messages"))
            put(live,"tell",yes(TRUE));
        if (flag(prefs,"agents.ask") && strcmp(text(uses,"mode"),"bypassPermissions") &&
            !has_flag(w,"--dangerously-skip-permissions") && !has_flag(w,"--permission-prompt-tool") &&
            !has_flag(w,"--permission-prompts")) {
            for (guint i=0;i<w->len;i++) {
                g_autofree char *v=g_shell_unquote(word(w,i),NULL);
                if (v && g_regex_match_simple("(^|[\\s,])mcp__wb(__|\\b|$)",v,0,0)) {
                    put(live,"ask",yes(TRUE));
                    break;
                }
            }
        }
        if (json_object_object_length(live)) {
            g_free(cmd);
            cmd=derive_command(spec,variant,TRUE);
            if (!cmd) return NULL;
        }
    }
    put(spec,"command",str(cmd));
    return approval_text(spec);
}

// Keep explicit autopilot consent on this computer beside existing local
// approvals. A restored database or changed checkout has to be armed anew.
int activity_consent(const char *project,const char *folder,int set) {
    if (!policy_file || !project || !folder) return 0;
    struct stat db;
    if (g_stat(helper_db,&db) || !S_ISREG(db.st_mode)) return 0;
    g_autofree char *identity=g_strdup_printf("%"G_GUINT64_FORMAT":%"G_GUINT64_FORMAT":%s",
        (guint64)db.st_dev,(guint64)db.st_ino,folder);
    // wb helper allow rewrites only the command keys in its policy file.
    // Keep consent independent so reviewing another command cannot erase it.
    g_autofree char *path=g_strconcat(helper_db,".autopilot.json",NULL);
    g_autoptr(Json) armed=NULL;
    struct stat st;
    if (g_lstat(path,&st)==0) {
        g_autofree char *raw=NULL;
        gsize n=0;
        if (!S_ISREG(st.st_mode) || st.st_uid!=geteuid() || (st.st_mode&0077) || st.st_size>1024*1024 ||
            !g_file_get_contents(path,&raw,&n,NULL) || n!=strlen(raw)) return 0;
        armed=strict_policy(raw);
        if (!json_object_is_type(armed,json_type_object)) return 0;
    } else {
        if (errno!=ENOENT || set<0) return 0;
        armed=obj();
    }
    if (set<0) return !strcmp(text(armed,project),identity);
    if (set) put(armed,project,str(identity));
    else json_object_object_del(armed,project);
    return g_file_set_contents_full(path,json(armed),-1,G_FILE_SET_CONTENTS_CONSISTENT |
        G_FILE_SET_CONTENTS_DURABLE,0600,NULL);
}
