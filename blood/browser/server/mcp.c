// Stateless MCP over loopback HTTP. Each application operation is dispatched
// by Blood into the same handler as the local board under a captured response.
#include "board.h"
#include <string.h>
#include <math.h>
#include <gio/gio.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include "mcp.inc"

#define GET json_object_object_get
#define SET json_object_object_add
#define ADD json_object_array_add
#define DEL json_object_object_del
#define REF json_object_get
#define AT json_object_array_get_idx
#define STR json_object_new_string
#define OBJ json_object_new_object
#define ARR json_object_new_array
#define BOOL json_object_new_boolean
#define INT json_object_new_int64
#define NUM json_object_get_int
#define YES json_object_get_boolean
#define IS(v,t) json_object_is_type(v,json_type_##t)
#define COUNT(v) (IS(v,array)?json_object_array_length(v):0)
#define EACH(v,i) for(size_t i=0;i<COUNT(v);i++)
#define EQ(a,b) (!strcmp((a),(b)))
#define HAS(o,k) json_object_object_get_ex(o,k,NULL)
#define META "io.modelcontextprotocol/"
#define MODERN "2026-07-28"
#define AUT g_autoptr(Json)
#define TMP g_autofree char
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)
static Json *schemas,*aliases;
static Board previous;
typedef struct {
    Json *batch,*output,*input,*args,*params,*prefs,*warnings,*link,*image,*entry,*prompt;
    size_t index;
    const char *era,*name,*action,*uri,*project,*session,*run;
    gboolean modern;
} McpRequest;
static McpRequest m;
#define ARG(k) field(m.args,k)
#define OPT(k) field(m.prefs,k)
#define TOOL(s) EQ(m.name,s)
#define DO(s) EQ(m.action,s)

static const char *str(Json *v) { return v?json_object_get_string(v):""; }
static const char *stringify(Json *v) { return json_object_to_json_string_ext(v,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE); }
static Json *box(const char *k,Json *v) { Json *o=OBJ(); SET(o,k,v); return o; }
static Json *pick(Json *src,const char *keys) {
    Json *r=OBJ();
    g_auto(GStrv) names=g_strsplit(keys," ",-1);
    for(char **k=names;*k;k++) if(HAS(src,*k)) SET(r,*k,REF(GET(src,*k)));
    return r;
}
static void rename_arg(const char *key,const char *target) {
    if (HAS(m.args,key)) { SET(m.args,target,REF(GET(m.args,key))); DEL(m.args,key); }
}
static Json *prefix(const char *ref) {
    TMP *name=g_strconcat("wb-",ref,NULL);
    return STR(name);
}
static void fmt(Json *obj,const char *key,const char *fmt,...) G_GNUC_PRINTF(3,4);
static void fmt(Json *obj,const char *key,const char *fmt,...) {
    va_list ap; va_start(ap,fmt); TMP *s=g_strdup_vprintf(fmt,ap); va_end(ap);
    SET(obj,key,STR(s));
}
static const char *owner(void) { return *OPT("name")?OPT("name"):"Konstantinos"; }
static Json *personal(const char *json) {
    // Replace placeholders in serialized JSON only with JSON-escaped values.
    const char *kinds[]={"decision","setup","check","review","notice","bug","task","idea"};
    const char *groups[2][8];
    int n[2]={0};
    for(size_t i=0;i<G_N_ELEMENTS(kinds);i++) {
        TMP *key=g_strconcat("owner.",kinds[i],NULL);
        int k=EQ(OPT(key),"agent");
        groups[k][n[k]++]=kinds[i];
    }
    g_autoptr(GString) defaults=g_string_new(NULL);
    for(int k=0;k<2;k++) {
        if(!n[k]) continue;
        if(!n[1-k]) g_string_append(defaults,"Every kind defaults");
        else {
            if(k) g_string_append(defaults,"; ");
            for(int i=0;i<n[k];i++) g_string_append_printf(defaults,"%s%s",!i?"":i==n[k]-1?" and ":", ",groups[k][i]);
            if(!k) g_string_append(defaults,n[k]==1?" defaults":" default");
        }
        g_string_append_printf(defaults," to %s",k?"agents":owner());
    }
    g_string_append_c(defaults,'.');
    g_autoptr(GString) text=g_string_new(json);
    const char *values[]={owner(),defaults->str},*keys[]={"{{name}}","{{owner-defaults}}"};
    for(int i=0;i<2;i++) {
        AUT v=STR(values[i]);
        const char *encoded=stringify(v);
        TMP *quoted=g_strndup(encoded+1,strlen(encoded)-2);
        g_string_replace(text,keys[i],quoted,0);
    }
    return json_tokener_parse(text->str);
}
static void shape(Json *result,int ttl) {
    if(!m.modern) return;
    SET(result,"resultType",STR("complete"));
    if(ttl>=0) { SET(result,"ttlMs",INT(ttl)); SET(result,"cacheScope",STR(ttl==300000?"public":"private")); }
    if(!GET(result,"_meta")) SET(result,"_meta",json_tokener_parse("{\"" META "serverInfo\":{\"name\":\"workbench\",\"version\":\"1.0.0\"}}"));
}
static int reply(int status,int code,const char *error,Json *data,int ttl) {
    Json *out=box("jsonrpc",STR("2.0")),*id=GET(m.input,"id");
    SET(out,"id",IS(id,int)||IS(id,double)||IS(id,string)?REF(id):NULL);
    if(code) {
        Json *e=box("code",INT(code));
        SET(e,"message",STR(error)); if(data) SET(e,"data",data);
        SET(out,"error",e);
    } else { shape(data,ttl); SET(out,"result",data); }
    if(m.batch) ADD(m.output,out); else respond(status,out);
    return 0;
}
static int result(Json *r,int ttl) { return reply(200,0,NULL,r,ttl); }
static int bad(int code,const char *error) { return reply(400,code,error,NULL,0); }
static int invalid(const char *msg) { return reply(200,-32602,msg,NULL,0); }
static gboolean structured(void) { return strcmp(m.era,"2025-06-18")>=0; }
static Json *tool_result(const char *text,Json *data,gboolean error) {
    Json *out=box("isError",BOOL(error)),*parts=ARR(),*p=box("type",STR("text"));
    SET(p,"text",STR(text)); ADD(parts,p);
    if(!error && m.image) ADD(parts,g_steal_pointer(&m.image));
    if(!error && structured() && m.link) ADD(parts,g_steal_pointer(&m.link));
    if(data && structured()) SET(out,"structuredContent",data); else json_object_put(data);
    SET(out,"content",parts); return out;
}
static int success(const char *text,Json *data) { return result(tool_result(text,data,FALSE),-1); }
static int fail(const char *fmt,...) G_GNUC_PRINTF(1,2);
static int fail(const char *fmt,...) {
    va_list ap; va_start(ap,fmt); TMP *s=g_strdup_vprintf(fmt,ap); va_end(ap);
    if(m.prompt) return invalid(s);
    return result(tool_result(s,NULL,TRUE),-1);
}
static void link_to(const char *kind,const char *id,const char *name,const char *type,const char *title) {
    m.link=box("type",STR("resource_link"));
    fmt(m.link,"uri","wb://%s/%s",kind,id); SET(m.link,"name",STR(name));
    SET(m.link,"mimeType",STR(type)); if(title) SET(m.link,"title",STR(title));
}
static int route(int target,const char *method,const char *path,Json *body) {
    previous=board;
    board.capturing=TRUE;
    board.code=0; board.result=NULL;
    board.body=body;
    board.path=g_strdup(path); board.method=method; board.author="agent";
    return target;
}
static int route_id(int handler,const char *verb,const char *base,const char *id,const char *tail) {
    TMP *path=g_strconcat(base,id,tail,NULL);
    return route(handler,verb,path,REF(m.args));
}

#include "mcp_protocol.h"
#include "mcp_items.h"
#include "mcp_content.h"
#include "mcp_vault.h"
#include "mcp_tools.h"
