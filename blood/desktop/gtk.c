// Single GTK thread. Blood owns the snapshot, filters and display values.
// GTK copies all incoming buffers synchronously, including list-store strings.
#include <gtk/gtk.h>
#include <stdint.h>

static const unsigned char icon[] = {
#embed "../../ui/icon.svg"
};
static const char css[] = {
#embed "native.css"
};

static GtkWidget *window, *search, *tree, *details, *empty, *filters[4];
static GtkListStore *rows;
static gboolean updating, dark, live_mode;
static void editor_new(void);
static void editor_refresh(void);
static void refresh_board(void);
static void search_archive(void);
static gboolean shell_key(GdkEventKey *k);
enum { CLOSE, FILTER, SELECT, IDLE };
static int event = IDLE;

static void changed(GtkWidget *unused, gpointer data) {
    if (!updating) event = MIN(event, GPOINTER_TO_INT(data));
}
static gboolean key(GtkWidget *widget, GdkEventKey *k, gpointer data) {
    if (live_mode && shell_key(k)) return TRUE;
    gboolean ctrl = (k->state & GDK_CONTROL_MASK) != 0;
    guint code = gdk_keyval_to_lower(k->keyval);
    if (live_mode && ctrl && (k->state & GDK_SHIFT_MASK) && code == GDK_KEY_f) {
        search_archive();
        return TRUE;
    }
    if (live_mode && ctrl && (code == GDK_KEY_i || (code >= GDK_KEY_1 && code <= GDK_KEY_3))) {
        int mode = code == GDK_KEY_i ? 2 : 6 + (code - GDK_KEY_1);
        for (int i = 0; i < 3; i++) gtk_combo_box_set_active(GTK_COMBO_BOX(filters[i]), 0);
        gtk_combo_box_set_active(GTK_COMBO_BOX(filters[3]), mode);
        gtk_entry_set_text(GTK_ENTRY(search), "");
        gtk_widget_grab_focus(tree);
        return TRUE;
    }
    if (live_mode && ctrl && code == GDK_KEY_n) { editor_new(); return TRUE; }
    if (live_mode && ((ctrl && code == GDK_KEY_r) || code == GDK_KEY_F5)) { refresh_board(); return TRUE; }
    if (ctrl && (code == GDK_KEY_k || code == GDK_KEY_f)) {
        gtk_widget_grab_focus(search);
        gtk_editable_select_region(GTK_EDITABLE(search), 0, -1);
        return TRUE;
    }
    if (ctrl && (code == GDK_KEY_q || code == GDK_KEY_w)) {
        gtk_widget_destroy(window);
        return TRUE;
    }
    if (code == GDK_KEY_Escape || (gtk_widget_has_focus(search) &&
        (code == GDK_KEY_Return || code == GDK_KEY_Down))) {
        if (code == GDK_KEY_Escape) gtk_entry_set_text(GTK_ENTRY(search), "");
        gtk_widget_grab_focus(tree);
        return TRUE;
    }
    if (gtk_widget_has_focus(tree) && !ctrl && (code == GDK_KEY_j || code == GDK_KEY_k)) {
        gboolean handled;
        g_signal_emit_by_name(tree, "move-cursor", GTK_MOVEMENT_DISPLAY_LINES, code == GDK_KEY_j ? 1 : -1, &handled);
        return TRUE;
    }
    return FALSE;
}
static GtkWidget *pack(GtkWidget *box, GtkWidget *child, gboolean expand) {
    gtk_box_pack_start(GTK_BOX(box), child, expand, TRUE, 0);
    return child;
}
static GtkWidget *group(GtkWidget *parent, const char *name, GtkOrientation dir, int gap, gboolean expand) {
    GtkWidget *box = gtk_box_new(dir, gap);
    gtk_widget_set_name(box, name);
    return pack(parent, box, expand);
}
static GtkWidget *label(GtkWidget *box, const char *name, const char *text, gboolean expand) {
    GtkWidget *item = gtk_label_new(text);
    gtk_widget_set_name(item, name);
    gtk_label_set_xalign(GTK_LABEL(item), 0);
    gtk_widget_set_valign(item, GTK_ALIGN_CENTER);
    g_object_set_data(G_OBJECT(window), name, item);
    return pack(box, item, expand);
}
static GtkWidget *scroller(GtkWidget *parent, GtkWidget *child) {
    GtkWidget *scroll = gtk_scrolled_window_new(NULL, NULL);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll), GTK_POLICY_NEVER, GTK_POLICY_AUTOMATIC);
    gtk_container_add(GTK_CONTAINER(scroll), child);
    return pack(parent, scroll, TRUE);
}
static const char *scope_titles[] = {"All work", "Open work", "My inbox", "Agent work", "Closed work", "Deferred", "Decisions", "To do myself", "Reviews & notices", NULL};
void desk_scope_count(int mode, uint64_t count) {
    if (!live_mode || mode < 0 || mode >= (int)G_N_ELEMENTS(scope_titles) - 1) return;
    GtkTreeModel *model = gtk_combo_box_get_model(GTK_COMBO_BOX(filters[3]));
    GtkTreeIter iter;
    if (!gtk_tree_model_iter_nth_child(model, &iter, NULL, mode)) return;
    g_autofree char *label = g_strdup_printf("%s  (%" G_GUINT64_FORMAT ")", scope_titles[mode], count);
    gtk_list_store_set(GTK_LIST_STORE(model), &iter, 0, label, -1);
}
static void filter(GtkWidget *box, int index, const char **options) {
    GtkWidget *combo = filters[index] = pack(box, gtk_combo_box_text_new(), index == 2);
    for (int i = 0; options[i]; i++) gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(combo), options[i]);
    gtk_combo_box_set_active(GTK_COMBO_BOX(combo), 0);
    gtk_widget_set_tooltip_text(combo, options[0]);
    if (index == 2) {
        GList *cells = gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(combo));
        g_object_set(cells->data, "ellipsize", PANGO_ELLIPSIZE_END, "width-chars", 15, NULL);
        g_list_free(cells);
    }
    g_signal_connect(combo, "changed", G_CALLBACK(changed), GINT_TO_POINTER(FILTER));
}
static void column(int index, int width) {
    GtkCellRenderer *cell = gtk_cell_renderer_text_new();
    g_object_set(cell, "ellipsize", PANGO_ELLIPSIZE_END, "xpad", 16, "height", 64, NULL);
    GtkTreeViewColumn *col = gtk_tree_view_column_new_with_attributes("", cell, "markup", index, NULL);
    gtk_tree_view_column_set_sizing(col, GTK_TREE_VIEW_COLUMN_FIXED);
    gtk_tree_view_column_set_fixed_width(col, width);
    gtk_tree_view_column_set_expand(col, index == 0);
    gtk_tree_view_append_column(GTK_TREE_VIEW(tree), col);
}

#include "session.h"
#include "editor.h"
#include "projects.h"
#include "options.h"
#include "vault.h"
static gboolean native_notifying(void);
static gboolean native_notify_set(gboolean enabled);
#include "settings.h"
#include "reports.h"
#include "panels.h"
#include "shell.h"
static gboolean native_notifying(void) {
    return gtk_check_menu_item_get_active(GTK_CHECK_MENU_ITEM(shell.notify_check));
}
static gboolean native_notify_set(gboolean enabled) {
    gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(shell.notify_check),enabled);
    return native_notifying();
}
static void search_archive(void) { panel_load(ARCHIVE); }

void desk_active(uint64_t id) {
    selection_changed = id != current_id;
    current_id = id;
    if (id == requested_id) requested_id = 0;
    if (!live_mode || (!selection_changed && !refreshed)) return;
    if (refreshed) { shell_board(board_data); settings_first_board(); }
    refreshed = FALSE;
    json_object *items = json_object_object_get(board_data, "items");
    json_object *selected = NULL;
    if (items && id) {
        for (size_t i = 0; i < json_object_array_length(items); i++) {
            json_object *item = json_object_array_get_idx(items, i);
            if ((uint64_t)intfield(item, "id") == id) { selected = item; break; }
        }
    }
    editor_select(selected);
}

int desk_start(int live) {
    live_mode = live;
    // No GL widgets. Avoid loading Mesa's software renderer just to open a list.
    g_setenv("GDK_GL", "disable", FALSE);
    g_set_prgname("workbench-native");
    if (!gtk_init_check(NULL, NULL)) return 0;
    if (live && shell_forward()) return 2;
    window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    GdkRGBA fg;
    gtk_style_context_get_color(gtk_widget_get_style_context(window), GTK_STATE_FLAG_NORMAL, &fg);
    dark = fg.red + fg.green + fg.blue > 1.5;
    if (dark) gtk_style_context_add_class(gtk_widget_get_style_context(window), "dark");
    gtk_window_set_title(GTK_WINDOW(window), "Workbench");
    gtk_window_set_default_size(GTK_WINDOW(window), 1180, 760);
    gtk_widget_set_size_request(window, 860, 460);
    g_signal_connect(window, "destroy", G_CALLBACK(changed), GINT_TO_POINTER(CLOSE));
    g_signal_connect(window, "key-press-event", G_CALLBACK(key), NULL);
    GtkCssProvider *style = gtk_css_provider_new();
    gtk_css_provider_load_from_data(style, css, sizeof css, NULL);
    gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), GTK_STYLE_PROVIDER(style), GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
    g_object_unref(style);

    GtkWidget *root = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_container_add(GTK_CONTAINER(window), root);
    GtkWidget *top = group(root, "top", GTK_ORIENTATION_HORIZONTAL, 12, FALSE);
    GInputStream *stream = g_memory_input_stream_new_from_data(icon, sizeof icon, NULL);
    GdkPixbuf *logo = gdk_pixbuf_new_from_stream_at_scale(stream, 32, 32, TRUE, NULL, NULL);
    if (logo) {
        gtk_window_set_icon(GTK_WINDOW(window), logo);
        pack(top, gtk_image_new_from_pixbuf(logo), FALSE);
        g_object_unref(logo);
    }
    g_object_unref(stream);
    label(top, "brand", "Workbench", FALSE);
    connection = label(top, "snapshot", live ? "Connecting…" : "Read-only snapshot", TRUE);
    if (live) {
        panel_menu(top);
        filter(top, 3, scope_titles);
        gtk_combo_box_set_active(GTK_COMBO_BOX(filters[3]), 1);
    }
    GtkWidget *panels = group(root, "panels", GTK_ORIENTATION_HORIZONTAL, 0, TRUE);
    GtkWidget *left = group(panels, "left", GTK_ORIENTATION_VERTICAL, 0, FALSE);
    gtk_widget_set_size_request(left, 412, -1);
    GtkWidget *tools = group(left, "tools", GTK_ORIENTATION_VERTICAL, 12, FALSE);
    search = pack(tools, gtk_search_entry_new(), FALSE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(search), "Search work items");
    gtk_entry_set_max_length(GTK_ENTRY(search), 256);
    g_signal_connect(search, "changed", G_CALLBACK(changed), GINT_TO_POINTER(FILTER));
    GtkWidget *owners = live ? group(tools, "owners", GTK_ORIENTATION_HORIZONTAL, 12, FALSE) : top;
    filter(owners, 0, (const char *[]){"Everyone", "People", "Agents", NULL});
    filter(owners, 1, (const char *[]){"All statuses", NULL});

    if (live) gtk_box_set_homogeneous(GTK_BOX(owners), TRUE);
    GtkWidget *info = group(tools, "info", GTK_ORIENTATION_HORIZONTAL, 16, FALSE);
    filter(info, 2, (const char *[]){"All projects", NULL});
    label(info, "count", "", FALSE);
    rows = gtk_list_store_new(2, G_TYPE_STRING, G_TYPE_STRING);
    tree = gtk_tree_view_new_with_model(GTK_TREE_MODEL(rows));
    g_object_unref(rows);
    gtk_tree_view_set_headers_visible(GTK_TREE_VIEW(tree), FALSE);
    gtk_tree_view_set_enable_search(GTK_TREE_VIEW(tree), FALSE);
    column(0, 252);
    column(1, 106);
    gtk_tree_view_set_fixed_height_mode(GTK_TREE_VIEW(tree), TRUE);
    GtkTreeSelection *selection = gtk_tree_view_get_selection(GTK_TREE_VIEW(tree));
    gtk_tree_selection_set_mode(selection, GTK_SELECTION_BROWSE);
    g_signal_connect(selection, "changed", G_CALLBACK(changed), GINT_TO_POINTER(SELECT));
    scroller(left, tree);
    GtkWidget *reader = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    details = scroller(panels, reader);
    gtk_widget_set_name(reader, "reader");
    GtkWidget *line = group(reader, "line", GTK_ORIENTATION_HORIZONTAL, 12, FALSE);
    label(line, "kind", "", FALSE);
    GtkWidget *project = label(line, "project", "", TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(project), PANGO_ELLIPSIZE_END);
    gtk_label_set_selectable(GTK_LABEL(label(line, "reference", "", FALSE)), TRUE);
    GtkWidget *title = label(reader, "title", "", FALSE);
    GtkWidget *meta = group(reader, "meta", GTK_ORIENTATION_HORIZONTAL, 16, FALSE);
    label(meta, "status", "", FALSE);
    label(meta, "owner", "", FALSE);
    label(meta, "priority", "", FALSE);
    GtkWidget *body = label(reader, "body", "", FALSE);
    GtkWidget *fields[] = {title, body};
    for (int i = 0; i < 2; i++) {
        GtkLabel *field = GTK_LABEL(fields[i]);
        gtk_label_set_selectable(field, TRUE);
        gtk_label_set_line_wrap(field, TRUE);
        gtk_label_set_line_wrap_mode(field, PANGO_WRAP_WORD_CHAR);
        gtk_label_set_max_width_chars(field, 1);
    }
    if (live) {
        button(top, "Refresh", G_CALLBACK(refresh_board));
        editor_init(top, reader);
        start_session();
    }
    empty = label(panels, "empty", "No items to show", TRUE);
    gtk_label_set_xalign(GTK_LABEL(empty), 0.5);
    GtkWidget *bottom = group(root, "bottom", GTK_ORIENTATION_HORIZONTAL, 20, FALSE);
    label(bottom, "nav", "↑ ↓   Navigate", FALSE);
    label(bottom, "find", "Ctrl K   Search", FALSE);
    if (live) label(bottom, "inbox", "Ctrl I   Inbox", FALSE);
    if (live) label(bottom, "new", "Ctrl N   New item", FALSE);
    notice = label(bottom, "clear", live ? "" : "Esc   Clear search", TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(notice), PANGO_ELLIPSIZE_END);
    if (live) { shell_menu(top); shell_init(window); }
    label(bottom, "quit", "Ctrl Q   Close", FALSE);
    gtk_widget_show_all(window);
    if (live) send_request("ready", NULL, json_object_new_object());
    gtk_widget_grab_focus(tree);
    return 1;
}

// Wait instead of polling. Any pending filter change takes precedence over selection.
int desk_next(void) {
    while (event == IDLE && !pending_board) gtk_main_iteration_do(TRUE);
    int next = pending_board && event != CLOSE ? 3 : event;
    event = IDLE;
    return next;
}
int desk_selected(void) {
    GtkTreePath *path = NULL;
    gtk_tree_view_get_cursor(GTK_TREE_VIEW(tree), &path, NULL);
    if (!path) return -1;
    int position = gtk_tree_path_get_indices(path)[0];
    gtk_tree_path_free(path);
    return position;
}
int desk_choices(int filter) {
    if (!filters[filter]) return 0;
    return gtk_combo_box_get_active(GTK_COMBO_BOX(filters[filter]));
}
uint64_t desk_query(char *dest, size_t capacity) {
    const char *value = gtk_entry_get_text(GTK_ENTRY(search));
    size_t n = MIN(strlen(value), capacity);
    memcpy(dest, value, n);
    return n;
}
void desk_option(int filter, const char *text, size_t len) {
    g_autofree char *name = g_strndup(text, len);
    gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(filters[filter]), name);
    if (!g_strcmp0(saved_filter[filter], name)) {
        GtkComboBox *c = GTK_COMBO_BOX(filters[filter]);
        gtk_combo_box_set_active(c, gtk_tree_model_iter_n_children(gtk_combo_box_get_model(c), NULL) - 1);
    }
}
void desk_label(const char *name, const char *text, size_t len) {
    g_autofree char *value = g_strndup(text, len);
    GtkLabel *field = GTK_LABEL(g_object_get_data(G_OBJECT(window), name));
    if (!strcmp(name, "body")) {
        if (live_mode && ed_item && (ed_is(ed_item,"status","done") || ed_is(ed_item,"status","dropped")))
            gtk_label_set_text(field, strfield(ed_item,"body"));
        else gtk_label_set_markup(field, value);
    } else {
        gtk_label_set_text(field, value);
    }
}
void desk_show_details(int visible) {
    gtk_widget_set_visible(details, visible);
    gtk_widget_set_visible(empty, !visible);
    if (selection_changed) gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(details)), 0);
}
void desk_begin_rows(void) {
    updating = TRUE;
    row_count = cursor = 0;
    g_object_ref(rows);
    gtk_tree_view_set_model(GTK_TREE_VIEW(tree), NULL);
    gtk_list_store_clear(rows);
}
void desk_row(uint64_t id, const char *title, size_t nt, const char *meta, size_t nm, const char *state, size_t ns) {
    if (id == (requested_id ? requested_id : current_id)) cursor = row_count;
    row_count++;
    g_autofree char *t = g_markup_escape_text(title, nt);
    g_autofree char *m = g_markup_escape_text(meta, nm);
    g_autofree char *s = g_markup_escape_text(state, ns);
    const char *muted = dark ? "#bdb9b2" : "#6f6b64";
    g_autofree char *item = g_strdup_printf("<b>%s</b>\n<span size='small' foreground='%s'>%s</span>", t, muted, m);
    const char *color = muted;
    if (!strcmp(s, "In progress")) color = dark ? "#4fd1c5" : "#0f766e";
    if (!strcmp(s, "Waiting")) color = dark ? "#ffcf7a" : "#8a5300";
    g_autofree char *status = g_strdup_printf("<span size='small' foreground='%s'>%s</span>", color, s);
    gtk_list_store_insert_with_values(rows, NULL, -1, 0, item, 1, status, -1);
}
void desk_end_rows(const char *text, size_t len) {
    gtk_tree_view_set_model(GTK_TREE_VIEW(tree), GTK_TREE_MODEL(rows));
    g_object_unref(rows);
    desk_label("count", text, len);
    if (gtk_tree_model_iter_n_children(GTK_TREE_MODEL(rows), NULL)) {
        GtkTreePath *first = gtk_tree_path_new_from_indices(cursor, -1);
        gtk_tree_view_set_cursor(GTK_TREE_VIEW(tree), first, NULL, FALSE);
        gtk_tree_path_free(first);
    }
    updating = FALSE;
}
