// Encrypted vault records use the same local-only protocol, token verifier
// and SQLite schema as src/db.ts. The browser does all password processing.
#include "board.h"
#include <openssl/crypto.h>
#include <string.h>

G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)

static uint64_t copy(char *p,size_t cap,const char *s) {
    size_t n=strlen(s);
    if (n>cap) return 0;
    memcpy(p,s,n);
    return n;
}
uint64_t vault_path(char *p,size_t cap) { return copy(p,cap,board.path); }
uint64_t vault_method(char *p,size_t cap) { return copy(p,cap,board.method); }
int vault_allowed(int write) { return write?board_only():local_read(); }
int vault_begin(int write) { return run_sql(write?"BEGIN IMMEDIATE":"BEGIN")>=0; }
void vault_abort(void) {
    if (!sqlite3_get_autocommit(board.db)) run_sql("ROLLBACK");
}
void vault_error(int status) {
    respond_error(status,status==403?"The vault opens only on this computer.":
        status==409?"The vault is busy. Try again.":"Method not allowed.");
}

static int token(const char *s) {
    return strlen(s)==64 && strspn(s,"0123456789abcdef")==64;
}
int vault_auth(void) {
    const char *auth=header("x-vault-auth");
    if (!token(auth)) return 0;
    g_autoptr(Json) row=one_sql("SELECT auth_hash FROM vault WHERE id=1");
    const char *expected=field(row,"auth_hash");
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,auth,-1);
    return token(expected) && CRYPTO_memcmp(hash,expected,64)==0;
}

static gboolean rejected(gpointer ptr) {
    send_event(json_object_get(ptr));
    return G_SOURCE_REMOVE;
}
static void discard_reply(gpointer ptr) { json_object_put(ptr); }
void vault_denied(void) {
    // Match the board's failed-token delay without blocking the GTK loop
    // or retaining the request body and authentication headers.
    Json *reply=envelope("response",board.id);
    const char *error="{\"error\":\"wrong password\"}";
    g_autofree char *encoded=g_base64_encode((const guchar *)error,strlen(error));
    json_object_object_add(reply,"status",json_object_new_int(401));
    json_object_object_add(reply,"body",json_object_new_string(encoded));
    json_object_object_add(reply,"headers",json_tokener_parse(
        "[[\"content-type\",\"application/json\"],[\"cache-control\",\"no-store\"]]"));
    g_timeout_add_full(G_PRIORITY_DEFAULT,500,rejected,reply,discard_reply);
}

static void finish(int status,Json *data) {
    if (!data || run_sql("COMMIT")<0) {
        json_object_put(data);
        return respond_error(500,"Could not finish the vault operation.");
    }
    respond(status,data);
}
static Json *info(void) {
    return one_sql("SELECT salt,iterations,changed_at FROM vault WHERE id=1");
}
void vault_info(void) {
    Json *record=info();
    if (record) return finish(200,record);
    if (sqlite3_errcode(board.db)!=SQLITE_OK) return respond_error(500,"Cannot open the vault.");
    set_header("cache-control","no-store");
    respond_bytes(200,"application/json; charset=utf-8","null",4);
}
void vault_list(void) {
    finish(200,rows_sql("SELECT id,project,meta,created_at,updated_at FROM secrets ORDER BY id"));
}
void vault_history(void) {
    Json *rows=rows_sql("SELECT * FROM vault_access ORDER BY id DESC LIMIT 50");
    if (rows) {
        for (size_t i=0;i<json_object_array_length(rows);i++) {
            Json *row=json_object_array_get_idx(rows,i);
            Json *ids=json_tokener_parse(field(row,"secrets"));
            if (!json_object_is_type(ids,json_type_array)) {
                json_object_put(ids);
                ids=json_object_new_array();
            }
            json_object_object_add(row,"secrets",ids);
        }
    }
    finish(200,rows);
}

static const char *item_id(void) {
    const char *id=board.path+strlen("/api/secrets/");
    return *id && id[strspn(id,"0123456789")]==0?id:"";
}
void vault_fetch(void) {
    Json *record=one_sql("SELECT value FROM secrets WHERE id=?",item_id());
    if (!record) return respond_error(404,"not found");
    finish(200,record);
}
void vault_remove(void) {
    if (run_sql("DELETE FROM secrets WHERE id=?",item_id())!=1)
        return respond_error(400,"No such secret.");
    vault_list();
}

static gboolean has(Json *body,const char *key) {
    return json_object_object_get_ex(body,key,NULL);
}
static gboolean sealed(Json *body,const char *key) {
    return json_object_is_type(json_object_object_get(body,key),json_type_string) &&
        g_regex_match_simple("\\A[A-Za-z0-9+/]+={0,2}\\.[A-Za-z0-9+/]+={0,2}\\z",field(body,key),0,0);
}
void vault_save(int create) {
    Json *body=board.body;
    const char *project=field(body,"project");
    if ((create || has(body,"meta")) && !sealed(body,"meta"))
        return respond_error(400,"meta must be encrypted");
    if ((create || has(body,"value")) && !sealed(body,"value"))
        return respond_error(400,"value must be encrypted");
    if (has(body,"project") && !json_object_is_type(json_object_object_get(body,"project"),json_type_string))
        return respond_error(400,"Invalid project.");
    if (*project) {
        g_autoptr(Json) known=one_sql("SELECT slug FROM projects WHERE slug=?",project);
        if (!known) return respond_error(400,"No such project.");
    }
    if (create) {
        finish(201,one_sql("INSERT INTO secrets(project,meta,value) VALUES(?,?,?) RETURNING id",
                           project,field(body,"meta"),field(body,"value")));
        return;
    }
    if ((has(body,"project") || has(body,"meta") || has(body,"value")) &&
        run_sql("UPDATE secrets SET project=coalesce(?,project),meta=coalesce(?,meta),"
            "value=coalesce(?,value),updated_at=datetime('now') WHERE id=?",
            has(body,"project")?project:NULL,has(body,"meta")?field(body,"meta"):NULL,
            has(body,"value")?field(body,"value"):NULL,item_id())!=1)
        return respond_error(400,"No such secret.");
    vault_list();
}

// Every id must be present exactly once. Any later mismatch rolls back
// preceding row updates along with the verifier and salt.
static gboolean replace_all(Json *list) {
    if (!json_object_is_type(list,json_type_array)) return FALSE;
    g_autoptr(Json) count=one_sql("SELECT count(*) n FROM secrets");
    if (!count || json_object_get_uint64(json_object_object_get(count,"n"))!=json_object_array_length(list))
        return FALSE;
    g_autoptr(GHashTable) ids=g_hash_table_new(g_str_hash,g_str_equal);
    for (size_t i=0;i<json_object_array_length(list);i++) {
        Json *record=json_object_array_get_idx(list,i);
        const char *id=field(record,"id");
        if (!json_object_is_type(json_object_object_get(record,"id"),json_type_int) ||
            !sealed(record,"meta") || !sealed(record,"value") || !g_hash_table_add(ids,(char *)id) ||
            run_sql("UPDATE secrets SET meta=?,value=? WHERE id=?",field(record,"meta"),
                    field(record,"value"),id)!=1) return FALSE;
    }
    return TRUE;
}

void vault_configure(int rekey) {
    const char *salt=field(board.body,"salt"),*auth=field(board.body,"auth");
    Json *iterations=json_object_object_get(board.body,"iterations");
    if (!json_object_is_type(json_object_object_get(board.body,"salt"),json_type_string) ||
        !g_regex_match_simple("\\A[A-Za-z0-9+/]{16,}={0,2}\\z",salt,0,0))
        return respond_error(400,"bad salt");
    if (!json_object_is_type(iterations,json_type_int) || json_object_get_int64(iterations)<100000)
        return respond_error(400,"too few iterations");
    if (!token(auth)) return respond_error(400,"bad auth token");
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,auth,-1);
    const char *rounds=json_object_get_string(iterations);
    if (rekey) {
        if (!replace_all(json_object_object_get(board.body,"secrets")))
            return respond_error(400,"The secrets changed or the encrypted records are invalid. Try again.");
        if (run_sql("UPDATE vault SET salt=?,iterations=?,auth_hash=?,changed_at=datetime('now') WHERE id=1",
                    salt,rounds,hash)!=1) return respond_error(500,"Could not change the vault password.");
    } else if (run_sql("INSERT INTO vault(id,salt,iterations,auth_hash) VALUES(1,?,?,?)",salt,rounds,hash)!=1) {
        return respond_error(400,"The vault already has a password.");
    }
    finish(rekey?200:201,info());
}
