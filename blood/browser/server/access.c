#define ACCESS_INTERNAL
#include "access.h"

static Json *principal;
static char *label;

static uint64_t copy(char *p,size_t size,const char *s) {
    size_t n=strlen(s);
    if (n>size) return 0;
    memcpy(p,s,n);
    return n;
}
uint64_t access_path(char *p,size_t size) { return copy(p,size,board.path); }
uint64_t access_method(char *p,size_t size) { return copy(p,size,board.method); }
int access_board(void) { return board_only(); }
int access_local(void) { return local_read(); }
int access_command(void) { return json_object_object_get_ex(board.body,"command",NULL); }
int access_mime(void) {
    const char *mime=header("content-type");
    return !g_ascii_strncasecmp(mime,"application/json",16) &&
        (!mime[16] || mime[16]==';' || g_ascii_isspace(mime[16]));
}
static char *phone_cookie(void) {
    g_autofree char *key=g_strdup_printf("wb_phone_%d=",board.port);
    g_auto(GStrv) fields=g_strsplit(header("cookie"),";",-1);
    for (char **s=fields;*s;s++) {
        char *v=g_strstrip(*s);
        if (g_str_has_prefix(v,key)) return g_strdup(v+strlen(key));
    }
    return NULL;
}
static void renew(const char *token) {
    g_autofree char *cookie=g_strdup_printf("wb_phone_%d=%s; Path=/; Max-Age=34560000; HttpOnly; SameSite=Strict",board.port,token);
    set_header("set-cookie",cookie);
}
const char *access_device_id(void) { return principal?field(principal,"id"):""; }

char *access_owner_name(void) {
    g_autoptr(Json) name=one_sql("SELECT json_extract(value,'$') AS name FROM settings WHERE key='name'");
    return g_strdup(name && *field(name,"name")?field(name,"name"):OWNER_NAME);
}

char *access_label(void) {
    const char *ua=header("user-agent");
    const char *os=strstr(ua,"iPhone")?"iPhone":strstr(ua,"iPad")?"iPad":strstr(ua,"Android")?"Android":
        strstr(ua,"Macintosh")||strstr(ua,"Mac OS X")?"Mac":strstr(ua,"Windows")?"Windows":
        strstr(ua,"CrOS")?"Chromebook":strstr(ua,"Linux")?"Linux":"";
    const char *browser=strstr(ua,"Edg/")||strstr(ua,"EdgA/")?"Edge":strstr(ua,"SamsungBrowser/")?"Samsung Internet":
        strstr(ua,"Firefox/")||strstr(ua,"FxiOS/")?"Firefox":strstr(ua,"CriOS")||strstr(ua,"Chrome/")?"Chrome":
        strstr(ua,"Safari/")?"Safari":"";
    if (*browser && *os) return g_strdup_printf("%s on %s",browser,os);
    return g_strdup(*browser?browser:*os?os:"Phone");
}

// 0 anonymous, 1 loopback, 2 owner phone, 3 member, 4 guest. Re-query
// on every request. Device deletion or reassignment takes effect at once.
int access_identity(void) {
    access_reset_scope();
    g_clear_pointer(&principal,DEL);
    g_clear_pointer(&label,g_free);
    board.person=OWNER;
    board.guest=0;
    board.author="";
    board.device="";
    if (g_str_has_prefix(board.path,"/api/items/")) board.device=label=access_label();
    if (SAME(board.ip,"127.0.0.1") || SAME(board.ip,"::1") || SAME(board.ip,"::ffff:127.0.0.1")) return 1;
    g_autofree char *token=phone_cookie();
    if (!token || !*token) return 0;
    g_autofree char *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,token,-1);
    principal=one_sql("SELECT d.id,d.name,d.person,p.name AS author,p.guest,d.last_ip,"
        "(d.last_seen_at IS NULL OR d.last_seen_at<=datetime('now','-60 seconds')) AS stale "
        "FROM devices d JOIN people p ON p.id=d.person WHERE d.token_hash=?",hash);
    if (!principal) return 0;
    if (json_object_get_boolean(GET(principal,"stale")) || !SAME(field(principal,"last_ip"),board.ip))
        run_sql("UPDATE devices SET last_seen_at=datetime('now'),last_ip=? WHERE id=?",board.ip,access_device_id());
    if (SAME(board.path,"/")) renew(token);
    board.device=field(principal,"name");
    board.person=field(principal,"person");
    if (SAME(board.person,OWNER)) return 2;
    board.author=field(principal,"author");
    if (!*board.author) board.author="Unnamed person";
    board.guest=json_object_get_boolean(GET(principal,"guest"));
    return board.guest?4:3;
}
int access_pair_page(void) {
    if (!principal) return 0;
    const char *next=param("next");
    if (*next!='/' || next[1]=='/' || next[1]=='\\' || strpbrk(next,"\n\r\t")) next="/";
    set_header("location",next);
    set_header("cache-control","no-store");
    respond(302,NULL);
    return 1;
}
void access_refuse(int status) {
    set_header("cache-control","no-store");
    if (status==401) {
        const char *dest=header("sec-fetch-dest");
        if (SAME(board.method,"GET") && (*dest?SAME(dest,"document"):strstr(header("accept"),"text/html")!=NULL)) {
            g_autoptr(GUri) u=g_uri_parse(field(board.event,"url"),G_URI_FLAGS_ENCODED,NULL);
            const char *query=u?g_uri_get_query(u):NULL;
            g_autofree char *path=query?g_strconcat(board.path,"?",query,NULL):g_strdup(board.path);
            g_autofree char *encoded=g_uri_escape_string(path,NULL,FALSE);
            g_autofree char *next=SAME(path,"/")?g_strdup("/pair"):g_strconcat("/pair?next=",encoded,NULL);
            set_header("location",next);
            return respond(302,NULL);
        }
        set_header("x-wb-pair","1");
        return respond_error(401,"This phone isn't paired with the board. On the computer, open Settings → People and click Pair a phone.");
    }
    if (status==429) return access_delay(429,"Too many wrong codes from this phone. Wait 10 minutes, then try again.");
    respond_error(status,status==404?"not found":status==415?"Expected application/json":
        status==405?"Method not allowed":status==400?"Bad request":"This request is not allowed from here.");
}
void access_cleanup(void) {
    access_reset_scope();
    access_clear_devices();
    access_clear_peers();
    g_clear_pointer(&principal,DEL);
    g_clear_pointer(&label,g_free);
}
