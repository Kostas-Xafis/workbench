// One peer per accepted WebSocket. A socket is pending until libsoup has
// actually sent the upgrade response. Never send to a revoked principal.
#define ACCESS_INTERNAL
#include "access.h"

typedef struct {
    gint64 id,item;
    char *device,*person,*name;
    Json *presence;
    gboolean open;
} Peer;

static GHashTable *peers;
static int stamp;
static gint64 last_sent;
static guint pending;

static void release(gpointer data) {
    Peer *p=data;
    g_free(p->device);
    g_free(p->name);
    g_free(p->person);
    DEL(p->presence);
    g_free(p);
}

int access_connected(void) { return peers && g_hash_table_size(peers)>0; }

static int version(void) {
    g_autoptr(Json) current=one_sql("PRAGMA data_version");
    return json_object_get_int(GET(current,"data_version"));
}
int access_refresh(void) {
    int v=version(),changed=v!=stamp;
    stamp=v;
    return changed;
}

void access_socket(void) {
    if (g_ascii_strcasecmp(header("upgrade"),"websocket")) return respond_error(426,"this is a WebSocket");
    const char *origin=header("origin");
    g_autofree char *allowed=g_strconcat("http://",header("host"),NULL);
    if (*origin && !SAME(allowed,origin)) return respond_error(403,"only the board's own page");
    if (!json_object_get_boolean(GET(board.event,"upgrade"))) return respond_error(400,"not a WebSocket");
    if (!peers) peers=g_hash_table_new_full(g_int64_hash,g_int64_equal,NULL,release);
    if (!access_connected()) stamp=version();
    Peer *p=g_new0(Peer,1);
    p->id=board.id;
    p->device=g_strdup(access_device_id());
    p->person=g_strdup(board.person);
    g_hash_table_insert(peers,&p->id,p);
    send_event(envelope("upgrade",board.id));
}

static void send_peer(Peer *p,const char *text) {
    Json *msg=envelope("send",p->id);
    SET(msg,"text",STR(text));
    send_event(msg);
}
static gboolean changed(gpointer unused) {
    pending=0;
    last_sent=g_get_monotonic_time();
    if (!access_connected()) return G_SOURCE_REMOVE;
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter,peers);
    while (g_hash_table_iter_next(&iter,NULL,&value)) {
        Peer *p=value;
        if (p->open) send_peer(p,"{\"t\":\"changed\"}");
    }
    return G_SOURCE_REMOVE;
}
void access_notify(void) {
    if (pending) return;
    gint64 delay=last_sent+250000-g_get_monotonic_time();
    if (delay<=0) changed(NULL);
    else pending=g_timeout_add((delay+999)/1000,changed,NULL);
}
static int compare_names(const void *a,const void *b) {
    return g_utf8_collate(json_object_get_string(*(Json *const*)a),json_object_get_string(*(Json *const*)b));
}
static void add_name(Json *open,const char *key,const char *name) {
    Json *names=GET(open,key);
    if (!names) SET(open,key,names=ARR());
    EACH(names,i) if (SAME(name,json_object_get_string(AT(names,i)))) return;
    ADD(names,STR(name));
    json_object_array_sort(names,compare_names);
}

// Both the reader and the observer must still see the item. Device and
// membership changes from another SQLite writer invalidate presence too.
void access_recheck(void) {
    if (!access_connected()) return;
    g_autoptr(Json) team=one_sql("SELECT count(*)>1 AS many FROM people WHERE name!='Unnamed person'");
    g_autofree char *owner=access_owner_name();
    g_autoptr(GPtrArray) active=g_ptr_array_new();
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter,peers);
    while (g_hash_table_iter_next(&iter,NULL,&value)) {
        Peer *p=value;
        if (!p->open) continue;
        g_free(p->name);
        if (!*p->device) p->name=g_strdup(owner);
        else {
            g_autoptr(Json) row=one_sql("SELECT p.name FROM devices d JOIN people p ON d.person=p.id WHERE d.id=? AND d.person=?",p->device,p->person);
            if (!row) {
                p->name=NULL;
                send_event(envelope("close",p->id));
                g_hash_table_iter_remove(&iter);
                continue;
            }
            p->name=g_strdup(SAME(p->person,OWNER)?owner:field(row,"name"));
        }
        g_ptr_array_add(active,p);
    }

    g_autoptr(Json) projects=OBJ();
    for (guint i=0;i<active->len;i++) {
        Peer *p=g_ptr_array_index(active,i);
        if (!p->item) continue;
        char key[24];
        g_snprintf(key,sizeof key,"%" G_GINT64_FORMAT,p->item);
        if (!GET(projects,key)) {
            g_autoptr(Json) row=one_sql("SELECT project FROM items WHERE id=?",key);
            SET(projects,key,STR(row?field(row,"project"):""));
        }
    }
    for (guint i=0;i<active->len;i++) {
        Peer *me=g_ptr_array_index(active,i);
        Json *msg=OBJ(),*open=OBJ();
        SET(msg,"t",STR("presence"));
        SET(msg,"team",BOOL(team && json_object_get_boolean(GET(team,"many"))));
        SET(msg,"open",open);
        for (guint j=0;j<active->len;j++) {
            Peer *other=g_ptr_array_index(active,j);
            if (!other->item || SAME(me->person,other->person)) continue;
            char key[24];
            g_snprintf(key,sizeof key,"%" G_GINT64_FORMAT,other->item);
            const char *project=field(projects,key);
            if (*project && access_relevant(me->person,project) && access_relevant(other->person,project))
                add_name(open,key,other->name);
        }
        if (!me->presence || !json_object_equal(me->presence,msg)) send_peer(me,json_object_to_json_string_ext(msg,JSON_C_TO_STRING_PLAIN));
        DEL(me->presence);
        me->presence=msg;
    }
}
void access_peer_event(void) {
    if (!peers) return;
    Peer *p=g_hash_table_lookup(peers,&board.id);
    if (!p) return;
    const char *type=field(board.event,"t");
    if (SAME(type,"open")) p->open=TRUE;
    else if (SAME(type,"message")) {
        g_autoptr(Json) msg=json_tokener_parse(field(board.event,"text"));
        if (!msg || !SAME(field(msg,"t"),"open")) return;
        Json *item=GET(msg,"item");
        gint64 id=json_object_get_int64(item);
        p->item=(id>0 && json_object_get_double(item)==(double)id)?id:0;
    } else if (SAME(type,"abort") || SAME(type,"close")) g_hash_table_remove(peers,&board.id);
    else return;
    access_recheck();
}
void access_clear_peers(void) {
    g_clear_handle_id(&pending,g_source_remove);
    g_clear_pointer(&peers,g_hash_table_unref);
}
