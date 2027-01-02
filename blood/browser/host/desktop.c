// GTK and session bus bindings for the Blood window. All callbacks run on its main loop.
#include "desktop.h"
#include <dlfcn.h>
#include <glib/gstdio.h>
#include <stdlib.h>
#include <string.h>

#define APP "workbench-browser"
#define MARKER "X-Workbench-Browser=true"
#define TITLE "Workbench · Blood Browser"
#define NOTIFY "org.freedesktop.Notifications"
#define NOTIFY_PATH "/org/freedesktop/Notifications"

static GApplication *instance;
static gboolean waiting, ready;
static char *icon, *settings, *badges;
static GtkWidget *titlebar;
static int width, height;
static const double levels[] = {.5, .67, .75, .8, .9, 1., 1.1, 1.25, 1.5, 1.75, 2.};
static int level_index = 5;

static void present(const char *token) {
    gtk_widget_show_all(host_window);
    gtk_window_deiconify(GTK_WINDOW(host_window));
    if (token && *token) gtk_window_set_startup_id(GTK_WINDOW(host_window), token);
    gtk_window_present(GTK_WINDOW(host_window));
}

void desk_present(void) { present(NULL); }

static void activate(GApplication *app, gpointer data) {
    if (ready) desk_present();
    else waiting = TRUE;
}

gboolean desk_existing(gboolean hidden) {
    if (!host_profile) return FALSE;
    // Keep the same bus identity as older installations, including symlinked profiles.
    g_autofree char *resolved = realpath(host_profile, NULL);
    g_autofree char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256,
        resolved ? resolved : host_profile, -1);
    g_autofree char *id = g_strdup_printf("dev.workbench.BloodBrowser.p%.16s", hash);
    instance = g_application_new(id, (GApplicationFlags)0);
    g_signal_connect(instance, "activate", G_CALLBACK(activate), NULL);
    g_autoptr(GError) error = NULL;
    if (!g_application_register(instance, NULL, &error)) {
        g_warning("Session registration unavailable: %s", error->message);
        g_clear_object(&instance);
        return FALSE;
    }
    if (!g_application_get_is_remote(instance)) return FALSE;
    if (!hidden) {
        g_application_activate(instance);
        g_dbus_connection_flush_sync(g_application_get_dbus_connection(instance), NULL, NULL);
    }
    return TRUE;
}

// Never replace a symlink or an unrelated desktop file at our chosen path.
static char *entry_path(gboolean login) {
    return g_build_filename(login ? g_get_user_config_dir() : g_get_user_data_dir(),
        login ? "autostart" : "applications", APP ".desktop", NULL);
}

static int entry_state(const char *path) {
    if (g_file_test(path, G_FILE_TEST_IS_SYMLINK)) return -1;
    if (!g_file_test(path, G_FILE_TEST_EXISTS)) return 0;
    g_autofree char *contents = NULL;
    if (!g_file_test(path, G_FILE_TEST_IS_REGULAR) || !g_file_get_contents(path, &contents, NULL, NULL))
        return -1;
    g_auto(GStrv) lines = g_strsplit(contents, "\n", -1);
    return g_strv_contains((const gchar *const *)lines, MARKER) ? 1 : -1;
}

static gboolean write_entry(const char *exe, gboolean login, gboolean install) {
    g_autofree char *path = entry_path(login);
    int state = entry_state(path);
    if (state < 0) return FALSE;
    if (!install) return !state || g_unlink(path) == 0;
    if (strpbrk(exe, "\r\n")) return FALSE;

    // Exec is unescaped once as a desktop entry and then parsed into arguments.
    g_autoptr(GString) quoted = g_string_new(NULL);
    for (const char *p = exe; *p; ++p) {
        if (strchr("\"\\$`", *p)) g_string_append(quoted, "\\\\");
        if (*p == '\\' || *p == '%') g_string_append_c(quoted, *p);
        g_string_append_c(quoted, *p);
    }
    g_autofree char *folder = g_path_get_dirname(exe);
    g_autofree char *icon_path = g_build_filename(folder, "icon.png", NULL);
    g_auto(GStrv) parts = g_strsplit(icon_path, "\\", -1);
    g_autofree char *escaped = g_strjoinv("\\\\", parts);
    g_autofree char *data = g_strdup_printf(
        "[Desktop Entry]\nType=Application\nName=" TITLE "\n" MARKER "\n"
        "Terminal=false\nCategories=Office;ProjectManagement;\nIcon=%s\nExec=%s\"%s\" --live%s\n",
        escaped, strchr(exe, '%') ? "/usr/bin/env -- " : "", quoted->str, login ? " --hidden" : "");
    g_autofree char *parent = g_path_get_dirname(path);
    return !g_mkdir_with_parents(parent, 0700) && host_write(path, data);
}

static gboolean change_entry(gboolean login, gboolean install) {
    return write_entry(host_exe, login, install);
}

gboolean desk_upgrade(const char *exe) {
    g_autofree char *menu = entry_path(FALSE);
    g_autofree char *login_path = entry_path(TRUE);
    g_autofree char *previous = NULL;
    int start = entry_state(login_path), launcher = entry_state(menu);
    if (start < 0 || launcher < 0 || !exe || !g_path_is_absolute(exe)) return FALSE;
    if (launcher && !g_file_get_contents(menu, &previous, NULL, NULL)) return FALSE;
    if (!write_entry(exe, FALSE, TRUE)) return FALSE;
    if (!start || write_entry(exe, TRUE, TRUE)) return TRUE;
    // Both entries must continue to point to a usable release on failure.
    if (!(previous ? host_write(menu, previous) : change_entry(FALSE, FALSE)))
        g_warning("Could not restore the previous shortcut");
    return FALSE;
}

int desk_launcher(gboolean install) {
    if ((!install && !change_entry(TRUE, FALSE)) || !change_entry(FALSE, install)) {
        g_printerr("Could not change the Workbench desktop entry. Check file ownership and permissions.\n");
        return 1;
    }
    g_autofree char *path = entry_path(FALSE);
    g_print("%s\n", path);
    return 0;
}

static void restore(void) {
    settings = g_build_filename(host_profile, "window.json", NULL);
    Json *prefs = json_object_from_file(settings);
    if (!prefs) return;
    Json *zoom = jget(prefs, "zoom");
    if (json_object_is_type(zoom, json_type_double) || json_object_is_type(zoom, json_type_int))
        for (int i = 0; i < (int)G_N_ELEMENTS(levels); ++i)
            if (levels[i] == json_object_get_double(zoom)) level_index = i;
    int w = json_object_get_int(jget(prefs, "width")), h = json_object_get_int(jget(prefs, "height"));
    if (480 <= w && w <= 20000 && 400 <= h && h <= 20000) {
        width = w;
        height = h;
        gtk_window_set_default_size(GTK_WINDOW(host_window), w, h);
    }
    if (json_object_get_boolean(jget(prefs, "maximized"))) gtk_window_maximize(GTK_WINDOW(host_window));
    json_object_put(prefs);
}

static void remember_size(GtkWidget *content, GtkAllocation *size, gpointer data) {
    GdkWindow *frame = gtk_widget_get_window(host_window);
    if (!frame || gdk_window_get_state(frame) & (GDK_WINDOW_STATE_MAXIMIZED |
        GDK_WINDOW_STATE_FULLSCREEN | GDK_WINDOW_STATE_ICONIFIED)) return;
    if (size->width >= 480 && size->height >= 400) {
        width = size->width;
        height = size->height;
    }
}

static void save(void) {
    if (!settings) return;
    Json *prefs = json_object_new_object();
    if (width && height) {
        json_object_object_add(prefs, "width", json_object_new_int(width));
        json_object_object_add(prefs, "height", json_object_new_int(height));
    }
    json_object_object_add(prefs, "maximized", json_object_new_boolean(gtk_window_is_maximized(GTK_WINDOW(host_window))));
    json_object_object_add(prefs, "zoom", json_object_new_double(levels[level_index]));
    if (!host_write(settings, js(prefs))) g_warning("Could not save window settings");
    json_object_put(prefs);
}

void desk_adjust(int step) {
    level_index = step ? CLAMP(level_index + step, 0, (int)G_N_ELEMENTS(levels) - 1) : 5;
    host_zoom(levels[level_index]);
    save();
}

// AppIndicator support is optional. Do not depend on the indicator headers or
// library at startup. The panel may start later or disappear during a session.
static struct {
    GObject *(*create)(const char *, const char *, int);
    void (*set_status)(GObject *, int);
    void (*set_icon)(GObject *, const char *, const char *);
    void (*set_title)(GObject *, const char *);
    void (*set_menu)(GObject *, GtkMenu *);
    void (*set_label)(GObject *, const char *, const char *);
} indicator;
static GObject *tray;
static GtkWidget *needs, *update, *lan, *login;
static guint fallback;
static gboolean updating;

static gboolean connected(void) {
    gboolean on = FALSE;
    if (tray) g_object_get(tray, "connected", &on, NULL);
    return on;
}

static gboolean recover(gpointer data) {
    fallback = 0;
    if (ready && !connected() && !gtk_widget_get_visible(host_window)) desk_present();
    return G_SOURCE_REMOVE;
}

static void connection_changed(GObject *app, gboolean on, gpointer data) {
    if (!on && !fallback) fallback = g_timeout_add(2500, recover, NULL);
}

static gboolean close_window(GtkWidget *window, GdkEvent *event, gpointer data) {
    if (connected()) {
        save();
        gtk_widget_hide(window);
    } else host_quit();
    return TRUE;
}

static void checked(GtkWidget *item, gboolean on) {
    updating = TRUE;
    gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(item), on);
    updating = FALSE;
}

void desk_lan(gboolean enabled) {
    if (!tray) return;
    if (strcmp(jstr(host_info, "server"), "owned")) {
        gtk_widget_hide(lan);
        return;
    }
    checked(lan, enabled);
    gtk_widget_set_sensitive(lan, TRUE);
    gtk_widget_show(lan);
}

static void toggle_lan(GtkCheckMenuItem *item, gpointer data) {
    if (updating) return;
    gtk_widget_set_sensitive(lan, FALSE);
    host_lan(gtk_check_menu_item_get_active(item));
}

static void toggle_login(GtkCheckMenuItem *item, gpointer data) {
    if (updating) return;
    gboolean on = gtk_check_menu_item_get_active(item);
    if (!change_entry(TRUE, on)) {
        checked(login, !on);
        g_warning("Could not change Start on login");
    }
}

void desk_update(const char *version) {
    if (!tray) return;
    if (!version || !*version) {
        gtk_widget_hide(update);
        return;
    }
    g_autofree char *text = g_strdup_printf("Update to %s…", version);
    gtk_menu_item_set_label(GTK_MENU_ITEM(update), text);
    gtk_widget_show(update);
}

static void open_update(GtkMenuItem *item, gpointer data) {
    desk_present();
    host_emit("update-open", json_object_new_object());
}

static void open_board(GtkMenuItem *item, gpointer data) { desk_present(); }
static void quit_board(GtkMenuItem *item, gpointer data) { host_quit(); }

static GtkWidget *menu_item(GtkWidget *menu, const char *label, GCallback fn, gboolean toggle) {
    GtkWidget *item = toggle ? gtk_check_menu_item_new_with_label(label) : gtk_menu_item_new_with_label(label);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), item);
    if (fn) g_signal_connect(item, toggle ? "toggled" : "activate", fn, NULL);
    else gtk_widget_set_sensitive(item, FALSE);
    return item;
}

static void make_tray(void) {
    void *lib = dlopen("libayatana-appindicator3.so.1", RTLD_LOCAL | RTLD_LAZY);
    if (!lib) return;
    indicator.create = dlsym(lib, "app_indicator_new");
    indicator.set_menu = dlsym(lib, "app_indicator_set_menu");
    indicator.set_icon = dlsym(lib, "app_indicator_set_icon_full");
    indicator.set_title = dlsym(lib, "app_indicator_set_title");
    indicator.set_status = dlsym(lib, "app_indicator_set_status");
    indicator.set_label = dlsym(lib, "app_indicator_set_label");
    if (!indicator.create || !indicator.set_menu || !indicator.set_status ||
        !indicator.set_title || !indicator.set_icon || !indicator.set_label) return;
    tray = indicator.create(APP, g_file_test(icon, G_FILE_TEST_IS_REGULAR) ? icon : "applications-office", 0);
    if (!tray) return;
    GtkWidget *menu = gtk_menu_new();
    menu_item(menu, "Open board", G_CALLBACK(open_board), FALSE);
    needs = menu_item(menu, "Connecting to board…", NULL, FALSE);
    update = menu_item(menu, "Update…", G_CALLBACK(open_update), FALSE);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), gtk_separator_menu_item_new());
    login = menu_item(menu, "Start on login", G_CALLBACK(toggle_login), TRUE);
    lan = menu_item(menu, "Phone access (on my network)", G_CALLBACK(toggle_lan), TRUE);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), gtk_separator_menu_item_new());
    menu_item(menu, "Quit", G_CALLBACK(quit_board), FALSE);
    gtk_widget_show_all(menu);
    gtk_widget_hide(update);
    gtk_widget_hide(lan);
    g_autofree char *path = entry_path(TRUE);
    int state = entry_state(path);
    if (state < 0) gtk_widget_set_sensitive(login, FALSE);
    else checked(login, state);
    indicator.set_title(tray, TITLE);
    g_signal_connect(tray, "connection-changed", G_CALLBACK(connection_changed), NULL);
    indicator.set_menu(tray, GTK_MENU(menu));
    indicator.set_status(tray, 1);
}

// Panels cache by icon path and may ignore labels. Render at most ten variants.
static char *badge(const char *label) {
    if (!badges) badges = g_dir_make_tmp("workbench-tray-XXXXXX", NULL);
    if (!badges) return NULL;
    g_autofree char *path = g_strdup_printf("%s/%s.png", badges, label);
    if (!g_file_test(path, G_FILE_TEST_IS_REGULAR)) {
        cairo_surface_t *image = cairo_image_surface_create_from_png(icon);
        cairo_t *cr = cairo_create(image);
        cairo_scale(cr, cairo_image_surface_get_width(image) / 128., cairo_image_surface_get_height(image) / 128.);
        cairo_arc(cr, 90, 38, 38, 0, 2 * G_PI);
        cairo_set_source_rgb(cr, .84, .1, .16);
        cairo_fill(cr);
        cairo_select_font_face(cr, "Sans", CAIRO_FONT_SLANT_NORMAL, CAIRO_FONT_WEIGHT_BOLD);
        cairo_set_font_size(cr, strlen(label) == 1 ? 58 : 40);
        cairo_text_extents_t ext = {0};
        cairo_text_extents(cr, label, &ext);
        cairo_set_source_rgb(cr, 1, 1, 1);
        cairo_move_to(cr, 90 - ext.x_bearing - ext.width/2, 38 - ext.y_bearing - ext.height/2);
        cairo_show_text(cr, label);
        cairo_destroy(cr);
        cairo_status_t status = cairo_surface_write_to_png(image, path);
        cairo_surface_destroy(image);
        if (status != CAIRO_STATUS_SUCCESS) return NULL;
    }
    return g_steal_pointer(&path);
}

void desk_count(int count) {
    if (!tray) return;
    g_autofree char *text = count < 0 ? g_strdup("Board not reachable") :
        count ? g_strdup_printf("Needs you: %d", count) : g_strdup("Nothing waits on you");
    gtk_menu_item_set_label(GTK_MENU_ITEM(needs), text);
    char label[3] = {0};
    if (count > 9) strcpy(label, "9+");
    else if (count > 0) label[0] = '0' + count;
    if (g_file_test(icon, G_FILE_TEST_IS_REGULAR)) {
        g_autofree char *path = *label ? badge(label) : NULL;
        indicator.set_icon(tray, path ? path : icon, text);
        if (path) label[0] = 0;
    }
    indicator.set_label(tray, label, "9+");
}

// Retain only the most recent notifications sent by this session. A clicked
// notification can only select its own tag and target, never execute a command.
#define MAX_NOTICES 100
typedef struct { guint id; Json *payload; char *token; } Notice;
static Notice notices[MAX_NOTICES];
static int n_notices;
static GDBusConnection *bus;
static guint subscription;

static void forget(guint id) {
    for (int i = 0; i < n_notices; i++) {
        if (notices[i].id != id) continue;
        g_free(notices[i].token);
        json_object_put(notices[i].payload);
        --n_notices;
        memmove(&notices[i], &notices[i+1], sizeof(Notice) * (n_notices-i));
        return;
    }
}

static void notification_signal(GDBusConnection *connection, const char *sender, const char *path,
                                const char *interface, const char *name, GVariant *params, gpointer data) {
    guint id;
    if (!strcmp(name, "NotificationClosed") && g_variant_is_of_type(params, G_VARIANT_TYPE("(uu)"))) {
        g_variant_get_child(params, 0, "u", &id);
        forget(id);
        return;
    }
    if (!g_variant_is_of_type(params, G_VARIANT_TYPE("(us)"))) return;
    const char *value;
    g_variant_get(params, "(u&s)", &id, &value);
    for (int i = 0; i < n_notices; i++) {
        Notice *n = notices + i;
        if (n->id != id) continue;
        if (!strcmp(name, "ActivationToken")) {
            g_free(n->token);
            n->token = g_strdup(value);
        } else if (!strcmp(name, "ActionInvoked") && !strcmp(value, "default")) {
            present(n->token);
            Json *payload = json_object_get(n->payload);
            forget(id);
            host_emit("notification-clicked", payload);
        }
        return;
    }
}

static char *clip(const char *text, int len) {
    if (g_utf8_strlen(text, -1) <= len) return g_strdup(text);
    g_autofree char *head = g_utf8_substring(text, 0, len-1);
    return g_strconcat(head, "…", NULL);
}

static void notify(Json *args, Reply r) {
    Json *tag = jget(args, "tag"), *body = jget(args, "body"), *target = jget(args, "target");
    if (!json_object_is_type(jget(args, "title"), json_type_string) ||
        (tag && !json_object_is_type(tag, json_type_string)) ||
        (body && !json_object_is_type(body, json_type_string)) || (target && strlen(js(target)) > 4096)) {
        host_reject(r, "Invalid notification");
        return;
    }
    g_autoptr(GError) error = NULL;
    if (!bus) {
        bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &error);
        if (!bus) { host_reject(r, error->message); return; }
        subscription = g_dbus_connection_signal_subscribe(bus, NOTIFY, NOTIFY, NULL, NOTIFY_PATH,
            NULL, G_DBUS_SIGNAL_FLAGS_NONE, notification_signal, NULL, NULL);
    }
    guint replaces = 0;
    for (int i = 0; i < n_notices; i++)
        if (*jstr(args, "tag") && !strcmp(jstr(notices[i].payload, "tag"), jstr(args, "tag")))
            replaces = notices[i].id;
    g_autofree char *title = clip(jstr(args, "title"), 200);
    g_autofree char *message = clip(jstr(args, "body"), 2000);
    g_autofree char *escaped = g_markup_escape_text(message, -1);
    const char *actions[] = {"default", "Open", NULL};
    GVariantBuilder hints;
    g_variant_builder_init(&hints, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&hints, "{sv}", "desktop-entry", g_variant_new_string(APP));
    GVariant *params = g_variant_new("(susss^asa{sv}i)", "Workbench", replaces, icon, title, escaped,
        actions, &hints, -1);
    g_autoptr(GVariant) result = g_dbus_connection_call_sync(bus, NOTIFY, NOTIFY_PATH, NOTIFY, "Notify",
        params, G_VARIANT_TYPE("(u)"), G_DBUS_CALL_FLAGS_NONE, 1500, NULL, &error);
    if (!result) { host_reject(r, error->message); return; }
    guint id;
    g_variant_get(result, "(u)", &id);
    forget(replaces);
    forget(id);
    if (n_notices == MAX_NOTICES) forget(notices[0].id);
    Json *payload = json_object_new_object();
    json_object_object_add(payload, "tag", json_object_get(tag));
    json_object_object_add(payload, "target", json_object_get(target));
    notices[n_notices++] = (Notice){id, payload, NULL};
    host_reply(r, json_object_new_int64(id));
}

static gboolean window_state(GtkWidget *widget, GdkEventWindowState *event, gpointer data) {
    if (event->changed_mask & GDK_WINDOW_STATE_MAXIMIZED)
        host_emit("window-state", json_object_new_boolean(event->new_window_state & GDK_WINDOW_STATE_MAXIMIZED));
    return FALSE;
}

static void window_action(const char *action, Reply r) {
    GtkWindow *window = GTK_WINDOW(host_window);
    if (!strcmp(action, "attach") || !strcmp(action, "fallback")) {
        gtk_widget_set_visible(titlebar, !strcmp(action, "fallback"));
        host_reply(r, json_object_new_boolean(gtk_window_is_maximized(window)));
        return;
    }
    if (!strcmp(action, "minimize")) gtk_window_iconify(window);
    else if (!strcmp(action, "close")) gtk_window_close(window);
    else if (!strcmp(action, "move")) input_begin_move();
    else if (!strcmp(action, "toggle")) {
        if (gtk_window_is_maximized(window)) gtk_window_unmaximize(window);
        else gtk_window_maximize(window);
    } else {
        host_reject(r, "Unsupported window action");
        return;
    }
    host_reply(r, NULL);
}

void desk_command(const char *name, Json *args, Reply r) {
    if (!strcmp(name, "window")) {
        window_action(jstr(args, "action"), r);
    } else if (!strcmp(name, "notify")) {
        notify(args, r);
    } else if (!strcmp(name, "autostart")) {
        Json *on = jget(args, "on");
        if (!host_profile) {
            host_reject(r, "Start on login requires the live board");
            return;
        }
        if (on && (!json_object_is_type(on, json_type_boolean) ||
                   !change_entry(TRUE, json_object_get_boolean(on)))) {
            host_reject(r, "Could not change Start on login");
            return;
        }
        g_autofree char *path = entry_path(TRUE);
        int enabled = entry_state(path);
        if (enabled < 0) { host_reject(r, "Cannot read the Workbench login entry"); return; }
        if (tray) checked(login, enabled);
        Json *answer = json_object_new_object();
        json_object_object_add(answer, "enabled", json_object_new_boolean(enabled));
        host_reply(r, answer);
    } else if (!strcmp(name, "zoom") || !strcmp(name, "zoom_level")) {
        if (!strcmp(name, "zoom")) {
            Json *step = jget(args, "step");
            if (!json_object_is_type(step, json_type_int) || json_object_get_int(step) < -1 ||
                json_object_get_int(step) > 1) {
                host_reject(r, "Expected a zoom step of -1, 0 or 1");
                return;
            }
            desk_adjust(json_object_get_int(step));
        }
        host_reply(r, json_object_new_double(levels[level_index]));
    } else host_reject(r, "Unsupported desktop command");
}

void desk_init(gboolean hidden) {
    // GTK keeps the client-side resize borders when the board supplies its
    // own controls. Keep the GTK bar available on retry pages.
    titlebar = gtk_header_bar_new();
    gtk_header_bar_set_title(GTK_HEADER_BAR(titlebar), gtk_window_get_title(GTK_WINDOW(host_window)));
    gtk_header_bar_set_show_close_button(GTK_HEADER_BAR(titlebar), TRUE);
    gtk_window_set_titlebar(GTK_WINDOW(host_window), titlebar);
    gtk_widget_show_all(titlebar);
    gtk_widget_hide(titlebar);
    gtk_widget_set_no_show_all(titlebar, TRUE);
    g_signal_connect(host_window, "window-state-event", G_CALLBACK(window_state), NULL);
    icon = g_build_filename(host_dir, "icon.png", NULL);
    gtk_window_set_icon_from_file(GTK_WINDOW(host_window), icon, NULL);
    g_signal_connect(host_window, "delete-event", G_CALLBACK(close_window), NULL);
    if (host_profile) {
        restore();
        g_signal_connect(gtk_bin_get_child(GTK_BIN(host_window)), "size-allocate", G_CALLBACK(remember_size), NULL);
        make_tray();
        if (!strcmp(jstr(host_info, "server"), "owned"))
            desk_lan(json_object_get_boolean(jget(host_info, "lan")));
    }
    host_zoom(levels[level_index]);
    ready = TRUE;
    if (!hidden || waiting || !tray) desk_present();
    else if (!connected()) connection_changed(tray, FALSE, NULL);
    waiting = FALSE;
}

void desk_close(void) {
    ready = FALSE;
    save();
    if (bus) {
        g_dbus_connection_signal_unsubscribe(bus, subscription);
        g_clear_object(&bus);
    }
    while (n_notices) forget(notices[0].id);
    if (tray) {
        g_signal_handlers_disconnect_by_func(tray, connection_changed, NULL);
        indicator.set_status(tray, 0);
        g_clear_object(&tray);
    }
    g_clear_object(&instance);
    if (badges) {
        GDir *folder = g_dir_open(badges, 0, NULL);
        if (folder) {
            const char *file;
            while ((file = g_dir_read_name(folder))) {
                g_autofree char *path = g_build_filename(badges, file, NULL);
                g_unlink(path);
            }
            g_dir_close(folder);
        }
        g_rmdir(badges);
        g_clear_pointer(&badges, g_free);
    }
    if (fallback) g_clear_handle_id(&fallback, g_source_remove);
    g_clear_pointer(&icon, g_free);
    g_clear_pointer(&settings, g_free);
}
