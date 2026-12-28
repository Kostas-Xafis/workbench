// Local, stateless JSON-RPC endpoint. Tool definitions and translation use
// one allowlist. No externally supplied method, path, command or SQL string
// can reach the internal handler dispatch.
#include "board.h"
#include <string.h>

#define GET json_object_object_get
#define ADD json_object_array_add
#define SET json_object_object_add
#define STR json_object_new_string
#define OBJ json_object_new_object
#define ARR json_object_new_array
#define SAME(a,b) (!strcmp((a),(b)))
#define MODERN "2026-07-28"
#define META "io.modelcontextprotocol/"
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Json,json_object_put)

static const char *versions[]={MODERN,"2025-11-25","2025-06-18","2025-03-26","2024-11-05",NULL};
typedef struct {
    const char *name,*description,*arguments,*method,*route,*status,*result;
} Tool;
#define ITEM "project title body kind owner priority area branch session options recommended pick default_answer decide_by goal_id"
static const Tool tools[]={
    {"list_projects","List the projects and their folders.","","GET","/api/projects","","projects"},
    {"list_items","List items, open by default. Set status to all to include closed items.","project q status owner kind goal","GET","/api/items","","items"},
    {"search","Find items, goals, reports, rulings and links.","!q project","GET","/api/search","",""},
    {"get_item","Read an item, its history and attachment metadata.","!ref","GET","/api/items/%s","","item"},
    {"add_item","Create an item in a project.","project !title body kind owner priority area branch session options recommended pick default_answer decide_by goal_id","POST","/api/items","","item"},
    {"update_item","Change an item's details.","!ref " ITEM,"PATCH","/api/items/%s","","item"},
    {"start_item","Mark an item as in progress.","!ref branch session","PATCH","/api/items/%s","doing","item"},
    {"wait_item","Mark an item waiting and record the reason.","!ref !reason","PATCH","/api/items/%s","waiting","item"},
    {"finish_item","Mark an item done and record what changed.","!ref note","PATCH","/api/items/%s","done","item"},
    {"drop_item","Drop an item and record why.","!ref reason","PATCH","/api/items/%s","dropped","item"},
    {"add_note","Add a note to an item's history.","!ref !text","POST","/api/items/%s/notes","","item"},
    {"answer_decision","Record an answer given by the user.","!ref !answer","POST","/api/items/%s/answer","","item"},
    {"list_rulings","Show standing decisions for a project.","project","GET","/api/rulings","","rulings"},
    {"add_ruling","Record a standing decision from the user.","!text project","POST","/api/rulings","","ruling"},
    {"update_ruling","Correct a standing decision.","!id !text","PATCH","/api/rulings/%s","","ruling"},
    {"add_link","Record a link on the board.","!label !url project","POST","/api/links","","link"}
};

static gboolean modern;
static const Tool *selected;
static Board previous;

static void rpc(int status,int code,const char *error,Json *result) {
    Json *out=OBJ();
    SET(out,"jsonrpc",STR("2.0"));
    SET(out,"id",json_object_get(GET(board.body,"id")));
    if (error) {
        Json *err=OBJ();
        SET(err,"code",json_object_new_int(code));
        SET(err,"message",STR(error));
        SET(out,"error",err);
    } else {
        if (modern) {
            SET(result,"resultType",STR("complete"));
            SET(result,"_meta",json_tokener_parse("{\"" META "serverInfo\":{\"name\":\"workbench\",\"version\":\"1.0.0\"}}"));
        }
        SET(out,"result",result);
    }
    respond(status,out);
}
static int bad(int code,const char *error) { rpc(400,code,error,NULL); return -1; }
void mcp_empty(void) { rpc(200,0,NULL,OBJ()); }
void mcp_unsupported(void) { rpc(200,-32601,"Method not found",NULL); }
uint64_t mcp_method(char *dest,size_t cap) {
    const char *method=field(board.body,"method");
    if (strlen(method)>cap) return 0;
    memcpy(dest,method,strlen(method));
    return strlen(method);
}
int mcp_open(void) {
    if (!SAME(board.path,"/mcp")) return 0;
    if (!SAME(board.method,"POST")) { set_header("allow","POST"); respond(405,NULL); return -1; }
    if (strlen(field(board.event,"body"))>22369624) { respond_error(413,"Request too large."); return -1; }
    Json *id=GET(board.body,"id"),*params=GET(board.body,"params");
    const char *method=field(board.body,"method");
    if (!SAME(field(board.body,"jsonrpc"),"2.0") || !json_object_is_type(GET(board.body,"method"),json_type_string) ||
        (json_object_object_get_ex(board.body,"id",NULL) && !json_object_is_type(id,json_type_string) && !json_object_is_type(id,json_type_int)) ||
        (params && !json_object_is_type(params,json_type_object))) return bad(-32600,"Invalid request");
    if (!id) { respond(202,NULL); return -1; }
    const char *v=header("mcp-protocol-version");
    const char *meta=field(GET(params,"_meta"),META "protocolVersion");
    if ((*meta && !SAME(v,meta)) || (SAME(v,MODERN) && !*meta)) return bad(-32020,"Protocol header mismatch");
    if (*v && !g_strv_contains(versions,v)) return bad(-32022,"Unsupported protocol version");
    if (SAME(v,MODERN) && (!SAME(method,header("mcp-method")) ||
        (SAME(method,"tools/call") && !SAME(field(params,"name"),header("mcp-name"))))) return bad(-32020,"Method header mismatch");
    modern=SAME(v,MODERN) || SAME(method,"server/discover");
    if (*param("project")) {
        g_autoptr(Json) row=one_sql("SELECT 1 FROM projects WHERE slug=?",param("project"));
        if (!row) return bad(-32600,"Unknown project");
    }
    const char *client=field(GET(params,"clientInfo"),"name");
    run_sql("INSERT INTO mcp_contact(transport,client,at) VALUES ('http',substr(?,1,80),datetime('now')) "
            "ON CONFLICT(transport) DO UPDATE SET client=COALESCE(NULLIF(excluded.client,''),client),at=excluded.at "
            "WHERE at<datetime('now','-60 seconds')",client);
    return 1;
}
void mcp_hello(int discover) {
    Json *result=OBJ();
    SET(result,"capabilities",json_tokener_parse("{\"tools\":{}}"));
    SET(result,"instructions",STR("Read an item by its wb- reference before working on it. Record changes in the item's history."));
    if (discover) {
        Json *list=ARR();
        for (int i=0;versions[i];i++) ADD(list,STR(versions[i]));
        SET(result,"supportedVersions",list);
    } else {
        const char *asked=field(GET(board.body,"params"),"protocolVersion");
        SET(result,"protocolVersion",STR(g_strv_contains(versions+1,asked)?asked:versions[1]));
        SET(result,"serverInfo",json_tokener_parse("{\"name\":\"workbench\",\"title\":\"Workbench\",\"version\":\"1.0.0\"}"));
    }
    rpc(200,0,NULL,result);
}

static const char *kind(const char *key) {
    if (SAME(key,"priority") || SAME(key,"goal_id") || SAME(key,"id")) return "integer";
    return SAME(key,"options")?"array":"string";
}
void mcp_list(void) {
    Json *result=OBJ(),*list=ARR();
    for (size_t i=0;i<G_N_ELEMENTS(tools);i++) {
        const Tool *t=&tools[i];
        Json *tool=OBJ(),*schema=OBJ(),*fields=OBJ(),*required=ARR(),*annotations=OBJ();
        SET(tool,"name",STR(t->name));
        SET(tool,"description",STR(t->description));
        SET(annotations,"readOnlyHint",json_object_new_boolean(SAME(t->method,"GET")));
        SET(tool,"annotations",annotations);
        g_auto(GStrv) keys=g_strsplit(t->arguments," ",-1);
        for (char **k=keys;*k;k++) {
            const char *key=*k;
            if (*key=='!') { key++; ADD(required,STR(key)); }
            Json *p=OBJ();
            SET(p,"type",STR(kind(key)));
            if (SAME(kind(key),"array")) SET(p,"items",json_tokener_parse("{\"type\":\"string\"}"));
            SET(fields,key,p);
        }
        SET(schema,"properties",fields);
        SET(schema,"required",required);
        SET(schema,"additionalProperties",json_object_new_boolean(FALSE));
        SET(schema,"type",STR("object"));
        SET(tool,"inputSchema",schema);
        ADD(list,tool);
    }
    SET(result,"tools",list);
    rpc(200,0,NULL,result);
}
static int tool_reply(Json *data,const char *error) {
    Json *result=OBJ(),*content=ARR(),*part=OBJ();
    SET(part,"type",STR("text"));
    SET(part,"text",STR(error?error:json_object_to_json_string_ext(data,JSON_C_TO_STRING_PLAIN|JSON_C_TO_STRING_NOSLASHESCAPE)));
    ADD(content,part);
    SET(result,"content",content);
    if (error) SET(result,"isError",json_object_new_boolean(TRUE));
    else SET(result,"structuredContent",json_object_get(data));
    rpc(200,0,NULL,result);
    return 0;
}
static gboolean valid(const char *key,Json *arg) {
    if (SAME(kind(key),"integer")) return json_object_is_type(arg,json_type_int);
    if (SAME(kind(key),"array")) {
        if (!json_object_is_type(arg,json_type_array)) return FALSE;
        for (size_t i=0;i<json_object_array_length(arg);i++)
            if (!json_object_is_type(json_object_array_get_idx(arg,i),json_type_string)) return FALSE;
        return TRUE;
    }
    return json_object_is_type(arg,json_type_string);
}
int mcp_tool(void) {
    Json *params=GET(board.body,"params"),*args=GET(params,"arguments");
    if (args && !json_object_is_type(args,json_type_object)) return tool_reply(NULL,"Expected a JSON object.");
    selected=NULL;
    for (size_t i=0;i<G_N_ELEMENTS(tools);i++) if (SAME(field(params,"name"),tools[i].name)) selected=&tools[i];
    if (!selected) { rpc(200,-32602,"Unknown tool",NULL); return 0; }
    g_autoptr(Json) body=OBJ();
    g_auto(GStrv) keys=g_strsplit(selected->arguments," ",-1);
    guint used=0;
    for (char **k=keys;*k;k++) {
        const char *key=**k=='!'?*k+1:*k;
        Json *value=GET(args,key);
        if (!value && SAME(key,"project") && *param("project")) SET(body,"project",STR(param("project")));
        else if (!value && **k=='!') return tool_reply(NULL,"Missing required argument.");
        else if (value) {
            if (!valid(key,value)) return tool_reply(NULL,"Invalid argument type.");
            if (!SAME(key,"ref")) SET(body,key,json_object_get(value));
            used++;
        }
    }
    if (args && used!=(guint)json_object_object_length(args)) return tool_reply(NULL,"Unexpected argument.");
    if (SAME(selected->name,"list_items")) {
        const char *s=field(body,"status");
        if (!*s || SAME(s,"open")) SET(body,"status",STR("todo,waiting,doing"));
        else if (SAME(s,"all")) json_object_object_del(body,"status");
        if (SAME(field(body,"project"),"*")) json_object_object_del(body,"project");
    }
    if (SAME(selected->name,"start_item") && !GET(body,"session") &&
        g_regex_match_simple("^[A-Za-z0-9._:-]{1,120}$",header("x-wb-session"),0,0))
        SET(body,"session",STR(header("x-wb-session")));
    if (*selected->status) SET(body,"status",STR(selected->status));
    const char *id=GET(args,"ref")?field(args,"ref"):field(args,"id");
    if (strstr(selected->route,"%s") && !g_regex_match_simple("^((wb-)?[a-zA-Z0-9]{4}|[0-9]{1,18})$",id,0,0))
        return tool_reply(NULL,"Invalid item reference.");
    previous=board;
    board.capturing=TRUE;
    board.path=g_strdup_printf(selected->route,id);
    board.body=g_steal_pointer(&body);
    board.method=selected->method;
    board.author="agent";
    return g_str_has_prefix(board.path,"/api/projects") || g_str_has_prefix(board.path,"/api/links")?2:1;
}

void mcp_finish(void) {
    g_autoptr(Json) raw=board.result,body=board.body;
    int status=board.code;
    g_free((char*)board.path);
    board=previous;
    if (status>=400 || !raw) {
        tool_reply(NULL,raw?field(raw,"error"):"Could not complete the request.");
        return;
    }
    if (*selected->status) {
        const char *note=*field(body,"note")?field(body,"note"):field(body,"reason");
        if (*note && run_sql("INSERT INTO notes(item_id,author,text) VALUES(?,'agent',?)",field(raw,"id"),note)!=1) {
            tool_reply(NULL,"The status changed but the note could not be saved.");
            return;
        }
    }
    if (SAME(selected->name,"add_item")) {
        Json *created=one_sql("SELECT id,ref,project,title,kind,status FROM items WHERE id=?",field(raw,"id"));
        if (created) { json_object_put(raw); raw=created; }
    }
    g_autoptr(Json) data=OBJ();
    if (*selected->result) SET(data,selected->result,json_object_get(raw));
    else SET(data,"results",json_object_get(raw));
    if (json_object_is_type(raw,json_type_array)) SET(data,"total",json_object_new_int64(json_object_array_length(raw)));
    tool_reply(data,NULL);
}
