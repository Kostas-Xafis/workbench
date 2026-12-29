// Device-only GTK preferences. Opt in separately from WebKit's notifications and tray.
// No board, item contents or credentials are kept in the preferences file.
#pragma once
static struct {
    GKeyFile *prefs;
    char *file;
    GtkCssProvider *style;
    GtkWidget *tray_check, *notify_check;
    GtkStatusIcon *tray;
    GHashTable *inbox;
    GApplication *app, *instance;
    int zoom, width, height;
} shell;
static void shell_board(json_object *board);

static void shell_save(void) {
    g_key_file_set_integer(shell.prefs, "Window", "width", shell.width);
    g_key_file_set_integer(shell.prefs, "Window", "height", shell.height);
    g_key_file_set_integer(shell.prefs, "Window", "zoom", shell.zoom);
    g_key_file_set_boolean(shell.prefs, "Window", "maximized", gtk_window_is_maximized(GTK_WINDOW(window)));
    g_key_file_set_boolean(shell.prefs, "Desktop", "tray", shell.tray != NULL);
    g_key_file_set_boolean(shell.prefs, "Desktop", "notifications", shell.app != NULL);
    g_autofree char *dir = g_path_get_dirname(shell.file);
    if (g_mkdir_with_parents(dir, 0700) || !g_key_file_save_to_file(shell.prefs, shell.file, NULL))
        g_warning("Could not save desktop preferences");
}

static gboolean shell_size(GtkWidget *widget, GdkEventConfigure *e, gpointer unused) {
    if (!gtk_window_is_maximized(GTK_WINDOW(widget))) {
        shell.width = e->width;
        shell.height = e->height;
    }
    return FALSE;
}

// Scale the existing stylesheet, including padding. Otherwise large fonts clip
// inside the fixed-height rows and controls. Leave 1 px rules at one pixel.
static gboolean shell_pixels(const GMatchInfo *match, GString *result, gpointer unused) {
    g_autofree char *n = g_match_info_fetch(match, 1);
    g_string_append_printf(result, "%dpx", (atoi(n) * shell.zoom + 50) / 100);
    return FALSE;
}
static void shell_zoom(gpointer data) {
    int delta = GPOINTER_TO_INT(data);
    shell.zoom = delta ? CLAMP(shell.zoom + delta, 80, 150) : 100;
    g_autoptr(GRegex) pattern = g_regex_new("([0-9]+)px", 0, 0, NULL);
    g_autofree char *scaled = g_regex_replace_eval(pattern, css, sizeof css, 0, 0, shell_pixels, NULL, NULL);
    gtk_css_provider_load_from_data(shell.style, scaled, -1, NULL);
    for (guint i = 0; i < gtk_tree_view_get_n_columns(GTK_TREE_VIEW(tree)); i++) {
        GtkTreeViewColumn *col = gtk_tree_view_get_column(GTK_TREE_VIEW(tree), i);
        GList *cells = gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(col));
        for (GList *p = cells; p; p = p->next) g_object_set(p->data, "height", 64 * shell.zoom / 100, NULL);
        g_list_free(cells);
        gtk_tree_view_column_queue_resize(col);
    }
    g_autofree char *message = g_strdup_printf("Zoom %d%%", shell.zoom);
    feedback(message);
}

static gboolean shell_scroll(GtkWidget *widget, GdkEventScroll *e, gpointer unused) {
    if (!(e->state & GDK_CONTROL_MASK)) return FALSE;
    if (e->direction == GDK_SCROLL_UP || e->delta_y < 0) shell_zoom(GINT_TO_POINTER(10));
    else if (e->direction == GDK_SCROLL_DOWN || e->delta_y > 0) shell_zoom(GINT_TO_POINTER(-10));
    return TRUE;
}

static void shell_present(void) {
    gtk_widget_show(window);
    gtk_window_deiconify(GTK_WINDOW(window));
    gtk_window_present(GTK_WINDOW(window));
}
// A second launcher for this board raises the existing window before
// starting another connection. Snapshot windows stay independent.
static gboolean shell_forward(void) {
    const char *id = g_getenv("WB_NATIVE_INSTANCE");
    if (!id || !g_regex_match_simple("^[a-f0-9]{16}$",id,0,0)) return FALSE;
    g_autofree char *name = g_strdup_printf("io.github.workbench.Native.Board_%s",id);
    shell.instance = g_application_new(name, (GApplicationFlags)0);
    g_signal_connect(shell.instance,"activate",G_CALLBACK(shell_present),NULL);
    if (!g_application_register(shell.instance,NULL,NULL) || !g_application_get_is_remote(shell.instance)) return FALSE;
    g_application_activate(shell.instance);
    GDBusConnection *bus = g_application_get_dbus_connection(shell.instance);
    if (bus) g_dbus_connection_flush_sync(bus,NULL,NULL);
    return TRUE;
}
static void shell_quit(void) { if (nav_can_close()) gtk_widget_destroy(window); }
static void shell_minimize(void) { gtk_window_iconify(GTK_WINDOW(window)); }

static void shell_action(GtkWidget *menu, const char *label, GCallback fn, int arg) {
    GtkWidget *item = gtk_menu_item_new_with_label(label);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), item);
    g_signal_connect_swapped(item, "activate", fn, GINT_TO_POINTER(arg));
}

// Legacy XEmbed is the tray protocol available in GTK 3. Never hide a window if
// the desktop has no tray, and bring it back if the tray disappears.
G_GNUC_BEGIN_IGNORE_DEPRECATIONS
static void shell_tray_options(void) {
    shell_present();
    desktop_options();
}
static void shell_tray_popup(GtkStatusIcon *icon, guint button, guint time, gpointer unused) {
    GtkWidget *menu = gtk_menu_new();
    shell_action(menu, "Show Workbench", G_CALLBACK(shell_present), 0);
    shell_action(menu, "Desktop & updates…", G_CALLBACK(shell_tray_options), 0);
    shell_action(menu, "Quit", G_CALLBACK(shell_quit), 0);
    g_signal_connect(menu, "selection-done", G_CALLBACK(gtk_widget_destroy), NULL);
    gtk_widget_show_all(menu);
    gtk_menu_popup(GTK_MENU(menu), NULL, NULL, gtk_status_icon_position_menu, icon, button, time);
}
static void shell_tray_state(GtkStatusIcon *icon, GParamSpec *prop, gpointer unused) {
    if (!gtk_status_icon_is_embedded(icon) && !gtk_widget_get_visible(window)) shell_present();
}
static void shell_tray_toggled(GtkCheckMenuItem *item, gpointer unused) {
    if (gtk_check_menu_item_get_active(item)) {
        GdkPixbuf *logo = gtk_window_get_icon(GTK_WINDOW(window));
        shell.tray = logo ? gtk_status_icon_new_from_pixbuf(logo) : gtk_status_icon_new_from_icon_name("view-list-symbolic");
        gtk_status_icon_set_tooltip_text(shell.tray, "Workbench");
        g_signal_connect(shell.tray, "activate", G_CALLBACK(shell_present), NULL);
        g_signal_connect(shell.tray, "popup-menu", G_CALLBACK(shell_tray_popup), NULL);
        g_signal_connect(shell.tray, "notify::embedded", G_CALLBACK(shell_tray_state), NULL);
        if (board_data) shell_board(board_data);
    } else g_clear_object(&shell.tray);
}
static gboolean shell_close(GtkWidget *widget, GdkEvent *e, gpointer unused) {
    if (!shell.tray || !gtk_status_icon_is_embedded(shell.tray)) return !nav_can_close();
    gtk_widget_hide(widget);
    return TRUE;
}
G_GNUC_END_IGNORE_DEPRECATIONS

static void shell_open_item(GSimpleAction *action, GVariant *item, gpointer unused) {
    shell_present();
    reveal_item(g_variant_get_uint64(item));
}
static void shell_notify_toggled(GtkCheckMenuItem *item, gpointer unused) {
    if (gtk_check_menu_item_get_active(item)) {
        shell.app = g_application_new("io.github.workbench.Native", G_APPLICATION_NON_UNIQUE);
        g_autoptr(GSimpleAction) open = g_simple_action_new("open", G_VARIANT_TYPE_UINT64);
        g_signal_connect(open, "activate", G_CALLBACK(shell_open_item), NULL);
        g_action_map_add_action(G_ACTION_MAP(shell.app), G_ACTION(open));
        if (!g_application_register(shell.app, NULL, NULL) || !g_application_get_dbus_connection(shell.app)) {
            g_clear_object(&shell.app);
            gtk_check_menu_item_set_active(item, FALSE);
            feedback("Desktop notifications need a session bus.");
        } else if (board_data) shell_board(board_data);
    } else if (shell.app) {
        g_application_withdraw_notification(shell.app, "inbox");
        g_clear_object(&shell.app);
        if (!shell.tray) g_clear_pointer(&shell.inbox, g_hash_table_unref);
    }
}

static void shell_board(json_object *board) {
    if (!shell.app && !shell.tray) return;
    json_object *items = json_object_object_get(board, "items");
    GHashTable *current = g_hash_table_new(g_direct_hash, g_direct_equal);
    int first = 0, count = 0;
    for (size_t i = 0; i < json_object_array_length(items); i++) {
        json_object *row = json_object_array_get_idx(items, i);
        if (!intfield(row,"mine") || ed_is(row,"kind","notice")) continue;
        int id = intfield(row, "id");
        g_hash_table_add(current, GINT_TO_POINTER(id));
        if (shell.inbox && !g_hash_table_contains(shell.inbox, GINT_TO_POINTER(id))) {
            if (!count) first = id;
            count++;
        }
    }
    g_clear_pointer(&shell.inbox, g_hash_table_unref);
    shell.inbox = current;
    if (shell.tray) {
        g_autofree char *hint = g_strdup_printf("Workbench · %u in your inbox", g_hash_table_size(current));
        G_GNUC_BEGIN_IGNORE_DEPRECATIONS
        gtk_status_icon_set_tooltip_text(shell.tray, hint);
        G_GNUC_END_IGNORE_DEPRECATIONS
    }
    // A cold start and an ordinary refresh are silent. No item text on the lock screen.
    if (!shell.app || !count) return;
    g_autoptr(GNotification) notification = g_notification_new("Workbench");
    g_autofree char *text = g_strdup_printf("%d new %s in your inbox", count, count == 1 ? "item" : "items");
    g_notification_set_body(notification, text);
    g_notification_set_default_action_and_target(notification, "app.open", "t", (guint64)first);
    g_application_send_notification(shell.app, "inbox", notification);
}

static GtkWidget *shell_toggle(GtkWidget *menu, const char *label, GCallback fn) {
    GtkWidget *item = gtk_check_menu_item_new_with_label(label);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), item);
    g_signal_connect(item, "toggled", fn, NULL);
    return item;
}
static void shell_menu(GtkWidget *box) {
    GtkWidget *button = pack(box, gtk_menu_button_new(), FALSE);
    gtk_button_set_image(GTK_BUTTON(button), gtk_image_new_from_icon_name("open-menu-symbolic", GTK_ICON_SIZE_BUTTON));
    gtk_widget_set_tooltip_text(button, "Desktop preferences");
    GtkWidget *menu = gtk_menu_new();
    workspace_tools(menu);
    shell.tray_check = shell_toggle(menu, "Close to tray when available", G_CALLBACK(shell_tray_toggled));
    shell.notify_check = shell_toggle(menu, "Notify about new inbox items", G_CALLBACK(shell_notify_toggled));
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), gtk_separator_menu_item_new());
    shell_action(menu, "Zoom in     Ctrl +", G_CALLBACK(shell_zoom), 10);
    shell_action(menu, "Zoom out   Ctrl −", G_CALLBACK(shell_zoom), -10);
    shell_action(menu, "Reset zoom   Ctrl 0", G_CALLBACK(shell_zoom), 0);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), gtk_separator_menu_item_new());
    shell_action(menu, "Desktop & updates…", G_CALLBACK(desktop_options), 0);
    shell_action(menu, "Minimize", G_CALLBACK(shell_minimize), 0);
    shell_action(menu, "Quit   Ctrl Q", G_CALLBACK(shell_quit), 0);
    gtk_widget_show_all(menu);
    gtk_menu_button_set_popup(GTK_MENU_BUTTON(button), menu);
}

static gboolean shell_key(GdkEventKey *k) {
    if (!(k->state & GDK_CONTROL_MASK)) return FALSE;
    switch (gdk_keyval_to_lower(k->keyval)) {
        case GDK_KEY_plus: case GDK_KEY_equal: case GDK_KEY_KP_Add: shell_zoom(GINT_TO_POINTER(10)); break;
        case GDK_KEY_minus: case GDK_KEY_KP_Subtract: shell_zoom(GINT_TO_POINTER(-10)); break;
        case GDK_KEY_0: case GDK_KEY_KP_0: shell_zoom(NULL); break;
        case GDK_KEY_w: gtk_window_close(GTK_WINDOW(window)); break;
        case GDK_KEY_m: shell_minimize(); break;
        default: return FALSE;
    }
    return TRUE;
}

static void shell_init(GtkWidget *widget) {
    g_set_application_name("Workbench");
    shell.prefs = g_key_file_new();
    shell.file = g_build_filename(g_get_user_config_dir(), "workbench-native", "desktop.ini", NULL);
    g_key_file_load_from_file(shell.prefs, shell.file, G_KEY_FILE_NONE, NULL);
    shell.width = g_key_file_get_integer(shell.prefs, "Window", "width", NULL);
    shell.height = g_key_file_get_integer(shell.prefs, "Window", "height", NULL);
    if (shell.width > 0 && shell.height > 0)
        gtk_window_set_default_size(GTK_WINDOW(widget), MIN(8192, shell.width), MIN(8192, shell.height));
    if (g_key_file_get_boolean(shell.prefs, "Window", "maximized", NULL)) gtk_window_maximize(GTK_WINDOW(widget));
    shell.style = gtk_css_provider_new();
    gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), GTK_STYLE_PROVIDER(shell.style),
                                             GTK_STYLE_PROVIDER_PRIORITY_APPLICATION + 1);
    int zoom = g_key_file_get_integer(shell.prefs, "Window", "zoom", NULL);
    shell.zoom = 100;
    if (zoom >= 80 && zoom <= 150 && zoom != 100) shell_zoom(GINT_TO_POINTER(zoom - 100));
    gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(shell.tray_check),
                                   g_key_file_get_boolean(shell.prefs, "Desktop", "tray", NULL));
    gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(shell.notify_check),
                                   g_key_file_get_boolean(shell.prefs, "Desktop", "notifications", NULL));
    g_signal_connect(tree,"scroll-event",G_CALLBACK(shell_scroll),NULL);
    g_signal_connect(details,"scroll-event",G_CALLBACK(shell_scroll),NULL);
    g_signal_connect(widget, "configure-event", G_CALLBACK(shell_size), NULL);
    g_signal_connect(widget, "delete-event", G_CALLBACK(shell_close), NULL);
    g_signal_connect(widget, "destroy", G_CALLBACK(shell_save), NULL);
}
