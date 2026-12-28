// Desktop pairing codes are ephemeral. Invites and only token hashes are
// persisted. Keep the one-time checks and device creation in one transaction.
#define ACCESS_INTERNAL
#include "access.h"
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <openssl/rand.h>
#include <openssl/crypto.h>
#include <dlfcn.h>
#include <math.h>

#define CODE_ALPHABET "ACDEFGHJKMNPQRTUVWXY34679"
#define ID_ALPHABET "23456789abcdefghjkmnpqrstuvwxyz"
#define WINDOW 600000
#define MS (g_get_real_time()/1000)

static struct {
    char value[9];
    gint64 expires;
    int wrong;
    char *person,*name;
    Json *orgs;
} code;
static GHashTable *attempts;
typedef struct { int n; gint64 times[5]; } Misses;

static void revoke(void) {
    g_free(code.person);
    g_free(code.name);
    DEL(code.orgs);
    memset(&code,0,sizeof code);
}
void access_clear_devices(void) {
    revoke();
    g_clear_pointer(&attempts,g_hash_table_unref);
}

static gboolean stale(gpointer key,gpointer value,gpointer data) {
    Misses *m=value;
    int before=m->n;
    m->n=0;
    for (int i=0;i<before;i++) if (MS-m->times[i]<WINDOW) m->times[m->n++]=m->times[i];
    return !m->n;
}
int access_tries(void) {
    if (!attempts) attempts=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    Misses *m=g_hash_table_lookup(attempts,board.ip);
    if (!m) {
        if (g_hash_table_size(attempts)>=4096) {
            g_hash_table_foreach_remove(attempts,stale,NULL);
            if (g_hash_table_size(attempts)>=4096) return 5;
        }
        m=g_new0(Misses,1);
        g_hash_table_insert(attempts,g_strdup(board.ip),m);
    }
    stale(NULL,m,NULL);
    return m->n;
}

static void discard(gpointer data) { DEL(data); }
static gboolean delayed(gpointer data) { send_event(KEEP(data)); return G_SOURCE_REMOVE; }
void access_delay(int status,const char *message) {
#ifdef TEST_BOARD_EVENTS
    // The test transport reads one complete envelope at a time without GLib.
    return respond_error(status,message);
#endif
    g_autoptr(Json) error=OBJ();
    SET(error,"error",STR(message));
    const char *body=json_object_to_json_string_ext(error,JSON_C_TO_STRING_PLAIN);
    g_autofree char *data=g_base64_encode((const guchar *)body,strlen(body));
    Json *out=envelope("response",board.id);
    SET(out,"status",NUM(status));
    SET(out,"body",STR(data));
    SET(out,"headers",json_tokener_parse("[[\"content-type\",\"application/json\"],[\"cache-control\",\"no-store\"]]"));
    g_timeout_add_full(G_PRIORITY_DEFAULT,400,delayed,out,discard);
}
static void wrong(const char *error) {
    Misses *m=g_hash_table_lookup(attempts,board.ip);
    if (m && m->n<5) m->times[m->n++]=MS;
    access_delay(400,error);
}
static int random_string(char *dest,size_t n,const char *alphabet) {
    size_t count=strlen(alphabet);
    while (n) {
        unsigned char bytes[16];
        if (RAND_bytes(bytes,sizeof bytes)!=1) return 0;
        for (size_t i=0;i<sizeof bytes && n;i++) if (bytes[i]<256-256%count) {
            *dest++=alphabet[bytes[i]%count];
            n--;
        }
    }
    *dest=0;
    return 1;
}
static char *clean(const char *s,int max) {
    GString *text=g_string_new(NULL);
    gboolean space=FALSE;
    while (*s && max>0) {
        gunichar c=g_utf8_get_char(s);
        if (g_unichar_isspace(c)) space=text->len>0;
        else {
            if (space && max>1) { g_string_append_c(text,' '); max--; }
            space=FALSE;
            g_string_append_unichar(text,c);
            max--;
        }
        s=g_utf8_next_char(s);
    }
    return g_string_free(text,FALSE);
}
static char *normalize(const char *s) {
    char *v=g_malloc(14);
    size_t n=0;
    while (*s && n<13) {
        if (g_ascii_isalnum(*s)) v[n++]=g_ascii_toupper(*s);
        ++s;
    }
    v[n]=0;
    return v;
}
static Json *invited(const char *s) {
    g_autofree char *v=normalize(s);
    if (strlen(v)!=12) return NULL;
    return one_sql("SELECT p.id,p.name FROM people p JOIN invites i ON i.person=p.id WHERE i.code=? AND i.expires>unixepoch('now')*1000 AND p.role='member'",v);
}
void access_pair_info(void) {
    g_autoptr(Json) p=invited(param("code"));
    g_autoptr(Json) org=one_sql("SELECT name FROM orgs WHERE (SELECT COUNT(*) FROM orgs)=1 AND "
        "NOT EXISTS (SELECT 1 FROM projects WHERE archived_at IS NULL AND org!=orgs.slug)");
    g_autofree char *label=access_label();
    Json *out=OBJ();
    SET(out,"local",BOOL(SAME(board.ip,"127.0.0.1")||SAME(board.ip,"::1")||SAME(board.ip,"::ffff:127.0.0.1")));
    SET(out,"paired",BOOL(*access_device_id()!=0));
    SET(out,"name",STR(*access_device_id()?board.device:label));
    SET(out,"org",STR(org?field(org,"name"):""));
    SET(out,"invited",STR(p?field(p,"name"):""));
    respond(200,out);
}

static char *person_id(const char *s) {
    g_autofree char *owner=access_owner_name();
    g_autoptr(Json) row=one_sql("SELECT id FROM people WHERE id=? OR (role='member' AND name=? COLLATE NOCASE) ORDER BY id=? DESC LIMIT 1",s,s,s);
    if (row) return g_strdup(field(row,"id"));
    if (!*s || !g_ascii_strcasecmp(s,owner)) return g_strdup(OWNER);
    return NULL;
}
static int valid_name(const char *name,const char *except) {
    if (!*name || g_utf8_strlen(name,-1)>40) return 0;
    const char *reserved[]={OWNER,"web","agent","import","workbench","board","someone","you","owner","anyone","everyone","unnamed person",NULL};
    for (int i=0;reserved[i];i++) if (!g_ascii_strcasecmp(name,reserved[i])) return 0;
    g_autofree char *p=person_id(name);
    return !p || (except && SAME(p,except));
}
static int new_person(char id[6],const char *name) {
    if (!valid_name(name,NULL)) return 0;
    for (int i=0;i<16;i++) {
        if (!random_string(id,5,ID_ALPHABET)) return 0;
        int n=run_sql("INSERT OR IGNORE INTO people(id,name) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM devices WHERE person=?)",id,name,id);
        if (n) return n>0;
    }
    return 0;
}
static int set_orgs(const char *id,Json *orgs,gboolean ignore_removed) {
    if (SAME(id,OWNER) || !json_object_is_type(orgs,json_type_array)) return 0;
    if (run_sql("DELETE FROM people_orgs WHERE person=?",id)<0) return 0;
    EACH(orgs,i) {
        const char *org=json_object_get_string(AT(orgs,i));
        if (!org || !*org) continue;
        g_autoptr(Json) found=one_sql("SELECT slug FROM orgs WHERE slug=?",org);
        if (!found && ignore_removed) continue;
        if (!found || run_sql("INSERT OR IGNORE INTO people_orgs(person,org) VALUES (?,?)",id,org)<0) return 0;
    }
    return 1;
}

static int issue(const char *person,Json *orgs,const char *name,char id[5],const char *hash) {
    char added[6];
    if (name && *name) {
        if (!new_person(added,name) || (orgs && !set_orgs(added,orgs,TRUE))) return 0;
        person=added;
    }
    if (!person || !*person) return 0;
    g_autoptr(Json) p=one_sql("SELECT id FROM people WHERE id=?",person);
    if (!p) return 0;
    g_autofree char *device=clean(field(board.body,"name"),60);
    g_autofree char *agent=clean(header("user-agent"),300);
    g_autofree char *label=access_label();
    for (int i=0;i<16;i++) {
        if (!random_string(id,4,ID_ALPHABET)) return 0;
        int n=run_sql("INSERT OR IGNORE INTO devices(id,name,token_hash,last_seen_at,last_ip,user_agent,person) VALUES(?,?,?,datetime('now'),?,?,?)",
            id,*device?device:label,hash,board.ip,agent,person);
        if (n) return n>0;
    }
    return 0;
}
void access_pair(void) {
    g_autofree char *input=normalize(field(board.body,"code"));
    gboolean invite=strlen(input)==12;
    if (!invite) {
        if (!*code.value || code.expires<=MS) return wrong("No pairing code is open. On the computer, open Settings → People and click Pair a phone.");
        if (strlen(input)!=8 || CRYPTO_memcmp(input,code.value,8)) {
            if (++code.wrong>=10) revoke();
            return wrong("That code is wrong, or it has expired. Check it on the computer.");
        }
    }
    unsigned char secret[32];
    if (RAND_bytes(secret,sizeof secret)!=1) return respond_error(500,"Could not issue a device token.");
    g_autofree char *token=g_base64_encode(secret,sizeof secret);
    for (char *p=token;*p;p++) {
        if (*p=='+') *p='-';
        else if (*p=='/') *p='_';
        else if (*p=='=') *p=0;
    }
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,token,-1);
    if (run_sql("BEGIN IMMEDIATE")<0) return respond_error(503,"The board is busy.");
    g_autoptr(Json) who=invite?invited(input):NULL;
    char id[5];
    int ok=invite?
        (who && run_sql("DELETE FROM invites WHERE code=?",input)==1 && issue(field(who,"id"),NULL,NULL,id,hash)):
        issue(code.person,code.orgs,code.name,id,hash);
    if (!ok || run_sql("COMMIT")<0) {
        run_sql("ROLLBACK");
        return wrong("The pairing code is no longer available. Ask for a new code.");
    }
    if (!invite) revoke();
    g_hash_table_remove(attempts,board.ip);
    g_autofree char *cookie=g_strdup_printf("wb_phone_%d=%s; Path=/; Max-Age=34560000; HttpOnly; SameSite=Strict",board.port,token);
    set_header("set-cookie",cookie);
    set_header("cache-control","no-store");
    Json *result=OBJ();
    SET(result,"device",one_sql("SELECT id,name FROM devices WHERE id=?",id));
    respond(201,result);
}

// Keep QR rendering optional. The human-readable URL and short code work
// on systems without libqrencode as well.
Json *access_qr(const char *url) {
    typedef struct { int version,width; unsigned char *data; } Matrix;
    if (!url || !*url) return STR("");
    void *lib=dlopen("libqrencode.so.4",RTLD_NOW|RTLD_LOCAL);
    if (!lib) return STR("");
    Matrix *(*encode)(const char*,int,int)=dlsym(lib,"QRcode_encodeString8bit");
    void (*release)(Matrix*)=dlsym(lib,"QRcode_free");
    Matrix *matrix=encode && release?encode(url,0,1):NULL;
    g_autoptr(GString) svg=g_string_new(NULL);
    if (matrix) {
        int n=matrix->width;
        g_string_append_printf(svg,"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"-4 -4 %d %d\" shape-rendering=\"crispEdges\">"
            "<rect x=\"-4\" y=\"-4\" width=\"100%%\" height=\"100%%\" fill=\"white\"/><path fill=\"black\" d=\"",n+8,n+8);
        for (int y=0;y<n;y++) for (int x=0;x<n;x++) if (matrix->data[y*n+x]&1) g_string_append_printf(svg,"M%d %dh1v1h-1z",x,y);
        g_string_append(svg,"\"/></svg>");
        release(matrix);
    }
    dlclose(lib);
    return STR(svg->str);
}

static Json *urls(const char *v) {
    Json *out=ARR();
    struct ifaddrs *list;
    if (getifaddrs(&list)) return out;
    for (struct ifaddrs *p=list;p;p=p->ifa_next) {
        if (!p->ifa_addr || p->ifa_addr->sa_family!=AF_INET || p->ifa_flags&IFF_LOOPBACK) continue;
        char addr[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET,&((struct sockaddr_in*)p->ifa_addr)->sin_addr,addr,sizeof addr)) continue;
        g_autofree char *url=g_strdup_printf("http://%s:%d/pair?code=%s",addr,board.port,v);
        ADD(out,STR(url));
    }
    freeifaddrs(list);
    return out;
}
static Json *orgs_of(const char *person) {
    Json *out=ARR();
    g_autoptr(Json) rows=rows_sql("SELECT org FROM people_orgs WHERE person=? ORDER BY org",person);
    EACH(rows,i) ADD(out,KEEP(GET(AT(rows,i),"org")));
    return out;
}
static Json *current(void) {
    if (!*code.value || code.expires<=MS) { revoke(); return NULL; }
    Json *out=OBJ();
    g_autofree char *shown=g_strdup_printf("%.4s-%s",code.value,code.value+4);
    Json *links=urls(shown);
    gboolean owner=code.person && SAME(code.person,OWNER);
    g_autofree char *mine=access_owner_name();
    g_autoptr(Json) row=one_sql("SELECT name FROM people WHERE id=?",code.person);
    Json *orgs=code.person?orgs_of(code.person):code.orgs?KEEP(code.orgs):ARR();
    Json *names=ARR();
    EACH(orgs,i) {
        const char *slug=json_object_get_string(AT(orgs,i));
        g_autoptr(Json) org=one_sql("SELECT name FROM orgs WHERE slug=?",slug);
        if (slug) ADD(names,STR(org?field(org,"name"):slug));
    }
    SET(out,"code",STR(shown)); SET(out,"expires",NUM(code.expires)); SET(out,"minutes",NUM(10));
    SET(out,"urls",links); SET(out,"qr",access_qr(json_object_get_string(AT(links,0))));
    SET(out,"for",STR(code.name?code.name:owner?mine:row?field(row,"name"):""));
    SET(out,"person",STR(code.person?code.person:"")); SET(out,"owner",BOOL(owner));
    SET(out,"org_slugs",orgs); SET(out,"orgs",names);
    return out;
}
static Json *device_info(void) {
    Json *devices=rows_sql("SELECT id,name,paired_at,last_seen_at,last_ip,user_agent,person,origin FROM devices ORDER BY paired_at DESC,rowid DESC");
    Json *people=rows_sql("SELECT id,name,role,created_at,guest FROM people ORDER BY role='owner' DESC,created_at,rowid");
    Json *invites=rows_sql("SELECT person,substr(code,1,4)||'-'||substr(code,5,4)||'-'||substr(code,9,4) AS code,expires,made_at FROM invites ORDER BY made_at,rowid");
    EACH(invites,i) {
        Json *inv=AT(invites,i);
        g_autoptr(Json) links=urls(field(inv,"code"));
        const char *url=json_object_get_string(AT(links,0));
        SET(inv,"days",NUM(7)); SET(inv,"url",STR(url?url:"")); SET(inv,"qr",access_qr(url));
        SET(inv,"open",BOOL(json_object_get_int64(GET(inv,"expires"))>MS));
    }
    g_autoptr(Json) lost=rows_sql("SELECT DISTINCT person AS id,'Unnamed person' AS name,'member' AS role,'' AS created_at FROM devices WHERE person NOT IN (SELECT id FROM people)");
    EACH(lost,i) ADD(people,KEEP(AT(lost,i)));
    g_autofree char *owner=access_owner_name();
    EACH(people,i) {
        Json *p=AT(people,i);
        const char *id=field(p,"id");
        Json *list=ARR();
        EACH(devices,j) if (SAME(id,field(AT(devices,j),"person"))) ADD(list,KEEP(AT(devices,j)));
        SET(p,"devices",list);
        if (!json_object_get_boolean(GET(p,"guest"))) json_object_object_del(p,"guest");
        else SET(p,"guest",BOOL(TRUE));
        SET(p,"orgs",orgs_of(id));
        if (SAME(id,OWNER)) SET(p,"name",STR(owner));
        else SET(p,"agents",one_sql("SELECT agents_at_once AS atOnce,agents_per_day AS perDay,agents_day_dollars AS cap FROM people WHERE id=?",id));
    }
    Json *out=OBJ(),*you=OBJ();
    SET(you,"person",STR(OWNER)); SET(you,"owner",BOOL(TRUE));
    SET(out,"cloud",BOOL(FALSE)); SET(out,"lan",BOOL(board.lan));
    SET(out,"devices",devices); SET(out,"people",people); SET(out,"invites",invites);
    SET(out,"pairing",current()); SET(out,"me",STR("")); SET(out,"you",you);
    return out;
}

static int make_invite(const char *id) {
    char v[13];
    if (!random_string(v,12,CODE_ALPHABET)) return 0;
    g_autofree char *expires=g_strdup_printf("%" G_GINT64_FORMAT,MS+7L*86400000L);
    return run_sql("INSERT INTO invites(person,code,expires) VALUES (?,?,?) ON CONFLICT(person) DO UPDATE SET code=excluded.code,expires=excluded.expires,made_at=datetime('now')",id,v,expires)==1;
}
static int remove_person(const char *id) {
    return run_sql("UPDATE items SET for_person='',updated_at=datetime('now') WHERE for_person=?",id)>=0 &&
        run_sql("DELETE FROM devices WHERE person=?",id)>=0 && run_sql("DELETE FROM invites WHERE person=?",id)>=0 &&
        run_sql("DELETE FROM people_orgs WHERE person=?",id)>=0 && run_sql("DELETE FROM people WHERE id=?",id)>=0;
}
static int update_limits(const char *id) {
    const char *keys[]={"atOnce","perDay","cap"};
    const char *sql[]={"UPDATE people SET agents_at_once=? WHERE id=?","UPDATE people SET agents_per_day=? WHERE id=?","UPDATE people SET agents_day_dollars=? WHERE id=?"};
    for (int i=0;i<3;i++) {
        Json *v;
        if (!json_object_object_get_ex(board.body,keys[i],&v)) continue;
        const char *s=json_object_get_string(v);
        if (s && *s) {
            char *end;
            double n=g_ascii_strtod(s,&end);
            if (*end || !isfinite(n) || n<0 || (i<2 && n!=floor(n))) return 0;
        }
        if (run_sql(sql[i],s&&*s?s:NULL,id)!=1) return 0;
    }
    return 1;
}

// Returns HTTP status. Commit all person, organization, invite and device
// changes together, including changes to assignments on a deleted person.
static int change(Json *extra) {
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    guint n=g_strv_length(parts);
    if (n<3 || n>5) return 404;
    const char *method=board.method,*id=n>3?parts[3]:"",*action=n>4?parts[4]:"";
    Json *orgs=GET(board.body,"orgs");
    g_autofree char *name=clean(field(board.body,"name"),41);
    if (SAME(parts[2],"devices")) {
        if (n==3 && SAME(method,"DELETE")) return run_sql("DELETE FROM devices")<0?400:200;
        if (n!=4 || !*id) return 404;
        if (SAME(id,"pairing")) {
            if (SAME(method,"DELETE")) { revoke(); return 200; }
            if (!SAME(method,"POST")) return 405;
            g_autofree char *ref=clean(field(board.body,"person"),41);
            if (!*ref) { g_free(ref); ref=g_strdup(name); }
            g_autofree char *person=person_id(ref);
            if (!person && !valid_name(ref,NULL)) return 400;
            if (orgs && !json_object_is_type(orgs,json_type_array)) return 400;
            if (person && !SAME(person,OWNER) && orgs && !set_orgs(person,orgs,FALSE)) return 400;
            if (!person) {
                EACH(orgs,i) {
                    const char *slug=json_object_get_string(AT(orgs,i));
                    g_autoptr(Json) row=one_sql("SELECT slug FROM orgs WHERE slug=?",slug);
                    if (!row) return 400;
                }
            }
            revoke();
            if (!random_string(code.value,8,CODE_ALPHABET)) { revoke(); return 500; }
            code.expires=MS+WINDOW;
            code.person=g_steal_pointer(&person);
            code.name=code.person?NULL:g_strdup(ref);
            code.orgs=KEEP(orgs);
            return 201;
        }
        if (SAME(method,"DELETE")) return run_sql("DELETE FROM devices WHERE id=?",id)==1?200:404;
        if (SAME(method,"PATCH")) {
            const char *ref=field(board.body,"person");
            g_autofree char *person=person_id(ref);
            return *ref && person && run_sql("UPDATE devices SET person=? WHERE id=?",person,id)==1?200:400;
        }
        return 405;
    }
    if (!SAME(parts[2],"people")) return 404;
    if (n==3 && SAME(method,"POST")) {
        char added[6];
        if (!new_person(added,name) || (orgs && !set_orgs(added,orgs,FALSE))) return 400;
        if (json_object_get_boolean(GET(board.body,"guest")) && run_sql("UPDATE people SET guest=1 WHERE id=?",added)!=1) return 400;
        if (json_object_get_boolean(GET(board.body,"invite")) && !make_invite(added)) return 400;
        SET(extra,"added",STR(added));
        return 201;
    }
    if (!*id) return 404;
    g_autoptr(Json) row=one_sql("SELECT id FROM people WHERE id=?",id);
    if (!row) return 404;
    if (n==4 && SAME(method,"PATCH")) {
        Json *guest=GET(board.body,"guest");
        if (guest && json_object_is_type(guest,json_type_boolean)) {
            if (SAME(id,OWNER) || run_sql("UPDATE people SET guest=? WHERE id=?",json_object_get_boolean(guest)?"1":"0",id)<0) return 400;
        }
        if (GET(board.body,"name")) {
            if (!valid_name(name,id)) return 400;
            if (SAME(id,OWNER)) return run_sql("INSERT INTO settings(key,value) VALUES ('name',json_quote(?)) ON CONFLICT(key) DO UPDATE SET value=excluded.value",name)<0?400:200;
            return run_sql("UPDATE people SET name=? WHERE id=?",name,id)<0?400:200;
        }
        return 200;
    }
    if (SAME(id,OWNER)) return 400;
    if (n==4 && SAME(method,"DELETE")) return remove_person(id)?200:400;
    if (SAME(action,"invite")) {
        if (SAME(method,"POST")) return make_invite(id)?201:400;
        if (SAME(method,"DELETE")) {
            if (run_sql("DELETE FROM invites WHERE person=?",id)<0) return 400;
            g_autoptr(Json) d=one_sql("SELECT id FROM devices WHERE person=?",id);
            SET(extra,"removed",BOOL(!d));
            return d||remove_person(id)?200:400;
        }
    }
    if (SAME(action,"agents") && SAME(method,"PUT")) return update_limits(id)?200:400;
    if (SAME(action,"orgs") && SAME(method,"PUT")) return set_orgs(id,orgs,FALSE)?200:400;
    return 405;
}
void access_devices(void) {
    set_header("cache-control","no-store");
    if (SAME(board.method,"GET") || SAME(board.method,"HEAD")) {
        if (SAME(board.path,"/api/devices")) return respond(200,device_info());
        return respond_error(404,"not found");
    }
    if (run_sql("BEGIN IMMEDIATE")<0) return respond_error(503,"The board is busy.");
    g_autoptr(Json) extra=OBJ();
    int status=change(extra);
    if (status>=400 || run_sql("COMMIT")<0) {
        run_sql("ROLLBACK");
        return respond_error(status>=400?status:400,status==404?"not found":"Check the device, name and organizations and try again.");
    }
    Json *out=device_info();
    json_object_object_foreach(extra,key,value) SET(out,key,KEEP(value));
    respond(status,out);
}
