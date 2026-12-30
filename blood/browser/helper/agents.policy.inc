// Only accept the exact transformations permitted by src/dispatch.ts. A
// command which cannot be derived still needs approval of its full text.
// Preserve shell quoting, including the quotes around the resume variable.
static GPtrArray *split_command(const char *s) {
    g_autoptr(GPtrArray) words = g_ptr_array_new_with_free_func(g_free);
    while (*s) {
        s += strspn(s, " \t");
        if (!*s) break;
        if (*s == '#') return NULL;
        const char *start = s;
        char quote = 0;
        while (*s) {
            if (*s == '\n' || *s == '\r') return NULL;
            if (!quote && (*s == ' ' || *s == '\t')) break;
            if (quote && *s == quote) quote = 0;
            else if (!quote && (*s == '\'' || *s == '"')) quote = *s;
            else if (quote != '\'') {
                if (*s == '\\') {
                    if (!s[1] || s[1] == '\n') return NULL;
                    s++;
                } else if (*s == '`' || (*s == '$' && s[1] == '(') ||
                           (!quote && strchr(";&|<>()",*s))) return NULL;
            }
            s++;
        }
        if (quote) return NULL;
        g_ptr_array_add(words,g_strndup(start,s-start));
    }
    return words->len ? g_steal_pointer(&words) : NULL;
}

static const char *word(GPtrArray *a, guint i) {
    return i < a->len ? g_ptr_array_index(a,i) : "";
}

static guint program(GPtrArray *a) {
    guint n = 0;
    while (n < a->len && g_regex_match_simple("^[A-Za-z0-9_]+=",word(a,n),0,0)) n++;
    return n;
}

static gboolean without_worktree(GPtrArray *w, gboolean resume) {
    gboolean removed = FALSE, has_resume = FALSE;
    for (guint i = 0; i < w->len;) {
        const char *s = word(w,i);
        guint count = 0;
        if (!strcmp(s,"--worktree") || !strcmp(s,"-w")) {
            g_autofree char *value = g_shell_unquote(word(w,i+1),NULL);
            count = i+1 < w->len && value && value[0] != '-' ? 2 : 1;
        } else if (!strcmp(s,"--tmux") || g_str_has_prefix(s,"--tmux=") ||
                   g_str_has_prefix(s,"--worktree=") || g_str_has_prefix(s,"-w=")) count = 1;
        else if (resume && !strcmp(s,"--session-id")) count = MIN(2u,w->len-i);
        else if (resume && g_str_has_prefix(s,"--session-id=")) count = 1;
        else if (!strcmp(s,"--resume") || !strcmp(s,"-r") || g_str_has_prefix(s,"--resume=") ||
                 g_str_has_prefix(s,"-r=")) has_resume = TRUE;
        if (!count) { i++; continue; }
        g_ptr_array_remove_range(w,i,count);
        removed = TRUE;
    }
    if (!resume) return removed;
    if (has_resume) return TRUE;
    guint pos = program(w);
    if (pos == w->len) return FALSE;
    g_autofree char *exe = g_path_get_basename(word(w,pos));
    pos += !strcmp(exe,"wb") && (!strcmp(word(w,pos+1),"dsh") || !strcmp(word(w,pos+1),"codex")) ? 2 : 1;
    for (guint i = 0; i < w->len; i++) {
        if (strcmp(word(w,i),"-p") && strcmp(word(w,i),"--print")) continue;
        if (!i) return FALSE;
        pos = i;
        break;
    }
    g_ptr_array_insert(w,pos,g_strdup("--resume"));
    g_ptr_array_insert(w,pos+1,g_strdup("\"$WB_RESUME\""));
    return TRUE;
}

// Construction and authorization are distinct. A local page may request
// bypass mode, but it never inherits the base command's approval.
static char *derive_command(Json *spec, int variant, gboolean local) {
    g_autoptr(GPtrArray) words = split_command(text(spec,"base"));
    if (variant == 1 && !g_regex_match_simple("(^|\\s)(-w|--worktree)(?=\\s|=|$)",text(spec,"base"),0,0))
        return NULL;
    if (!words || (variant && !without_worktree(words,variant == 2))) return NULL;
    Json *choices = field(spec,"choices");
    if (choices && !json_object_is_type(choices,json_type_object)) return NULL;
    const char *keys[] = {"model","effort","mode"};
    const char *flags[] = {"--model","--effort","--permission-mode"};
    const char *options[] = {"^(|fable|opus|sonnet|haiku|gpt-6[.]3-astra|gpt-6[.]2-sol|gpt-6-luna)\\z","^(|low|medium|high|xhigh|max|ultra|persistent)\\z",
                             "^(read-only|workspace-write|auto|acceptEdits|plan|dontAsk)\\z"};
    g_autoptr(GPtrArray) extra = g_ptr_array_new_with_free_func(g_free);
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++) {
        Json *o = field(choices,keys[i]);
        if (!o) continue;
        const char *s = string(o), *key = flags[i];
        if (!s || (!g_regex_match_simple(options[i],s,0,0) &&
            !(local && !strcmp(keys[i],"mode") && (!strcmp(s,"bypassPermissions") || !strcmp(s,"danger-full-access"))))) return NULL;
        if (!local && !strcmp(s,"workspace-write") && strstr(text(spec,"base"),"read-only")) return NULL;
        g_autofree char *prefix = g_strconcat(key,"=",NULL);
        gboolean found = FALSE;
        for (guint n = 0; n < words->len;) {
            gboolean eq = g_str_has_prefix(word(words,n),prefix);
            if (!eq && strcmp(word(words,n),key)) { n++; continue; }
            found = TRUE;
            g_ptr_array_remove_range(words,n,eq ? 1 : MIN(2u,words->len-n));
            if (*s) {
                if (!eq) g_ptr_array_insert(words,n++,g_strdup(key));
                g_ptr_array_insert(words,n++,eq ? g_strconcat(prefix,s,NULL) : g_strdup(s));
            }
        }
        if (!found && *s) {
            g_ptr_array_add(extra,g_strdup(key));
            g_ptr_array_add(extra,g_strdup(s));
        }
    }
    guint pos = program(words);
    if (pos >= words->len) return NULL;
    g_autofree char *exe = g_path_get_basename(word(words,pos));
    if (!strcmp(exe,"wb") && !strcmp(word(words,pos+1),"codex")) pos++;
    for (guint n = 0; n < extra->len; n++) g_ptr_array_insert(words,++pos,g_strdup(word(extra,n)));
    Json *live = field(spec,"live");
    pos = 0;
    while (pos < words->len && strcmp(word(words,pos),"--")) pos++;
    if (flag(live,"ask")) g_ptr_array_insert(words,pos++,g_strdup("--permission-prompt-tool mcp__wb__permission"));
    if (flag(live,"tell")) g_ptr_array_insert(words,pos,g_strdup("--input-format stream-json --replay-user-messages"));
    g_ptr_array_add(words,NULL);
    return g_strjoinv(" ",(char **)words->pdata);
}

static gboolean derived(Json *spec, int variant) {
    g_autofree char *candidate = derive_command(spec,variant,FALSE);
    if (!candidate) return FALSE;
    return !strcmp(candidate,text(spec,"command"));
}

static const char *approval_text(Json *spec) {
    const char *base = text(spec,"base");
    if (*base && (derived(spec,0) || derived(spec,1) || derived(spec,2))) return base;
    return text(spec,"command");
}

static char *tracker_text(Json *tracker) {
    const char *kind = text(tracker,"kind");
    if (!strcmp(kind,"command")) return g_strdup(text(tracker,"command"));
    Json *options = field(tracker,"options");
    return g_strdup_printf("%s %s",kind,options ? json(options) : "{}");
}

static GMutex policy_lock;
static GCond policy_changed;
static GHashTable *asking;
static GCancellable *prompt_cancel;

// json-c 0.18 in strict mode rejects even well-formed non-ASCII input.
// Escape only the non-ASCII characters on the relatively small policy file
// so its parser can still reject comments, trailing commas and partial JSON.
static Json *strict_policy(const char *data) {
    g_autofree gunichar2 *words = g_utf8_to_utf16(data,-1,NULL,NULL,NULL);
    if (!words) return NULL;
    g_autoptr(GString) encoded = g_string_sized_new(strlen(data));
    for (gunichar2 *p=words; *p; p++) {
        if (*p < 128) g_string_append_c(encoded,*p);
        else g_string_append_printf(encoded,"\\u%04x",*p);
    }
    struct json_tokener *t = json_tokener_new();
    json_tokener_set_flags(t,JSON_TOKENER_STRICT);
    Json *value = json_tokener_parse_ex(t,encoded->str,encoded->len+1);
    json_tokener_free(t);
    return value;
}

static Json *policy_read(void) {
    struct stat st;
    g_autofree char *data = NULL;
    gsize n;
    if (g_lstat(policy_file,&st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
        st.st_size > 16 * 1024 * 1024 || !g_file_get_contents(policy_file,&data,&n,NULL) ||
        n != strlen(data)) return NULL;
    g_autoptr(Json) policy = strict_policy(data);
    if (!json_object_is_type(field(policy,"asked"),json_type_object) ||
        !json_object_is_type(field(policy,"allowed"),json_type_array) ||
        !json_object_is_type(field(policy,"denied"),json_type_array)) return NULL;
    return g_steal_pointer(&policy);
}

static gboolean policy_save(Json *policy) {
    return g_file_set_contents_full(policy_file,json(policy),-1,G_FILE_SET_CONTENTS_CONSISTENT |
        G_FILE_SET_CONTENTS_DURABLE,0600,NULL) && !g_chmod(policy_file,0600);
}

// Honor existing local decisions on every startup. Seed an absent file from
// the board only after both requests succeed. An unreadable policy fails shut.
static void policy_init(void) {
    struct stat st;
    if (!g_lstat(policy_file,&st) || errno != ENOENT) return;
    g_autoptr(GError) error = NULL;
    g_autoptr(Json) trackers = cloud_call("GET","/api/trackers",NULL,&error);
    if (error || !json_object_is_type(trackers,json_type_array)) return;
    g_autoptr(Json) settings = cloud_call("GET","/api/settings",NULL,&error);
    if (error || !json_object_is_type(settings,json_type_object)) return;
    g_autoptr(Json) policy = obj();
    Json *allowed = arr();
    put(policy,"allowed",allowed);
    put(policy,"denied",arr());
    put(policy,"asked",obj());
    for (guint i = 0; i < len(trackers); i++) {
        Json *tracker = at(trackers,i);
        if (!strcmp(text(tracker,"kind"),"manual")) continue;
        g_autofree char *cmd = tracker_text(tracker);
        if (!*cmd) continue;
        g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,cmd,-1);
        add(allowed,str(hash));
    }
    const char *keys[] = {"agents.command","agents.codex-command","agents.dsh-command","agents.continue-command","agents.dsh-continue-command"};
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++) {
        const char *cmd = text(settings,keys[i]);
        if (!*cmd) continue;
        g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,cmd,-1);
        add(allowed,str(hash));
    }
    if (g_lstat(policy_file,&st) && errno == ENOENT) policy_save(policy);
}

typedef struct {
    char *hash, *prompt;
    gint64 tracker;
} Prompt;

// This runs independently of the GTK main loop. Trackers return immediately
// and request a refresh after approval. An agent job waits for the response.
static gpointer ask_local(gpointer data) {
    Prompt *ask = data;
    const char *args[] = {"/usr/bin/zenity","--question","--title=Workbench: a new command","--no-markup",
        ask->prompt,"--ok-label=Allow","--cancel-label=Deny","--width=520","--timeout=300",NULL};
    int status = -1;
    if (!g_atomic_int_get(&stopping)) {
        g_autoptr(GSubprocess) dialog = g_subprocess_newv(args,
            G_SUBPROCESS_FLAGS_STDOUT_SILENCE | G_SUBPROCESS_FLAGS_STDERR_SILENCE,NULL);
        if (dialog) {
            if (!g_subprocess_wait(dialog,prompt_cancel,NULL)) g_subprocess_force_exit(dialog);
            else if (g_subprocess_get_if_exited(dialog)) status = g_subprocess_get_exit_status(dialog);
        }
    }
    gboolean approved = FALSE;
    g_mutex_lock(&policy_lock);
    g_autoptr(Json) policy = policy_read();
    Json *asked = field(policy,"asked");
    if (!g_atomic_int_get(&stopping) && field(asked,ask->hash) && (status == 0 || status == 1)) {
        gboolean yes = status == 0;
        json_object_object_del(asked,ask->hash);
        add(field(policy,yes ? "allowed" : "denied"),str(ask->hash));
        approved = policy_save(policy) && yes;
    }
    g_hash_table_remove(asking,ask->hash);
    g_cond_broadcast(&policy_changed);
    g_mutex_unlock(&policy_lock);
    if (approved && ask->tracker > 0) {
        g_autofree char *path = g_strdup_printf("/api/trackers/%" G_GINT64_FORMAT "/refresh",ask->tracker);
        g_autoptr(Json) body = obj();
        g_autoptr(GError) error = NULL;
        json_object_put(cloud_call("POST",path,body,&error));
    }
    g_free(ask->hash);
    g_free(ask->prompt);
    g_free(ask);
    return NULL;
}

static gboolean allowed(const char *cmd, const char *what, gint64 tracker, GError **error) {
    if (!cmd || !*cmd) { problem(error,"Missing command."); return FALSE; }
    const char *name = g_atomic_pointer_get(&helper_name);
    g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,cmd,-1);
    g_autoptr(GMutexLocker) locked = g_mutex_locker_new(&policy_lock);
    gint64 deadline = g_get_monotonic_time() + 300 * G_TIME_SPAN_SECOND;
    while (!g_atomic_int_get(&stopping)) {
        g_autoptr(Json) policy = policy_read();
        if (!policy) { problem(error,"Cannot read the local command approval file."); return FALSE; }
        if (contains(field(policy,"denied"),hash)) {
            g_set_error(error,G_IO_ERROR,G_IO_ERROR_PERMISSION_DENIED,"%s refused the new command for %s.",name,what);
            return FALSE;
        }
        if (contains(field(policy,"allowed"),hash)) return TRUE;
        Json *asked = field(policy,"asked");
        if (!field(asked,hash)) {
            Json *pending = obj();
            g_autoptr(GDateTime) now = g_date_time_new_now_utc();
            g_autofree char *when = g_date_time_format_iso8601(now);
            put(pending,"at",str(when));
            put(pending,"text",str(cmd));
            put(pending,"what",str(what));
            if (tracker) put(pending,"tracker",num(tracker));
            put(asked,hash,pending);
            if (!policy_save(policy)) { problem(error,"Could not record pending command."); return FALSE; }
        }
        if (!g_hash_table_contains(asking,hash)) {
            if (!g_file_test("/usr/bin/zenity",G_FILE_TEST_IS_EXECUTABLE) ||
                !(g_getenv("DISPLAY") || g_getenv("WAYLAND_DISPLAY")) ||
                !g_strcmp0(g_getenv("WB_HELPER_ASK"),"0")) break;
            Prompt *ask = g_new0(Prompt,1);
            ask->hash = g_strdup(hash);
            ask->tracker = tracker;
            g_autofree char *message = g_strdup_printf("The cloud board asks %s to run a new command for %s.\n\n"
                "%s\n\nAny paired device can change it. Allow this on this computer?",name,what,cmd);
            g_auto(GStrv) parts = g_strsplit(message,"\\",-1);
            g_autofree char *escaped = g_strjoinv("\\\\",parts);
            ask->prompt = g_strconcat("--text=",escaped,NULL);
            g_hash_table_add(asking,g_strdup(hash));
            g_thread_unref(g_thread_new("command-approval",ask_local,ask));
        }
        if (tracker || !g_cond_wait_until(&policy_changed,&policy_lock,deadline)) break;
        if (!g_hash_table_contains(asking,hash)) {
            g_autoptr(Json) now = policy_read();
            if (field(field(now,"asked"),hash)) break;
        }
    }
    g_set_error(error,G_IO_ERROR,G_IO_ERROR_PERMISSION_DENIED,
                "The new command for %s needs an OK on %s. Allow it in the window or run wb helper allow there.",what,name);
    return FALSE;
}
