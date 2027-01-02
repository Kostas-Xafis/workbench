// GLib, GTK and json-c bindings for the Blood event loop. GTK callbacks
// enqueue events rather than calling back into a suspended Blood stack.
#include "session.h"
#include "surface.h"
#include "desktop.h"
#include "transfers.h"
#include "updates.h"
#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <glib/gstdio.h>
#include <math.h>
#include <signal.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define ORIGIN "http://127.0.0.1:24812"
#define SNAP_LIMIT (8 * 1024 * 1024)
#define WIRE_LIMIT (32 * 1024 * 1024)
#define put json_object_object_add
#define ref json_object_get
#define string json_object_new_string
#define integer json_object_new_int64
#define boolean json_object_new_boolean
#define number json_object_get_int64
#define truth json_object_get_boolean

GtkWidget *host_window;
const char *host_dir, *host_exe, *host_profile, *host_origin;
double host_level = 1.;
static GtkWidget *image, *viewport;
static char *preferences, *snapshot, *session_id, *failure, *upgrade;
static int mode, width, height;
static gboolean hidden, quitting, restarting, minimized, capturing;
static gint64 context, sequence, create_id, attach_id;
static guint startup, timer, writer;
static GByteArray *output;
static gboolean large_output;
typedef struct { guint source; GString *buffer; } Reader;
static Reader browser_reader, gateway_reader;
static Json *request, *args, *params;
static Reply reply;
static GQueue pending = G_QUEUE_INIT;

typedef struct {
    char *name;
    Json *data;
} Event;

static void enqueue(const char *name, Json *value) {
    if (pending.length >= 1024) {
        json_object_put(value);
        if (!failure) failure = g_strdup("The desktop event queue overflowed.");
        quitting = TRUE;
        return;
    }
    Event *event = g_new(Event,1);
    *event = (Event){g_strdup(name),value};
    g_queue_push_tail(&pending,event);
}

static void fail(const char *text) {
    if (!failure) failure = g_strdup(text);
    quitting = TRUE;
}
void wb_fail(const char *text, size_t n) {
    g_autofree char *reason = g_strndup(text,n);
    fail(reason);
}
void host_quit(void) { quitting = TRUE; }
gboolean host_upgrade(const char *exe) {
    if (!desk_upgrade(exe)) return FALSE;
    upgrade = g_strdup(exe);
    quitting = TRUE;
    return TRUE;
}
static gboolean stop_signal(gpointer unused) { host_quit(); return G_SOURCE_REMOVE; }
static gboolean timeout(gpointer unused) {
    startup = 0;
    fail("No frame received from Blood Browser.");
    return G_SOURCE_REMOVE;
}
gboolean host_write(const char *path, const char *data) {
    g_autofree char *dir = g_path_get_dirname(path);
    if (g_mkdir_with_parents(dir,0700)) return FALSE;
    return g_file_set_contents_full(path,data,-1,G_FILE_SET_CONTENTS_CONSISTENT,0600,NULL)
        && g_chmod(path,0600) == 0;
}

static gboolean flush(int fd, GIOCondition condition, gpointer unused) {
    ssize_t n = write(fd,output->data,output->len);
    if (n > 0) g_byte_array_remove_range(output,0,n);
    else if (errno != EAGAIN && errno != EINTR) fail("Browser input pipe closed.");
    if (!quitting && output->len) return G_SOURCE_CONTINUE;
    if (large_output) {
        g_byte_array_unref(output);
        output = g_byte_array_new();
        large_output = FALSE;
    }
    writer = 0;
    return G_SOURCE_REMOVE;
}
void host_send(const char *method, Json *data) {
    if (quitting) { json_object_put(data); return; }
    if (!strcmp(method,"Page.startScreencast")) {
        capturing = TRUE;
        if (!data) data = json_object_new_object();
        surface_offer(data);
    }
    if (!strcmp(method,"Page.stopScreencast")) capturing = FALSE;
    Json *msg = json_object_new_object();
    put(msg,"id",integer(++sequence));
    put(msg,"method",string(method));
    put(msg,"params",data ? data : json_object_new_object());
    if (session_id) put(msg,"sessionId",string(session_id));
    if (!strcmp(method,"Target.createTarget")) create_id = sequence;
    if (!strcmp(method,"Target.attachToTarget")) attach_id = sequence;
    const char *wire = js(msg);
    size_t size = strlen(wire)+1;
    if (output->len + size > WIRE_LIMIT) fail("Browser input queue full.");
    else {
        g_byte_array_append(output,(const guint8 *)wire,size);
        if (output->len > 2 * 1024 * 1024) large_output = TRUE;
        // A wheel tick runs just before GTK paints. Start the next render
        // now, overlapping that paint. The pipe is nonblocking.
        if (!writer && (!strcmp(method, "Input.dispatchMouseEvent") ||
                        !strcmp(method, "Page.screencastFrameAck"))) flush(engine.input, 0, NULL);
        if (output->len && !writer) writer = g_unix_fd_add(engine.input,G_IO_OUT,flush,NULL);
    }
    json_object_put(msg);
}
void wb_send(const char *method, size_t m, const char *data, size_t n) {
    g_autofree char *name = g_strndup(method,m);
    g_autofree char *json = g_strndup(data,n);
    host_send(name,json_tokener_parse(json));
}
static void send_string(const char *method,const char *key,const char *text) {
    Json *data = json_object_new_object();
    put(data,key,string(text));
    host_send(method,data);
}
void host_insert(const char *text) { send_string("Input.insertText","text",text); }

static void message(Json *msg) {
    Json *err = jget(msg,"error");
    if (err) {
        const char *reason = jstr(err,"message");
        if (number(jget(err,"code")) == -32000 && strstr(reason,"Cannot find context")) return;
        return fail(reason);
    }
    gint64 id = number(jget(msg,"id"));
    if (create_id && id == create_id) {
        create_id = 0;
        enqueue("created",ref(jget(msg,"result")));
    } else if (attach_id && id == attach_id) {
        attach_id = 0;
        enqueue("attached",ref(jget(msg,"result")));
    } else if (session_id && !strcmp(jstr(msg,"sessionId"),session_id)) {
        const char *method = jstr(msg,"method");
        if (g_str_has_prefix(method,"Page.") || g_str_has_prefix(method,"Runtime.") ||
            g_str_has_prefix(method,"Inspector."))
            enqueue(method,ref(jget(msg,"params")));
    }
}

static gboolean receive(int fd, GIOCondition condition, gpointer user) {
    Reader *reader = user;
    GString *buffer = reader->buffer;
    char data[65536];
    ssize_t size = read(fd,data,sizeof data);
    if (size < 0 && (errno == EAGAIN || errno == EINTR)) return G_SOURCE_CONTINUE;
    gboolean board = fd == gateway.output;
    if (size <= 0) {
        if (board) enqueue("gateway",NULL);
        else fail("Browser output pipe closed.");
        return G_SOURCE_REMOVE;
    }
    for (char *p = data; p < data + size;) {
        char *end = memchr(p,board ? '\n' : 0,data+size-p);
        g_string_append_len(buffer,p,(end ? end : data+size)-p);
        if (buffer->len > (board ? 8192 : WIRE_LIMIT)) {
            fail("Oversized desktop message.");
            return G_SOURCE_REMOVE;
        }
        if (!end) break;
        Json *obj = json_tokener_parse(buffer->str);
        if (!json_object_is_type(obj,json_type_object)) {
            json_object_put(obj);
            fail("Invalid desktop message.");
            return G_SOURCE_REMOVE;
        }
        if (board) enqueue("gateway",obj);
        else { message(obj); json_object_put(obj); }
        if (buffer->allocated_len > 2 * 1024 * 1024) {
            g_string_free(buffer,TRUE);
            reader->buffer = buffer = g_string_new(NULL);
        } else g_string_truncate(buffer,0);
        p = end+1;
    }
    return G_SOURCE_CONTINUE;
}
static void release_reader(gpointer data) {
    Reader *reader = data;
    reader->source = 0;
    g_string_free(reader->buffer,TRUE);
}
static void watch(int fd, Reader *reader) {
    int flags = fcntl(fd,F_GETFL);
    if (flags < 0 || fcntl(fd,F_SETFL,flags|O_NONBLOCK) < 0) return fail("Cannot open desktop pipe.");
    if (reader) {
        reader->buffer = g_string_new(NULL);
        reader->source = g_unix_fd_add_full(G_PRIORITY_DEFAULT,fd,G_IO_IN|G_IO_HUP|G_IO_ERR,
                                            receive,reader,release_reader);
    }
}

uint64_t wb_next(char *dest,size_t cap) {
    json_object_put(request);
    json_object_put(params);
    params = request = args = NULL;
    while (!quitting && g_queue_is_empty(&pending)) g_main_context_iteration(NULL,TRUE);
    if (quitting) return 0;
    Event *event = g_queue_pop_head(&pending);
    params = event->data;
    size_t n = MIN(cap,strlen(event->name));
    memcpy(dest,event->name,n);
    g_free(event->name);
    g_free(event);
    return n;
}
void wb_attach(void) {
    Json *options = json_object_new_object();
    put(options,"targetId",ref(jget(params,"targetId")));
    put(options,"flatten",boolean(TRUE));
    host_send("Target.attachToTarget",options);
}
void wb_session(void) {
    session_id = g_strdup(jstr(params,"sessionId"));
    if (!*session_id) fail("Could not attach to browser session.");
}
void wb_navigate(void) { send_string("Page.navigate","url",host_profile ? ORIGIN "/" : ORIGIN "/#inbox"); }

static char *read_limited(const char *path,gsize limit) {
    struct stat st;
    char *data = NULL;
    if (path && !g_lstat(path,&st) && S_ISREG(st.st_mode) && st.st_size >= 0 &&
        (gsize)st.st_size <= limit) g_file_get_contents(path,&data,NULL,NULL);
    return data;
}
static char *script(const char *name) {
    g_autofree char *path = g_build_filename(host_dir,name,NULL);
    return read_limited(path,1024*1024);
}
void wb_install(void) {
    g_autofree char *bridge = script("bridge.js");
    g_autofree char *transfer = script("transfers.js");
    g_autofree char *report = script("report-transfers.js");
    if (!bridge || !transfer || !report) return fail("Missing desktop bridge.");
    g_autofree char *saved = read_limited(preferences,2*1024*1024);
    Json *prefs = saved ? json_tokener_parse(saved) : NULL;
    GString *source = g_string_new(report);
    g_string_append_c(source,'\n');
    g_string_append(source,bridge);
    g_string_replace(source,"/*TRANSFERS*/",transfer,1);
    g_string_replace(source,"/*PROFILE*/false",host_profile ? "true" : "false",1);
    g_string_replace(source,"/*PREFERENCES*/{}",json_object_is_type(prefs,json_type_object) ? js(prefs) : "{}",1);
    send_string("Page.addScriptToEvaluateOnNewDocument","source",source->str);
    g_string_free(source,TRUE);
    json_object_put(prefs);
}

uint64_t wb_metadata(char *dest,size_t cap) {
    const char *json = js(params);
    size_t n = strlen(json);
    if (n > cap) return 0;
    memcpy(dest,json,n);
    return n;
}
void wb_bind(int64_t id) {
    context = id;
    if (!context) input_cancel_move();
}
void wb_invalidate(void) {
    if (context && context == number(jget(params,"executionContextId"))) wb_bind(0);
}
gint64 host_context(void) { return context; }
gboolean host_current(Reply r) { return context && context == r.context && !quitting; }
void host_eval(const char *script) {
    if (!context) return;
    Json *options = json_object_new_object();
    put(options,"expression",string(script));
    put(options,"contextId",integer(context));
    host_send("Runtime.evaluate",options);
}
void host_go(const char *target) {
    Json *quoted = string(target);
    g_autofree char *script = g_strdup_printf("location.hash=%s",js(quoted));
    host_eval(script);
    json_object_put(quoted);
}
void host_emit(const char *name, Json *value) {
    Json *quoted = string(name);
    g_autofree char *script = g_strdup_printf("window.wbEvent?.(%s,%s)",js(quoted),js(value));
    host_eval(script);
    json_object_put(quoted);
    json_object_put(value);
}
static void respond(Reply r,gboolean success,Json *value) {
    if (host_current(r)) {
        g_autofree char *script = g_strdup_printf("window.wbReply?.(%"G_GINT64_FORMAT",%s,%s)",
            r.id,success ? "true" : "false",js(value));
        host_eval(script);
    }
    json_object_put(value);
}
void host_reply(Reply r,Json *value) { respond(r,TRUE,value); }
void host_reject(Reply r,const char *error) { respond(r,FALSE,string(error)); }

uint64_t wb_request(char *dest, size_t cap) {
    if (!context || number(jget(params,"executionContextId")) != context ||
        strcmp(jstr(params,"name"),"wbNative")) return 0;
    request = json_tokener_parse(jstr(params,"payload"));
    if (!json_object_is_type(jget(request,"id"),json_type_int)) return 0;
    reply = (Reply){context,number(jget(request,"id"))};
    args = jget(request,"args");
    const char *name = jstr(request,"command");
    size_t n = strlen(name);
    if (!n || n > cap || !json_object_is_type(args,json_type_object) ||
        n != (size_t)json_object_get_string_len(jget(request,"command"))) {
        host_reject(reply,"Invalid desktop command.");
        return 0;
    }
    memcpy(dest,name,n);
    return n;
}
int wb_flag(const char *key,size_t n) {
    g_autofree char *name = g_strndup(key,n);
    Json *value;
    if (!json_object_object_get_ex(args,name,&value)) return -1;
    return truth(value) ? 1 : 0;
}
int wb_gesture(void) { return transfer_require(); }
void wb_reply(void) { host_reply(reply,NULL); }
void wb_reject(const char *message,size_t n) {
    g_autofree char *error = g_strndup(message,n);
    host_reject(reply,error);
}
void wb_desktop(void) { desk_command(jstr(request,"command"),args,reply); }
void wb_transfers(void) { transfer_command(jstr(request,"command"),args,reply); }
void wb_updates(void) { updates_command(jstr(request,"command"),args,reply); }
void wb_info(void) {
    Json *info = json_object_new_object();
    const char *fields[] = {"version","port","server",NULL};
    for (int i=0; fields[i]; i++) put(info,fields[i],ref(jget(host_info,fields[i])));
    host_reply(reply,info);
}
void wb_count(void) {
    Json *count = jget(args,"count");
    if (count && !json_object_is_type(count,json_type_int)) return host_reject(reply,"Invalid counter.");
    desk_count(count ? MAX(0,json_object_get_int(count)) : -1);
    wb_reply();
}
void wb_cache(void) {
    if (!snapshot) return host_reject(reply,"No persistent profile.");
    if (!strcmp(jstr(request,"command"),"snapshot_read")) {
        struct stat st;
        if (g_lstat(snapshot,&st) == 0) {
            double age = difftime(time(NULL),st.st_mtime);
            g_autofree char *text = age >= 0 && age < 14*86400 ? read_limited(snapshot,SNAP_LIMIT) : NULL;
            if (text) return host_reply(reply,string(text));
            g_unlink(snapshot);
        }
    } else {
        const char *data = jstr(args,"data");
        if (*data && strlen(data) <= SNAP_LIMIT) {
            if (!host_write(snapshot,data)) return host_reject(reply,"Cannot save desktop cache.");
        } else if (g_unlink(snapshot) && errno != ENOENT) return host_reject(reply,"Cannot clear desktop cache.");
    }
    wb_reply();
}
void wb_preferences(void) {
    if (preferences && strlen(js(args)) < 2*1024*1024) {
        Json *values = json_object_new_object();
        json_object_object_foreach(args,key,value) {
            if (g_str_has_prefix(key,"wb.") && json_object_is_type(value,json_type_string)) put(values,key,ref(value));
        }
        gboolean ok = host_write(preferences,js(values));
        json_object_put(values);
        if (!ok) return host_reject(reply,"Cannot save desktop preferences.");
    }
    wb_reply();
}

int wb_visible(void) { return !minimized && gtk_widget_get_mapped(host_window); }
int wb_active(void) { return gtk_window_is_active(GTK_WINDOW(host_window)); }
void wb_visibility(void) {
    host_eval(wb_visible() ? "window.wbVisible?.(true)" : "window.wbVisible?.(false)");
    host_eval(wb_active() ? "window.wbFocus?.(true)" : "window.wbFocus?.(false)");
    if (!wb_visible()) {
        surface_set(NULL);
        gtk_image_clear(GTK_IMAGE(image));
    }
}
static void visibility(GtkWidget *widget, gpointer unused) { enqueue("visibility",NULL); }
static void focus(GObject *widget, GParamSpec *spec, gpointer unused) { enqueue("visibility",NULL); }
static gboolean state(GtkWidget *widget,GdkEventWindowState *event,gpointer data) {
    if (event->changed_mask & GDK_WINDOW_STATE_ICONIFIED) {
        minimized = (event->new_window_state & GDK_WINDOW_STATE_ICONIFIED) != 0;
        enqueue("visibility",NULL);
    }
    return FALSE;
}
static void resize(GtkWidget *area,GtkAllocation *allocation,gpointer unused) {
    if (width == allocation->width && height == allocation->height) return;
    width = allocation->width;
    height = allocation->height;
    enqueue("resize",NULL);
}
void host_zoom(double level) {
    host_level = level;
    enqueue("resize",NULL);
}
void wb_metrics(void) {
    if (width < 1 || height < 1) return;
    Json *data = json_object_new_object();
    put(data,"width",integer(lround(width/host_level)));
    put(data,"height",integer(lround(height/host_level)));
    put(data,"deviceScaleFactor",json_object_new_double(host_level));
    put(data,"mobile",boolean(FALSE));
    host_send("Emulation.setDeviceMetricsOverride",data);
}
static gboolean pause_capture(gpointer unused) {
    timer = 0;
    enqueue("sleep",NULL);
    return G_SOURCE_REMOVE;
}
void wb_timer(int ms) {
    if (timer) g_clear_handle_id(&timer,g_source_remove);
    if (ms > 0) timer = g_timeout_add(ms,pause_capture,NULL);
}
void wb_frame(int show) {
    gboolean retry = FALSE;
    if (jget(params,"wbSurfaceV1")) {
        gboolean stale;
        g_autoptr(GdkPixbuf) pixels = surface_read(params,&stale);
        if ((!pixels && !stale) || (pixels && show && !surface_set(pixels))) {
            // Restart with the mandatory PNG format if the optional surface
            // cannot be mapped. Never wake a deliberately suspended stream.
            surface_close();
            retry = capturing;
        } else if (pixels && show) {
            if (gtk_image_get_storage_type(GTK_IMAGE(image)) != GTK_IMAGE_EMPTY)
                gtk_image_clear(GTK_IMAGE(image));
            gtk_widget_queue_draw(viewport);
        }
    } else if (show) {
        gsize n = 0;
        g_autofree guchar *png = g_base64_decode(jstr(params,"data"),&n);
        g_autoptr(GdkPixbufLoader) loader = gdk_pixbuf_loader_new_with_type("png",NULL);
        if (!loader) return fail("GTK cannot decode PNG frames.");
        gboolean valid = gdk_pixbuf_loader_write(loader,png,n,NULL);
        if (!gdk_pixbuf_loader_close(loader,NULL) || !valid) return fail("Invalid browser frame.");
        surface_set(NULL);
        gtk_image_set_from_pixbuf(GTK_IMAGE(image),gdk_pixbuf_loader_get_pixbuf(loader));
    }
    Json *ack = json_object_new_object();
    put(ack,"sessionId",ref(jget(params,"sessionId")));
    host_send("Page.screencastFrameAck",ack);
    if (retry) {
        host_send("Page.stopScreencast",NULL);
        host_send("Page.startScreencast",json_tokener_parse("{\"format\":\"png\"}"));
    } else if (startup) g_clear_handle_id(&startup,g_source_remove);
}

void host_lan(gboolean enabled) {
    const char *line = enabled ? "{\"lan\":true}\n" : "{\"lan\":false}\n";
    if (write(gateway.input,line,strlen(line)) != (ssize_t)strlen(line)) fail("Gateway unavailable.");
}
int wb_control(void) {
    if (!params) { fail("Lost the connection to the desktop gateway."); return 2; }
    if (truth(jget(params,"changed"))) {
        if (snapshot && g_unlink(snapshot) && errno != ENOENT) g_warning("Could not remove previous board cache.");
        context = 0;
        if (truth(jget(params,"switching"))) {
            hidden = !gtk_widget_get_visible(host_window);
            surface_set(NULL);
            gtk_image_clear(GTK_IMAGE(image));
            gtk_widget_hide(host_window);
            return 1;
        }
        if (truth(jget(params,"restart"))) restarting = TRUE;
        else fail(jstr(params,"error"));
        return 2;
    }
    if (jget(params,"server")) put(host_info,"server",ref(jget(params,"server")));
    if (jget(params,"lan") || jget(params,"server")) desk_lan(truth(jget(params,"lan")));
    if (jget(params,"error")) {
        g_autofree char *toast = g_strdup_printf("toast(%s)",js(jget(params,"error")));
        host_eval(toast);
    }
    return 0;
}

int wb_open(int requested_mode, int start_hidden) {
    mode = requested_mode;
    hidden = start_hidden;
    signal(SIGPIPE,SIG_IGN);
    host_exe = g_file_read_link("/proc/self/exe",NULL);
    if (!host_exe) { fail("Cannot find the desktop package."); return -1; }
    host_dir = g_path_get_dirname(host_exe);
    if (mode == -2 || mode == -3) {
        if (!desk_launcher(mode == -2)) return 0;
        fail("Could not update the desktop shortcut.");
        return -1;
    }
    if (!gtk_init_check(NULL,NULL)) { fail("A graphical desktop is required."); return -1; }
    if (mode == -1) {
        host_profile = g_build_filename(g_get_user_config_dir(),"workbench-browser",NULL);
        if (desk_existing(hidden)) return 0;
    }
    g_autoptr(GError) error = NULL;
    if (!session_start(mode,&error)) {
        fail(error ? error->message : "Could not start desktop session.");
        return -1;
    }
    host_origin = jstr(host_info,"origin");
    if (host_profile) {
        const char *profile = jstr(host_info,"profile");
        g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,*profile ? profile : host_origin,-1);
        preferences = g_strdup_printf("%s/%s.json",host_profile,hash);
        snapshot = g_strdup_printf("%s/%s.kept",host_profile,hash);
    }
    output = g_byte_array_new();
    watch(gateway.output,&gateway_reader);
    watch(engine.output,&browser_reader);
    watch(engine.input,NULL);
    g_unix_signal_add(SIGINT,stop_signal,NULL);
    g_unix_signal_add(SIGTERM,stop_signal,NULL);
    startup = g_timeout_add_seconds(15,timeout,NULL);
    return quitting ? -1 : 1;
}
void wb_mount(GtkWidget *window, GtkWidget *area, GtkWidget *surface) {
    image = surface;
    viewport = area;
    g_signal_connect(area, "draw", G_CALLBACK(surface_draw), NULL);
    host_window = window;
    g_autofree char *port = g_strdup_printf("Local port %d",mode);
    const char *label = mode > 0 ? port : !mode ? "Temporary demo" :
        truth(jget(host_info,"cloud")) ? "Live board" : "Local board";
    g_autofree char *title = g_strdup_printf("Workbench · Blood Browser · %s",label);
    gtk_window_set_title(GTK_WINDOW(window),title);
    gtk_widget_set_halign(image,GTK_ALIGN_START);
    gtk_widget_set_valign(image,GTK_ALIGN_START);
    g_signal_connect(area,"size-allocate",G_CALLBACK(resize),NULL);
    g_signal_connect(window,"map",G_CALLBACK(visibility),NULL);
    g_signal_connect(window,"unmap",G_CALLBACK(visibility),NULL);
    g_signal_connect(window,"notify::is-active",G_CALLBACK(focus),NULL);
    g_signal_connect(window,"window-state-event",G_CALLBACK(state),NULL);
    input_init(area);
    transfer_init();
    desk_init(hidden);
    updates_init();
}
int wb_close(void) {
    quitting = TRUE;
    input_cancel_move();
    if (host_window) {
        updates_close();
        transfer_close();
        desk_close();
        gtk_widget_hide(host_window);
    }
    // The error dialog runs a nested GTK loop. Detach all pipe watches
    // before closing their descriptors, which could be reused by the dialog.
    g_clear_handle_id(&startup,g_source_remove);
    g_clear_handle_id(&timer,g_source_remove);
    g_clear_handle_id(&writer,g_source_remove);
    g_clear_handle_id(&browser_reader.source,g_source_remove);
    g_clear_handle_id(&gateway_reader.source,g_source_remove);
    g_clear_pointer(&output,g_byte_array_unref);
    session_stop();
    if (failure) {
        g_printerr("Could not open Workbench: %s\n",failure);
        if (!host_profile || !gdk_display_get_default()) return 1;
        GtkWidget *dialog = gtk_message_dialog_new(NULL,GTK_DIALOG_MODAL,GTK_MESSAGE_ERROR,
            GTK_BUTTONS_NONE,"Could not open Workbench");
        gtk_message_dialog_format_secondary_text(GTK_MESSAGE_DIALOG(dialog),"%s",failure);
        gtk_dialog_add_buttons(GTK_DIALOG(dialog),"Close",GTK_RESPONSE_CLOSE,"Retry",GTK_RESPONSE_OK,NULL);
        restarting = gtk_dialog_run(GTK_DIALOG(dialog)) == GTK_RESPONSE_OK;
        gtk_widget_destroy(dialog);
        if (!restarting) return 1;
    }
    if (restarting || upgrade) {
        const char *exe = upgrade ? upgrade : host_exe;
        execl(exe,exe,"--live",hidden ? "--hidden" : NULL,(char *)NULL);
        g_printerr("Cannot relaunch Workbench: %s\n",g_strerror(errno));
        return 1;
    }
    return 0;
}
