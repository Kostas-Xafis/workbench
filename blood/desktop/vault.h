// The same wire format as ui/vault.js. Only ciphertext, project slugs,
// ids and the separate API authenticator cross the board connection.
#pragma once
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/rand.h>

enum { VAULT_ROUNDS = 600000, V_REPLY = 100, V_DISMISS, V_ADD, V_SHOW, V_COPY, V_EDIT,
       V_DUPLICATE, V_DELETE, V_EXPORT, V_ACCESS, V_REKEY, V_RELOAD, V_SAVE };
typedef struct { unsigned char key[32]; char auth[65]; } VaultKey;
typedef struct { char *password, *salt; int rounds; guint ticket; VaultKey derived; } VaultWork;

static struct {
    GtkWidget *dialog, *box, *message, *picker;
    gboolean locked, ok;
    guint ticket, idle, minutes, seconds;
    json_object *reply, *info, *rows;
    VaultKey active;
    char *project;
    gboolean agents;
} vlt;
static guint vault_serial;

static gboolean vault_derive(VaultWork *w) {
    if (w->rounds < 100000 || w->rounds > 10000000) return FALSE;
    gsize length = 0;
    g_autofree guchar *salt = g_base64_decode(w->salt,&length);
    if (length < 12 || length > G_MAXINT) return FALSE;
    guchar bytes[64] = {0};
    gboolean ok = PKCS5_PBKDF2_HMAC(w->password,-1,salt,(int)length,w->rounds,
                                    EVP_sha256(),sizeof bytes,bytes) == 1;
    if (ok) {
        memcpy(w->derived.key,bytes,32);
        for (int i = 0; i < 32; ++i) g_snprintf(w->derived.auth + i * 2,3,"%02x",bytes[32+i]);
    }
    OPENSSL_cleanse(bytes,sizeof bytes);
    return ok;
}

// WebCrypto stores the 16-byte tag at the end of the ciphertext.
static char *vault_seal(const VaultKey *key, json_object *data) {
    const char *plain = json_object_to_json_string_ext(data,JSON_C_TO_STRING_PLAIN);
    size_t n = strlen(plain);
    guchar iv[12];
    if (n > G_MAXINT-32 || RAND_bytes(iv,sizeof iv) != 1) return NULL;
    g_autofree guchar *cipher = g_malloc(n+32);
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    int written = 0, last = 0;
    gboolean ok = ctx && EVP_EncryptInit_ex(ctx,EVP_aes_256_gcm(),NULL,key->key,iv) == 1 &&
        EVP_EncryptUpdate(ctx,cipher,&written,(const guchar *)plain,(int)n) == 1 &&
        EVP_EncryptFinal_ex(ctx,cipher+written,&last) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx,EVP_CTRL_GCM_GET_TAG,16,cipher+written+last) == 1;
    EVP_CIPHER_CTX_free(ctx);
    if (!ok) return NULL;
    g_autofree char *a = g_base64_encode(iv,sizeof iv);
    g_autofree char *b = g_base64_encode(cipher,written+last+16);
    return g_strconcat(a,".",b,NULL);
}
static json_object *vault_unseal(const VaultKey *key, const char *encoded) {
    g_auto(GStrv) parts = g_strsplit(encoded,".",3);
    if (g_strv_length(parts) != 2) return NULL;
    gsize iv_size, n;
    g_autofree guchar *iv = g_base64_decode(parts[0],&iv_size);
    g_autofree guchar *cipher = g_base64_decode(parts[1],&n);
    if (iv_size != 12 || n <= 16 || n > G_MAXINT) return NULL;
    g_autofree guchar *plain = g_malloc(n+1);
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    int written = 0, last = 0;
    gboolean ok = ctx && EVP_DecryptInit_ex(ctx,EVP_aes_256_gcm(),NULL,key->key,iv) == 1 &&
        EVP_DecryptUpdate(ctx,plain,&written,cipher,(int)n-16) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx,EVP_CTRL_GCM_SET_TAG,16,cipher+n-16) == 1 &&
        EVP_DecryptFinal_ex(ctx,plain+written,&last) == 1;
    EVP_CIPHER_CTX_free(ctx);
    json_object *data = NULL;
    if (ok && g_utf8_validate((const char *)plain,written+last,NULL)) {
        plain[written+last] = 0;
        data = json_tokener_parse((const char *)plain);
    }
    OPENSSL_cleanse(plain,n+1);
    if (json_object_is_type(data,json_type_object)) return data;
    json_object_put(data);
    return NULL;
}
static void vault_message(const char *text) {
    gtk_label_set_text(GTK_LABEL(vlt.message),text);
}
static gboolean vault_expire(gpointer unused) {
    vlt.idle = 0;
    vlt.locked = TRUE;
    gtk_dialog_response(GTK_DIALOG(vlt.picker ? vlt.picker : vlt.dialog),GTK_RESPONSE_CANCEL);
    return G_SOURCE_REMOVE;
}
static void vault_touch(void) {
    if (vlt.idle) g_source_remove(vlt.idle);
    vlt.idle = g_timeout_add_seconds(vlt.minutes * 60,vault_expire,NULL);
}
static void vault_input(GtkWidget *widget, GdkEvent *event, gpointer unused) {
    if (event->type == GDK_KEY_PRESS || event->type == GDK_BUTTON_PRESS) vault_touch();
}
static void vault_watch(GtkWidget *w, gpointer unused) {
    if (!g_object_get_data(G_OBJECT(w),"vault-watched")) {
        g_signal_connect(w,"event-after",G_CALLBACK(vault_input),NULL);
        g_object_set_data(G_OBJECT(w),"vault-watched",GINT_TO_POINTER(1));
    }
    if (GTK_IS_CONTAINER(w)) gtk_container_forall(GTK_CONTAINER(w),vault_watch,NULL);
}
static int vault_run(void) {
    if (vlt.locked) return GTK_RESPONSE_CANCEL;
    vault_watch(vlt.dialog,NULL);
    int response = ed_show(vlt.dialog);
    if (response == GTK_RESPONSE_CANCEL || response == GTK_RESPONSE_DELETE_EVENT || response == GTK_RESPONSE_NONE)
        vlt.locked = TRUE;
    return vlt.locked ? GTK_RESPONSE_CANCEL : response;
}
static void vault_click(GtkButton *button, gpointer response) {
    if (!vlt.ticket) gtk_dialog_response(GTK_DIALOG(vlt.dialog),GPOINTER_TO_INT(response));
}
static GtkWidget *vault_button(GtkWidget *box, const char *text, int action) {
    GtkWidget *b = button(box,text,NULL);
    g_signal_connect(b,"clicked",G_CALLBACK(vault_click),GINT_TO_POINTER(action));
    if (action == GTK_RESPONSE_OK) {
        gtk_style_context_add_class(gtk_widget_get_style_context(b),"suggested-action");
        gtk_widget_set_can_default(b,TRUE);
        gtk_window_set_default(GTK_WINDOW(vlt.dialog),b);
    }
    return b;
}
static void vault_page(const char *title) {
    GList *children = gtk_container_get_children(GTK_CONTAINER(vlt.box));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
    g_list_free(children);
    gtk_window_set_title(GTK_WINDOW(vlt.dialog),title);
    ed_line(vlt.box,title,"brand");
    vault_message("");
}
static GtkWidget *vault_bar(void) {
    return group(vlt.box,"actions",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
}
static GtkWidget *vault_hidden(const char *title, const char *value) {
    GtkWidget *entry = ed_entry(vlt.box,title,"");
    gtk_entry_set_visibility(GTK_ENTRY(entry),FALSE);
    gtk_entry_set_input_purpose(GTK_ENTRY(entry),GTK_INPUT_PURPOSE_PASSWORD);
    gtk_entry_set_input_hints(GTK_ENTRY(entry),GTK_INPUT_HINT_NO_SPELLCHECK | GTK_INPUT_HINT_NO_EMOJI);
    gtk_entry_set_text(GTK_ENTRY(entry),value);
    gtk_entry_set_activates_default(GTK_ENTRY(entry),TRUE);
    return entry;
}

// These calls run from the user action that opened the Vault dialog, never
// from the pipe's read callback. GTK keeps dispatching while the dialog waits.
static gboolean vault_wait(void) {
    GtkWidget *focused = gtk_window_get_focus(GTK_WINDOW(vlt.dialog));
    gtk_widget_set_sensitive(vlt.box,FALSE);
    int response = vault_run();
    gtk_widget_set_sensitive(vlt.box,TRUE);
    if (focused && !vlt.locked) gtk_widget_grab_focus(focused);
    vlt.ticket = 0;
    if (response != V_REPLY || !vlt.ok) return FALSE;
    vault_message("");
    return TRUE;
}
static void vault_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!vlt.ticket || g_ascii_strtoull(tag+6,NULL,10) != vlt.ticket) return;
    vlt.ok = ok;
    if (ok) vlt.reply = json_object_get(data);
    else vault_message(!strcmp(error,"wrong password") ? "Wrong vault password." :
                       "Vault request failed. Check your connection and account permissions.");
    gtk_dialog_response(GTK_DIALOG(vlt.dialog),V_REPLY);
}
static gboolean vault_call(const char *method, const char *path, json_object *body, json_object **out) {
    if (vlt.locked) { json_object_put(body); return FALSE; }
    vlt.ticket = ++vault_serial;
    g_autofree char *tag = g_strdup_printf("vault:%u",vlt.ticket);
    json_object *msg = json_object_new_object();
    ed_set(msg,"method",method);
    ed_set(msg,"path",path);
    if (body) json_object_object_add(msg,"body",body);
    if (*vlt.active.auth && (g_str_has_prefix(path,"/api/secrets") || g_str_has_prefix(path,"/api/vault/")))
        ed_set(msg,"vaultAuth",vlt.active.auth);
    vault_message(!strcmp(method,"GET") ? "Loading…" : "Saving…");
    send_request("api",tag,msg);
    gboolean ok = vault_wait();
    if (ok && out) *out = vlt.reply;
    else json_object_put(vlt.reply);
    vlt.reply = NULL;
    return ok;
}

static void vault_work_free(gpointer data) {
    VaultWork *w = data;
    OPENSSL_cleanse(w->password,strlen(w->password));
    g_free(w->password);
    g_free(w->salt);
    OPENSSL_cleanse(w,sizeof *w);
    g_free(w);
}
static void vault_worker(GTask *task, gpointer source, gpointer data, GCancellable *cancel) {
    g_task_return_boolean(task,vault_derive(data));
}
static void vault_derived(GObject *source, GAsyncResult *result, gpointer unused) {
    VaultWork *w = g_task_get_task_data(G_TASK(result));
    if (!vlt.ticket || w->ticket != vlt.ticket) return;
    vlt.ok = g_task_propagate_boolean(G_TASK(result),NULL);
    if (!vlt.ok) vault_message("Could not derive the vault key.");
    gtk_dialog_response(GTK_DIALOG(vlt.dialog),V_REPLY);
}
static gboolean vault_password(VaultKey *key, GtkWidget *entry, const char *salt, int rounds) {
    VaultWork *w = g_new0(VaultWork,1);
    w->password = ed_value(entry);
    gtk_entry_set_text(GTK_ENTRY(entry),"");
    w->salt = g_strdup(salt);
    w->rounds = rounds;
    w->ticket = vlt.ticket = ++vault_serial;
    vault_message("Checking password…");
    g_autoptr(GTask) task = g_task_new(NULL,NULL,vault_derived,NULL);
    g_task_set_task_data(task,w,vault_work_free);
    g_task_run_in_thread(task,vault_worker);
    if (!vault_wait()) return FALSE;
    *key = w->derived;
    return TRUE;
}
static gboolean vault_check(GtkWidget *entry) {
    VaultKey trial = {0};
    gboolean ok = vault_password(&trial,entry,strfield(vlt.info,"salt"),intfield(vlt.info,"iterations"));
    if (ok && CRYPTO_memcmp(trial.auth,vlt.active.auth,sizeof trial.auth)) {
        vault_message("Wrong vault password.");
        ok = FALSE;
    }
    OPENSSL_cleanse(&trial,sizeof trial);
    return ok;
}
static gboolean vault_confirm(const char *title) {
    vault_page(title);
    ed_line(vlt.box,"Enter your vault password to continue.","project");
    GtkWidget *entry = vault_hidden("Vault password","");
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Back",V_DISMISS);
    vault_button(bar,"Continue",GTK_RESPONSE_OK);
    gtk_window_set_focus(GTK_WINDOW(vlt.dialog),entry);
    while (vault_run() == GTK_RESPONSE_OK) {
        if (vault_check(entry)) return TRUE;
        gtk_widget_grab_focus(entry);
    }
    return FALSE;
}

static gboolean vault_reload(void) {
    json_object *rows = NULL;
    if (!vault_call("GET","/api/secrets",NULL,&rows)) return FALSE;
    gboolean ok = json_object_is_type(rows,json_type_array);
    for (size_t i = 0; ok && i < ed_count(rows); ++i) {
        json_object *r = ed_at(rows,i);
        json_object *fields = vault_unseal(&vlt.active,strfield(r,"meta"));
        ok = fields && intfield(r,"id") > 0;
        if (ok) {
            ed_set(r,"name",strfield(fields,"name"));
            ed_set(r,"note",strfield(fields,"note"));
        }
        json_object_put(fields);
    }
    if (!ok) {
        json_object_put(rows);
        vault_message("Could not decrypt the secret names.");
        return FALSE;
    }
    json_object_put(vlt.rows);
    vlt.rows = rows;
    return TRUE;
}
static json_object *vault_value(json_object *row) {
    json_object *cipher = NULL;
    g_autofree char *path = g_strdup_printf("/api/secrets/%d",intfield(row,"id"));
    if (!vault_call("GET",path,NULL,&cipher)) return NULL;
    json_object *plain = vault_unseal(&vlt.active,strfield(cipher,"value"));
    json_object_put(cipher);
    if (!json_object_is_type(json_object_object_get(plain,"value"),json_type_string)) {
        json_object_put(plain);
        vault_message("Could not decrypt the secret value.");
        return NULL;
    }
    return plain;
}
static json_object *vault_pair(const VaultKey *key, json_object *meta, json_object *value) {
    if (!meta || !value) return NULL;
    g_autofree char *a = vault_seal(key,meta), *b = vault_seal(key,value);
    if (!a || !b) {
        vault_message("Could not encrypt this secret.");
        return NULL;
    }
    json_object *pair = json_object_new_object();
    ed_set(pair,"meta",a);
    ed_set(pair,"value",b);
    return pair;
}
static gboolean vault_reseal(const VaultKey *key, json_object *body) {
    // Collect all replacements before a single transactional write.
    if (!vault_reload()) return FALSE;
    json_object *sealed = json_object_new_array();
    json_object_object_add(body,"secrets",sealed);
    for (size_t i = 0; i < ed_count(vlt.rows); ++i) {
        json_object *r = ed_at(vlt.rows,i);
        json_object *value = vault_value(r);
        json_object *meta = vault_unseal(&vlt.active,strfield(r,"meta"));
        json_object *pair = vault_pair(key,meta,value);
        json_object_put(value);
        json_object_put(meta);
        if (!pair) return FALSE;
        json_object_object_add(pair,"id",json_object_new_int(intfield(r,"id")));
        json_object_array_add(sealed,pair);
    }
    return TRUE;
}
static gboolean vault_setup(gboolean change) {
    vault_page(change ? "Change vault password" : "Set up the vault");
    ed_line(vlt.box,"Choose at least 10 characters. If you forget this password, your secrets cannot be recovered.","project");
    GtkWidget *current = change ? vault_hidden("Current password","") : NULL;
    GtkWidget *pw = vault_hidden("New password",""), *repeat = vault_hidden("Repeat new password","");
    GtkWidget *bar = vault_bar();
    if (change) vault_button(bar,"Back",V_DISMISS);
    vault_button(bar,change ? "Change password" : "Create vault",GTK_RESPONSE_OK);
    gtk_window_set_focus(GTK_WINDOW(vlt.dialog),current ? current : pw);
    while (vault_run() == GTK_RESPONSE_OK) {
        const char *password = gtk_entry_get_text(GTK_ENTRY(pw));
        if (g_utf8_strlen(password,-1) < 10 || strcmp(password,gtk_entry_get_text(GTK_ENTRY(repeat)))) {
            vault_message("Enter matching passwords with at least 10 characters.");
            continue;
        }
        if (current && !vault_check(current)) continue;
        guchar random[16];
        if (RAND_bytes(random,sizeof random) != 1) { vault_message("Could not create a new salt."); continue; }
        g_autofree char *salt = g_base64_encode(random,sizeof random);
        gtk_entry_set_text(GTK_ENTRY(repeat),"");
        VaultKey next = {0};
        if (!vault_password(&next,pw,salt,VAULT_ROUNDS)) continue;
        json_object *body = json_object_new_object(), *info = NULL;
        ed_set(body,"salt",salt);
        json_object_object_add(body,"iterations",json_object_new_int(VAULT_ROUNDS));
        ed_set(body,"auth",next.auth);
        gboolean ok = FALSE;
        if (change && !vault_reseal(&next,body)) json_object_put(body);
        else ok = vault_call("POST",change ? "/api/vault/rekey" : "/api/vault",body,&info);
        if (ok) {
            vlt.active = next;
            json_object_put(vlt.info);
            vlt.info = info;
        }
        OPENSSL_cleanse(&next,sizeof next);
        if (ok) return TRUE;
    }
    return FALSE;
}
static gboolean vault_unlock(void) {
    if (!vault_call("GET","/api/vault",NULL,&vlt.info)) {
        if (!vlt.locked) vault_run();
        return FALSE;
    }
    if (!vlt.info) return vault_setup(FALSE);
    vault_page("Unlock the vault");
    ed_line(vlt.box,"Unlock to see secret names. Showing, copying or changing a value requires your password again.","project");
    GtkWidget *pw = vault_hidden("Vault password","");
    vault_button(vault_bar(),"Unlock",GTK_RESPONSE_OK);
    gtk_window_set_focus(GTK_WINDOW(vlt.dialog),pw);
    while (vault_run() == GTK_RESPONSE_OK) {
        if (vault_password(&vlt.active,pw,strfield(vlt.info,"salt"),intfield(vlt.info,"iterations"))
                && vault_reload()) return TRUE;
        OPENSSL_cleanse(&vlt.active,sizeof vlt.active);
        gtk_widget_grab_focus(pw);
    }
    return FALSE;
}

static const char *vault_project(const char *slug) {
    if (!*slug) return "Every project";
    json_object *projects = json_object_object_get(board_data,"projects");
    for (size_t i = 0; i < ed_count(projects); ++i) {
        json_object *pr = ed_at(projects,i);
        if (ed_is(pr,"slug",slug)) return strfield(pr,"name");
    }
    return slug;
}
static GtkWidget *vault_scope(const char *slug, gboolean all) {
    GtkWidget *choice = ed_choice(vlt.box,"Project","",NULL);
    GtkComboBoxText *c = GTK_COMBO_BOX_TEXT(choice);
    gtk_combo_box_text_append(c,"",all ? "All projects" : "Every project");
    json_object *projects = json_object_object_get(board_data,"projects");
    for (size_t i = 0; i < ed_count(projects); ++i) {
        json_object *pr = ed_at(projects,i);
        gtk_combo_box_text_append(c,strfield(pr,"slug"),strfield(pr,"name"));
    }
    if (!gtk_combo_box_set_active_id(GTK_COMBO_BOX(c),slug)) {
        gtk_combo_box_text_append(c,slug,slug);
        gtk_combo_box_set_active_id(GTK_COMBO_BOX(c),slug);
    }
    return choice;
}
static gboolean vault_visible(json_object *row) {
    const char *slug = strfield(row,"project");
    return !*vlt.project || !*slug || !strcmp(slug,vlt.project);
}
static gboolean vault_form(json_object *row, gboolean duplicate, json_object *plain) {
    int id = duplicate ? 0 : intfield(row,"id");
    vault_page(id ? "Edit secret" : duplicate ? "Duplicate secret" : "Add secret");
    GtkWidget *scope = vault_scope(row ? strfield(row,"project") : vlt.project,FALSE);
    g_autofree char *initial = g_strconcat(strfield(row,"name"),duplicate ? "_COPY" : "",NULL);
    GtkWidget *name = ed_entry(vlt.box,"Secret name",initial);
    GtkWidget *value = vault_hidden("Secret value",strfield(plain,"value"));
    GtkWidget *note = ed_entry(vlt.box,"Note (optional)",strfield(row,"note"));
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Back",V_DISMISS);
    vault_button(bar,"Save secret",GTK_RESPONSE_OK);
    gtk_window_set_focus(GTK_WINDOW(vlt.dialog),name);
    gboolean saved = FALSE;
    while (vault_run() == GTK_RESPONSE_OK) {
        g_autofree char *label = ed_value(name), *details = ed_value(note), *project = ed_value(scope);
        if (!*g_strstrip(label) || !gtk_entry_get_text_length(GTK_ENTRY(value))) {
            vault_message("Enter a name and a value.");
            continue;
        }
        json_object *meta = json_object_new_object(), *data = json_object_new_object();
        ed_set(meta,"name",label);
        ed_set(meta,"note",g_strstrip(details));
        ed_set(data,"value",gtk_entry_get_text(GTK_ENTRY(value)));
        json_object *body = vault_pair(&vlt.active,meta,data);
        json_object_put(meta);
        json_object_put(data);
        if (!body) continue;
        ed_set(body,"project",project);
        g_autofree char *path = id ? g_strdup_printf("/api/secrets/%d",id) : g_strdup("/api/secrets");
        if (vault_call(id ? "PATCH" : "POST",path,body,NULL)) { saved = TRUE; break; }
    }
    gtk_entry_set_text(GTK_ENTRY(value),"");
    return saved;
}
static gboolean vault_delete(json_object *row) {
    vault_page("Delete secret?");
    ed_line(vlt.box,strfield(row,"name"),"status");
    ed_line(vlt.box,"Deleting this secret is permanent.","project");
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Back",V_DISMISS);
    vault_button(bar,"Delete permanently",V_DELETE);
    g_autofree char *path = g_strdup_printf("/api/secrets/%d",intfield(row,"id"));
    while (vault_run() == V_DELETE)
        if (vault_call("DELETE",path,NULL,NULL)) return TRUE;
    return FALSE;
}

// Clear only clipboard data still owned by this copy operation. A later
// unrelated copy must survive the vault timeout.
typedef struct { char *text; guint timer; } VaultClip;
static void vault_clip_read(GtkClipboard *clipboard, GtkSelectionData *selection, guint info, gpointer data) {
    gtk_selection_data_set_text(selection,((VaultClip *)data)->text,-1);
}
static void vault_clip_free(GtkClipboard *clipboard, gpointer data) {
    VaultClip *clip = data;
    if (clip->timer) g_source_remove(clip->timer);
    OPENSSL_cleanse(clip->text,strlen(clip->text));
    g_free(clip->text);
    g_free(clip);
}
static gboolean vault_clip_expire(gpointer data) {
    ((VaultClip *)data)->timer = 0;
    gtk_clipboard_clear(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD));
    return G_SOURCE_REMOVE;
}
static gboolean vault_copy(const char *text) {
    GtkTargetEntry targets[] = {{"UTF8_STRING",0,0},{"text/plain;charset=utf-8",0,0},{"text/plain",0,0}};
    VaultClip *clip = g_new0(VaultClip,1);
    clip->text = g_strdup(text);
    if (!gtk_clipboard_set_with_data(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD),targets,
            G_N_ELEMENTS(targets),vault_clip_read,vault_clip_free,clip)) {
        vault_clip_free(NULL,clip);
        return FALSE;
    }
    clip->timer = g_timeout_add_seconds(vlt.seconds,vault_clip_expire,clip);
    return TRUE;
}
static gboolean vault_hide(gpointer data) {
    guint *timer = data;
    *timer = 0;
    gtk_dialog_response(GTK_DIALOG(vlt.picker ? vlt.picker : vlt.dialog),V_DISMISS);
    return G_SOURCE_REMOVE;
}
static void vault_save(const char *text) {
    vlt.picker = gtk_file_chooser_dialog_new("Save plaintext .env",GTK_WINDOW(vlt.dialog),
        GTK_FILE_CHOOSER_ACTION_SAVE,"Cancel",GTK_RESPONSE_CANCEL,"Save",GTK_RESPONSE_OK,NULL);
    gtk_file_chooser_set_local_only(GTK_FILE_CHOOSER(vlt.picker),TRUE);
    gtk_file_chooser_set_current_name(GTK_FILE_CHOOSER(vlt.picker),"workbench.env");
    if (ed_show(vlt.picker) == GTK_RESPONSE_OK && !vlt.locked) {
        g_autoptr(GFile) file = gtk_file_chooser_get_file(GTK_FILE_CHOOSER(vlt.picker));
        g_autoptr(GFileOutputStream) out = file ? g_file_create(file,G_FILE_CREATE_PRIVATE,NULL,NULL) : NULL;
        if (!out) vault_message("Choose a new file in a writable location.");
        else {
            gboolean ok = g_output_stream_write_all(G_OUTPUT_STREAM(out),text,strlen(text),NULL,NULL,NULL);
            if (!g_output_stream_close(G_OUTPUT_STREAM(out),NULL,NULL)) ok = FALSE;
            if (!ok) g_file_delete(file,NULL,NULL);
            vault_message(ok ? "Saved to a private file." : "Could not save this file.");
        }
    }
    gtk_widget_destroy(vlt.picker);
    vlt.picker = NULL;
}
static void vault_show(const char *name, const char *text, gboolean env) {
    vault_page(env ? "Export as .env" : "Secret value");
    ed_line(vlt.box,name,"status");
    g_autofree char *hint = g_strdup_printf("Hides after %u seconds. Clipboard managers may retain copies.",vlt.seconds);
    ed_line(vlt.box,hint,"project");
    GtkWidget *view = ed_text(vlt.box,text,env ? 220 : 100);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(view),FALSE);
    gtk_text_view_set_monospace(GTK_TEXT_VIEW(view),TRUE);
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Hide",V_DISMISS);
    vault_button(bar,"Copy",V_COPY);
    if (env) vault_button(bar,"Save as…",V_SAVE);
    guint timer = 0;
    timer = g_timeout_add(vlt.seconds*1000,vault_hide,&timer);
    while (timer && !vlt.locked) {
        int action = vault_run();
        if (action == V_COPY) vault_message(vault_copy(text) ? "Copied." : "Could not copy.");
        else if (action == V_SAVE) vault_save(text);
        else break;
    }
    if (timer) g_source_remove(timer);
    gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(view)),"",0);
}

static char *vault_env_name(const char *name) {
    if (g_regex_match_simple("^[A-Za-z_][A-Za-z0-9_]*\\z",name,0,0)) return g_strdup(name);
    g_autofree char *upper = g_ascii_strup(name,-1);
    g_autoptr(GRegex) nonword = g_regex_new("[^A-Z0-9]+",0,0,NULL);
    g_autofree char *var = g_regex_replace_literal(nonword,g_strstrip(upper),-1,0,"_",0,NULL);
    return g_strconcat(!*var || g_ascii_isdigit(*var) ? "_" : "",var,NULL);
}
static void vault_env_line(GString *lines, json_object *r, const char *value) {
    g_autofree char *name = vault_env_name(strfield(r,"name"));
    g_autofree char *note = g_strdup(strfield(r,"note"));
    if (*note) g_string_append_printf(lines,"# %s\n",g_strdelimit(note,"\r\n",' '));
    g_string_append_printf(lines,"%s=",name);
    if (g_regex_match_simple("^[A-Za-z0-9_./:@+=,-]*\\z",value,0,0)) g_string_append(lines,value);
    else if (!strpbrk(value,"'\r\n")) g_string_append_printf(lines,"'%s'",value);
    else {
        g_string_append_c(lines,'"');
        for (const char *p = value; *p; ++p) {
            if (strchr("\\\"$`",*p)) g_string_append_c(lines,'\\');
            if (*p == '\n') g_string_append(lines,"\\n");
            else if (*p == '\r') g_string_append(lines,"\\r");
            else g_string_append_c(lines,*p);
        }
        g_string_append_c(lines,'"');
    }
    g_string_append_c(lines,'\n');
}
static void vault_export(void) {
    vault_page("Export as .env");
    ed_line(vlt.box,"Choose secrets for this export. The file will contain unencrypted values.","project");
    GtkWidget *items = gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
    gtk_widget_set_size_request(scroller(vlt.box,items),-1,218);
    g_autoptr(GPtrArray) checks = g_ptr_array_new();
    for (size_t i = 0; i < ed_count(vlt.rows); ++i) {
        json_object *row = ed_at(vlt.rows,i);
        if (!vault_visible(row)) continue;
        g_autofree char *var = vault_env_name(strfield(row,"name"));
        g_autofree char *s = g_strdup_printf("%s   ·   %s",var,vault_project(strfield(row,"project")));
        GtkWidget *check = pack(items,gtk_check_button_new_with_label(s),FALSE);
        gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(check),TRUE);
        g_object_set_data(G_OBJECT(check),"row",row);
        g_ptr_array_add(checks,check);
    }
    GtkWidget *pw = vault_hidden("Vault password","");
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Back",V_DISMISS);
    vault_button(bar,"Prepare export",GTK_RESPONSE_OK);
    gtk_window_set_focus(GTK_WINDOW(vlt.dialog),pw);
    while (vault_run() == GTK_RESPONSE_OK) {
        g_autoptr(GHashTable) names = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
        g_autoptr(GPtrArray) selected = g_ptr_array_new();
        for (guint i = 0; i < checks->len; ++i) {
            GtkWidget *check = g_ptr_array_index(checks,i);
            if (!gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(check))) continue;
            json_object *r = g_object_get_data(G_OBJECT(check),"row");
            g_hash_table_add(names,vault_env_name(strfield(r,"name")));
            g_ptr_array_add(selected,r);
        }
        if (!selected->len) { vault_message("Select at least one secret."); continue; }
        if (g_hash_table_size(names) != selected->len) {
            vault_message("Several selected secrets use the same variable name. Choose one per name.");
            continue;
        }
        if (!vault_check(pw)) continue;
        GString *lines = g_string_new("");
        gboolean complete = TRUE;
        for (guint i = 0; i < selected->len; ++i) {
            json_object *r = g_ptr_array_index(selected,i);
            json_object *plain = vault_value(r);
            if (!plain) { complete = FALSE; break; }
            vault_env_line(lines,r,strfield(plain,"value"));
            json_object_put(plain);
        }
        if (complete) vault_show("Keep exported values out of version control.",lines->str,TRUE);
        OPENSSL_cleanse(lines->str,lines->len);
        g_string_free(lines,TRUE);
        if (complete) break;
    }
}
static const char *vault_name(int id) {
    for (size_t i = 0; i < ed_count(vlt.rows); ++i) {
        json_object *row = ed_at(vlt.rows,i);
        if (intfield(row,"id") == id) return strfield(row,"name");
    }
    return "a deleted secret";
}
static void vault_access(void) {
    vault_page("Agent requests");
    ed_line(vlt.box,vlt.agents ?
        "Each request opens a separate password window on this computer. Check the project, reason and destination before approving, or choose Deny." :
        "Requests are off. You can change this in Settings → Agents.","project");
    vault_button(vault_bar(),"Back",V_DISMISS);
    json_object *access = NULL;
    if (!vault_call("GET","/api/vault/access",NULL,&access)) { vault_run(); return; }
    GString *log = g_string_new("");
    for (size_t i = 0; i < ed_count(access); ++i) {
        json_object *a = ed_at(access,i);
        if (!vault_visible(a)) continue;
        const char *project = strfield(a,"project");
        g_string_append_printf(log,"%s UTC   ·   %s\n",strfield(a,"at"),*project ? vault_project(project) : "No project");
        gboolean names = ed_is(a,"what","names");
        if (!ed_is(a,"outcome","given")) {
            int asked = intfield(a,"asked");
            if (names) g_string_append(log,"Requested secret names");
            else g_string_append_printf(log,"Requested %d secret%s",asked,asked == 1 ? "" : "s");
            const char *why = ed_is(a,"outcome","denied") ? "Denied" :
                ed_is(a,"outcome","wrong-password") ? "Three incorrect passwords" :
                ed_is(a,"outcome","no-answer") ? "Timed out" :
                ed_is(a,"outcome","failed") ? "Password window unavailable" :
                ed_is(a,"outcome","off") ? "Agent requests disabled" : strfield(a,"outcome");
            g_string_append_printf(log,"   ·   %s",why);
        } else if (names) g_string_append(log,"Read the secret names");
        else {
            json_object *ids = json_object_object_get(a,"secrets");
            if (!ed_count(ids)) g_string_append(log,"No secrets found");
            else {
                g_string_append(log,ed_is(a,"delivery","text") ? "Received in conversation   ·   " : "Received in private file   ·   ");
                for (size_t j = 0; j < ed_count(ids); ++j) {
                    if (j) g_string_append(log,", ");
                    g_string_append(log,vault_name(json_object_get_int(ed_at(ids,j))));
                }
            }
        }
        g_string_append(log,"\n\n");
    }
    GtkWidget *text = ed_text(vlt.box,log->len ? log->str : "No agent requests yet.",260);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(text),FALSE);
    g_string_free(log,TRUE);
    json_object_put(access);
    vault_run();
}

static void vault_filter(GtkComboBox *scope, GtkTreeView *list) {
    g_free(vlt.project);
    vlt.project = ed_value(GTK_WIDGET(scope));
    GtkListStore *model = GTK_LIST_STORE(gtk_tree_view_get_model(list));
    gtk_list_store_clear(model);
    for (size_t i = 0; i < ed_count(vlt.rows); ++i) {
        json_object *r = ed_at(vlt.rows,i);
        if (!vault_visible(r)) continue;
        gtk_list_store_insert_with_values(model,NULL,-1,0,vault_project(strfield(r,"project")),1,strfield(r,"name"),
                                          2,strfield(r,"note"),3,r,-1);
    }
    GtkTreeIter iter;
    if (gtk_tree_model_get_iter_first(GTK_TREE_MODEL(model),&iter))
        gtk_tree_selection_select_iter(gtk_tree_view_get_selection(list),&iter);
}
static GtkWidget *vault_list(void) {
    GtkWidget *scope = vault_scope(vlt.project,TRUE);
    GtkWidget *bar = vault_bar();
    vault_button(bar,"Add secret",V_ADD);
    vault_button(bar,"Export .env",V_EXPORT);
    vault_button(bar,"Agent requests",V_ACCESS);
    vault_button(bar,"Change password",V_REKEY);
    GtkListStore *model = gtk_list_store_new(4,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_POINTER);
    gtk_tree_sortable_set_sort_column_id(GTK_TREE_SORTABLE(model),1,GTK_SORT_ASCENDING);
    GtkWidget *list = gtk_tree_view_new_with_model(GTK_TREE_MODEL(model));
    g_object_unref(model);
    const char *names[] = {"Project","Name","Note"};
    for (int i = 0; i < 3; ++i) {
        GtkCellRenderer *cell = gtk_cell_renderer_text_new();
        g_object_set(cell,"ellipsize",PANGO_ELLIPSIZE_END,"xpad",9,"ypad",9,NULL);
        GtkTreeViewColumn *col = gtk_tree_view_column_new_with_attributes(names[i],cell,"text",i,NULL);
        gtk_tree_view_column_set_sort_column_id(col,i);
        gtk_tree_view_column_set_sizing(col,GTK_TREE_VIEW_COLUMN_FIXED);
        gtk_tree_view_column_set_resizable(col,TRUE);
        gtk_tree_view_column_set_fixed_width(col,i == 1 ? 220 : 170);
        gtk_tree_view_column_set_expand(col,i == 2);
        gtk_tree_view_append_column(GTK_TREE_VIEW(list),col);
    }
    gtk_tree_view_set_search_column(GTK_TREE_VIEW(list),1);
    gtk_widget_set_size_request(scroller(vlt.box,list),-1,200);
    g_signal_connect_object(scope,"changed",G_CALLBACK(vault_filter),list,0);
    vault_filter(GTK_COMBO_BOX(scope),GTK_TREE_VIEW(list));
    bar = vault_bar();
    vault_button(bar,"Show…",V_SHOW);
    vault_button(bar,"Copy…",V_COPY);
    vault_button(bar,"Edit…",V_EDIT);
    GtkWidget *more = pack(bar,gtk_menu_button_new(),FALSE);
    gtk_button_set_label(GTK_BUTTON(more),"More ▾");
    GtkWidget *menu = gtk_menu_new();
    const struct { const char *text; int action; } options[] = {
        {"Duplicate…",V_DUPLICATE},{"Delete…",V_DELETE},{"Refresh",V_RELOAD}
    };
    for (size_t n = 0; n < G_N_ELEMENTS(options); ++n) {
        GtkWidget *item = gtk_menu_item_new_with_label(options[n].text);
        g_signal_connect(item,"activate",G_CALLBACK(vault_click),GINT_TO_POINTER(options[n].action));
        gtk_menu_shell_append(GTK_MENU_SHELL(menu),item);
    }
    gtk_widget_show_all(menu);
    gtk_menu_button_set_popup(GTK_MENU_BUTTON(more),menu);
    g_autofree char *hint = g_strdup_printf("Locks on close or after %u idle minutes. Values hide after %u seconds.",
                                           vlt.minutes,vlt.seconds);
    ed_line(vlt.box,hint,"project");
    return list;
}

static void vault_open(void) {
    if (vlt.dialog) return;
    GtkWidget *outer;
    vlt.dialog = ed_dialog("Vault",NULL,&outer);
    gtk_button_set_label(GTK_BUTTON(gtk_dialog_get_widget_for_response(GTK_DIALOG(vlt.dialog),GTK_RESPONSE_CANCEL)),
                         "Lock and close");
    vlt.box = group(outer,"vault",GTK_ORIENTATION_VERTICAL,10,TRUE);
    vlt.message = ed_line(outer,"","status");
    vlt.project = gtk_combo_box_get_active(GTK_COMBO_BOX(filters[2])) > 0 ?
        gtk_combo_box_text_get_active_text(GTK_COMBO_BOX_TEXT(filters[2])) : g_strdup("");
    vault_page("Vault");
    json_object *prefs = NULL;
    if (!vault_call("GET","/api/settings",NULL,&prefs)) { vault_run(); goto done; }
    vlt.minutes = CLAMP(intfield(prefs,"vault.lock-minutes"),1,60);
    vlt.seconds = CLAMP(intfield(prefs,"vault.show-seconds"),5,120);
    vlt.agents = intfield(prefs,"vault.agents");
    json_object_put(prefs);
    vault_touch();
    if (!vault_unlock()) goto done;
    gtk_window_set_default_size(GTK_WINDOW(vlt.dialog),760,530);
    const char *message = "";
    while (!vlt.locked) {
        vault_page("Secrets");
        GtkWidget *list = vault_list();
        vault_message(*message ? message : ed_count(vlt.rows) ? "" : "No secrets yet. Add one to get started.");
        message = "";
        int action = vault_run();
        if (vlt.locked) break;
        GtkTreeIter iter;
        GtkTreeModel *model;
        json_object *row = NULL;
        if (gtk_tree_selection_get_selected(gtk_tree_view_get_selection(GTK_TREE_VIEW(list)),&model,&iter))
            gtk_tree_model_get(model,&iter,3,&row,-1);
        gboolean changed = FALSE;
        if (action == V_REKEY) {
            if (vault_setup(TRUE)) { changed = TRUE; message = "Vault password changed."; }
        } else if (action == V_ACCESS) vault_access();
        else if (action == V_RELOAD) changed = TRUE;
        else if (action == V_ADD) changed = vault_form(NULL,FALSE,NULL);
        else if (!row) message = "Choose a secret first.";
        else if (action == V_EXPORT) vault_export();
        else if (action == V_DELETE) changed = vault_delete(row);
        else if (action == V_EDIT || action == V_SHOW || action == V_COPY || action == V_DUPLICATE) {
            const char *name = strfield(row,"name");
            const char *verb = action == V_EDIT ? "Edit" : action == V_SHOW ? "Show" : action == V_COPY ? "Copy" : "Duplicate";
            g_autofree char *title = g_strdup_printf("%s %s",verb,name);
            if (!vault_confirm(title)) continue;
            json_object *plain = vault_value(row);
            if (!plain) { message = "Could not read the secret. Refresh or unlock the vault again."; continue; }
            if (action == V_EDIT || action == V_DUPLICATE) changed = vault_form(row,action == V_DUPLICATE,plain);
            else if (action == V_SHOW) vault_show(name,strfield(plain,"value"),FALSE);
            else message = vault_copy(strfield(plain,"value")) ? "Copied. Clipboard managers may retain copies." : "Could not copy.";
            json_object_put(plain);
        }
        if (changed && !vault_reload()) {
            if (!vlt.locked) feedback("Could not reload secret names. Open the vault again.");
            break;
        }
    }
done:
    if (vlt.idle) g_source_remove(vlt.idle);
    OPENSSL_cleanse(&vlt.active,sizeof vlt.active);
    gtk_widget_destroy(vlt.dialog);
    json_object_put(vlt.info);
    json_object_put(vlt.rows);
    g_free(vlt.project);
    memset(&vlt,0,sizeof vlt);
}
