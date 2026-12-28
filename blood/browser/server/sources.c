// Local report data sources. Only this process holds the source key. The
// asynchronous request receives a private copy of its inputs and cannot
// access the board connection. libcrypto implements the existing v1 format.
#include "board.h"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <libsoup/soup.h>
#include <math.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define GET json_object_object_get
#define SET json_object_object_add
#define ADD json_object_array_add
#define AT json_object_array_get_idx
#define EACH(a,i) for(size_t i=0;i<json_object_array_length(a);i++)
#define OBJ json_object_new_object
#define ARR json_object_new_array
#define NUM json_object_new_int64
#define STR json_object_new_string
#define BOOL json_object_new_boolean
#define SAME(a,b) (!strcmp((a),(b)))
#define GRAPH "https://api.cloudflare.com/client/v4/graphql"
#define TRAFFIC "cloudflare-visits"
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)
G_DEFINE_AUTOPTR_CLEANUP_FUNC(EVP_CIPHER_CTX,EVP_CIPHER_CTX_free)

static int active;
static gboolean refreshing;
extern int local_current(void);

static const char *wire(Json *j) {
    return json_object_to_json_string_ext(j,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE);
}
static gboolean keyfile(unsigned char *key,gboolean create) {
    const char *configured=g_getenv("WB_SOURCES_KEY");
    g_autofree char *path=configured?g_strdup(configured):g_build_filename(g_get_user_config_dir(),"workbench","sources.key",NULL);
    int fd=open(path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
    if (fd<0 && errno==ENOENT && create) {
        g_autofree char *dir=g_path_get_dirname(path);
        if (g_mkdir_with_parents(dir,0700) || RAND_bytes(key,32)!=1) return FALSE;
        g_autofree char *text=g_base64_encode(key,32);
        fd=open(path,O_WRONLY|O_EXCL|O_CREAT|O_CLOEXEC|O_NOFOLLOW,0600);
        if (fd<0) return FALSE;
        gboolean ok=write(fd,text,strlen(text))==(ssize_t)strlen(text) && fsync(fd)==0;
        close(fd);
        return ok;
    }
    if (fd<0) return FALSE;
    struct stat s;
    char data[80]={0};
    gboolean ok=!fstat(fd,&s) && S_ISREG(s.st_mode) && !(s.st_mode&0077) && s.st_uid==getuid() &&
        s.st_size>0 && s.st_size<(off_t)sizeof data && read(fd,data,sizeof data-1)==s.st_size;
    close(fd);
    if (!ok) return FALSE;
    gsize n=0;
    g_autofree guchar *raw=g_base64_decode(g_strstrip(data),&n);
    if (n==32) memcpy(key,raw,n);
    OPENSSL_cleanse(data,sizeof data);
    if (raw) OPENSSL_cleanse(raw,n);
    return n==32;
}
static Json *unseal(Json *source) {
    g_auto(GStrv) parts=g_strsplit(field(source,"headers"),".",-1);
    if (g_strv_length(parts)!=3 || !SAME(parts[0],"v1")) return NULL;
    gsize ivlen,len;
    g_autofree guchar *iv=g_base64_decode(parts[1],&ivlen),*ct=g_base64_decode(parts[2],&len);
    if (ivlen!=12 || len<16 || len>1024*1024) return NULL;
    g_autofree char *aad=g_strdup_printf("wb-source:%s/%s",field(source,"project"),field(source,"name"));
    g_autofree guchar *plain=g_malloc0(len+1);
    g_autoptr(EVP_CIPHER_CTX) ctx=EVP_CIPHER_CTX_new();
    unsigned char key[32];
    int n,m;
    gboolean ok=ctx && keyfile(key,FALSE) && EVP_DecryptInit_ex(ctx,EVP_aes_256_gcm(),NULL,key,iv)==1 &&
        EVP_DecryptUpdate(ctx,NULL,&n,(const unsigned char*)aad,strlen(aad))==1 &&
        EVP_DecryptUpdate(ctx,plain,&n,ct,len-16)==1 &&
        EVP_CIPHER_CTX_ctrl(ctx,EVP_CTRL_GCM_SET_TAG,16,ct+len-16)==1 && EVP_DecryptFinal_ex(ctx,plain+n,&m)==1;
    OPENSSL_cleanse(key,sizeof key);
    Json *obj=ok?json_tokener_parse((char*)plain):NULL;
    OPENSSL_cleanse(plain,len);
    if (!json_object_is_type(obj,json_type_object)) { json_object_put(obj); return NULL; }
    return obj;
}
static char *seal_headers(const char *project,const char *name,Json *headers,const unsigned char *key) {
    unsigned char iv[12];
    g_autofree char *aad=g_strdup_printf("wb-source:%s/%s",project,name);
    const char *text=wire(headers);
    g_autofree unsigned char *ct=g_malloc(strlen(text)+32);
    g_autoptr(EVP_CIPHER_CTX) ctx=EVP_CIPHER_CTX_new();
    int n,m;
    gboolean ok=ctx && RAND_bytes(iv,sizeof iv)==1 &&
        EVP_EncryptInit_ex(ctx,EVP_aes_256_gcm(),NULL,key,iv)==1 &&
        EVP_EncryptUpdate(ctx,NULL,&n,(unsigned char*)aad,strlen(aad))==1 &&
        EVP_EncryptUpdate(ctx,ct,&n,(unsigned char*)text,strlen(text))==1 && EVP_EncryptFinal_ex(ctx,ct+n,&m)==1 &&
        EVP_CIPHER_CTX_ctrl(ctx,EVP_CTRL_GCM_GET_TAG,16,ct+n+m)==1;
    if (!ok) return NULL;
    g_autofree char *a=g_base64_encode(iv,12),*b=g_base64_encode(ct,n+m+16);
    return g_strconcat("v1.",a,".",b,NULL);
}

static char *seal_traffic(const char *project,Json *headers) {
    unsigned char key[32];
    char *result=keyfile(key,TRUE)?seal_headers(project,TRAFFIC,headers,key):NULL;
    OPENSSL_cleanse(key,sizeof key);
    return result;
}

// Encrypt only the rows being transferred under an ephemeral upload key.
// The existing reseal endpoint accepts this key. The machine key stays local.
char *source_for_upload(Json *source,const unsigned char *key) {
    g_autoptr(Json) headers=unseal(source);
    if (!headers) return NULL;
    return seal_headers(field(source,"project"),field(source,"name"),headers,key);
}

static void append_query(GString *url,gboolean *has,const char *k,Json *v) {
    if (!v) return;
    if (json_object_is_type(v,json_type_array)) {
        EACH(v,i) append_query(url,has,k,AT(v,i));
    } else {
        g_autofree char *key=g_uri_escape_string(k,NULL,FALSE);
        g_autofree char *value=g_uri_escape_string(json_object_get_string(v),NULL,FALSE);
        g_string_append_printf(url,"%c%s=%s",*has?'&':'?',key,value);
        *has=TRUE;
    }
}
static char *url_for(const char *base,const char *path,Json *query) {
    g_autoptr(GUri) origin=g_uri_parse(base,G_URI_FLAGS_ENCODED,NULL);
    if (!origin || !g_uri_get_host(origin) || g_uri_get_userinfo(origin) || g_uri_get_query(origin) || g_uri_get_fragment(origin)) return NULL;
    const char *scheme=g_uri_get_scheme(origin),*host=g_uri_get_host(origin);
    gboolean loopback=SAME(host,"localhost")||SAME(host,"127.0.0.1")||SAME(host,"::1");
    if (!SAME(scheme,"https") && !(SAME(scheme,"http") && loopback)) return NULL;
    if (g_str_has_prefix(path,"//") || g_uri_peek_scheme(path) || g_regex_match_simple("[\\x00-\\x20\\x7f\\\\#]",path,0,0)) return NULL;
    g_auto(GStrv) pieces=g_strsplit(path,"?",2);
    gboolean has=*path && pieces[1];
    g_autofree char *decoded=g_uri_unescape_string(*path?pieces[0]:"","/\\");
    if (!decoded || g_regex_match_simple("(^|/)\\.\\.?(/|$)|%[a-fA-F0-9]{2}",decoded,0,0)) return NULL;
    g_autoptr(GString) url=g_string_new(base);
    if (*path && *path!='?' && *path!='/' && !g_str_has_suffix(base,"/")) g_string_append_c(url,'/');
    g_string_append(url,path);
    if (query) {
        if (!json_object_is_type(query,json_type_object)) return NULL;
        json_object_object_foreach(query,k,v) append_query(url,&has,k,v);
    }
    return g_string_free(g_steal_pointer(&url),FALSE);
}
static Json *failed(const char *error) {
    Json *out=OBJ();
    SET(out,"ok",BOOL(FALSE)); SET(out,"status",NUM(0)); SET(out,"error",STR(error));
    return out;
}
static Json *transfer(const char *url,const char *method,Json *headers,Json *body) {
    g_autoptr(SoupSession) session=soup_session_new_with_options("timeout",20,NULL);
    g_autoptr(SoupMessage) message=soup_message_new(method,url);
    if (!message) return failed("Invalid source URL.");
    soup_message_add_flags(message,SOUP_MESSAGE_NO_REDIRECT);
    SoupMessageHeaders *h=soup_message_get_request_headers(message);
    soup_message_headers_replace(h,"Accept","application/json, text/*;q=0.9, */*;q=0.5");
    json_object_object_foreach(headers,k,v) {
        const char *value=json_object_get_string(v);
        if (!json_object_is_type(v,json_type_string) || strlen(value)!=(size_t)json_object_get_string_len(v) || strpbrk(value,"\r\n") ||
            !g_regex_match_simple("^[!#$%&'*+.^_\x60|~0-9a-z-]+$",k,G_REGEX_CASELESS,0) ||
            g_regex_match_simple("^(host|content-length|content-type|connection|transfer-encoding|cookie)$",k,G_REGEX_CASELESS,0))
            return failed("Invalid stored source headers.");
        soup_message_headers_replace(h,k,value);
    }
    if (body) {
        gboolean plain=json_object_is_type(body,json_type_string);
        const char *data=plain?json_object_get_string(body):wire(body);
        size_t len=plain?(size_t)json_object_get_string_len(body):strlen(data);
        if (len>1048576) return failed("Request body exceeds 1 MiB.");
        g_autoptr(GBytes) bytes=g_bytes_new(data,len);
        soup_message_set_request_body_from_bytes(message,plain?"text/plain; charset=utf-8":"application/json",bytes);
    }
    g_autoptr(GInputStream) stream=soup_session_send(session,message,NULL,NULL);
    if (!stream) return failed("Source unreachable.");
    g_autoptr(GString) bytes=g_string_new(NULL);
    char block[16384];
    gssize n;
    while ((n=g_input_stream_read(stream,block,sizeof block,NULL,NULL))>0) {
        if (bytes->len+n>5*1048576) return failed("Response exceeds 5 MiB.");
        g_string_append_len(bytes,block,n);
    }
    if (n<0) return failed("Incomplete source response.");
    SoupMessageHeaders *reply=soup_message_get_response_headers(message);
    const char *type=soup_message_headers_get_one(reply,"Content-Type");
    const char *location=soup_message_headers_get_one(reply,"Location");
    int status=soup_message_get_status(message);
    Json *result=OBJ();
    SET(result,"ok",BOOL(SOUP_STATUS_IS_SUCCESSFUL(status)));
    SET(result,"status",NUM(status)); SET(result,"type",STR(type?type:""));
    if (location) SET(result,"location",STR(location));
    g_autofree char *text=g_utf8_make_valid(bytes->str,bytes->len);
    if (type && g_regex_match_simple("[/+]json\\b",type,G_REGEX_CASELESS,0)) {
        struct json_tokener *parser=json_tokener_new_ex(64);
        json_tokener_set_flags(parser,JSON_TOKENER_STRICT);
        Json *data=json_tokener_parse_ex(parser,text,strlen(text)+1);
        gboolean ok=json_tokener_get_error(parser)==json_tokener_success;
        json_tokener_free(parser);
        if (ok) { SET(result,"json",data); return result; }
        json_object_put(data);
    }
    SET(result,"text",STR(text));
    return result;
}
static Json *fetch(Json *source,const char *path,Json *opts) {
    if (!source) return failed("No such data source in this project.");
    if (SAME(field(source,"name"),TRAFFIC)) return failed("This connection is only for Analytics.");
    const char *verb=field(opts,"method");
    g_autofree char *method=g_ascii_strup(*verb?verb:"GET",-1);
    gboolean read=SAME(method,"GET") || SAME(method,"HEAD");
    if (!read && !SAME(method,"POST") && !SAME(method,"PUT") && !SAME(method,"PATCH") && !SAME(method,"DELETE"))
        return failed("Unsupported request method.");
    if (!read && !json_object_get_boolean(GET(source,"write"))) return failed("This source is read-only.");
    if (read && GET(opts,"body")) return failed("GET and HEAD take no body.");
    g_autofree char *url=url_for(field(source,"base_url"),path,GET(opts,"query"));
    if (!url) return failed("The request must stay under the configured source URL.");
    g_autoptr(Json) h=unseal(source);
    if (!h) return failed("Could not open the local source headers.");
    return transfer(url,method,h,GET(opts,"body"));
}

static char *day(int offset) {
    g_autoptr(GDateTime) now=g_date_time_new_now_utc();
    g_autoptr(GDateTime) date=g_date_time_add_days(now,offset);
    return g_date_time_format(date,"%Y-%m-%d");
}
static gboolean array(Json *rows) { return json_object_is_type(rows,json_type_array); }
static gboolean object(Json *row) { return json_object_is_type(row,json_type_object); }
static gboolean project_ok(const char *project) {
    g_autoptr(Json) p=one_sql("SELECT slug FROM projects WHERE slug=?",project);
    return p!=NULL;
}
static Json *feeds(void) {
    return rows_sql("SELECT s.* FROM sources s JOIN projects p ON p.slug=s.project WHERE p.archived_at IS NULL AND "
        "(s.name IN('analytics','cloudflare-visits') OR (s.name='admin' AND s.base_url LIKE '%/api/admin' AND "
        "EXISTS(SELECT 1 FROM reports WHERE project=s.project AND name='users'))) ORDER BY s.project,s.name");
}
static Json *analytics(void) {
    g_autofree char *today=day(0),*start=day(-179);
    Json *out=OBJ(),*list=ARR();
    SET(out,"today",STR(today)); SET(out,"feeds",list);
    SET(out,"rows",rows_sql("SELECT * FROM analytics_days WHERE date BETWEEN ? AND ? ORDER BY date",start,today));
    g_autoptr(Json) sources=feeds();
    if (array(sources)) EACH(sources,i) {
        Json *row=OBJ();
        SET(row,"project",STR(field(AT(sources,i),"project")));
        SET(row,"name",STR(field(AT(sources,i),"name")));
        ADD(list,row);
    }
    return out;
}

static const char *validate(const char *project,Json *rows) {
    if (!project_ok(project)) return "Choose a project.";
    if (!array(rows) || !json_object_array_length(rows) || json_object_array_length(rows)>3660)
        return "Supply between 1 and 3,660 daily readings.";
    g_autofree char *today=day(0);
    g_autoptr(GHashTable) seen=g_hash_table_new(g_str_hash,g_str_equal);
    const char *metrics[]={"visits","signups","users","paying","trials","revenue",NULL};
    EACH(rows,i) {
        Json *row=AT(rows,i);
        const char *date=field(row,"date");
        if (!object(row) || !g_regex_match_simple("^[0-9]{4}-[0-9]{2}-[0-9]{2}$",date,0,0) ||
            !g_date_valid_dmy(atoi(date+8),atoi(date+5),atoi(date)) || strcmp(date,today)>0) return "Expected a real UTC date through today.";
        if (!g_hash_table_add(seen,(gpointer)date)) return "Combine duplicate dates first.";
        gboolean any=FALSE;
        json_object_object_foreach(row,k,v) {
            if (SAME(k,"date") || SAME(k,"currency")) continue;
            if (!g_strv_contains(metrics,k)) return "Unknown metric.";
            if (!v) continue;
            any=TRUE;
            if (!json_object_is_type(v,json_type_int) && !json_object_is_type(v,json_type_double)) return "Expected a number.";
            double n=json_object_get_double(v);
            if (!isfinite(n) || n<0 || n>9007199254740991.0 || (!SAME(k,"revenue") && n!=floor(n))) return "Invalid metric.";
        }
        if (!any) return "At least one metric is required.";
        if (GET(row,"revenue") && !g_regex_match_simple("^[A-Z]{3}$",field(row,"currency"),0,0)) return "Revenue requires a currency.";
        g_autoptr(Json) prev=one_sql("SELECT * FROM analytics_days WHERE project=? AND date=?",project,date);
        const char *vals[6];
        for (int j=0;j<6;j++) {
            Json *v=GET(row,metrics[j]);
            vals[j]=json_object_get_string(v?v:GET(prev,metrics[j]));
        }
        if (vals[2] && g_ascii_strtod(vals[2],NULL)<(vals[3]?g_ascii_strtod(vals[3],NULL):0)+(vals[4]?g_ascii_strtod(vals[4],NULL):0))
            return "Paying users and trials exceed total users.";
        const char *currency=GET(row,"revenue")?field(row,"currency"):json_object_get_string(GET(prev,"currency"));
        if (run_sql("INSERT INTO analytics_days(project,date,visits,signups,users,paying,trials,revenue,currency) "
            "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(project,date) DO UPDATE SET visits=excluded.visits,signups=excluded.signups,"
            "users=excluded.users,paying=excluded.paying,trials=excluded.trials,revenue=excluded.revenue,currency=excluded.currency",
            project,date,vals[0],vals[1],vals[2],vals[3],vals[4],vals[5],currency)<0) return "Could not save reading.";
    }
    return NULL;
}
static const char *record(const char *project,Json *rows,Json *connect) {
    if (run_sql("BEGIN IMMEDIATE")<0) return "Database busy.";
    const char *error=NULL;
    if (connect) {
        g_autofree char *sealed=seal_traffic(project,connect);
        if (!sealed || run_sql("INSERT INTO sources(project,name,base_url,write,header_names,headers) VALUES(?,'" TRAFFIC "','" GRAPH "',0,?,?) "
            "ON CONFLICT(project,name) DO UPDATE SET base_url=excluded.base_url,write=0,header_names=excluded.header_names,"
            "headers=excluded.headers,updated_at=datetime('now')",project,"Authorization\nX-WB-Account\nX-WB-Host",sealed)<0)
            error="Could not store this connection.";
    }
    if (!error && (!connect || json_object_array_length(rows))) error=validate(project,rows);
    if (!error && run_sql("COMMIT")>=0) return NULL;
    run_sql("ROLLBACK");
    return error?error:"Could not commit readings.";
}

static Json *accounts(Json *payload) {
    Json *users=GET(payload,"users"),*total=GET(payload,"total");
    if (!array(users) || !json_object_is_type(total,json_type_int) ||
        json_object_get_int64(total)!=(gint64)json_object_array_length(users)) return NULL;
    g_autoptr(Json) rows=ARR();
    g_autoptr(GHashTable) index=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    for (int i=-179;i<=0;i++) {
        char *d=day(i);
        Json *row=OBJ();
        SET(row,"date",STR(d)); SET(row,"signups",NUM(0));
        ADD(rows,row);
        g_hash_table_insert(index,d,row);
    }
    int paying=0,trials=0;
    g_autoptr(GTimeZone) zone=g_time_zone_new_utc();
    EACH(users,i) {
        Json *user=AT(users,i);
        const char *plan=field(user,"plan");
        if (SAME(plan,"paid")) paying++;
        else if (SAME(plan,"trial")) trials++;
        else if (!SAME(plan,"granted") && !SAME(plan,"trialEnded") && !SAME(plan,"free")) return NULL;
        const char *date=field(user,"createdAt");
        g_autofree char *full=strlen(date)==10?g_strconcat(date,"T00:00:00Z",NULL):g_strdup(date);
        g_autoptr(GDateTime) dt=g_date_time_new_from_iso8601(full,zone);
        if (!dt) return NULL;
        g_autoptr(GDateTime) utc=g_date_time_to_utc(dt);
        g_autofree char *key=g_date_time_format(utc,"%Y-%m-%d");
        Json *row=g_hash_table_lookup(index,key);
        if (row) SET(row,"signups",NUM(1+json_object_get_int(GET(row,"signups"))));
    }
    Json *today=AT(rows,179);
    SET(today,"users",NUM(json_object_get_int64(total)));
    SET(today,"paying",NUM(paying)); SET(today,"trials",NUM(trials));
    return g_steal_pointer(&rows);
}
static Json *traffic(Json *headers) {
    const char *id=field(headers,"X-WB-Account"),*host=field(headers,"X-WB-Host"),*auth=field(headers,"Authorization");
    if (!g_regex_match_simple("^[a-fA-F0-9]{32}$",id,0,0) || !g_regex_match_simple("^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$",host,0,0) ||
        !g_str_has_prefix(auth,"Bearer ") || strlen(auth)<=7 || strpbrk(auth,"\r\n")) return NULL;
    g_autofree char *today=day(0),*start=day(-29);
    g_autofree char *query=g_strdup_printf("{viewer{accounts(filter:{accountTag:\"%s\"}){rumPageloadEventsAdaptiveGroups("
        "limit:30,filter:{date_geq:\"%s\",date_leq:\"%s\",requestHost:\"%s\"}){dimensions{date} sum{visits}}}}}",id,start,today,host);
    g_autoptr(Json) h=OBJ(),body=OBJ();
    SET(h,"Authorization",STR(auth)); SET(body,"query",STR(query));
    g_autoptr(Json) res=transfer(GRAPH,"POST",h,body);
    Json *result=GET(res,"json"),*errors=GET(result,"errors"),*list=GET(GET(GET(result,"data"),"viewer"),"accounts");
    if (!json_object_get_boolean(GET(res,"ok")) || (errors && (!array(errors)||json_object_array_length(errors))) || !array(list)) return NULL;
    Json *groups=GET(AT(list,0),"rumPageloadEventsAdaptiveGroups");
    if (!array(groups)) return NULL;
    Json *rows=ARR();
    EACH(groups,i) {
        Json *row=OBJ(),*group=AT(groups,i);
        SET(row,"date",STR(field(GET(group,"dimensions"),"date")));
        SET(row,"visits",json_object_get(GET(GET(group,"sum"),"visits")));
        ADD(rows,row);
    }
    return rows;
}

// Bound the number of concurrent jobs. Only copied source rows and request
// options reach a network thread. Raw account records never leave the thread.
typedef struct {
    gint64 id;
    Json *sources,*options,*connect,*result;
    char *project,*path;
    gboolean refresh;
} Work;
static void release(gpointer data) {
    Work *w=data;
    json_object_put(w->sources); json_object_put(w->options); json_object_put(w->connect); json_object_put(w->result);
    g_free(w->project); g_free(w->path); g_free(w);
}
static void perform(GTask *task,gpointer object,gpointer data,GCancellable *cancel) {
    Work *w=data;
    if (w->connect) w->result=traffic(w->connect);
    else if (!w->refresh) w->result=fetch(w->sources,w->path,w->options);
    else if (array(w->sources)) {
        w->result=ARR();
        EACH(w->sources,i) {
            Json *source=AT(w->sources,i),*rows=NULL;
            const char *name=field(source,"name");
            if (SAME(name,TRAFFIC)) {
                if (SAME(field(source,"base_url"),GRAPH)) {
                    g_autoptr(Json) headers=unseal(source);
                    if (headers) rows=traffic(headers);
                }
            } else {
                gboolean admin=SAME(name,"admin");
                g_autoptr(Json) result=fetch(source,admin?"/users":"",NULL);
                if (json_object_get_boolean(GET(result,"ok")))
                    rows=admin?accounts(GET(result,"json")):json_object_get(GET(result,"json"));
            }
            ADD(w->result,rows);
        }
    }
    g_task_return_boolean(task,TRUE);
}
static void emit(gint64 id,int status,Json *data) {
    const char *text=wire(data);
    g_autofree char *b64=g_base64_encode((const guchar*)text,strlen(text));
    Json *reply=envelope("response",id);
    SET(reply,"headers",json_tokener_parse("[[\"content-type\",\"application/json\"],[\"cache-control\",\"no-store\"]]"));
    SET(reply,"body",STR(b64)); SET(reply,"status",NUM(status));
    send_event(reply);
    json_object_put(data);
}
static void completed(GObject *owner,GAsyncResult *r,gpointer data) {
    Work *w=g_task_get_task_data(G_TASK(r));
    active--;
    if (w->refresh) refreshing=FALSE;
    if (!local_current()) return;
    if (w->connect) {
        const char *err=w->result?record(w->project,w->result,w->connect):"Could not read analytics. Check the account, hostname and token.";
        if (!err) return emit(w->id,200,analytics());
        Json *out=OBJ(); SET(out,"error",STR(err)); return emit(w->id,400,out);
    }
    if (!w->refresh) return emit(w->id,200,json_object_get(w->result));
    g_autoptr(Json) errors=ARR();
    if (array(w->result)) EACH(w->result,i) {
        Json *source=AT(w->sources,i),*rows=AT(w->result,i);
        const char *project=field(source,"project"),*name=field(source,"name");
        if (SAME(name,TRAFFIC) && array(rows) && !json_object_array_length(rows)) continue;
        g_autoptr(Json) same=one_sql("SELECT 1 FROM sources WHERE project=? AND name=? AND headers=? AND base_url=?",
            project,name,field(source,"headers"),field(source,"base_url"));
        const char *message=same && array(rows)?record(project,rows,NULL):"Could not obtain aggregate readings.";
        if (message) {
            Json *error=OBJ();
            g_autofree char *text=g_strconcat(name," · ",message,NULL);
            SET(error,"project",STR(project)); SET(error,"message",STR(text));
            ADD(errors,error);
        }
    }
    if (w->id) {
        Json *out=analytics();
        SET(out,"errors",g_steal_pointer(&errors));
        emit(w->id,200,out);
    }
}
static void start(Work *w) {
    if (active>=8 || (w->refresh && refreshing)) {
        if (w->id) respond_error(503,"A refresh is already running. Try again shortly.");
        release(w);
        return;
    }
    active++;
    if (w->refresh) refreshing=TRUE;
    g_autoptr(GTask) task=g_task_new(NULL,NULL,completed,NULL);
    g_task_set_task_data(task,w,release);
    g_task_run_in_thread(task,perform);
}
void sources_fetch(void) {
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    Json *source=one_sql("SELECT s.* FROM sources s JOIN reports r ON r.project=s.project WHERE r.id=? AND s.name=?",
                         parts[3],field(board.body,"name"));
    if (!source) return respond(200,failed("No such report source."));
    if (SAME(field(source,"name"),TRAFFIC)) {
        json_object_put(source);
        return respond(200,failed("This connection is only for Analytics."));
    }
    Work *w=g_new0(Work,1);
    w->id=board.id;
    w->sources=source;
    w->path=g_strdup(field(board.body,"path"));
    if (GET(board.body,"opts")) json_object_deep_copy(GET(board.body,"opts"),&w->options,NULL);
    start(w);
}
void sources_refresh(int scheduled) {
    if (scheduled && (board.demo || refreshing)) return;
    Json *sources=feeds();
    if (!array(sources) || !json_object_array_length(sources)) {
        json_object_put(sources);
        if (!scheduled) {
            Json *out=analytics();
            SET(out,"errors",ARR());
            respond(200,out);
        }
        return;
    }
    Work *w=g_new0(Work,1);
    w->id=scheduled?0:board.id;
    w->sources=sources;
    w->refresh=TRUE;
    start(w);
}
void sources_read(void) { respond(200,analytics()); }
void sources_import(void) {
    const char *project=field(board.body,"project");
    if (!project_ok(project)) return respond_error(400,"Choose a project.");
    Json *connect=GET(board.body,"cloudflare");
    if (connect) {
        g_autofree char *account=g_strdup(field(connect,"account"));
        g_autofree char *host=g_ascii_strdown(field(connect,"host"),-1);
        g_autofree char *token=g_strdup(field(connect,"token"));
        g_autofree char *auth=g_strconcat("Bearer ",g_strstrip(token),NULL);
        Work *w=g_new0(Work,1);
        w->id=board.id;
        w->connect=OBJ();
        w->project=g_strdup(project);
        SET(w->connect,"Authorization",STR(auth));
        SET(w->connect,"X-WB-Account",STR(g_strstrip(account)));
        SET(w->connect,"X-WB-Host",STR(g_strstrip(host)));
        return start(w);
    }
    const char *error=record(project,GET(board.body,"rows"),NULL);
    if (error) return respond_error(400,error);
    respond(200,analytics());
}
uint64_t sources_path(char *dest,size_t cap) {
    if (strlen(board.path)>cap) return 0;
    memcpy(dest,board.path,strlen(board.path));
    return strlen(board.path);
}
int sources_method(void) {
    if (SAME(board.method,"GET") && local_read()) return 1;
    if (SAME(board.method,"POST") && board_only()) return 2;
    return 0;
}
int sources_due(void) {
    static gint64 last;
    gint64 now=g_get_monotonic_time()/G_TIME_SPAN_SECOND;
    if (last && now-last<24*3600) return 0;
    last=now;
    return 1;
}
