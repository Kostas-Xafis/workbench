// Short-lived tracker commands and the Settings command probe. Drain both
// descriptors with bounded storage and kill the entire process group on timeout.
static void detach(gpointer unused) {
    if (setsid() < 0) _exit(126);
    umask(0077);
}

static char *capture(char **argv, const char *cwd, char **env, guint seconds, GError **error) {
    GPid pid;
    int out, err;
    if (!g_spawn_async_with_pipes(cwd,argv,env,G_SPAWN_DO_NOT_REAP_CHILD | G_SPAWN_SEARCH_PATH_FROM_ENVP,
                                  detach,NULL,&pid,NULL,&out,&err,error)) return NULL;
    g_autoptr(GString) stdout_buf = g_string_new(NULL);
    g_autoptr(GString) stderr_buf = g_string_new(NULL);
    struct pollfd fds[] = {{out,POLLIN,0},{err,POLLIN,0}};
    gint64 end = g_get_monotonic_time() + seconds * G_TIME_SPAN_SECOND;
    int status = 0;
    gboolean exited = FALSE, timed_out = FALSE, overflow = FALSE;
    while (!exited || fds[0].fd >= 0 || fds[1].fd >= 0) {
        if (g_atomic_int_get(&stopping) || g_get_monotonic_time() >= end || overflow) {
            kill(-pid,SIGKILL);
            if (!exited) while (waitpid(pid,&status,0) < 0 && errno == EINTR) {}
            timed_out = TRUE;
            break;
        }
        int ready = poll(fds,2,100);
        if (ready > 0) for (guint i = 0; i < 2; i++) {
            if (!fds[i].revents) continue;
            GString *dst = i ? stderr_buf : stdout_buf;
            char buf[16384];
            ssize_t n = read(fds[i].fd,buf,sizeof buf);
            if (n > 0) {
                if (dst->len+n > 1024*1024) overflow = TRUE;
                else g_string_append_len(dst,buf,n);
            } else if (!n || errno != EINTR) {
                close(fds[i].fd);
                fds[i].fd = -1;
            }
        }
        if (!exited) exited = waitpid(pid,&status,WNOHANG) == pid;
    }
    for (guint i=0; i<2; i++) if (fds[i].fd >= 0) close(fds[i].fd);
    if (timed_out) {
        problem(error,overflow ? "Command output exceeded 1 MiB." : "Timed out waiting for the command.");
        return NULL;
    }
    if (!WIFEXITED(status) || WEXITSTATUS(status)) {
        GString *buf = stderr_buf->len ? stderr_buf : stdout_buf;
        g_autofree char *detail = g_utf8_make_valid(buf->str + MAX(0,(gssize)buf->len-300),-1);
        g_set_error(error,G_IO_ERROR,G_IO_ERROR_FAILED,"exit %d: %s",WIFEXITED(status) ? WEXITSTATUS(status) : 1,
                    g_strstrip(detail));
        return NULL;
    }
    return g_utf8_make_valid(stdout_buf->str,stdout_buf->len);
}

// Desktop sessions can have a much smaller PATH than the user's login shell.
static gpointer login_path(gpointer data) {
    const char *shell = g_getenv("SHELL");
    const char *path = g_getenv("PATH");
    if (!path) path = "/usr/bin:/bin";
    char *args[] = {(char *)(shell && *shell ? shell : "/bin/bash"),"-ilc",
                    "printf '\\n__WB_PATH__%s__WB_END__\\n' \"$PATH\"",NULL};
    g_auto(GStrv) env = g_environ_setenv(g_get_environ(),"TERM","dumb",TRUE);
    g_autofree char *out = capture(args,g_get_home_dir(),env,5,NULL);
    char *start = out ? strstr(out,"__WB_PATH__") : NULL;
    char *end = start ? strstr(start,"__WB_END__") : NULL;
    if (!end || end <= start+11) return g_strdup(path);
    *end = 0;
    return g_strconcat(start+11,":",path,NULL);
}

static char **environment(void) {
    static GOnce once = G_ONCE_INIT;
    const char *path = g_once(&once,login_path,NULL);
    char **env = g_environ_setenv(g_get_environ(),"PATH",path,TRUE);
    env = g_environ_setenv(env,"NO_COLOR","1",TRUE);
    return env;
}

static Json *test_command(const char *command) {
    Json *result = obj(), *unknown = arr();
    put(result,"ok",yes(FALSE));
    put(result,"path",str(""));
    put(result,"unknown",unknown);
    put(result,"version",str(""));
    g_autoptr(GPtrArray) words = split_command(command);
    guint i = words ? program(words) : 0;
    g_autofree char *bin = words ? g_shell_unquote(word(words,i),NULL) : NULL;
    put(result,"bin",str(bin));
    if (!bin || !*bin) {
        put(result,"problem",str("Expected a single, non-empty command."));
        return result;
    }
    g_auto(GStrv) env = environment();
    g_autofree char *path = NULL;
    if (strchr(bin,'/')) {
        g_autofree char *full = g_canonicalize_filename(bin,g_get_home_dir());
        if (g_file_test(full,G_FILE_TEST_IS_EXECUTABLE)) path = g_steal_pointer(&full);
    } else {
        g_auto(GStrv) dirs = g_strsplit(g_environ_getenv(env,"PATH"),":",-1);
        for (char **dir = dirs; *dir; dir++) {
            if (!g_path_is_absolute(*dir)) continue;
            g_autofree char *full = g_build_filename(*dir,bin,NULL);
            if (g_file_test(full,G_FILE_TEST_IS_EXECUTABLE) && !g_file_test(full,G_FILE_TEST_IS_DIR)) {
                path = g_steal_pointer(&full);
                break;
            }
        }
    }
    if (!path) {
        put(result,"problem",str("Program not found on the login PATH."));
        return result;
    }
    put(result,"path",str(path));
    g_autofree char *base = g_path_get_basename(bin);
    gboolean wrapper = !strcmp(base,"wb") && (!strcmp(word(words,i+1),"dsh") || !strcmp(word(words,i+1),"codex"));
    char *args[] = {path,wrapper ? (char *)word(words,i+1) : "--version",wrapper ? "--version" : NULL,NULL};
    g_autoptr(GError) err = NULL;
    g_autofree char *version = capture(args,g_get_home_dir(),env,20,&err);
    if (err) {
        put(result,"problem",str(err->message));
        return result;
    }
    g_strstrip(version);
    version[strcspn(version,"\r\n")] = 0;
    put(result,"version",str(version));
    args[wrapper ? 2 : 1] = "--help";
    g_autofree char *help = capture(args,g_get_home_dir(),env,20,NULL);
    if (!strcmp(base,"dsh")) {
        const char *profile = word(words,i+1);
        for (guint j = i+1; j < words->len; j++)
            if (!strcmp(word(words,j),"--profile")) profile = word(words,j+1);
        if (g_regex_match_simple("^[A-Za-z0-9][A-Za-z0-9._-]*\\z",profile,0,0)) {
            char *opts[] = {path,"--profile",(char *)profile,"--help",NULL};
            g_autofree char *extra = capture(opts,g_get_home_dir(),env,20,NULL);
            char *both = g_strjoin("\n",help ? help : "",extra,NULL);
            g_free(help);
            help = both;
        }
    }
    g_autoptr(GString) missing = g_string_new(NULL);
    for (guint j = i+1; help && *help && j < words->len; j++) {
        const char *w = word(words,j);
        g_autofree char *flag_name = g_strndup(w,strcspn(w,"="));
        if (!g_regex_match_simple("^--[a-zA-Z][a-zA-Z0-9_-]*\\z",flag_name,0,0) || contains(unknown,flag_name)) continue;
        g_autofree char *match = g_strdup_printf("(^|[\\s,])%s(?![\\w-])",flag_name);
        if (g_regex_match_simple(match,help,0,0)) continue;
        if (missing->len) g_string_append(missing,", ");
        g_string_append(missing,flag_name);
        add(unknown,str(flag_name));
    }
    put(result,"ok",yes(!len(unknown)));
    g_autofree char *reason = g_strdup_printf("%s --help doesn't list %s.",bin,missing->str);
    put(result,"problem",str(missing->len ? reason : ""));
    return result;
}

static gboolean numeric(Json *v) {
    return json_object_is_type(v,json_type_int) || json_object_is_type(v,json_type_double);
}
static Json *meter(const char *label) {
    Json *m = obj();
    put(m,"label",str(label));
    return m;
}

static Json *meter_from(Json *v) {
    Json *m = meter("");
    if (numeric(v)) put(m,"value",ref(v));
    else if (string(v)) put(m,"text",ref(v));
    else if (json_object_is_type(v,json_type_boolean)) put(m,"text",str(json_object_get_boolean(v) ? "yes" : "no"));
    else {
        const char *keys[][4] = {{"label","name"},{"text","status"},{"unit"},{"level"},
                                 {"value","used"},{"max","total","limit"},{"left","remaining"}};
        for (guint i = 0; i < G_N_ELEMENTS(keys); i++) {
            for (guint j = 0; keys[i][j]; j++) {
                Json *item = field(v,keys[i][j]);
                if (!item) continue;
                if (i < 4) put(m,keys[i][0],str(json_object_get_string(item)));
                else {
                    double n = json_object_get_double(item);
                    if (i == 6) {
                        if (field(m,"value") || !field(m,"max")) break;
                        n = json_object_get_double(field(m,"max")) - n;
                    }
                    if (isfinite(n)) put(m,i == 5 ? "max" : "value",json_object_new_double(n));
                }
                break;
            }
        }
    }
    return m;
}

#define NUMBER "-?[0-9][0-9,]*(?:[.][0-9]+)?"
#define UNIT "[A-Za-z%°µ$€£](?:[A-Za-z%°µ$€£_.-]|/(?=[A-Za-z]))*"
static Json *meter_line(GRegex *pattern, char *line) {
    g_autoptr(GMatchInfo) match = NULL;
    if (!g_regex_match(pattern,line,0,&match)) {
        char *colon = strchr(line,':');
        if (colon && colon > line && colon-line < 40) *colon = 0;
        else colon = NULL;
        Json *m = meter(colon ? g_strstrip(line) : "");
        put(m,"text",str(colon ? g_strstrip(colon+1) : line));
        return m;
    }
    g_auto(GStrv) values = g_new0(char *,10);
    for (int i = 1; i <= 8; i++) {
        values[i-1] = g_match_info_fetch(match,i);
        if (!values[i-1]) values[i-1] = g_strdup("");
        g_strstrip(values[i-1]);
    }
    Json *m = meter(*values[0] ? values[0] : values[1]);
    for (int i = 3; i <= 5; i += 2) {
        if (!*values[i]) continue;
        g_auto(GStrv) parts = g_strsplit(values[i],",",-1);
        g_autofree char *flat = g_strjoinv("",parts);
        put(m,i == 3 ? "value" : "max",json_object_new_double(g_ascii_strtod(flat,NULL)));
    }
    const char *unit = *values[6] ? values[6] : *values[4] ? values[4] : values[2];
    if (*unit) put(m,"unit",str(unit));
    if (*values[7]) put(m,"text",str(values[7]));
    return m;
}

static Json *parse_reading(char *output, GError **error) {
    g_strstrip(output);
    if (!*output) return problem(error,"The tracker printed nothing.");
    g_autoptr(Json) reading = obj();
    Json *meters = arr();
    put(reading,"meters",meters);
    g_autoptr(Json) value = parse(output);
    if (value) {
        Json *items = json_object_is_type(value,json_type_array) ? value : field(value,"meters");
        if (json_object_is_type(items,json_type_array)) {
            for (guint i = 0; i < MIN(13u,len(items)); i++) add(meters,meter_from(at(items,i)));
        } else add(meters,meter_from(value));
        const char *extra[] = {"note","resets_at","url",NULL};
        for (guint i=0; extra[i]; i++)
            if (string(field(value,extra[i]))) put(reading,extra[i],ref(field(value,extra[i])));
    } else {
        g_autoptr(GRegex) pattern = g_regex_new(
            "^(?:([^:=]*?)\\s*[:=]\\s*|(.*?\\S)\\s+)?""?([$€£])?(" NUMBER ")(?:\\s*(" UNIT "(?:\\s+" UNIT ")*?))?""?"
            "(?:\\s*(?:/|\\bof\\b)\\s*[$€£]?(" NUMBER ")(?:\\s*(" UNIT "(?:\\s+" UNIT ")*))?)?"
            "\\s*(?:\\(([^()]*)\\))?$",0,0,NULL);
        g_auto(GStrv) lines = g_strsplit(output,"\n",14);
        for (guint i = 0; lines[i]; i++) {
            char *line = g_strstrip(lines[i]);
            if (strlen(line) > 4096) return problem(error,"The tracker printed an overlong line.");
            if (*line) add(meters,meter_line(pattern,line));
        }
    }
    if (!len(meters) || len(meters) > 12) return problem(error,"Expected between one and twelve meters.");
    return g_steal_pointer(&reading);
}
#undef NUMBER
#undef UNIT

static char *run_shell(const char *cmd, const char *cwd, char **env, GError **error) {
    char *args[] = {"/bin/bash","-c",(char *)cmd,NULL};
    return capture(args,cwd,env,60,error);
}

static void plan_meter(Json *meters, const char *label, Json *plan) {
    if (!numeric(field(plan,"used"))) return;
    Json *m = meter(label);
    put(m,"value",ref(field(plan,"used")));
    if (numeric(field(plan,"limit"))) put(m,"max",ref(field(plan,"limit")));
    add(meters,m);
}

static gboolean account_ok(const char *account) {
    return g_regex_match_simple("^[A-Za-z0-9][A-Za-z0-9._-]*\\z",account,0,0);
}

#define EAS "eas_() { if command -v eas >/dev/null 2>&1; then eas \"$@\"; " \
    "elif command -v bunx >/dev/null 2>&1; then bunx eas-cli \"$@\"; else npx --yes eas-cli \"$@\"; fi; }; eas_ "
static Json *eas_builds(Json *options, const char *cwd, char **env, GError **error) {
    const char *account = text(options,"account");
    g_autofree char *app = g_build_filename(cwd,"app.json",NULL);
    g_autoptr(Json) data = NULL;
    g_autofree char *login = NULL;
    if (!*account) {
        struct stat st;
        if (!g_lstat(app,&st) && S_ISREG(st.st_mode) && st.st_size <= 1024*1024) data = json_object_from_file(app);
        account = text(field(data,"expo"),"owner");
        if (!*account) account = text(data,"owner");
    }
    if (!*account) {
        login = run_shell(EAS "whoami --non-interactive",cwd,env,error);
        if (!login) return NULL;
        g_strstrip(login);
        login[strcspn(login,"\r\n")] = 0;
        account = login;
    }
    if (!account_ok(account)) return problem(error,"Expected an Expo account name.");
    g_autofree char *cmd = g_strdup_printf(EAS "account:usage '%s' --json --non-interactive",account);
    g_autofree char *out = run_shell(cmd,cwd,env,error);
    if (!out) return NULL;
    g_autoptr(Json) doc = parse(strchr(out,'{'));
    Json *builds = field(doc,"builds"), *info = field(doc,"account");
    g_autoptr(Json) reading = obj();
    Json *meters = arr();
    put(reading,"meters",meters);
    if (strcmp(text(options,"show"),"total")) {
        plan_meter(meters,"Android",field(field(builds,"android"),"plan"));
        plan_meter(meters,"iOS",field(field(builds,"ios"),"plan"));
    }
    if (!len(meters)) plan_meter(meters,"Builds",field(builds,"plan"));
    if (!len(meters)) return problem(error,"eas account:usage reported no build numbers.");
    Json *over = field(builds,"overage");
    g_autoptr(GString) note = g_string_new(NULL);
    if (*text(info,"plan")) g_string_append_printf(note,"%s plan · ",text(info,"plan"));
    if (integer(over,"count")) g_string_append_printf(note,"%" G_GINT64_FORMAT " over plan ($%.2f) · ",
        integer(over,"count"),json_object_get_double(field(over,"costCents"))/100.);
    g_string_append(note,account);
    put(reading,"note",str(note->str));
    const char *end = text(field(info,"billingPeriod"),"end");
    if (*end) put(reading,"resets_at",str(end));
    g_autofree char *url = g_strdup_printf("https://expo.dev/accounts/%s/settings/usage",account);
    put(reading,"url",str(url));
    return g_steal_pointer(&reading);
}
#undef EAS

static char *money(double d) {
    char *out = g_strdup_printf("$%.2f",d);
    if (g_str_has_suffix(out,".00")) out[strlen(out)-3] = 0;
    return out;
}

static gint most_minutes(gconstpointer a, gconstpointer b, gpointer totals) {
    double left = *(double *)g_hash_table_lookup(totals,a);
    double right = *(double *)g_hash_table_lookup(totals,b);
    return (right > left) - (right < left);
}

static Json *github_actions(Json *options, const char *cwd, char **env, GError **error) {
    const char *account = text(options,"account");
    g_autofree char *login = NULL;
    if (!*account) {
        login = run_shell("gh api user --jq .login",cwd,env,error);
        if (!login) return NULL;
        account = g_strstrip(login);
    }
    if (!account_ok(account)) return problem(error,"Expected a GitHub account name.");
    double included = *text(options,"included") ? g_ascii_strtod(text(options,"included"),NULL) : 12;
    if (!isfinite(included) || included <= 0) return problem(error,"Invalid included compute.");
    g_autoptr(GDateTime) now = g_date_time_new_now_utc();
    int year = g_date_time_get_year(now), month = g_date_time_get_month(now);
    g_autofree char *usage = g_strdup_printf("gh api 'users/%s/settings/billing/usage?year=%d&month=%d'",account,year,month);
    g_autofree char *repos = g_strdup_printf("gh repo list '%s' --visibility public --limit 1000 "
                                           "--json nameWithOwner --jq '.[].nameWithOwner'",account);
    g_autofree char *payload = run_shell(usage,cwd,env,error);
    if (!payload) return NULL;
    g_autofree char *public = run_shell(repos,cwd,env,error);
    if (!public) return NULL;
    g_autoptr(Json) doc = parse(payload);
    if (!doc) return problem(error,"GitHub usage did not return JSON.");
    g_autoptr(GHashTable) free_repos = g_hash_table_new(g_str_hash,g_str_equal);
    g_autofree char *lower = g_ascii_strdown(public,-1);
    g_auto(GStrv) names = g_strsplit(lower,"\n",-1);
    for (char **p = names; *p; p++) {
        char *name = g_strstrip(*p);
        if (!*name) continue;
        g_hash_table_add(free_repos,name);
        if (strrchr(name,'/')) g_hash_table_add(free_repos,strrchr(name,'/')+1);
    }
    g_autoptr(GHashTable) totals = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    double usd = 0.;
    Json *items = field(doc,"usageItems");
    for (guint i=0; i < len(items); i++) {
        Json *v = at(items,i);
        g_autofree char *repo = g_ascii_strdown(text(v,"repositoryName"),-1);
        g_autofree char *sku = g_ascii_strdown(text(v,"sku"),-1);
        if (g_hash_table_contains(free_repos,repo) || strstr(sku,"self") ||
            !g_regex_match_simple("actions",text(v,"product"),G_REGEX_CASELESS,0) ||
            !g_regex_match_simple("^minutes?$",text(v,"unitType"),G_REGEX_CASELESS,0)) continue;
        usd += json_object_get_double(field(v,"grossAmount"));
        g_strdelimit(sku,"_",' ');
        char *os = g_str_has_prefix(sku,"actions ") ? sku+8 : sku;
        double *n = g_hash_table_lookup(totals,os);
        if (!n) {
            n = g_new0(double,1);
            g_hash_table_insert(totals,g_strdup(os),n);
        }
        *n += json_object_get_double(field(v,"quantity"));
    }
    gboolean dollars = !strcmp(text(options,"show"),"dollars");
    Json *reading = obj(), *meters = arr(), *m = meter("");
    put(reading,"meters",meters);
    add(meters,m);
    put(m,"value",json_object_new_double(dollars ? round(usd*100.)/100. : round(usd/.006)));
    put(m,"max",json_object_new_double(dollars ? included : round(included/.006)));
    put(m,"unit",str(dollars ? "USD" : "min"));
    g_autoptr(GString) note = g_string_new(NULL);
    if (!dollars) {
        g_autofree char *used = money(usd), *max = money(included);
        g_string_append_printf(note,"%s of %s",used,max);
    }
    g_autoptr(GList) systems = g_list_sort_with_data(g_hash_table_get_keys(totals),most_minutes,totals);
    if (systems && (systems->next || !g_str_has_prefix(systems->data,"linux"))) {
        for (GList *p=systems; p; p=p->next) {
            if (note->len) g_string_append(note,p == systems ? " · " : ", ");
            g_string_append_printf(note,"%s %.0f min",(char *)p->data,*(double *)g_hash_table_lookup(totals,p->data));
        }
    }
    if (usd > included) {
        g_autofree char *over = money(usd-included);
        g_string_append_printf(note,"%s%s over",note->len ? " · " : "",over);
    }
    g_autofree char *brief = cut(note->str,200);
    put(reading,"note",str(brief));
    g_autofree char *reset = g_strdup_printf("%04d-%02d-01T00:00:00.000Z",year+(month==12),month%12+1);
    put(reading,"resets_at",str(reset));
    put(reading,"url",str("https://github.com/settings/billing/usage"));
    return reading;
}

static Json *tracker_job(Json *payload, GError **error) {
    Json *t = field(payload,"tracker");
    const char *kind = text(t,"kind"), *project = text(t,"project"), *name = text(t,"name");
    if (integer(t,"id") <= 0 || (strcmp(kind,"command") && strcmp(kind,"github-actions") && strcmp(kind,"eas-builds")))
        return problem(error,"Unsupported tracker.");
    g_autofree char *what = g_strdup_printf("tracker %s%s%s",project,*project ? "/" : "",name);
    g_autofree char *cmd = tracker_text(t);
    if (!allowed(cmd,what,integer(t,"id"),error)) return NULL;
    g_autofree char *local = local_path(text(payload,"folder"));
    const char *cwd = local && g_file_test(local,G_FILE_TEST_IS_DIR) ? local : g_get_home_dir();
    g_auto(GStrv) env = environment();
    env = g_environ_setenv(env,"WB_PROJECT",project,TRUE);
    env = g_environ_setenv(env,"WB_TRACKER",name,TRUE);
    if (!strcmp(kind,"github-actions")) return github_actions(field(t,"options"),cwd,env,error);
    if (!strcmp(kind,"eas-builds")) return eas_builds(field(t,"options"),cwd,env,error);
    g_autofree char *out = run_shell(cmd,cwd,env,error);
    return out ? parse_reading(out,error) : NULL;
}
