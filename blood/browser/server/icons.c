// Bookmark addresses are untrusted. Resolve and pin a public peer for
// each hop before fetching anything. No proxy, redirects or ambient cookies.
#include "board.h"
#include "http.h"
#include "jobs.h"
#include <ifaddrs.h>
#include <libsoup/soup.h>
#include <netinet/in.h>
#define MAX_ICON (512*1024)

static gboolean public_ip(GInetAddress *ip) {
    const guint8 *b=g_inet_address_to_bytes(ip);
    int family=g_inet_address_get_family(ip);
    if (family==AF_INET) {
        if (!b[0] || b[0]==127 || b[0]==10 || b[0]>=224 || (b[0]==172 && (b[1]&240)==16) ||
            (b[0]==192 && b[1]==168) || (b[0]==100 && (b[1]&192)==64) || (b[0]==169 && b[1]==254))
            return FALSE;
    } else if (family!=AF_INET6 || (b[0]&224)!=32 || (b[0]==32 && (b[1]==2 ||
               (b[1]==1 && !b[2] && !b[3])))) return FALSE;
    struct ifaddrs *list;
    if (getifaddrs(&list)) return FALSE;
    gboolean own=FALSE;
    for (struct ifaddrs *i=list;i;i=i->ifa_next) {
        if (!i->ifa_addr || i->ifa_addr->sa_family!=family) continue;
        if (family==AF_INET) own=!memcmp(&((struct sockaddr_in*)i->ifa_addr)->sin_addr,b,4);
        else own=!memcmp(&((struct sockaddr_in6*)i->ifa_addr)->sin6_addr,b,16);
        if (own) break;
    }
    freeifaddrs(list);
    return !own;
}
static GSocketAddress *destination(GUri *uri) {
    const char *scheme=g_uri_get_scheme(uri);
    gboolean tls=!g_strcmp0(scheme,"https");
    if ((!tls && g_strcmp0(scheme,"http")) || g_uri_get_userinfo(uri) || !g_uri_get_host(uri)) return NULL;
    g_autofree char *host=g_ascii_strdown(g_uri_get_host(uri),-1);
    gsize n=strlen(host);
    while (n && host[n-1]=='.') host[--n]=0;
    if (!n || strchr(host,'%') || !strcmp(host,"localhost") || g_str_has_suffix(host,".localhost") ||
        g_str_has_suffix(host,".local") || g_str_has_suffix(host,".internal")) return NULL;
    int port=g_uri_get_port(uri);
    if (port<0) port=tls?443:80;
    g_autoptr(GResolver) dns=g_resolver_get_default();
    GList *ips=g_resolver_lookup_by_name(dns,host,NULL,NULL);
    GInetAddress *pick=NULL;
    for (GList *p=ips;p;p=p->next) {
        if (!public_ip(p->data)) { pick=NULL; break; }
        if (!pick || g_inet_address_get_family(p->data)==AF_INET) pick=p->data;
    }
    GSocketAddress *result=pick?g_inet_socket_address_new(pick,port):NULL;
    g_resolver_free_addresses(ips);
    return result;
}
static GBytes *download(const char *url,int hops,char **final,char **mime) {
    g_autoptr(GUri) uri=g_uri_parse(url,G_URI_FLAGS_ENCODED,NULL);
    if (!uri || hops<0) return NULL;
    g_autoptr(GSocketAddress) addr=destination(uri);
    if (!addr) return NULL;
    g_autoptr(SoupSession) session=soup_session_new_with_options("timeout",6,"proxy-resolver",NULL,
        "remote-connectable",addr,"user-agent","Mozilla/5.0 (X11; Linux x86_64) Workbench",NULL);
    g_autoptr(SoupMessage) msg=soup_message_new_from_uri("GET",uri);
    if (!msg) return NULL;
    soup_message_add_flags(msg,SOUP_MESSAGE_NO_REDIRECT);
    g_autoptr(GInputStream) body=soup_session_send(session,msg,NULL,NULL);
    if (!body) return NULL;
    int status=soup_message_get_status(msg);
    SoupMessageHeaders *h=soup_message_get_response_headers(msg);
    if (SOUP_STATUS_IS_REDIRECTION(status)) {
        const char *location=soup_message_headers_get_one(h,"Location");
        g_autofree char *next=location?g_uri_resolve_relative(url,location,G_URI_FLAGS_ENCODED,NULL):NULL;
        return next?download(next,hops-1,final,mime):NULL;
    }
    if (!SOUP_STATUS_IS_SUCCESSFUL(status)) return NULL;
    const char *type=soup_message_headers_get_content_type(h,NULL);
    gboolean page=final && type && strstr(type,"html");
    guint limit=page?400000:MAX_ICON;
    g_autoptr(GByteArray) bytes=g_byte_array_new();
    guint8 block[8192];
    gssize n;
    while ((n=g_input_stream_read(body,block,sizeof block,NULL,NULL))>0) {
        if (n+bytes->len>limit) {
            if (!page) return NULL;
            g_byte_array_append(bytes,block,limit-bytes->len);
            break;
        }
        g_byte_array_append(bytes,block,n);
    }
    if (n<0 || !bytes->len) return NULL;
    if (final) *final=g_strdup(url);
    *mime=g_strdup(type?type:"");
    return g_byte_array_free_to_bytes(g_steal_pointer(&bytes));
}
typedef struct { char *url; int score; } Candidate;
static void discard(gpointer data) { Candidate *c=data; g_free(c->url); g_free(c); }
static int preferred(gconstpointer x,gconstpointer y) {
    return (*(Candidate *const *)y)->score-(*(Candidate *const *)x)->score;
}
static void add(GPtrArray *set,char *url,int score) {
    if (!url) return;
    Candidate *c=g_new0(Candidate,1);
    c->url=url; c->score=score;
    g_ptr_array_add(set,c);
}
static char *attribute(const char *tag,const char *name) {
    g_autofree char *pat=g_strdup_printf("\\s%s\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))",name);
    g_autoptr(GRegex) regex=g_regex_new(pat,G_REGEX_CASELESS,0,NULL);
    g_autoptr(GMatchInfo) m=NULL;
    if (g_regex_match(regex,tag,0,&m)) {
        char *value=g_match_info_fetch(m,g_match_info_get_match_count(m)-1);
        g_autoptr(GString) result=g_string_new_take(value);
        g_string_replace(result,"&amp;","&",0);
        return g_string_free(g_steal_pointer(&result),FALSE);
    }
    return g_strdup("");
}
static void discover_icons(GPtrArray *set,const char *page,const char *base) {
    g_autoptr(GRegex) pattern=g_regex_new("<link\\b[^>]*>",G_REGEX_CASELESS,0,NULL);
    g_autoptr(GMatchInfo) tags=NULL;
    g_regex_match(pattern,page,0,&tags);
    for (int count=0;count<128 && g_match_info_matches(tags);count++,g_match_info_next(tags,NULL)) {
        g_autofree char *tag=g_match_info_fetch(tags,0);
        g_autofree char *r=attribute(tag,"rel"),*rel=g_ascii_strdown(r,-1);
        if (!strstr(rel,"icon") || strstr(rel,"mask-icon")) continue;
        g_autofree char *href=attribute(tag,"href"),*sizes=attribute(tag,"sizes");
        if (!*href) continue;
        g_auto(GStrv) size=g_strsplit(sizes," ",-1);
        int score=0;
        for (char **s=size;*s;s++) {
            int width=MIN(10000,g_ascii_strtoull(*s,NULL,10));
            score=MAX(score,width);
        }
        if (strstr(rel,"apple-touch-icon")) score=180;
        if (!score) score=g_str_has_suffix(href,".svg")?150:32;
        add(set,g_uri_resolve_relative(base,href,G_URI_FLAGS_ENCODED,NULL),score);
    }
    g_ptr_array_sort(set,preferred);
}
static const char *sniff(GBytes *bytes) {
    gsize n;
    const unsigned char *b=g_bytes_get_data(bytes,&n);
    if (n>=4 && !memcmp(b,"\211PNG",4)) return "image/png";
    if (n>=4 && !memcmp(b,"\0\0\1\0",4)) return "image/x-icon";
    if (n>=3 && !memcmp(b,"GIF",3)) return "image/gif";
    if (n>=2 && b[0]==255 && b[1]==216) return "image/jpeg";
    if (n>=12 && !memcmp(b,"RIFF",4) && !memcmp(b+8,"WEBP",4)) return "image/webp";
    g_autofree char *head=g_strndup((const char *)b,MIN(n,256));
    g_strstrip(head);
    if (g_str_has_prefix(head,"<svg") || (g_str_has_prefix(head,"<?xml") && strstr(head,"<svg"))) return "image/svg+xml";
    return NULL;
}
static GBytes *image(const char *url) {
    if (g_str_has_prefix(url,"data:image/")) {
        const char *comma=strchr(url,',');
        if (!comma || !comma[1]) return NULL;
        if (g_strstr_len(url,comma-url,";base64")) {
            gsize n;
            guchar *data=g_base64_decode(comma+1,&n);
            if (!n || n>MAX_ICON) { g_free(data); return NULL; }
            return g_bytes_new_take(data,n);
        }
        return g_uri_unescape_bytes(comma+1,-1,NULL,NULL);
    }
    g_autofree char *mime=NULL;
    return download(url,4,NULL,&mime);
}

typedef struct {
    char *id,*url,*icon;
    Json *event;
    GBytes *found;
    guint generation;
} Lookup;
static guint generation;
static int pending;
static void fetch_icon(GTask *task,gpointer unused,gpointer data,GCancellable *cancel) {
    Lookup *q=data;
    g_autoptr(GPtrArray) set=g_ptr_array_new_with_free_func(discard);
    if (*q->icon) add(set,g_strdup(q->icon),0);
    else {
        g_autofree char *base=NULL,*mime=NULL;
        g_autoptr(GBytes) page=download(q->url,4,&base,&mime);
        if (page && strstr(mime,"html")) {
            gsize n;
            const char *html=g_bytes_get_data(page,&n);
            g_autofree char *valid=g_utf8_make_valid(html,n);
            discover_icons(set,valid,base);
        }
        if (set->len>6) g_ptr_array_set_size(set,6);
        if (base) add(set,g_uri_resolve_relative(base,"/favicon.ico",G_URI_FLAGS_ENCODED,NULL),0);
        if (!base || strcmp(base,q->url)) add(set,g_uri_resolve_relative(q->url,"/favicon.ico",G_URI_FLAGS_ENCODED,NULL),0);
    }
    for (guint i=0;i<set->len;i++) {
        Candidate *candidate=g_ptr_array_index(set,i);
        g_autoptr(GBytes) bytes=image(candidate->url);
        if (bytes && g_bytes_get_size(bytes)<=MAX_ICON && sniff(bytes)) {
            q->found=g_steal_pointer(&bytes);
            break;
        }
    }
    g_task_return_boolean(task,TRUE);
}
extern int local_current(void);
static void store_icon(GObject *source,GAsyncResult *result,gpointer data) {
    Lookup *q=data;
    sqlite3_stmt *st=NULL;
    if (q->generation==generation && local_current() &&
        sqlite3_prepare_v2(board.db,"UPDATE links SET icon=?,icon_type=?,icon_checked_at=datetime('now') "
            "WHERE id=? AND url=? AND icon_url=? AND icon IS NULL",-1,&st,NULL)==SQLITE_OK) {
        if (q->found) sqlite3_bind_blob(st,1,g_bytes_get_data(q->found,NULL),g_bytes_get_size(q->found),SQLITE_STATIC);
        sqlite3_bind_text(st,2,q->found?sniff(q->found):"",-1,SQLITE_STATIC);
        sqlite3_bind_text(st,3,q->id,-1,SQLITE_STATIC);
        sqlite3_bind_text(st,4,q->url,-1,SQLITE_STATIC);
        sqlite3_bind_text(st,5,q->icon,-1,SQLITE_STATIC);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }
    pending--;
    SET(q->event,"iconAttempted",BOOL(TRUE));
    http_send(q->event);
    json_object_put(q->event);
    g_clear_pointer(&q->found,g_bytes_unref);
    g_free(q->id); g_free(q->url); g_free(q->icon); g_free(q);
}
void external_clear_icons(void) { generation++; }
void external_icon(void) {
    g_auto(GStrv) parts=g_strsplit(board.path,"/",-1);
    const char *id=parts[3];
    g_autoptr(Json) row=one_sql("SELECT url,icon_url,icon IS NULL AND (icon_checked_at IS NULL OR "
        "icon_checked_at<datetime('now','-1 day')) AS due FROM links WHERE id=?",id);
    if (!row) return respond_error(404,"No such link");
#ifndef TEST_BOARD_EVENTS
    if (!board.demo && NUM(GET(row,"due")) && !GET(board.event,"iconAttempted")) {
        if (pending>=16) return respond_error(503,"Too many pending icons");
        Lookup *q=g_new0(Lookup,1);
        q->event=REF(board.event); q->generation=generation;
        q->id=g_strdup(id); q->url=copy_text(row,"url"); q->icon=copy_text(row,"icon_url");
        pending++;
        g_autoptr(GTask) task=g_task_new(NULL,NULL,store_icon,q);
        g_task_set_task_data(task,q,NULL);
        g_task_run_in_thread(task,fetch_icon);
        return;
    }
#endif
    sqlite3_stmt *st=NULL;
    if (sqlite3_prepare_v2(board.db,"SELECT icon FROM links WHERE id=? AND icon IS NOT NULL",-1,&st,NULL)==SQLITE_OK) {
        sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC);
        if (sqlite3_step(st)==SQLITE_ROW && sqlite3_column_bytes(st,0)>0) {
            g_autoptr(GBytes) bytes=g_bytes_new(sqlite3_column_blob(st,0),sqlite3_column_bytes(st,0));
            const char *mime=sniff(bytes);
            if (mime) {
                set_header("content-security-policy","default-src 'none'; sandbox");
                set_header("x-content-type-options","nosniff");
                set_header("cache-control","private, max-age=86400");
                respond_bytes(200,mime,g_bytes_get_data(bytes,NULL),g_bytes_get_size(bytes));
                sqlite3_finalize(st);
                return;
            }
        }
        sqlite3_finalize(st);
    }
    set_header("cache-control","no-store");
    respond_bytes(404,"text/plain","no icon",7);
}
