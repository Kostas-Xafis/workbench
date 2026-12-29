// Stream-json is an input format, never the wire format. Keep a bounded tail
// and structured events. Only new events travel on ordinary updates. A final
// update fills any gaps in the space left and is repeated until acknowledged.
#define WIRE_MAX (256 * 1024)
typedef struct {
    gint64 id, offset, seq, grew, sent, sent_seq, last_report;
    GPid pid;
    gboolean scoped, child, oversized;
    char *tag, *log, *exit, *in, *closed;
    GString *partial;
    Json *live, *ending, *tools;
} Run;

static void reset_live(Run *r) {
    json_object_put(r->live);
    json_object_put(r->tools);
    r->tools = obj();
    r->live = obj();
    put(r->live,"lines",arr());
    put(r->live,"events",arr());
    put(r->live,"refused",obj());
    put(r->live,"session",str(""));
    put(r->live,"cwd",str(""));
    put(r->live,"result",str(""));
    put(r->live,"cost",NULL);
    put(r->live,"isError",yes(FALSE));
    g_string_truncate(r->partial,0);
    r->oversized = FALSE;
    r->sent = -1;
    r->offset = r->seq = r->sent_seq = r->grew = 0;
}

static Run *new_run(gint64 id, const char *tag) {
    if (id <= 0 || !tag || !run_dir) return NULL;
    // The board names logs with the database fingerprint, id and fresh suffix.
    // Never use arbitrary server-supplied paths or unit names.
    g_autofree char *regex = g_strdup_printf("^wb-run-[0-9a-f]{10}-%" G_GINT64_FORMAT "-[0-9a-f]{6}\\z",id);
    if (!g_regex_match_simple(regex,tag,0,0)) return NULL;
    Run *r = g_new0(Run,1);
    r->id = id;
    r->tag = g_strdup(tag);
    g_autofree char *base = g_build_filename(run_dir,tag,NULL);
    r->log = g_strconcat(base,".log",NULL);
    r->exit = g_strconcat(base,".exit",NULL);
    r->in = g_strconcat(base,".in",NULL);
    r->closed = g_strconcat(base,".in.closed",NULL);
    r->partial = g_string_new(NULL);
    reset_live(r);
    return r;
}

static void free_run(gpointer data) {
    Run *r = data;
    if (!r) return;
    g_free(r->tag);
    g_free(r->log);
    g_free(r->exit);
    g_free(r->in);
    g_free(r->closed);
    g_string_free(r->partial,TRUE);
    json_object_put(r->tools);
    json_object_put(r->live);
    json_object_put(r->ending);
    g_free(r);
}
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Run,free_run)

static Json *clipped(const char *s, glong n) {
    g_autofree char *part = cut(s,n);
    return str(part);
}

static char *one_line(const char *s, glong limit) {
    g_autoptr(GString) out = g_string_new(NULL);
    gboolean space = FALSE;
    glong count = 0;
    for (const char *p = s; *p; p = g_utf8_next_char(p)) {
        gunichar c = g_utf8_get_char(p);
        if (g_unichar_isspace(c)) { space = out->len > 0; continue; }
        if (space) { g_string_append_c(out,' '); count++; space = FALSE; }
        g_string_append_unichar(out,c);
        if (++count > limit) {
            g_string_truncate(out,g_utf8_offset_to_pointer(out->str,limit-1)-out->str);
            g_string_append(out,"…");
            break;
        }
    }
    return g_string_free(g_steal_pointer(&out),FALSE);
}

static void push(Run *r, const char *s) {
    Json *lines = field(r->live,"lines");
    const char *end;
    do {
        end = strchr(s,'\n');
        g_autofree char *part = end ? g_strndup(s,end-s) : g_strdup(s);
        g_strchomp(part);
        if (*part) {
            if (len(lines) >= 200) json_object_array_del_idx(lines,0,1);
            add(lines,clipped(part,500));
        }
        if (end) s = end+1;
    } while (end);
}

static Json *event(Run *r, const char *kind, const char *value) {
    Json *events = field(r->live,"events");
    if (len(events) >= 500) json_object_array_del_idx(events,0,1);
    Json *e = obj();
    g_autoptr(GDateTime) now = g_date_time_new_now_utc();
    g_autofree char *date = g_date_time_format(now,"%Y-%m-%d %H:%M:%S");
    put(e,"at",str(date));
    put(e,"n",num(++r->seq));
    put(e,"kind",str(kind));
    put(e,"text",clipped(value,4000));
    add(events,e);
    return e;
}

static const char *detail(Json *args) {
    const char *fields[] = {"command","file_path","path","pattern","url","query","ref","description","prompt",NULL};
    for (int i=0; fields[i]; i++) if (*text(args,fields[i])) return text(args,fields[i]);
    return "";
}

static void tool_event(Run *r, Json *block) {
    Json *args = field(block,"input");
    const char *name = text(block,"name"), *id = text(block,"id");
    g_autofree char *what = one_line(detail(args),160);
    g_autofree char *line = g_strdup_printf("→ %s%s%s",name,*what ? ": " : "",what);
    push(r,line);
    g_autofree char *cwd = local_path(text(r->live,"cwd"));
    const char *path = text(args,"file_path");
    if (!*path) path = text(args,"notebook_path");
    if (!*path) path = text(args,"path");
    if (cwd && *cwd && g_str_has_prefix(path,cwd) && path[strlen(cwd)] == '/') path += strlen(cwd)+1;
    g_autoptr(GString) summary = g_string_new(name);
    if (!strcmp(name,"Bash") || !strcmp(name,"PowerShell") || !strcmp(name,"Task") || !strcmp(name,"Agent"))
        g_string_append_printf(summary,": %s",what);
    else if (!strcmp(name,"Grep") || !strcmp(name,"Glob"))
        g_string_append_printf(summary," %s%s%s",text(args,"pattern"),*path ? " in " : "",path);
    else if (g_str_has_prefix(name,"mcp__wb__")) {
        const char *code = text(args,"ref"), *extra = text(args,"title");
        if (!*code) code = text(args,"item");
        if (!*code) code = text(args,"on");
        if (!*extra) extra = text(args,"q");
        if (!*extra) extra = text(args,"name");
        if (*code) g_string_append_printf(summary," %s%s",!g_ascii_strncasecmp(code,"wb-",3) ? "" : "wb-",code);
        if (*extra) g_string_append_printf(summary," \"%s\"",extra);
    } else if (!strcmp(name,"TodoWrite")) {
        guint n = len(field(args,"todos"));
        g_string_append_printf(summary," (%u to-do%s)",n,n == 1 ? "" : "s");
    } else if (*path || *what) g_string_append_printf(summary," %s",*path ? path : what);
    g_autofree char *shortened = one_line(summary->str,300);
    Json *e = event(r,"tool",shortened);
    put(e,"tool",clipped(name,100));
    if (*id && strlen(id) <= 256) {
        if (json_object_object_length(r->tools) >= 1000) {
            json_object_put(r->tools);
            r->tools = obj();
        }
        put(r->tools,id,clipped(name,100));
    }
}

static char *message_text(Json *content, gboolean require_text) {
    if (string(content)) return g_strdup(string(content));
    if (!len(content)) return NULL;
    g_autoptr(GString) out = g_string_new(NULL);
    for (guint i = 0; i < len(content); i++) {
        Json *c = at(content,i);
        if (require_text && (strcmp(text(c,"type"),"text") || !string(field(c,"text")))) return NULL;
        if (i) g_string_append_c(out,require_text ? '\n' : ' ');
        g_string_append(out,text(c,"text"));
    }
    return g_string_free(g_steal_pointer(&out),FALSE);
}

static void tool_error(Run *r, Json *block) {
    g_autofree char *raw = message_text(field(block,"content"),FALSE);
    g_autofree char *message = one_line(raw ? raw : "",500);
    if (!*message) { g_free(message); message = g_strdup("refused"); }
    g_autofree char *brief = one_line(message,160);
    g_autofree char *line = g_strdup_printf("  ✗ %s",brief);
    push(r,line);
    Json *e = event(r,"error",message);
    const char *called = text(r->tools,text(block,"tool_use_id"));
    g_autoptr(GRegex) pattern = g_regex_new("Permission to use (\\S+?)(?: with .*?)? (?:has been|was) denied",0,0,NULL);
    g_autoptr(GMatchInfo) match = NULL;
    g_autofree char *denied = NULL;
    if (g_regex_match(pattern,message,0,&match)) denied = g_match_info_fetch(match,1);
    else if (g_regex_match_simple("\\bauto mode\\b",message,G_REGEX_CASELESS,0) &&
             g_regex_match_simple("\\b(denied|blocked|refused|not allowed)\\b",message,G_REGEX_CASELESS,0))
        denied = g_strdup(*called ? called : "a tool");
    if (denied) {
        Json *counts = field(r->live,"refused");
        if (strlen(denied) <= 100 && (field(counts,denied) || json_object_object_length(counts) < 50))
            put(counts,denied,num(integer(counts,denied)+1));
        put(e,"refused",yes(TRUE));
    }
    if (*called || denied) put(e,"tool",clipped(*called ? called : denied,100));
}

static void result_event(Run *r, Json *record) {
    const char *result = text(record,"result"), *subtype = text(record,"subtype");
    gboolean failed = flag(record,"is_error") || (*subtype && strcmp(subtype,"success"));
    if (string(field(record,"result"))) put(r->live,"result",clipped(result,64000));
    put(r->live,"isError",yes(failed));
    Json *e = event(r,"result",result);
    put(e,"is_error",yes(failed));
    g_autoptr(GString) line = g_string_new(failed ? "— ended with an error" : "— finished");
    if (failed && *subtype && strcmp(subtype,"success")) g_string_append_printf(line," (%s)",subtype);
    Json *turns = field(record,"num_turns"), *ms = field(record,"duration_ms"), *cost = field(record,"total_cost_usd");
    if (numeric(turns)) {
        put(e,"turns",ref(turns));
        g_string_append_printf(line,": %d turn%s",json_object_get_int(turns),json_object_get_int(turns)==1 ? "" : "s");
    }
    if (numeric(ms)) {
        put(e,"duration_ms",ref(ms));
        int minutes = (int)round(json_object_get_double(ms)/60000.);
        g_string_append(line,numeric(turns) ? ", " : ": ");
        if (minutes < 1) g_string_append(line,"under a minute");
        else if (minutes < 90) g_string_append_printf(line,"%d min",minutes);
        else g_string_append_printf(line,"%.1f h",minutes/60.);
    }
    if (numeric(cost)) {
        put(e,"cost",ref(cost));
        put(r->live,"cost",ref(cost));
        g_string_append_printf(line,"%s$%.2f at API prices",numeric(turns) || numeric(ms) ? ", " : ": ",
                               json_object_get_double(cost));
    }
    push(r,line->str);
}

static void consume(Run *r) {
    if (r->oversized) {
        r->oversized = FALSE;
        g_string_truncate(r->partial,0);
        event(r,"output","[large event omitted]");
        push(r,"[large event omitted]");
        return;
    }
    g_autofree char *raw = g_utf8_make_valid(r->partial->str,r->partial->len);
    if (r->partial->allocated_len > 256*1024) {
        g_string_free(r->partial,TRUE);
        r->partial = g_string_new(NULL);
    } else g_string_truncate(r->partial,0);
    char *s = g_strstrip(raw);
    if (!*s) return;
    g_autoptr(Json) record = *s == '{' ? parse(s) : NULL;
    if (!record) {
        g_autofree char *line = one_line(s,500);
        event(r,"output",line);
        push(r,s);
        return;
    }
    if (*text(record,"session_id")) put(r->live,"session",clipped(text(record,"session_id"),256));
    const char *type = text(record,"type");
    Json *content = field(field(record,"message"),"content");
    if (!strcmp(type,"system") && !strcmp(text(record,"subtype"),"init")) {
        const char *cwd = text(record,"cwd"), *model = text(record,"model");
        if (*cwd) {
            g_autofree char *translated = board_path(cwd);
            put(r->live,"cwd",clipped(translated ? translated : cwd,1000));
        }
        g_autofree char *msg = g_strdup_printf("Started%s%s%s%s",*model ? " with " : "",model,*cwd ? " in " : "",cwd);
        event(r,"start",msg);
        push(r,msg);
    } else if (!strcmp(type,"assistant")) {
        for (guint i = 0; i < len(content); i++) {
            Json *c = at(content,i);
            if (!strcmp(text(c,"type"),"tool_use")) tool_event(r,c);
            if (strcmp(text(c,"type"),"text")) continue;
            g_autofree char *copy = g_strdup(text(c,"text"));
            if (*g_strstrip(copy)) event(r,"text",copy);
            push(r,text(c,"text"));
        }
    } else if (!strcmp(type,"user")) {
        g_autofree char *replay = flag(record,"isReplay") && !flag(record,"isSynthetic") ?
                                  message_text(content,TRUE) : NULL;
        if (replay) {
            if (!flag(r->live,"prompted")) put(r->live,"prompted",yes(TRUE));
            else if (*g_strstrip(replay)) {
                event(r,"message",replay);
                g_autofree char *msg = g_strconcat("» ",replay,NULL);
                push(r,msg);
            }
        } else for (guint i = 0; i < len(content); i++) {
            Json *c = at(content,i);
            if (!strcmp(text(c,"type"),"tool_result") && flag(c,"is_error")) tool_error(r,c);
        }
    } else if (!strcmp(type,"result")) result_event(r,record);
}

// Retain incomplete bytes across polls (including a split UTF-8 character).
// Never send the raw contents of an overlong structured tool record.
static void read_log(Run *r) {
    int fd = open(r->log,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    if (fd < 0) return;
    struct stat st;
    if (!fstat(fd,&st) && S_ISREG(st.st_mode) && st.st_uid == geteuid()) {
        if (st.st_size < r->offset) reset_live(r);
        char buf[64*1024];
        while (r->offset < st.st_size) {
            ssize_t n = pread(fd,buf,MIN(st.st_size-r->offset,(gint64)sizeof buf),r->offset);
            if (n <= 0) break;
            r->offset += n;
            r->grew = g_get_real_time()/1000;
            const char *p = buf, *end = buf+n;
            while (p < end) {
                const char *nl = memchr(p,'\n',end-p);
                gsize count = (nl ? nl : end) - p;
                if (r->partial->len + count > 16*1024*1024) {
                    r->oversized = TRUE;
                    g_string_free(r->partial,TRUE);
                    r->partial = g_string_new(NULL);
                } else if (!r->oversized) g_string_append_len(r->partial,p,count);
                if (!nl) break;
                consume(r);
                p = nl+1;
            }
        }
    }
    close(fd);
}

static Json *wire(Run *r, gboolean fill) {
    Json *out = obj(), *lines = arr(), *events = arr();
    put(out,"offset",num(r->offset));
    put(out,"grew",num(r->grew));
    put(out,"seq",num(r->seq));
    put(out,"lines",lines);
    put(out,"events",events);
    const char *keys[] = {"refused","result","session","cost","isError","cwd",NULL};
    for (guint i=0; keys[i]; i++) put(out,keys[i],ref(field(r->live,keys[i])));
    if (flag(r->live,"prompted")) put(out,"prompted",yes(TRUE));
    gsize size = strlen(json(out));
    if (size > WIRE_MAX/2) {
        put(out,"result",clipped(text(r->live,"result"),1000));
        size = strlen(json(out));
    }
    Json *all = field(r->live,"lines");
    guint start = len(all);
    while (start) {
        gsize needed = strlen(json(at(all,start-1)))+1;
        if (size+needed > WIRE_MAX/2) break;
        size += needed;
        start--;
    }
    for (guint i=start; i<len(all); i++) add(lines,ref(at(all,i)));
    Json *history = field(r->live,"events");
    gboolean selected[500] = {0};
    for (int i=(int)len(history)-1; i>=0; i--) {
        Json *e = at(history,i);
        if (!fill && integer(e,"n") <= r->sent_seq) break;
        gsize needed = strlen(json(e))+1;
        if (size+needed > WIRE_MAX) continue;
        selected[i] = TRUE;
        size += needed;
    }
    for (guint i=0; i<len(history); i++) if (selected[i]) add(events,ref(at(history,i)));
    return out;
}
