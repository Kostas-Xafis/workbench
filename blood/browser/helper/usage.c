// The existing Blood scanner filters byte ranges. Retain accounting fields
// only, never prompts, answers, or a reference to a complete transcript.
#include "jobs.h"
#include <math.h>
#include <sys/stat.h>
#include <stdlib.h>
#include <fcntl.h>
#include <unistd.h>

typedef struct {
    char *key;
    gint64 time, tokens[6];
    const char *model,*session,*cwd,*app;
    int side, fast;
} Record;
typedef struct {
    char *path;
    const char *kind;
    gint64 offset, size, started, previous[5];
    const char *thread,*session,*cwd,*model;
    int side;
    GStringChunk *strings;
    GHashTable *ids;
    GPtrArray *records;
    Json *titles,*branches;
    guint generation;
} Log;
static GMutex lock;
static GPtrArray *logs;
static GHashTable *by_path;
static guint generation;
static gint64 last_scan;
static char *source;

static void discard(gpointer ptr) {
    Log *l=ptr;
    g_hash_table_remove(by_path,l->path);
    g_free(l->path);
    g_string_chunk_free(l->strings);
    g_hash_table_destroy(l->ids);
    g_ptr_array_free(l->records,TRUE);
    json_object_put(l->titles);
    json_object_put(l->branches);
    g_free(l);
}
static gint64 timestamp(const char *s) {
    g_autoptr(GDateTime) t=g_date_time_new_from_iso8601(s,NULL);
    return t ? g_date_time_to_unix(t)*1000+g_date_time_get_microsecond(t)/1000:0;
}
static const char *save(Log *l,const char *s) {
    return g_string_chunk_insert_const(l->strings,s);
}
static void remember(Log *l,const char *key,Record r) {
    if (!*key) return;
    Record *old=g_hash_table_lookup(l->ids,key);
    if (old && strcmp(l->kind,"codex") && old->tokens[4]>r.tokens[4]) return;
    r.key=old ? old->key : g_string_chunk_insert(l->strings,key);
    if (!old) {
        old=g_new(Record,1);
        g_ptr_array_add(l->records,old);
        g_hash_table_insert(l->ids,r.key,old);
    }
    *old=r;
}
static void claude(Log *l,Json *doc) {
    const char *id=str(doc,"sessionId"), *branch=str(doc,"gitBranch");
    if (*branch && *id && strcmp(branch,"HEAD")) SET(l->branches,id,STR(branch));
    const char *type=str(doc,"type");
    if (!strcmp(type,"custom-title") || !strcmp(type,"ai-title")) {
        const char *value=str(doc,"customTitle");
        if (!*value) value=str(doc,"aiTitle");
        if (!*value) value=str(doc,"title");
        g_autofree char *title=g_strdup(value);
        if (*id && *g_strstrip(title)) SET(l->titles,id,STR(title));
        return;
    }
    Json *m=GET(doc,"message"),*u=GET(m,"usage"),*cc=GET(u,"cache_creation");
    const char *model=str(m,"model"),*entry=str(doc,"entrypoint");
    if (!u || !*model || !strcmp(model,"<synthetic>")) return;
    const char *key=str(m,"id");
    if (!*key) key=str(doc,"requestId");
    if (!*key) key=str(doc,"uuid");
    gint64 w=NUM(GET(u,"cache_creation_input_tokens")), long_write=NUM(GET(cc,"ephemeral_1h_input_tokens"));
    gint64 short_write=cc?NUM(GET(cc,"ephemeral_5m_input_tokens")):w;
    remember(l,key,(Record){
        .time=timestamp(str(doc,"timestamp")), .model=save(l,model), .session=save(l,id),
        .cwd=save(l,str(doc,"cwd")), .app=save(l,*entry?entry:"unknown"),
        .side=json_object_get_boolean(GET(doc,"isSidechain")) || strstr(l->path,"/subagents/"),
        .fast=!strcmp(str(u,"speed"),"fast"),
        .tokens={NUM(GET(u,"input_tokens")), MAX(short_write,w-long_write),long_write,
                 NUM(GET(u,"cache_read_input_tokens")),NUM(GET(u,"output_tokens")),0}
    });
}
static void counts(Json *o,gint64 *values) {
    const char *names[]={"input_tokens","cached_input_tokens","cache_write_input_tokens","output_tokens","total_tokens"};
    for (int i=0;i<5;i++) {
        Json *v=GET(o,names[i]);
        gint64 n=NUM(v);
        values[i]=json_object_is_type(v,json_type_int) && n>0 && n<=9007199254740991LL ? n:0;
    }
    if (!values[4]) values[4]=values[0]+values[3];
}
static void codex(Log *l,Json *doc) {
    const char *type=str(doc,"type");
    Json *p=GET(doc,"payload");
    if (!p) return;
    if (!strcmp(type,"session_meta")) {
        if (l->thread || !*str(p,"id")) return;
        l->thread=save(l,str(p,"id"));
        Json *src=GET(p,"source"),*sub=GET(src,"subagent");
        const char *parent=str(p,"parent_thread_id");
        if (!*parent) parent=str(GET(sub,"thread_spawn"),"parent_thread_id");
        l->side=*parent || sub || !strcmp(text(src),"subagent");
        const char *root=str(p,"session_id");
        if (!*root) root=parent;
        l->session=l->side && *root ? save(l,root):l->thread;
        l->started=timestamp(*str(p,"timestamp") ? str(p,"timestamp"):str(doc,"timestamp"));
        l->model=save(l,str(p,"model")); l->cwd=save(l,str(p,"cwd"));
        const char *b=str(GET(p,"git"),"branch");
        if (!l->side && *b && strcmp(b,"HEAD")) SET(l->branches,l->session,STR(b));
        return;
    }
    if (!l->thread) return;
    if (!strcmp(type,"turn_context")) {
        if (*str(p,"model")) l->model=save(l,str(p,"model"));
        if (*str(p,"cwd")) l->cwd=save(l,str(p,"cwd"));
        return;
    }
    Json *info=GET(p,"info");
    if (strcmp(type,"event_msg") || strcmp(str(p,"type"),"token_count") || !info) return;
    gint64 ts=timestamp(str(doc,"timestamp"));
    if (!ts) return;
    Json *cumulative=GET(info,"total_token_usage"), *last=GET(info,"last_token_usage");
    gint64 before[5],total[5],delta[5];
    memcpy(before,l->previous,sizeof before);
    counts(cumulative,total);
    if (cumulative) {
        if (total[4]==before[4]) return;
        memcpy(l->previous,total,sizeof total);
    }
    if (ts<l->started || (!last && !cumulative)) return;
    if (last) counts(last,delta);
    else for (int i=0;i<5;i++) delta[i]=MAX(0,total[i]-(total[4]>=before[4]?before[i]:0));
    gint64 input=delta[0],read=MIN(input,delta[1]),write=MIN(input-read,delta[2]),output=delta[3];
    gint64 unknown=input || output ? 0:delta[4];
    if (!input && !output && !unknown) return;
    g_autofree char *key=cumulative ? g_strdup_printf("codex:%s:%" G_GINT64_FORMAT,l->thread,total[4])
                                     : g_strdup_printf("codex:%s:%s",l->thread,str(doc,"timestamp"));
    remember(l,key,(Record){.time=ts,.model=unknown?"Codex total only":*l->model?l->model:"Unknown Codex model",
        .session=l->session,.cwd=l->cwd,.app="codex",.side=l->side,
        .tokens={input-read-write,write,0,read,output,unknown}});
}

static void record(Log *l,const char *s) {
    g_autoptr(Json) doc=json_tokener_parse(s);
    if (!doc) return;
    if (!strcmp(l->kind,"index")) {
        const char *id=str(doc,"id");
        g_autofree char *title=copy_text(doc,"thread_name");
        if (*id && *g_strstrip(title)) SET(l->titles,id,STR(title));
    } else if (!strcmp(l->kind,"codex")) codex(l,doc);
    else claude(l,doc);
}

static void visit(const char *path,const char *kind,GPtrArray *dirty,int depth) {
    struct stat s;
    if (lstat(path,&s) || depth>32) return;
    if (S_ISDIR(s.st_mode)) {
        g_autoptr(GDir) dir=g_dir_open(path,0,NULL);
        if (!dir) return;
        const char *name;
        while ((name=g_dir_read_name(dir))) {
            if (!g_utf8_validate(name,-1,NULL)) continue;
            g_autofree char *child=g_build_filename(path,name,NULL);
            visit(child,kind,dirty,depth+1);
        }
        return;
    }
    if (!S_ISREG(s.st_mode) || !g_str_has_suffix(path,".jsonl")) return;
    Log *l=g_hash_table_lookup(by_path,path);
    if (l && l->size>s.st_size) { g_ptr_array_remove(logs,l); l=NULL; }
    if (!l) {
        l=g_new0(Log,1); l->path=g_strdup(path); l->kind=kind;
        l->strings=g_string_chunk_new(512);
        l->ids=g_hash_table_new(g_str_hash,g_str_equal);
        l->records=g_ptr_array_new_with_free_func(g_free);
        l->titles=OBJ(); l->branches=OBJ();
        g_ptr_array_add(logs,l);
        g_hash_table_insert(by_path,l->path,l);
    }
    l->generation=generation;
    if (l->size!=s.st_size) { l->size=s.st_size; g_ptr_array_add(dirty,l); }
}

// A completion offset is mandatory for each file. On rejection, rebuild
// the incomplete file in isolation. Never replay a partial Codex delta.
static gboolean scan_batch(Log **files,guint n,guint *finished) {
    *finished=0;
    g_autofree char *exe=g_file_read_link("/proc/self/exe",NULL);
    g_autofree char *dir=g_path_get_dirname(exe);
    g_autofree char *scanner=g_build_filename(dir,"usage-scan",NULL);
    g_autoptr(Json) req=ARR();
    for (guint i=0;i<n;i++) {
        Log *l=files[i];
        Json *item=OBJ();
        SET(item,"path",STR(l->path)); SET(item,"kind",STR(l->kind));
        SET(item,"size",INT(l->size)); SET(item,"offset",INT(l->offset));
        PUSH(req,item);
    }
    g_autoptr(GSubprocess) proc=g_subprocess_new(G_SUBPROCESS_FLAGS_STDIN_PIPE|G_SUBPROCESS_FLAGS_STDOUT_PIPE|G_SUBPROCESS_FLAGS_STDERR_SILENCE,
                                               NULL,scanner,NULL);
    if (!proc) return FALSE;
    GOutputStream *sink=g_subprocess_get_stdin_pipe(proc);
    const char *wire=json(req);
    gboolean ok=g_output_stream_write_all(sink,wire,strlen(wire),NULL,NULL,NULL);
    g_output_stream_close(sink,NULL,NULL);
    g_autoptr(GDataInputStream) reader=g_data_input_stream_new(g_subprocess_get_stdout_pipe(proc));
    g_buffered_input_stream_set_buffer_size(G_BUFFERED_INPUT_STREAM(reader),256*1024);
    guint index=0;
    while (ok) {
        g_autofree char *line=g_data_input_stream_read_line(reader,NULL,NULL,NULL);
        if (!line) break;
        g_autoptr(Json) pair=json_tokener_parse(line);
        if (length(pair)!=2 || index>=n || NUM(AT(pair,0))!=index) { ok=FALSE; break; }
        Json *value=AT(pair,1);
        Log *l=files[index];
        if (json_object_is_type(value,json_type_int) && NUM(value)>=0 && NUM(value)<=l->size-l->offset) {
            l->offset+=NUM(value);
            index++;
        } else if (json_object_is_type(value,json_type_string)) record(l,text(value));
        else { ok=FALSE; break; }
    }
    if (!ok) g_subprocess_force_exit(proc);
    *finished=index;
    return g_subprocess_wait_check(proc,NULL,NULL) && ok && index==n;
}

// Rare fallback for a BOM, invalid UTF-8 or a very long tool response
// rejected by the fast scanner. Consume complete lines up to the snapshot,
// with an upper bound on the memory used by a single record.
static gboolean recover(Log *l) {
    int fd=open(l->path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
    if (fd<0) return FALSE;
    struct stat st;
    if (fstat(fd,&st) || !S_ISREG(st.st_mode) || st.st_size<l->size) { close(fd); return FALSE; }
    g_hash_table_remove_all(l->ids);
    g_ptr_array_set_size(l->records,0);
    g_string_chunk_clear(l->strings);
    json_object_put(l->titles); json_object_put(l->branches);
    l->titles=OBJ(); l->branches=OBJ();
    l->thread=l->session=l->cwd=l->model=NULL;
    l->offset=l->started=l->side=0;
    memset(l->previous,0,sizeof l->previous);
    g_autoptr(GString) line=g_string_new(NULL);
    char buf[65536];
    gboolean skip=FALSE;
    for (gint64 pos=0;pos<l->size;) {
        ssize_t n=read(fd,buf,MIN((gint64)sizeof buf,l->size-pos));
        if (n<=0) { close(fd); return FALSE; }
        for (char *p=buf;p<buf+n;) {
            char *end=memchr(p,'\n',buf+n-p);
            size_t len=(end?end:buf+n)-p;
            if (line->len+len>64*1024*1024) skip=TRUE;
            if (!skip) g_string_append_len(line,p,len);
            if (!end) break;
            p=end+1;
            const char *raw=line->str;
            if (g_str_has_prefix(raw,"\xef\xbb\xbf")) raw+=3;
            if (!skip && g_utf8_validate(raw,-1,NULL)) record(l,raw);
            l->offset=pos+(p-buf);
            skip=FALSE;
            g_string_truncate(line,0);
        }
        pos+=n;
    }
    close(fd);
    return TRUE;
}

static gboolean refresh(gboolean force) {
    if (last_scan && !force && g_get_monotonic_time()-last_scan<5*G_TIME_SPAN_SECOND) return TRUE;
    if (!logs) {
        logs=g_ptr_array_new_with_free_func(discard);
        by_path=g_hash_table_new(g_str_hash,g_str_equal);
        g_autofree char *claude=g_build_filename(g_get_home_dir(),".claude",NULL);
        source=g_build_filename(g_getenv("CLAUDE_CONFIG_DIR") ?: claude,"projects",NULL);
    }
    generation++;
    g_autoptr(GPtrArray) dirty=g_ptr_array_new();
    visit(source,"claude",dirty,0);
    g_autofree char *base=g_build_filename(g_get_home_dir(),".codex",NULL);
    const char *names[]={"sessions","archived_sessions","session_index.jsonl"};
    for (int i=0;i<3;i++) {
        g_autofree char *path=g_build_filename(g_getenv("CODEX_HOME") ?: base,names[i],NULL);
        visit(path,i==2?"index":"codex",dirty,0);
    }
    for (guint i=logs->len;i>0;i--) {
        Log *l=g_ptr_array_index(logs,i-1);
        if (l->generation!=generation) g_ptr_array_remove_index(logs,i-1);
    }
    for (guint i=0;i<dirty->len;) {
        guint end=MIN(i+128,dirty->len);
        guint finished;
        if (!scan_batch((Log **)(dirty->pdata+i),end-i,&finished)) {
            i+=finished;
            if (i==end) continue;
            if (recover(dirty->pdata[i])) { i++; continue; }
            for (guint j=i;j<dirty->len;j++) g_ptr_array_remove(logs,dirty->pdata[j]);
            last_scan=0;
            return FALSE;
        }
        i=end;
    }
    last_scan=g_get_monotonic_time();
    return TRUE;
}

typedef struct { const char *pattern; double prices[5]; } Rate;
static Rate rates[]={
#include "prices.inc"
};
static Rate *rate(const char *model) {
    static GHashTable *cache;
    if (!cache) cache=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    gpointer r=NULL;
    if (g_hash_table_lookup_extended(cache,model,NULL,&r)) return r;
    for (guint i=0;i<G_N_ELEMENTS(rates);i++)
        if (g_regex_match_simple(rates[i].pattern,model,0,0)) { r=&rates[i]; break; }
    g_hash_table_insert(cache,g_strdup(model),r);
    return r;
}
static gboolean long_context(Record *r) {
    return r->tokens[0]+r->tokens[1]+r->tokens[2]+r->tokens[3]>272000 &&
        (g_str_has_prefix(r->model,"gpt-6") || g_str_has_prefix(r->model,"gpt-5.4") || g_str_has_prefix(r->model,"gpt-5.5"));
}
static double cost(Record *r) {
    Rate *p=rate(r->model);
    if (!p) return 0;
    double *v=p->prices;
    double in=r->tokens[0]*v[0]+r->tokens[1]*v[3]+r->tokens[2]*v[4]+r->tokens[3]*v[2];
    double out=r->tokens[4]*v[1];
    return (long_context(r)?in*2+out*1.5:(in+out)*(r->fast?2:1))/1e6;
}
static Json *place(const char *cwd,Json *projects) {
    g_autofree char *at=board_path(cwd);
    g_autofree char *root=g_strdup(cwd), *key=NULL, *label=NULL;
    Json *best=NULL;
    EACH(projects,i) {
        Json *p=AT(projects,i);
        if (within(at,str(p,"path")) && strlen(str(p,"path"))>strlen(str(best,"path"))) best=p;
    }
    const char *home=g_get_home_dir();
    g_autofree char *desktop=g_build_filename(home,".config","Claude",NULL);
    if (best) { key=copy_text(best,"slug"); label=copy_text(best,"name"); }
    else if (within(cwd,desktop) || strstr(cwd,"/scratch-workspaces/")) {
        key=g_strdup("~desktop"); label=g_strdup("Desktop chats");
    } else if (!*cwd) {
        key=g_strdup("~unknown"); label=g_strdup("Unknown folder");
    } else {
        char *wt=strstr(root,"/.claude/worktrees/");
        if (wt) *wt=0;
        g_autofree char *probe=g_strdup(root);
        while (strlen(probe)>strlen(home)) {
            g_autofree char *path=g_build_filename(probe,".git",NULL);
            if (g_file_test(path,G_FILE_TEST_EXISTS)) { g_free(root); root=g_strdup(probe); break; }
            char *parent=g_path_get_dirname(probe);
            if (!strcmp(parent,probe)) { g_free(parent); break; }
            g_free(probe); probe=parent;
        }
        if (!strcmp(root,home)) { key=g_strdup("~home"); label=g_strdup("Home folder"); }
        else { key=g_strconcat("~",root,NULL); label=g_path_get_basename(root); }
    }
    Json *entry=OBJ();
    SET(entry,"key",STR(key)); SET(entry,"name",STR(label)); SET(entry,"board",BOOL(best!=NULL));
    return entry;
}

static int index_of(Json *ids,Json *values,const char *label) {
    Json *v=GET(ids,label);
    if (v) return NUM(v);
    int index=length(values);
    SET(ids,label,INT(index)); PUSH(values,STR(label));
    return index;
}
static void add(Json *row,int i,gint64 n) {
    json_object_array_put_idx(row,i,INT(NUM(AT(row,i))+n));
}
static Json *aggregate(GPtrArray *all,Json *projects,Json *titles,Json *branches,int codex_count,int total) {
    g_autoptr(Json) mi=OBJ(),ai=OBJ(),si=OBJ(),pj=OBJ(),locations=OBJ(),by_group=OBJ();
    Json *out=OBJ(),*models=ARR(),*apps=ARR(),*sessions=ARR(),*places=ARR(),*rows=ARR(),*unpriced=ARR();
    for (guint i=0;i<all->len;i++) {
        Record *r=all->pdata[i];
        if (!r->time) continue;
        int model=index_of(mi,models,r->model),app=index_of(ai,apps,r->app),project;
        Json *matched=GET(locations,r->cwd);
        if (matched) project=NUM(matched);
        else {
            Json *p=place(r->cwd,projects);
            const char *key=str(p,"key");
            if (GET(pj,key)) { project=NUM(GET(pj,key)); json_object_put(p); }
            else { project=length(places); SET(pj,key,INT(project)); PUSH(places,p); }
            SET(locations,r->cwd,INT(project));
        }
        gboolean fresh=!GET(si,r->session);
        int session=index_of(si,sessions,r->session);
        if (fresh) {
            Json *data=OBJ();
            SET(data,"id",STR(r->session)); SET(data,"title",STR(str(titles,r->session)));
            SET(data,"branch",STR(str(branches,r->session))); SET(data,"app",INT(app));
            SET(data,"project",INT(project)); SET(data,"first",INT(r->time)); SET(data,"last",INT(r->time));
            json_object_array_put_idx(sessions,session,data);
        } else {
            Json *data=AT(sessions,session);
            if (!r->side) SET(data,"project",INT(project));
            if (r->time<NUM(GET(data,"first"))) SET(data,"first",INT(r->time));
            if (r->time>NUM(GET(data,"last"))) SET(data,"last",INT(r->time));
        }
        gint64 hour=r->time/3600000*3600000;
        int longctx=long_context(r);
        char key[160];
        g_snprintf(key,sizeof key,"%"G_GINT64_FORMAT"|%d|%d|%d|%d|%d|%d|%d",hour,model,project,session,app,r->side,longctx,r->fast);
        Json *row=GET(by_group,key);
        if (!row) {
            row=ARR();
            gint64 fields[16]={hour,model,project,session,app,r->side,0,0,0,0,0,0,0,0,longctx,r->fast};
            for (int j=0;j<16;j++) PUSH(row,INT(fields[j]));
            SET(by_group,key,REF(row)); PUSH(rows,row);
        }
        if (!r->tokens[5]) add(row,6,1);
        for (int j=0;j<5;j++) add(row,7+j,r->tokens[j]);
        add(row,13,r->tokens[5]);
        json_object_array_put_idx(row,12,DBL(json_object_get_double(AT(row,12))+cost(r)));
    }
    EACH(rows,i) {
        Json *row=AT(rows,i);
        json_object_array_put_idx(row,12,DBL(round(json_object_get_double(AT(row,12))*1e6)/1e6));
    }
    EACH(models,i) {
        Json *id=AT(models,i),*m=OBJ(),*prices=NULL;
        Rate *p=rate(text(id));
        if (p) { prices=ARR(); for (int j=0;j<5;j++) PUSH(prices,DBL(p->prices[j])); }
        else PUSH(unpriced,REF(id));
        SET(m,"id",REF(id)); SET(m,"price",prices);
        json_object_array_put_idx(models,i,m);
    }
    SET(out,"generated",INT(g_get_real_time()/1000)); SET(out,"source",STR(source));
    SET(out,"codexFiles",INT(codex_count)); SET(out,"files",INT(total));
    SET(out,"models",models); SET(out,"apps",apps); SET(out,"projects",places);
    SET(out,"sessions",sessions); SET(out,"unpriced",unpriced); SET(out,"rows",rows);
    return out;
}

Json *usage_job(const char *kind,Json *data,GError **err) {
    gboolean costs=!strcmp(kind,"costs");
    g_autoptr(Json) want=OBJ(),titles=OBJ(),branches=OBJ();
    Json *sessions=GET(data,"sessions");
    EACH(sessions,i) if (*text(AT(sessions,i))) SET(want,text(AT(sessions,i)),BOOL(TRUE));
    if (costs && !json_object_object_length(want)) return OBJ();
    gint64 since=NUM(GET(data,"since"));
    g_autoptr(GMutexLocker) guard=g_mutex_locker_new(&lock);
    if (!refresh(json_object_get_boolean(GET(data,"fresh"))))
        return error_msg(err,"A local usage file could not be scanned. Retry after the file settles.");
    g_autoptr(GHashTable) ids=g_hash_table_new(g_str_hash,g_str_equal);
    g_autoptr(GPtrArray) all=g_ptr_array_new();
    int codex_count=0,total=0;
    for (guint i=0;i<logs->len;i++) {
        Log *l=logs->pdata[i];
        codex_count+=!strcmp(l->kind,"codex");
        total+=strcmp(l->kind,"index")!=0;
        json_object_object_foreach(l->titles,k,v) { SET(titles,k,REF(v)); }
        json_object_object_foreach(l->branches,key,b) { if (!GET(branches,key)) SET(branches,key,REF(b)); }
        for (guint j=0;j<l->records->len;j++) {
            Record *r=l->records->pdata[j];
            if (costs && (!GET(want,r->session) || r->time<since)) continue;
            guint pos=GPOINTER_TO_UINT(g_hash_table_lookup(ids,r->key));
            if (!pos) {
                g_ptr_array_add(all,r);
                g_hash_table_insert(ids,r->key,GUINT_TO_POINTER(all->len));
            } else if (r->tokens[4]>((Record*)all->pdata[pos-1])->tokens[4]) all->pdata[pos-1]=r;
        }
    }
    if (!costs) return aggregate(all,GET(data,"projects"),titles,branches,codex_count,total);
    Json *out=OBJ();
    for (guint i=0;i<all->len;i++) {
        Record *r=all->pdata[i];
        SET(out,r->session,DBL(json_object_get_double(GET(out,r->session))+cost(r)));
    }
    return out;
}
