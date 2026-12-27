// Disposable report reader. It has no board credentials, cookies or API URLs.
// Only the top frame's isolated script world can contact the native handler.
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <json-c/json.h>
#include <stdio.h>
#include <string.h>

static GtkWidget *window, *versions, *zoom, *newer, *status, *share, *popup, *sharing;
static WebKitWebView *view;
static int version, generation, latest, scale = 4;
static gboolean updating;
static guint poll;
static const char world[] = "WorkbenchReport";
static const int levels[] = {50,67,80,90,100,110,125,150,175,200};
#define field(obj,key) json_object_object_get((obj),(key))
#define number(obj,key) json_object_get_int(field((obj),(key)))
static const char *text(json_object *obj, const char *key) {
    const char *s = json_object_get_string(field(obj,key));
    return s ? s : "";
}
static void send_message(const char *type, json_object *msg) {
    if (!msg) msg = json_object_new_object();
    json_object_object_add(msg,"type",json_object_new_string(type));
    puts(json_object_to_json_string_ext(msg,JSON_C_TO_STRING_PLAIN));
    fflush(stdout);
    json_object_put(msg);
}
static GtkWidget *add(GtkWidget *box, GtkWidget *child, gboolean expand) {
    gtk_box_pack_start(GTK_BOX(box),child,expand,TRUE,0);
    return child;
}
static GtkWidget *control(GtkWidget *box, const char *label, GCallback fn, gpointer arg) {
    GtkWidget *b = add(box,gtk_button_new_with_label(label),FALSE);
    g_signal_connect_swapped(b,"clicked",fn,arg);
    return b;
}
static void message(const char *s) {
    gtk_label_set_text(GTK_LABEL(status),s);
    gtk_widget_set_tooltip_text(status,s);
    gtk_widget_set_visible(status,*s != 0);
}
static void set_zoom(gpointer increment) {
    int step = GPOINTER_TO_INT(increment);
    scale = step ? CLAMP(scale + step,0,(int)G_N_ELEMENTS(levels)-1) : 4;
    g_autofree char *percent = g_strdup_printf("%d%%",levels[scale]);
    gtk_button_set_label(GTK_BUTTON(zoom),percent);
    webkit_web_view_set_zoom_level(view,levels[scale]/100.0);
}
static gboolean reader_scroll(GtkWidget *widget, GdkEventScroll *e, gpointer unused) {
    if (!(e->state & GDK_CONTROL_MASK)) return FALSE;
    if (e->direction == GDK_SCROLL_UP || e->delta_y < 0) set_zoom(GINT_TO_POINTER(1));
    else if (e->direction == GDK_SCROLL_DOWN || e->delta_y > 0) set_zoom(GINT_TO_POINTER(-1));
    return TRUE;
}
static void load(int n) {
    if (n <= 0) return;
    json_object *msg = json_object_new_object();
    json_object_object_add(msg,"version",json_object_new_int(n));
    send_message("version",msg);
    message("Loading report…");
}
static void switch_version(GtkComboBox *box, gpointer unused) {
    const char *id = gtk_combo_box_get_active_id(box);
    if (!updating && id) load(atoi(id));
}
static void reload(void) { load(version); }
static void show_newer(void) { load(latest); }
static gboolean key(GtkWidget *widget, GdkEventKey *k, gpointer unused) {
    if (!(k->state & GDK_CONTROL_MASK)) return FALSE;
    switch (gdk_keyval_to_lower(k->keyval)) {
        case GDK_KEY_plus: case GDK_KEY_equal: set_zoom(GINT_TO_POINTER(1)); break;
        case GDK_KEY_minus: set_zoom(GINT_TO_POINTER(-1)); break;
        case GDK_KEY_0: set_zoom(NULL); break;
        case GDK_KEY_r: reload(); break;
        case GDK_KEY_w: case GDK_KEY_q: gtk_widget_destroy(window); break;
        default: return FALSE;
    }
    return TRUE;
}

// The untrusted page is assigned as srcdoc, never interpolated into script.
// The host installs one fresh frame per version and drops late replies.
static const char script[] =
    "const m = JSON.parse(data);"
    "if (m.type === 'page') {"
    " const f = document.createElement('iframe');"
    " f.sandbox = 'allow-scripts allow-modals allow-downloads';"
    " f.style = 'position:fixed;inset:0;border:none;width:100%;height:100%';"
    " f.title = 'Report'; f.srcdoc = m.html;"
    " window.onmessage = e => {"
    "   const v = e.data;"
    "   if (e.source !== f.contentWindow || e.origin !== 'null' || v?.wb !== 1 || !Number.isSafeInteger(v.id)) return;"
    "   webkit.messageHandlers.reader.postMessage({id:v.id,report:v.report,method:v.method,args:v.args});"
    " };"
    " document.body.replaceChildren(f);"
    "} else {"
    " document.querySelector('iframe')?.contentWindow.postMessage({wb:1,...m},'*');"
    "}";
static void done(GObject *source, GAsyncResult *result, gpointer unused) {
    g_autoptr(GError) error = NULL;
    g_autoptr(JSCValue) value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source),result,&error);
    if (error) message(error->message);
}
static void dispatch(json_object *msg) {
    GVariantDict dict;
    g_variant_dict_init(&dict,NULL);
    g_variant_dict_insert(&dict,"data","s",json_object_to_json_string_ext(msg,JSON_C_TO_STRING_PLAIN));
    g_autoptr(GVariant) args = g_variant_ref_sink(g_variant_dict_end(&dict));
    webkit_web_view_call_async_javascript_function(view,script,-1,args,world,NULL,NULL,done,NULL);
}
static void bridge(WebKitUserContentManager *manager, WebKitJavascriptResult *result, gpointer unused) {
    g_autofree char *json = jsc_value_to_json(webkit_javascript_result_get_js_value(result),0);
    if (!json) return;
    json_object *call = json_tokener_parse(json);
    if (!json_object_is_type(call,json_type_object)) { json_object_put(call); return; }
    json_object_object_add(call,"version",json_object_new_int(version));
    json_object_object_add(call,"generation",json_object_new_int(generation));
    send_message("call",call);
}
static gboolean policy(WebKitWebView *web, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer data) {
    if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) return FALSE;
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION &&
        (!strcmp(uri,"about:blank") || !strcmp(uri,"about:srcdoc") || g_str_has_prefix(uri,"about:srcdoc#"))) return FALSE;
    webkit_policy_decision_ignore(decision);
    if (webkit_navigation_action_is_user_gesture(action)) message("External navigation is disabled inside reports.");
    return TRUE;
}
static gboolean tick(gpointer data) {
    if (version && gtk_widget_get_visible(window)) send_message("refresh",NULL);
    return G_SOURCE_CONTINUE;
}
static void loaded(WebKitWebView *web, WebKitLoadEvent event, gpointer data) {
    if (event == WEBKIT_LOAD_FINISHED && !version) send_message("ready",NULL);
}
static void update_latest(int v) {
    latest = v;
    g_autofree char *caption = g_strdup_printf("Show v%d",latest);
    gtk_button_set_label(GTK_BUTTON(newer),caption);
    gtk_widget_set_visible(newer,latest > version);
}
static void show_page(json_object *msg) {
    version = number(msg,"version");
    ++generation;
    json_object *info = field(msg,"info"), *list = field(info,"versions");
    updating = TRUE;
    gtk_window_set_title(GTK_WINDOW(window),text(info,"title"));
    gtk_combo_box_text_remove_all(GTK_COMBO_BOX_TEXT(versions));
    for (size_t i = 0; i < json_object_array_length(list); i++) {
        json_object *row = json_object_array_get_idx(list,i);
        g_autofree char *label = g_strdup_printf("v%d · %s UTC%s",number(row,"n"),text(row,"at"),
            number(row,"n") == number(info,"version") ? "  (latest)" : "");
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(versions),text(row,"n"),label);
    }
    gtk_combo_box_set_active_id(GTK_COMBO_BOX(versions),text(msg,"version"));
    updating = FALSE;
    update_latest(number(info,"version"));
    gtk_widget_set_visible(share,number(msg,"local"));
    message("");
    dispatch(msg);
}

static void share_request(gpointer action) {
    json_object *msg = json_object_new_object();
    json_object_object_add(msg,"action",json_object_new_string(action));
    if (!strcmp(action,"start")) {
        GtkComboBox *hours = g_object_get_data(G_OBJECT(popup),"hours");
        json_object_object_add(msg,"hours",json_object_new_int(atoi(gtk_combo_box_get_active_id(hours))));
    }
    gtk_widget_set_sensitive(sharing,FALSE);
    send_message("sharing",msg);
}
static gboolean poll_share(gpointer data) {
    poll = 0;
    if (gtk_widget_get_visible(popup)) share_request("status");
    return G_SOURCE_REMOVE;
}
static void show_share(void) {
    gtk_popover_popup(GTK_POPOVER(popup));
    share_request("status");
}
static void share_label(const char *s) {
    GtkLabel *l = GTK_LABEL(add(sharing,gtk_label_new(s),FALSE));
    gtk_label_set_line_wrap(l,TRUE);
    gtk_label_set_max_width_chars(l,43);
    gtk_label_set_xalign(l,0);
    gtk_label_set_selectable(l,TRUE);
}
static void copy_link(gpointer arg) {
    gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD),
        gtk_entry_get_text(GTK_ENTRY(arg)),-1);
}
static void render_share(json_object *msg) {
    gtk_widget_set_sensitive(sharing,TRUE);
    if (poll) { g_source_remove(poll); poll = 0; }
    GList *children = gtk_container_get_children(GTK_CONTAINER(sharing));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
    g_list_free(children);
    json_object *s = field(msg,"share"), *check = field(msg,"check");
    gboolean failed = !strcmp(text(s,"status"),"failed");
    if (s && !failed) {
        if (!strcmp(text(s,"status"),"starting")) share_label("Starting the public link…");
        else {
            gint64 end = json_object_get_int64(field(s,"expiresAt"));
            g_autoptr(GDateTime) time = g_date_time_new_from_unix_local(end/1000);
            g_autofree char *when = g_date_time_format(time,"%e %b %H:%M");
            g_autofree char *title = g_strdup_printf("Sharing v%d until %s",number(s,"version"),when);
            share_label(title);
            const char *qr = text(s,"qr");
            if (*qr) {
                g_autoptr(GInputStream) stream = g_memory_input_stream_new_from_data(qr,strlen(qr),NULL);
                g_autoptr(GdkPixbuf) pix = gdk_pixbuf_new_from_stream_at_scale(stream,180,180,TRUE,NULL,NULL);
                if (pix) add(sharing,gtk_image_new_from_pixbuf(pix),FALSE);
            }
            GtkWidget *url = add(sharing,gtk_entry_new(),FALSE);
            gtk_editable_set_editable(GTK_EDITABLE(url),FALSE);
            gtk_entry_set_text(GTK_ENTRY(url),text(s,"url"));
            control(sharing,"Copy link",G_CALLBACK(copy_link),url);
            if (end < json_object_get_int64(field(s,"maxAt")))
                control(sharing,"Extend by 1 hour",G_CALLBACK(share_request),"extend");
        }
        control(sharing,"Stop sharing",G_CALLBACK(share_request),"stop");
        if (!number(s,"reachable")) poll = g_timeout_add(1800,poll_share,NULL);
    } else {
        if (failed) share_label(text(s,"error"));
        if (!number(check,"ok")) {
            json_object *errors = field(check,"problems");
            if (errors) for (size_t i = 0; i < json_object_array_length(errors); i++)
                share_label(json_object_get_string(json_object_array_get_idx(errors,i)));
            control(sharing,"Check again",G_CALLBACK(share_request),"status");
        } else {
            g_autofree char *warning = g_strdup_printf("Anyone with the public link can read v%d of this report and the project items, notes and Git state it uses. Sharing continues until expiry or until you stop it.",version);
            share_label(warning);
            GtkWidget *hours = add(sharing,gtk_combo_box_text_new(),FALSE);
            int options[] = {1,2,4,8,12,24};
            int max = number(msg,"max") > 0 ? number(msg,"max") : 8;
            for (int i = 0; i < 6 && options[i] <= max; i++) {
                g_autofree char *id = g_strdup_printf("%d",options[i]);
                g_autofree char *label = g_strdup_printf("%d hour%s",options[i],i ? "s" : "");
                gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(hours),id,label);
            }
            g_autofree char *start = g_strdup_printf("%d",CLAMP(number(msg,"hours"),1,max));
            if (!gtk_combo_box_set_active_id(GTK_COMBO_BOX(hours),start))
                gtk_combo_box_set_active(GTK_COMBO_BOX(hours),0);
            g_object_set_data(G_OBJECT(popup),"hours",hours);
            control(sharing,"Start sharing",G_CALLBACK(share_request),"start");
        }
    }
    gtk_widget_show_all(sharing);
}

static gboolean incoming(GIOChannel *io, GIOCondition condition, gpointer data) {
    g_autofree char *line = NULL;
    GIOStatus state = g_io_channel_read_line(io,&line,NULL,NULL,NULL);
    if (state == G_IO_STATUS_AGAIN) return TRUE;
    if (state != G_IO_STATUS_NORMAL) { gtk_main_quit(); return FALSE; }
    json_object *msg = json_tokener_parse(line);
    const char *type = text(msg,"type");
    if (!strcmp(type,"present")) gtk_window_present(GTK_WINDOW(window));
    else if (!strcmp(type,"page")) show_page(msg);
    else if (!strcmp(type,"refresh")) {
        update_latest(number(msg,"latest"));
        json_object_object_add(msg,"event",json_object_new_string("refresh"));
        dispatch(msg);
    } else if (!strcmp(type,"result") && number(msg,"generation") == generation) dispatch(msg);
    else if (!strcmp(type,"sharing")) render_share(msg);
    else if (!strcmp(type,"error")) {
        message(text(msg,"error"));
        gtk_widget_set_sensitive(sharing,TRUE);
        gtk_popover_popdown(GTK_POPOVER(popup));
        updating = TRUE;
        g_autofree char *id = g_strdup_printf("%d",version);
        gtk_combo_box_set_active_id(GTK_COMBO_BOX(versions),id);
        updating = FALSE;
    }
    json_object_put(msg);
    return TRUE;
}

int main(int argc, char **argv) {
    if (!gtk_init_check(&argc,&argv)) return 2;
    window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_default_size(GTK_WINDOW(window),1120,740);
    gtk_window_set_title(GTK_WINDOW(window),"Workbench report");
    g_signal_connect(window,"destroy",G_CALLBACK(gtk_main_quit),NULL);
    g_signal_connect(window,"key-press-event",G_CALLBACK(key),NULL);
    GtkWidget *root = gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
    gtk_container_add(GTK_CONTAINER(window),root);
    GtkWidget *bar = add(root,gtk_box_new(GTK_ORIENTATION_HORIZONTAL,8),FALSE);
    gtk_container_set_border_width(GTK_CONTAINER(bar),10);
    versions = add(bar,gtk_combo_box_text_new(),TRUE);
    g_signal_connect(versions,"changed",G_CALLBACK(switch_version),NULL);
    newer = control(bar,"Show latest",G_CALLBACK(show_newer),NULL);
    control(bar,"−",G_CALLBACK(set_zoom),GINT_TO_POINTER(-1));
    zoom = control(bar,"100%",G_CALLBACK(set_zoom),NULL);
    control(bar,"+",G_CALLBACK(set_zoom),GINT_TO_POINTER(1));
    control(bar,"Reload",G_CALLBACK(reload),NULL);
    share = control(bar,"Share…",G_CALLBACK(show_share),NULL);
    popup = gtk_popover_new(share);
    sharing = gtk_box_new(GTK_ORIENTATION_VERTICAL,10);
    gtk_container_set_border_width(GTK_CONTAINER(sharing),14);
    gtk_container_add(GTK_CONTAINER(popup),sharing);
    gtk_widget_show(sharing);
    status = add(root,gtk_label_new("Loading report…"),FALSE);
    gtk_label_set_ellipsize(GTK_LABEL(status),PANGO_ELLIPSIZE_END);
    g_autoptr(WebKitWebContext) context = webkit_web_context_new_ephemeral();
    view = WEBKIT_WEB_VIEW(add(root,webkit_web_view_new_with_context(context),TRUE));
    g_signal_connect(view,"scroll-event",G_CALLBACK(reader_scroll),NULL);
    WebKitUserContentManager *manager = webkit_web_view_get_user_content_manager(view);
    g_signal_connect(manager,"script-message-received::reader",G_CALLBACK(bridge),NULL);
    if (!webkit_user_content_manager_register_script_message_handler_in_world(manager,"reader",world)) return 2;
    g_signal_connect(view,"decide-policy",G_CALLBACK(policy),NULL);
    g_signal_connect(view,"load-changed",G_CALLBACK(loaded),NULL);
    gtk_widget_show_all(window);
    gtk_widget_hide(share);
    gtk_widget_hide(newer);
    webkit_web_view_load_html(view,"<!doctype html><meta charset=utf-8><title>Workbench</title><body></body>",NULL);
    GIOChannel *channel = g_io_channel_unix_new(0);
    g_io_channel_set_encoding(channel,NULL,NULL);
    g_io_channel_set_flags(channel,G_IO_FLAG_NONBLOCK,NULL);
    g_io_add_watch(channel,G_IO_IN | G_IO_ERR | G_IO_HUP,incoming,NULL);
    g_io_channel_unref(channel);
    g_timeout_add_seconds(10,tick,NULL);
    gtk_main();
    return 0;
}
