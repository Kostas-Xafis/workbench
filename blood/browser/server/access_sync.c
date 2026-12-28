// Join a board via a pairing link. The server never follows a redirect
// with a code or token. Only after a verified handover does the independent
// gateway see the new configuration beside the selected SQLite database.
#define ACCESS_INTERNAL
#include "access.h"
#include <errno.h>
#include <openssl/rand.h>
extern char *source_for_upload(Json *source,const unsigned char *key);
#include <fcntl.h>
#include <glib/gstdio.h>
#include <libsoup/soup.h>
#include <unistd.h>
#define SYNC_RULES
#include "access.inc"

static struct {
    SoupSession *http;
    char *url,*token,*device,*error;
    Json *remote,*said;
    gboolean installed;
    unsigned char transfer_key[32];
    Json *sealed;
} link_state;
#define JOIN link_state

static int fail(const char *reason) {
    if (!JOIN.error) JOIN.error=g_strdup(reason);
    return 0;
}
static Json *request(const char *method,const char *path,Json *data) {
    g_autofree char *url=g_strconcat(JOIN.url,path,NULL);
    g_autoptr(SoupMessage) msg=soup_message_new(method,url);
    if (!msg) { fail("Invalid board address."); return NULL; }
    soup_message_add_flags(msg,SOUP_MESSAGE_NO_REDIRECT);
    if (JOIN.token) {
        g_autofree char *auth=g_strconcat("Bearer ",JOIN.token,NULL);
        soup_message_headers_replace(soup_message_get_request_headers(msg),"Authorization",auth);
    }
    if (data) {
        const char *text=json_object_to_json_string_ext(data,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE);
        g_autoptr(GBytes) body=g_bytes_new(text,strlen(text));
        soup_message_set_request_body_from_bytes(msg,"application/json",body);
    }
    g_autoptr(GError) error=NULL;
    g_autoptr(GInputStream) stream=soup_session_send(JOIN.http,msg,NULL,&error);
    if (!stream) { fail("Could not reach this board."); return NULL; }
    g_autoptr(GString) reply=g_string_new(NULL);
    char block[8192];
    gssize n;
    while ((n=g_input_stream_read(stream,block,sizeof block,NULL,&error))>0) {
        if (reply->len+n>2*1024*1024) { fail("Oversized cloud reply."); return NULL; }
        g_string_append_len(reply,block,n);
    }
    if (n<0) { fail("Incomplete cloud reply."); return NULL; }
    g_autoptr(Json) parsed=reply->len?json_tokener_parse(reply->str):OBJ();
    if (!SOUP_STATUS_IS_SUCCESSFUL(soup_message_get_status(msg))) {
        if (parsed && *field(parsed,"error")) fail(field(parsed,"error"));
        else fail("The cloud board refused this request.");
        return NULL;
    }
    if (!parsed) { fail("Invalid cloud reply."); return NULL; }
    if (SAME(path,"/api/pair")) {
        GSList *cookies=soup_cookies_from_response(msg);
        for (GSList *l=cookies;l;l=l->next) {
            if (!SAME(soup_cookie_get_name(l->data),"wb_device")) continue;
            const char *token=soup_cookie_get_value(l->data);
            if (g_regex_match_simple("^[A-Za-z0-9_-]{1,256}$",token,0,0)) JOIN.token=g_strdup(token);
            break;
        }
        soup_cookies_free(cookies);
        const char *id=field(GET(parsed,"device"),"id");
        if (!JOIN.token || !g_regex_match_simple("^[A-Za-z0-9_-]{1,64}$",id,0,0)) {
            fail("Missing pairing response."); return NULL;
        }
        JOIN.device=g_strdup(id);
    }
    return g_steal_pointer(&parsed);
}

void access_join_info(void) {
    Json *info=OBJ();
    SET(info,"joined",STR(""));
    respond(200,info);
}
int access_connect(void) {
    const char *input=field(board.body,"link");
    g_autofree char *s=g_strdup(input);
    g_strstrip(s);
    g_autofree char *link=strstr(s,"://")?g_strdup(s):g_strconcat("https://",s,NULL);
    g_autoptr(GUri) u=g_uri_parse(link,G_URI_FLAGS_ENCODED,NULL);
    if (!u || !g_uri_get_host(u) || g_uri_get_userinfo(u) || !g_uri_get_query(u) ||
        !(SAME(g_uri_get_path(u),"/pair")||SAME(g_uri_get_path(u),"/pair/"))) return fail("Paste the pairing link from Add a device.");
    const char *host=g_uri_get_host(u),*scheme=g_uri_get_scheme(u);
    if (!SAME(scheme,"https") && !(SAME(scheme,"http") && (SAME(host,"localhost")||SAME(host,"127.0.0.1")||SAME(host,"::1"))))
        return fail("The cloud board's address must start with https://.");
    g_autoptr(GHashTable) query=g_uri_parse_params(g_uri_get_query(u),-1,"&",G_URI_PARAMS_WWW_FORM,NULL);
    const char *v=query?g_hash_table_lookup(query,"code"):NULL;
    if (!v || !*v || strlen(v)>128) return fail("Paste the complete link including its pairing code.");
    JOIN.url=g_uri_join(G_URI_FLAGS_NONE,scheme,NULL,host,g_uri_get_port(u),"",NULL,NULL);
    JOIN.said=ARR();
    JOIN.http=soup_session_new_with_options("timeout",20,NULL);
    g_autoptr(Json) ping=request("GET","/api/ping",NULL);
    if (!ping || !SAME(field(ping,"app"),"workbench") || !json_object_get_boolean(GET(ping,"cloud")) ||
        json_object_get_int(GET(ping,"sync"))!=SYNC_FORMAT) return fail("This is not a compatible cloud board.");
    g_autoptr(Json) pair=OBJ();
    const char *name=field(board.body,"name");
    g_autofree char *label=g_utf8_substring(*name?name:g_get_host_name(),0,MIN(60,g_utf8_strlen(*name?name:g_get_host_name(),-1)));
    SET(pair,"code",STR(v)); SET(pair,"name",STR(label));
    g_autoptr(Json) result=request("POST","/api/pair",pair);
    return result!=NULL;
}
int access_owner(void) {
    g_autoptr(Json) info=request("GET","/api/devices",NULL);
    if (!info) return -1;
    Json *owner=GET(GET(info,"you"),"owner");
    if (!json_object_is_type(owner,json_type_boolean)) {
        fail("Could not verify access to this board.");
        return -1;
    }
    if (json_object_get_boolean(owner)) return 1;
    ADD(JOIN.said,STR("This computer now uses the shared board as a member. Its own board stays here, untouched."));
    return 0;
}
static Json *table(Json *schema,const char *name) {
    EACH(schema,i) if (SAME(field(AT(schema,i),"name"),name)) return AT(schema,i);
    return NULL;
}
static int populated(Json *schema) {
    if (!json_object_is_type(schema,json_type_array)) return -1;
    Json *items=GET(table(schema,"items"),"rows"),*projects=GET(table(schema,"projects"),"rows");
    if (!json_object_is_type(items,json_type_int) || !json_object_is_type(projects,json_type_int) ||
        json_object_get_int64(items)<0 || json_object_get_int64(projects)<0) return -1;
    return json_object_get_int64(items)>0 || json_object_get_int64(projects)>0;
}
int access_populated(void) {
    JOIN.remote=request("GET","/api/sync/tables",NULL);
    int rows=populated(JOIN.remote);
    if (rows<0) {
        fail("Could not verify the cloud board's contents.");
        return -1;
    }
    if (!rows) return 0;
    ADD(JOIN.said,STR("This computer will use the existing cloud board. Its own board stays here, untouched."));
    return 1;
}
static int post(const char *path,Json *data) {
    g_autoptr(Json) reply=request("POST",path,data);
    return reply!=NULL;
}
static gboolean supports(Json *cols,const char *name) {
    if (!json_object_is_type(cols,json_type_array)) return FALSE;
    EACH(cols,i) if (!g_strcmp0(json_object_get_string(AT(cols,i)),name)) return TRUE;
    return FALSE;
}
static Json *cell(sqlite3_stmt *st,int i) {
    switch (sqlite3_column_type(st,i)) {
        case SQLITE_INTEGER: return NUM(sqlite3_column_int64(st,i));
        case SQLITE_FLOAT: return json_object_new_double(sqlite3_column_double(st,i));
        case SQLITE_TEXT: return json_object_new_string_len((const char *)sqlite3_column_text(st,i),sqlite3_column_bytes(st,i));
        case SQLITE_BLOB: {
            g_autofree char *encoded=g_base64_encode(sqlite3_column_blob(st,i),sqlite3_column_bytes(st,i));
            Json *out=OBJ();
            SET(out,"b64",STR(encoded));
            return out;
        }
        default: return NULL;
    }
}
static int send_rows(Json *batch,Json *rows) {
    if (!json_object_array_length(rows)) return 1;
    SET(batch,"rows",KEEP(rows));
    return post("/api/sync/rows",batch);
}
// Prepare every header before initializing a destination. An unreadable
// source must never leave the receiving board half populated.
static int prepare_sources(void) {
    JOIN.sealed=OBJ();
    g_autoptr(Json) list=rows_sql("SELECT project,name,headers FROM sources WHERE headers LIKE 'v1.%'");
    if (!list || RAND_bytes(JOIN.transfer_key,sizeof JOIN.transfer_key)!=1) return fail("Cannot prepare source headers.");
    EACH(list,i) {
        Json *row=AT(list,i);
        g_autofree char *encrypted=source_for_upload(row,JOIN.transfer_key);
        if (!encrypted) return fail("Cannot read local source credentials. Check the source key before uploading.");
        SET(JOIN.sealed,field(row,"headers"),STR(encrypted));
    }
    return 1;
}
static int send_table(size_t i,int64_t *total) {
    const char *name=tables[i].name;
    g_auto(GStrv) cols=g_strsplit(tables[i].columns,",",-1);
    g_autoptr(Json) batch=OBJ();
    Json *columns=ARR();
    SET(batch,"table",STR(name)); SET(batch,"columns",columns);
    // Identifiers come only from the compiled local schema.
    g_autoptr(GString) sql=g_string_new("SELECT ");
    // Older boards stored a whole page in report_versions. Split on
    // Unicode character boundaries in the outgoing projection only. Index
    // existing continuations after any generated ones, preserving order.
    if (SAME(name,"report_parts")) g_string_printf(sql,
        "WITH RECURSIVE extra(version_id,i,n) AS ("
        "SELECT id,1,(length(html)-1)/%d FROM report_versions WHERE length(html)>%d "
        "UNION ALL SELECT version_id,i+1,n FROM extra WHERE i<n),"
        "parts AS (SELECT e.version_id,e.i,substr(v.html,e.i*%d+1,%d) AS html "
        "FROM extra e JOIN report_versions v ON v.id=e.version_id UNION ALL "
        "SELECT p.version_id,p.i+(length(v.html)-1)/%d,p.html FROM report_parts p JOIN report_versions v ON v.id=p.version_id) SELECT ",
        PART_CHARS,PART_CHARS,PART_CHARS,PART_CHARS,PART_CHARS);
    for (int j=0;cols[j];j++) {
        ADD(columns,STR(cols[j]));
        if (j) g_string_append_c(sql,',');
        if (SAME(name,"report_versions") && (SAME(cols[j],"html") || SAME(cols[j],"text")))
            g_string_append_printf(sql,"substr(\"%s\",1,%d)",cols[j],PART_CHARS);
        else g_string_append_printf(sql,"\"%s\"",cols[j]);
    }
    if (SAME(name,"report_parts")) g_string_append(sql," FROM parts ORDER BY version_id,i");
    else g_string_append_printf(sql," FROM \"%s\" ORDER BY rowid",name);
    sqlite3_stmt *st=NULL;
    if (sqlite3_prepare_v2(board.db,sql->str,-1,&st,NULL)!=SQLITE_OK) return fail("Could not read the local board.");
    int rc;
    size_t bytes=0;
    g_autoptr(Json) rows=ARR();
    while ((rc=sqlite3_step(st))==SQLITE_ROW) {
        g_autoptr(Json) row=ARR();
        for (int j=0;cols[j];j++) {
            Json *v=cell(st,j);
            if (SAME(name,"project_folders") && SAME(cols[j],"device") && !g_strcmp0(json_object_get_string(v),"")) {
                DEL(v); v=STR(JOIN.device);
            }
            if (SAME(name,"sources") && SAME(cols[j],"headers") && v) {
                Json *replacement=GET(JOIN.sealed,json_object_get_string(v));
                if (replacement) { DEL(v); v=KEEP(replacement); }
            }
            ADD(row,v);
        }
        size_t size=strlen(json_object_to_json_string_ext(row,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE));
        if (bytes+size>8*1024*1024 || json_object_array_length(rows)>=500) {
            if (!send_rows(batch,rows)) break;
            DEL(rows); rows=ARR();
            bytes=0;
        }
        ADD(rows,g_steal_pointer(&row));
        (*total)++;
        bytes+=size+1;
    }
    sqlite3_finalize(st);
    if (rc!=SQLITE_DONE) return fail("Local data transfer interrupted.");
    return send_rows(batch,rows);
}
static int upload_locked(void) {
    g_autoptr(Json) wipe=OBJ();
    Json *names=ARR();
    SET(wipe,"tables",names);
    for (size_t i=0;i<G_N_ELEMENTS(tables);i++) {
        Json *remote=table(JOIN.remote,tables[i].name);
        if (!remote || !json_object_is_type(GET(remote,"rows"),json_type_int)) return fail("The cloud board needs an update before upload.");
        g_auto(GStrv) columns=g_strsplit(tables[i].columns,",",-1);
        for (int j=0;columns[j];j++)
            if (!supports(GET(remote,"columns"),columns[j])) return fail("The cloud board needs a schema update before upload.");
        ADD(names,STR(tables[i].name));
    }
    // Confirm emptiness again immediately before requesting the shared
    // protocol's initialization. A populated board is never replaced here.
    g_autoptr(Json) current=request("GET","/api/sync/tables",NULL);
    if (populated(current)!=0)
        return fail("The destination changed during pairing. Try joining again.");
    if (!prepare_sources() || !post("/api/sync/wipe",wipe)) return 0;
    int64_t totals[G_N_ELEMENTS(tables)]={0};
    for (size_t i=0;i<G_N_ELEMENTS(tables);i++)
        if (!send_table(i,&totals[i])) return 0;
    g_autoptr(Json) after=request("GET","/api/sync/tables",NULL);
    if (!json_object_is_type(after,json_type_array)) return fail("Could not verify the cloud board's contents.");
    for (size_t i=0;i<G_N_ELEMENTS(tables);i++) {
        Json *remote=table(after,tables[i].name);
        if (!remote || !json_object_is_type(GET(remote,"rows"),json_type_int) || json_object_get_int64(GET(remote,"rows"))!=totals[i])
            return fail("Row counts did not match after upload. The local board is still selected.");
    }
    ADD(JOIN.said,STR("Sent this computer's board to the empty cloud board."));
    int expected=json_object_object_length(JOIN.sealed);
    if (expected) {
        g_autoptr(Json) body=OBJ();
        g_autofree char *encoded=g_base64_encode(JOIN.transfer_key,sizeof JOIN.transfer_key);
        SET(body,"key",STR(encoded));
        OPENSSL_cleanse(encoded,strlen(encoded));
        g_autoptr(Json) result=request("POST","/api/sync/sources/reseal",body);
        Json *done=GET(result,"resealed");
        if (!json_object_is_type(done,json_type_array) || json_object_array_length(done)!=(size_t)expected)
            return fail("The destination could not enable every source. This computer still uses its original board.");
        ADD(JOIN.said,STR("Data sources were secured with the destination board's own key."));
    }
    return 1;
}
int access_upload(void) {
    if (run_sql("BEGIN IMMEDIATE")<0) return fail("Local board is busy.");
    int ok=upload_locked();
    run_sql("ROLLBACK");
    return ok;
}

// Publish a private file atomically without replacing a pairing created by
// another process. A failure at any stage leaves local mode selected.
static gboolean publish(const char *path,const char *text) {
    g_autofree char *temporary=g_strconcat(path,".XXXXXX",NULL);
    int fd=g_mkstemp_full(temporary,O_WRONLY|O_CLOEXEC,0600);
    if (fd<0) return FALSE;
    size_t left=strlen(text);
    while (left) {
        ssize_t n=write(fd,text,left);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) break;
        text+=n;
        left-=n;
    }
    gboolean ok=!left && !fsync(fd);
    if (close(fd)<0) ok=FALSE;
    if (ok) ok=!link(temporary,path);
    g_unlink(temporary);
    return ok;
}
void access_install(int uploaded) {
    g_autofree char *path=g_strconcat(g_getenv("WB_DB"),".sync.json",NULL);
    g_autoptr(GDateTime) now=g_date_time_new_now_utc();
    g_autofree char *since=g_date_time_format_iso8601(now);
    g_autoptr(Json) config=OBJ();
    SET(config,"url",STR(JOIN.url)); SET(config,"token",STR(JOIN.token));
    SET(config,"device",STR(JOIN.device)); SET(config,"since",STR(since));
    if (!publish(path,json_object_to_json_string_ext(config,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE))) {
        fail("Could not save this computer's pairing file.");
        return;
    }
    JOIN.installed=TRUE;
    Json *result=OBJ();
    SET(result,"joined",STR(JOIN.url)); SET(result,"uploaded",BOOL(uploaded)); SET(result,"said",KEEP(JOIN.said));
    respond(201,result);
}
void access_finish(void) {
    if (!JOIN.installed) {
        if (JOIN.device && JOIN.token) {
            g_autofree char *path=g_strconcat("/api/devices/",JOIN.device,NULL);
            g_autoptr(Json) body=OBJ(),removed=request("DELETE",path,body);
        }
        respond_error(400,JOIN.error?JOIN.error:"Could not pair this computer.");
    }
    g_clear_object(&JOIN.http);
    g_free(JOIN.url); g_free(JOIN.token); g_free(JOIN.device); g_free(JOIN.error);
    OPENSSL_cleanse(JOIN.transfer_key,sizeof JOIN.transfer_key);
    DEL(JOIN.sealed);
    DEL(JOIN.remote); DEL(JOIN.said);
    memset(&JOIN,0,sizeof JOIN);
}
