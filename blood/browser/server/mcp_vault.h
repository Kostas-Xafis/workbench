// Delayed consent never blocks the event loop. Responses retain only the
// identifiers and input of one exchange. A disconnect invalidates its reply.
#include <openssl/crypto.h>
#include <openssl/evp.h>
extern void local_release_reply(gint64 id, Json *value);
extern void access_notify(void);
typedef struct {
    gint64 exchange,until;
    Json *id,*args,*info;
    char *session,*permission;
    gboolean structured,modern,list,cancelled;
    guint timer;
    GSubprocess *window;
    int attempts;
} Consent;
static GSList *pending,*files;
static gint64 denied;
static Consent *window;
static Consent *save_exchange(void) {
    Consent *c=g_new0(Consent,1);
    c->exchange=board.id; c->id=REF(GET(m.input,"id")); c->args=REF(m.args);
    c->structured=structured(); c->modern=m.modern; c->session=g_strdup(m.session);
    pending=g_slist_prepend(pending,c);
    return c;
}
static void release_exchange(Consent *c) {
    pending=g_slist_remove(pending,c);
    if(c==window) window=NULL;
    if(c->timer) g_source_remove(c->timer);
    g_clear_object(&c->window);
    json_object_put(c->args); json_object_put(c->id); json_object_put(c->info);
    g_free(c->session); g_free(c->permission); g_free(c);
}
static void deliver(Consent *c,const char *text,Json *data,gboolean error) {
    if(!c->cancelled) {
        Json *out=box("jsonrpc",STR("2.0")),*items=ARR(),*part=box("type",STR("text"));
        SET(part,"text",STR(text)); ADD(items,part); SET(out,"id",REF(c->id));
        Json *res=box("content",items); SET(res,"isError",BOOL(error));
        if(c->structured&&data) SET(res,"structuredContent",REF(data));
        if(c->modern) {
            SET(res,"resultType",STR("complete"));
            SET(res,"_meta",json_tokener_parse("{\"" META "serverInfo\":{\"name\":\"workbench\",\"version\":\"1.0.0\"}}"));
        }
        SET(out,"result",res);
        local_release_reply(c->exchange,out);
    }
    release_exchange(c);
}
static void cancel_pending(gint64 id) {
    for(GSList *s=pending;s;s=s->next) {
        Consent *c=s->data;
        if(c->exchange!=id) continue;
        c->cancelled=TRUE;
        if(c->window) g_subprocess_force_exit(c->window); else release_exchange(c);
        break;
    }
}
typedef struct { char *path; guint timer; } PrivateFile;
static gboolean expire_file(gpointer data) {
    PrivateFile *f=data;
    unlink(f->path); files=g_slist_remove(files,f); g_free(f->path); g_free(f); return G_SOURCE_REMOVE;
}
static void free_pending(void) {
    while(files) {
        PrivateFile *f=files->data;
        g_source_remove(f->timer); expire_file(f);
    }
    for(GSList *s=pending;s;s=s->next) {
        Consent *c=s->data;
        if(c->window) g_subprocess_force_exit(c->window);
    }
}
static Json *permission_result(Json *row,Json *args) {
    gboolean allow=EQ(field(row,"answer"),"allow");
    Json *v=box("behavior",STR(allow?"allow":"deny"));
    if(allow) SET(v,"updatedInput",REF(GET(args,"input")));
    else SET(v,"message",STR(*field(row,"message")?field(row,"message"):"Nobody answered on the board."));
    return v;
}
static gboolean poll_permission(gpointer data) {
    Consent *c=data;
    AUT row=one_sql("SELECT answer,message FROM run_permissions WHERE id=?",c->permission);
    if(row&&!*field(row,"answer")&&g_get_monotonic_time()<c->until) return G_SOURCE_CONTINUE;
    AUT out=permission_result(row,c->args);
    c->timer=0; deliver(c,stringify(out),NULL,FALSE);
    return G_SOURCE_REMOVE;
}
static void permission_finish(Json *p) {
    access_notify();
    if(!p||*field(p,"answer")||m.batch) {
        AUT out=permission_result(p,m.args); success(stringify(out),NULL); return;
    }
    Consent *c=save_exchange();
    c->permission=g_strdup(field(p,"id"));
    c->until=g_get_monotonic_time()+605*G_TIME_SPAN_SECOND;
    c->timer=g_timeout_add(275,poll_permission,c);
}
static gboolean log_vault(Consent *c,const char *outcome,Json *ids) {
    TMP *count=g_strdup_printf("%zu",COUNT(GET(c->args,"names")));
    return run_sql("INSERT INTO vault_access(project,session,what,asked,secrets,delivery,outcome) VALUES(?,?,?,?,?,?,?)",
        field(c->args,"project"),c->session,c->list?"names":"values",count,ids?stringify(ids):"[]",
        c->list?"":EQ(field(c->args,"deliver"),"text")?"text":"file",outcome)==1;
}
static void refuse_vault(Consent *c,const char *outcome,const char *why) {
    log_vault(c,outcome,NULL); deliver(c,why,NULL,TRUE);
}
static gboolean unlock(Json *info,const char *password,unsigned char *key) {
    gsize size;
    g_autofree guchar *salt=g_base64_decode(field(info,"salt"),&size);
    int rounds=NUM(GET(info,"iterations"));
    if(rounds<100000||rounds>10000000||size>1024 ||
        !PKCS5_PBKDF2_HMAC(password,-1,salt,size,rounds,EVP_sha256(),64,key)) return FALSE;
    char auth[65];
    for(int i=0;i<32;i++) g_snprintf(auth+2*i,3,"%02x",key[32+i]);
    TMP *hash=g_compute_checksum_for_string(G_CHECKSUM_SHA256,auth,64);
    OPENSSL_cleanse(auth,sizeof auth);
    const char *check=field(info,"auth_hash");
    return strlen(check)==64 && !CRYPTO_memcmp(hash,check,64);
}
static Json *unseal(const unsigned char *key,const char *sealed) {
    g_auto(GStrv) parts=g_strsplit(sealed,".",2);
    if(!parts[0]||!parts[1]) return NULL;
    gsize size,n;
    g_autofree guchar *iv=g_base64_decode(parts[0],&n),*data=g_base64_decode(parts[1],&size);
    if(n!=12||size<=16||size>G_MAXINT) return NULL;
    g_autofree guchar *clear=g_malloc0(size+1);
    EVP_CIPHER_CTX *ctx=EVP_CIPHER_CTX_new();
    int bytes,end;
    gboolean ok=ctx&&EVP_DecryptInit_ex(ctx,EVP_aes_256_gcm(),NULL,key,iv)>0 &&
        EVP_DecryptUpdate(ctx,clear,&bytes,data,size-16)>0 &&
        EVP_CIPHER_CTX_ctrl(ctx,EVP_CTRL_GCM_SET_TAG,16,data+size-16)>0 &&
        EVP_DecryptFinal_ex(ctx,clear+bytes,&end)>0;
    EVP_CIPHER_CTX_free(ctx);
    Json *out=ok?json_tokener_parse((char*)clear):NULL;
    OPENSSL_cleanse(clear,size);
    if(!IS(out,object)) { json_object_put(out); return NULL; }
    return out;
}
static char *env_name(const char *s) {
    if(g_regex_match_simple("^[A-Za-z_][A-Za-z_0-9]*\\z",s,0,0)) return g_strdup(s);
    TMP *upper=g_utf8_strup(s,-1);
    char *key=replace(g_strstrip(upper),"[^A-Z0-9]+","_");
    if(!*key||g_ascii_isdigit(*key)) { char *safe=g_strconcat("_",key,NULL); g_free(key); return safe; }
    return key;
}
static const char *write_private(GString *data) {
    const char *runtime=g_getenv("XDG_RUNTIME_DIR");
    TMP *dir=g_build_filename(runtime&&g_path_is_absolute(runtime)?runtime:g_get_tmp_dir(),"workbench-vault",NULL);
    struct stat st;
    if((mkdir(dir,0700)&&errno!=EEXIST)||lstat(dir,&st)||!S_ISDIR(st.st_mode)||st.st_uid!=getuid()||(st.st_mode&077)) return NULL;
    TMP *token=g_uuid_string_random(),*file=g_strconcat(dir,"/",token,".env",NULL);
    int fd=open(file,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    if(fd<0) return NULL;
    gboolean ok=write(fd,data->str,data->len)==(ssize_t)data->len;
    if(close(fd)||!ok) { unlink(file); return NULL; }
    PrivateFile *f=g_new0(PrivateFile,1); f->path=g_steal_pointer(&file);
    files=g_slist_prepend(files,f); f->timer=g_timeout_add_seconds(900,expire_file,f); return f->path;
}
static void vault_opened(Consent *c,const unsigned char *key) {
    const char *project=field(c->args,"project");
    AUT rows=rows_sql("SELECT id,project,meta FROM secrets WHERE ?1='' OR project='' OR project=?1 ORDER BY id",project);
    AUT names=ARR(),ids=ARR(),out=OBJ();
    g_autoptr(GString) t=g_string_new(NULL),env=g_string_new(NULL);
    EACH(rows,i) {
        Json *row=AT(rows,i);
        AUT meta=unseal(key,field(row,"meta"));
        if(!meta) return refuse_vault(c,"failed","Cannot open a vault entry.");
        Json *v=pick(meta,"name note"); SET(v,"project",REF(GET(row,"project"))); ADD(names,v);
        if(c->list) g_string_append_printf(t,"- %s (%s): %s\n",field(v,"name"),field(v,"project"),field(v,"note"));
    }
    if(c->list) {
        SET(out,"secrets",REF(names));
        if(!COUNT(names)) g_string_append(t,"No secrets in the vault.");
    } else {
        gboolean text=EQ(field(c->args,"deliver"),"text");
        Json *given=ARR(),*missing=ARR(),*wanted=GET(c->args,"names");
        SET(out,"given",given); SET(out,"missing",missing);
        EACH(wanted,i) {
            const char *want=str(AT(wanted,i));
            TMP *alias=env_name(want);
            int best=99,found=-1;
            EACH(names,j) {
                Json *v=AT(names,j); const char *name=field(v,"name");
                TMP *norm=env_name(name);
                int rank=EQ(name,want)?0:!g_ascii_strcasecmp(name,want)?2:EQ(norm,alias)?4:100;
                if(*project&&!EQ(field(v,"project"),project)) rank++;
                if(rank<best) { best=rank; found=j; }
                else if(rank==best) found=-1;
            }
            if(found<0) { ADD(missing,STR(want)); g_string_append_printf(t,"Not found or ambiguous: %s\n",want); continue; }
            Json *row=AT(rows,found),*meta=AT(names,found);
            TMP *name=env_name(field(meta,"name"));
            gboolean duplicate=FALSE;
            EACH(ids,k) if(json_object_equal(AT(ids,k),GET(row,"id"))) duplicate=TRUE;
            if(duplicate) continue;
            AUT sealed=one_sql("SELECT value FROM secrets WHERE id=? AND meta=? AND project=?",field(row,"id"),field(row,"meta"),field(row,"project"));
            AUT v=unseal(key,field(sealed,"value"));
            if(!v||!IS(GET(v,"value"),string)) return refuse_vault(c,"failed","Cannot read this vault value.");
            Json *entry=pick(meta,"name project");
            SET(entry,"env",STR(name)); ADD(given,entry); ADD(ids,REF(GET(row,"id")));
            if(text) {
                SET(entry,"value",REF(GET(v,"value")));
                g_string_append_printf(t,"%s=%s\n",name,field(v,"value"));
            } else {
                TMP *quoted=g_shell_quote(field(v,"value"));
                g_string_append_printf(env,"%s=%s\n",name,quoted);
                OPENSSL_cleanse(quoted,strlen(quoted));
            }
        }
        if(env->len) {
            const char *path=write_private(env); OPENSSL_cleanse(env->str,env->len);
            if(!path) return refuse_vault(c,"failed","Cannot create a private environment file.");
            SET(out,"file",STR(path)); SET(out,"expires_minutes",INT(15));
            g_string_append_printf(t,"Private file %s expires in 15 minutes. Never print its contents.",path);
        }
    }
    if(!log_vault(c,"given",ids)) return deliver(c,"Cannot record this vault operation.",NULL,TRUE);
    deliver(c,t->str,out,FALSE);
}
static void ask_vault(Consent *c);
static void answered(GObject *source,GAsyncResult *r,gpointer opaque) {
    Consent *c=opaque;
    TMP *password=NULL;
    gboolean ok=g_subprocess_communicate_utf8_finish(c->window,r,&password,NULL,NULL);
    int code=ok&&g_subprocess_get_if_exited(c->window)?g_subprocess_get_exit_status(c->window):-1;
    g_clear_object(&c->window);
    if(c->cancelled||!ok||code!=0||!password) {
        if(password) OPENSSL_cleanse(password,strlen(password));
        if(code==1) denied=g_get_monotonic_time();
        return refuse_vault(c,code==1?"denied":code==5?"no-answer":"failed","The vault request was not approved. Do not retry.");
    }
    password[strcspn(password,"\r\n")]=0;
    unsigned char key[64]={0};
    gboolean valid=unlock(c->info,password,key);
    OPENSSL_cleanse(password,strlen(password));
    AUT prefs=catalog_preferences(),vault=one_sql("SELECT auth_hash FROM vault WHERE id=1");
    if(!YES(GET(prefs,"vault.agents"))||!EQ(field(vault,"auth_hash"),field(c->info,"auth_hash"))) {
        OPENSSL_cleanse(key,sizeof key); return refuse_vault(c,"off","Vault permissions changed.");
    }
    if(valid) vault_opened(c,key);
    else if(c->attempts<3) ask_vault(c);
    else refuse_vault(c,"wrong-password","The password was incorrect. Do not retry.");
    OPENSSL_cleanse(key,sizeof key);
}
static void ask_vault(Consent *c) {
    gboolean text=EQ(field(c->args,"deliver"),"text");
    g_autoptr(GString) message=g_string_new(c->attempts++?"Wrong password. Try again.\n\n":"");
    g_string_append_printf(message,"An agent working on %s asks for %s.\n",*field(c->args,"project")?field(c->args,"project"):"all projects",
        c->list?"secret names and notes only":text?"these secrets as plain text in the reply":"these secrets in a private file for 15 minutes");
    EACH(GET(c->args,"names"),i) g_string_append_printf(message," • %s\n",str(AT(GET(c->args,"names"),i)));
    TMP *reason=replace(field(c->args,"reason"),"[\\p{Cc}\\p{Cf}]+"," ");
    g_string_append_printf(message,"\nThe agent says “%s”.\n\nEnter your vault password to approve this request.",reason);
    g_string_replace(message,"\\","\\\\",0); g_string_replace(message,"_","__",0);
    TMP *label=g_strconcat("--text=",message->str,NULL);
    c->window=g_subprocess_new(G_SUBPROCESS_FLAGS_STDOUT_PIPE|G_SUBPROCESS_FLAGS_STDERR_SILENCE,NULL,
        "/usr/bin/zenity","--entry","--hide-text","--title=Workbench vault",label,c->list?"--ok-label=Show names":"--ok-label=Give secrets",
        "--cancel-label=Deny","--width=480","--timeout=120",NULL);
    if(!c->window) return refuse_vault(c,"failed","The password window requires Zenity.");
    g_subprocess_communicate_utf8_async(c->window,NULL,NULL,answered,c);
}
static int vault_request_mcp(void) {
    if(m.batch||*header("origin")||*header("sec-fetch-site")) return fail("Use a single local MCP request to open the vault.");
    if(!project_arg(FALSE,TRUE)) return 0;
    if(window) return fail("A vault request is pending.");
    EACH(GET(m.args,"names"),i) if(g_regex_match_simple("[\\p{Cc}\\p{Cf}]",str(AT(GET(m.args,"names"),i)),0,0)) return fail("Invalid secret name.");
    Consent *c=save_exchange();
    c->list=TOOL("vault_list");
    c->info=one_sql("SELECT * FROM vault WHERE id=1");
    if(!YES(GET(m.prefs,"vault.agents"))) refuse_vault(c,"off","Agents may not ask for secrets on this board.");
    else if(!c->info) refuse_vault(c,"failed","No vault has been set up on this computer.");
    else if(denied&&g_get_monotonic_time()-denied<60*G_TIME_SPAN_SECOND) refuse_vault(c,"denied","A recent request was denied. Do not retry.");
    else if(board.demo) refuse_vault(c,"off","The demo cannot open a vault password window.");
    else { window=c; ask_vault(c); }
    return 0;
}
