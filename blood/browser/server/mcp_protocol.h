// MCP Streamable HTTP. Keep a single queued chunk per subscription, only
// after libsoup has asked for it. Aborts cancel pending keepalives.
typedef struct { gint64 id; char *ack; guint timer; } Listener;
static GHashTable *subscriptions;
static void forget(gpointer data) {
    Listener *l=data;
    if(l->timer) g_source_remove(l->timer);
    g_free(l->ack); g_free(l);
}
static gboolean keepalive(gpointer data) {
    Listener *l=data;
    l->timer=0;
    const char *s=l->ack?l->ack:":\n\n";
    TMP *base=g_base64_encode((guchar *)s,strlen(s));
    Json *chunk=envelope("chunk",l->id);
    SET(chunk,"body",STR(base)); send_event(chunk);
    g_clear_pointer(&l->ack,g_free);
    return G_SOURCE_REMOVE;
}
static void cancel_pending(gint64 id);
static void free_pending(void);
int mcp_event(const char *event,gint64 id) {
    if(EQ(event,"abort")) cancel_pending(id);
    Listener *l=subscriptions?g_hash_table_lookup(subscriptions,&id):NULL;
    if(!l) return 0;
    if(EQ(event,"abort")) g_hash_table_remove(subscriptions,&id);
    else if(EQ(event,"pull")) {
        if(l->ack) keepalive(l);
        else if(!l->timer) l->timer=g_timeout_add_seconds(15,keepalive,l);
    } else return 0;
    return 1;
}
void mcp_close(void) {
    free_pending();
    g_clear_pointer(&subscriptions,g_hash_table_unref);
    g_clear_pointer(&schemas,json_object_put);
    g_clear_pointer(&aliases,json_object_put);
}
void mcp_listen(void) {
    if(m.batch) { reply(200,-32601,"Method not found: subscriptions/listen",NULL,0); return; }
    if(!subscriptions) subscriptions=g_hash_table_new_full(g_int64_hash,g_int64_equal,NULL,forget);
    Listener *l=g_new0(Listener,1);
    l->id=board.id;
    l->ack=g_strdup_printf("data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/subscriptions/acknowledged\",\"params\":{\"_meta\":{\"" META "subscriptionId\":%s},\"notifications\":{}}}\n\n",stringify(GET(m.input,"id")));
    g_hash_table_insert(subscriptions,&l->id,l);
    Json *res=envelope("stream",l->id);
    SET(res,"status",INT(200));
    SET(res,"headers",json_tokener_parse("[[\"content-type\",\"text/event-stream\"],[\"cache-control\",\"no-store\"],[\"x-accel-buffering\",\"no\"]]"));
    send_event(res);
}
void mcp_empty(void) { result(OBJ(),-1); }
void mcp_unsupported(void) {
    TMP *msg=g_strconcat("Method not found: ",field(m.input,"method"),NULL);
    reply(m.modern?404:200,-32601,msg,NULL,0);
}
uint64_t mcp_method(char *dest,size_t cap) {
    const char *method=field(m.input,"method");
    if(strlen(method)>cap) return 0;
    memcpy(dest,method,strlen(method)); return strlen(method);
}
int mcp_open(void) {
    if(!EQ(board.path,"/mcp")) return 0;
    if(!EQ(board.method,"POST")) { set_header("allow","POST"); respond(405,NULL); return -1; }
    if(g_ascii_strncasecmp(header("content-type"),"application/json",16)) {
        reply(415,-32600,"Content-Type must be application/json",NULL,0); return -1;
    }
    const char *body=field(board.event,"body");
    size_t n=strlen(body);
    if(n/4*3-g_str_has_suffix(body,"=")-g_str_has_suffix(body,"==")>16*1024*1024) {
        reply(413,-32600,"the request is over 16 MB",NULL,0); return -1;
    }
    if(!n || !board.body) { bad(-32700,"Parse error"); return -1; }
    m.project=param("project");
    if(*m.project) {
        AUT row=one_sql("SELECT 1 FROM projects WHERE slug=?",m.project);
        if(!row) {
            TMP *msg=g_strdup_printf("no project \"%s\" (?project= takes a slug)",m.project);
            bad(-32600,msg); return -1;
        }
    }
    if(IS(board.body,array)) {
        if(!COUNT(board.body)) { bad(-32600,"Invalid Request: empty batch"); return -1; }
        m.batch=board.body; m.output=ARR();
    }
    m.prefs=catalog_preferences();
    m.session=g_regex_match_simple("^[A-Za-z0-9._:-]{1,120}\\z",header("x-wb-session"),0,0)?header("x-wb-session"):"";
    m.run=g_regex_match_simple("^[0-9]{1,9}\\z",header("x-wb-run"),0,0) && atoi(header("x-wb-run"))?header("x-wb-run"):"";
    return 1;
}
static int mismatch(const char *k,const char *got,const char *want) {
    TMP *message=g_strdup_printf("Header mismatch: %s %s%s%s but %s says '%s'",k,*got?"'":"is missing",got,*got?"'":"",EQ(k,"MCP-Protocol-Version")?"_meta":"the body",want);
    return bad(-32020,message);
}
static int validate(void) {
    Json *id=GET(m.input,"id");
    const char *method=field(m.input,"method");
    if(!IS(GET(m.input,"jsonrpc"),string)||!EQ(field(m.input,"jsonrpc"),"2.0")||!IS(GET(m.input,"method"),string)||
       (HAS(m.input,"id")&&!IS(id,string)&&!IS(id,int)&&!IS(id,double)))
        return bad(-32600,HAS(m.input,"id")&&!id?"Invalid Request: id can't be null":"Invalid Request");
    m.params=GET(m.input,"params");
    Json *meta=GET(m.params,"_meta"),*version=GET(meta,META "protocolVersion");
    const char *hv=header("mcp-protocol-version");
    gboolean specified=HAS(meta,META "protocolVersion");
    m.era=specified?field(meta,META "protocolVersion"):*hv?hv:"2025-03-26";
    m.modern=EQ(m.era,MODERN);
    if(specified || (*hv && !EQ(method,"initialize"))) {
        AUT versions=json_tokener_parse(meta_versions);
        gboolean ok=FALSE;
        EACH(versions,i) if(EQ(str(AT(versions,i)),m.era)) ok=TRUE;
        if(!ok) {
            Json *info=box("supported",REF(versions));
            SET(info,"requested",specified?REF(version):STR(hv));
            return reply(400,-32022,"Unsupported protocol version",info,0);
        }
        if(specified && !EQ(hv,m.era)) return mismatch("MCP-Protocol-Version",hv,m.era);
        if(m.modern) {
            if(!specified) return bad(-32020,"Header mismatch: MCP-Protocol-Version is " MODERN " but the request has no _meta." META "protocolVersion");
            if(!EQ(method,header("mcp-method"))) return mismatch("Mcp-Method",header("mcp-method"),method);
            if(EQ(method,"tools/call")||EQ(method,"prompts/get")||EQ(method,"resources/read")) {
                const char *want=field(m.params,EQ(method,"resources/read")?"uri":"name"),*got=header("mcp-name");
                TMP *decoded=NULL;
                if(g_str_has_prefix(got,"=?base64?")&&g_str_has_suffix(got,"?=")&&strlen(got)>=11) {
                    TMP *base=g_strndup(got+9,strlen(got)-11);
                    gsize size; g_autofree guchar *data=g_base64_decode(base,&size);
                    got=decoded=g_strndup((char*)data,size);
                }
                if(!*got||!EQ(got,want)) return mismatch("Mcp-Name",got,want);
            }
        }
    }
    if(!id) { if(!m.batch) respond(202,NULL); return 0; }
    Json *info=GET(m.params,"clientInfo");
    const char *client=field(info?info:GET(meta,META "clientInfo"),"name");
    run_sql("INSERT INTO mcp_contact(transport,client,at) VALUES ('http',substr(?,1,80),datetime('now')) "
            "ON CONFLICT(transport) DO UPDATE SET client=COALESCE(NULLIF(excluded.client,''),client),at=excluded.at "
            "WHERE at<datetime('now','-60 seconds')",client);
    return 1;
}
int mcp_next(void) {
    g_clear_pointer(&m.args,json_object_put);
    g_clear_pointer(&m.link,json_object_put);
    g_clear_pointer(&m.image,json_object_put);
    g_clear_pointer(&m.warnings,json_object_put);
    g_clear_pointer(&m.prompt,json_object_put);
    g_clear_pointer(&m.entry,json_object_put);
    m.uri=NULL; m.action=m.name="";
    while(m.index<(m.batch?COUNT(m.batch):1)) {
        m.input=m.batch?AT(m.batch,m.index):board.body;
        m.index++;
        if(validate()) return 1;
    }
    if(m.batch) {
        if(COUNT(m.output)) respond(200,m.output);
        else { json_object_put(m.output); respond(202,NULL); }
    }
    json_object_put(m.prefs); memset(&m,0,sizeof m);
    return 0;
}
void mcp_hello(int discover) {
    AUT versions=json_tokener_parse(meta_versions);
    Json *out=box("capabilities",json_tokener_parse(meta_capabilities)),*info=personal(meta_info);
    fmt(info,"websiteUrl","http://localhost:%d",board.port);
    SET(out,"instructions",personal(meta_instructions));
    m.modern=discover;
    if(discover) {
        SET(out,"supportedVersions",REF(versions));
        SET(out,"_meta",box(META "serverInfo",info));
    } else {
        const char *asked=field(m.params,"protocolVersion"),*v=str(AT(versions,1));
        EACH(versions,i) if(i && EQ(asked,str(AT(versions,i)))) v=asked;
        if(strcmp(v,"2025-11-25")<0) { DEL(info,"websiteUrl"); DEL(info,"description"); DEL(info,"icons"); }
        if(strcmp(v,"2025-06-18")<0) DEL(info,"title");
        SET(out,"protocolVersion",STR(v)); SET(out,"serverInfo",info);
    }
    result(out,300000);
}
void mcp_list(void) {
    Json *tools=personal(meta_tools);
    if(!*m.run) json_object_array_del_idx(tools,COUNT(tools)-1,1);
    if(strcmp(m.era,"2025-03-26")<0) { EACH(tools,i) DEL(AT(tools,i),"annotations"); }
    result(box("tools",tools),300000);
}
static void definitions(const char *key,const char *json) {
    Json *list=personal(json);
    if(!structured()) { EACH(list,i) DEL(AT(list,i),"title"); }
    result(box(key,list),300000);
}
void mcp_prompts(void) { definitions("prompts",meta_prompts); }
void mcp_templates(void) { definitions("resourceTemplates",meta_templates); }

static char *check(Json *v,Json *s,const char *at) {
    Json *alts=GET(s,"anyOf"),*allowed=GET(s,"enum");
    const char *type=field(s,"type"),*name=*at?at:"arguments";
    if(alts) {
        TMP *first=NULL;
        EACH(alts,i) {
            TMP *err=check(v,AT(alts,i),at);
            if(!err) return NULL;
            if(!i) first=g_steal_pointer(&err);
        }
        return g_steal_pointer(&first);
    }
    if(EQ(type,"object")) {
        if(!IS(v,object)) return g_strdup_printf("%s must be an object",name);
        Json *required=GET(s,"required");
        EACH(required,i) {
            const char *k=str(AT(required,i));
            if(!HAS(v,k)) return g_strdup_printf("%s%s%s is required",at,*at?".":"",k);
        }
        json_object_object_foreach(v,k,val) {
            TMP *path=g_strconcat(at,*at?".":"",k,NULL);
            Json *schema=GET(GET(s,"properties"),k);
            if(!schema && HAS(s,"additionalProperties")&&!YES(GET(s,"additionalProperties")))
                return g_strdup_printf("%s is not a parameter of this tool",path);
            if(schema) {
                char *err=check(val,schema,path);
                if(err) return err;
            }
        }
    } else if(EQ(type,"string")) {
        if(!IS(v,string)||(size_t)json_object_get_string_len(v)!=strlen(str(v))) return g_strdup_printf("%s must be a string",name);
        TMP *t=g_strdup(str(v));
        if(g_utf8_strlen(g_strstrip(t),-1)<NUM(GET(s,"minLength"))) return g_strdup_printf("%s can't be empty",name);
        if(GET(s,"maxLength") && g_utf8_strlen(str(v),-1)>NUM(GET(s,"maxLength"))) return g_strdup_printf("%s is over %s characters",name,field(s,"maxLength"));
    } else if(EQ(type,"integer") || EQ(type,"number")) {
        double n=json_object_get_double(v);
        if(!(IS(v,int)||IS(v,double))||!isfinite(n)||(EQ(type,"integer")&&floor(n)!=n))
            return g_strdup_printf("%s must be %s",name,EQ(type,"integer")?"an integer":"a number");
        if(GET(s,"minimum") && n<json_object_get_double(GET(s,"minimum"))) return g_strdup_printf("%s must be at least %s",name,field(s,"minimum"));
        if(GET(s,"maximum") && n>json_object_get_double(GET(s,"maximum"))) return g_strdup_printf("%s must be at most %s",name,field(s,"maximum"));
    } else if(EQ(type,"boolean")&&!IS(v,boolean)) return g_strdup_printf("%s must be true or false",name);
    else if(EQ(type,"null")&&v) return g_strdup_printf("%s must be null",name);
    else if(EQ(type,"array")) {
        if(!IS(v,array)) return g_strdup_printf("%s must be an array",name);
        if((int)COUNT(v)<NUM(GET(s,"minItems"))) return g_strdup_printf("%s needs at least %s",name,field(s,"minItems"));
        if(GET(s,"maxItems") && (int)COUNT(v)>NUM(GET(s,"maxItems"))) return g_strdup_printf("%s takes at most %s",name,field(s,"maxItems"));
        EACH(v,i) {
            TMP *key=g_strdup_printf("%s[%zu]",name,i);
            char *err=check(AT(v,i),GET(s,"items"),key);
            if(err) return err;
        }
    }
    if(allowed) {
        g_autoptr(GString) opts=g_string_new(NULL);
        EACH(allowed,i) {
            if(json_object_equal(v,AT(allowed,i))) return NULL;
            if(i) g_string_append(opts,", ");
            g_string_append(opts,str(AT(allowed,i)));
        }
        return g_strdup_printf("%s must be one of %s",name,opts->str);
    }
    return NULL;
}
