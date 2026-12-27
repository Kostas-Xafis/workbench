// The Bun parent owns the connection. Board replacements happen at the outer
// Blood event loop so a GTK dialog can safely refer to the current snapshot.
#pragma once
#if !__has_include(<json-c/json.h>)
#error "Install the json-c development package (libjson-c-dev on Debian or Ubuntu)."
#endif
#include <json-c/json.h>
static json_object *board_data, *pending_board;
static GtkWidget *notice, *connection;
static guint64 current_id, requested_id;
static int cursor, row_count;
static gboolean refreshed, selection_changed;
static void editor_reply(const char *, gboolean, json_object *, const char *);
static void panel_reply(const char *, gboolean, json_object *, const char *);

static const char *strfield(json_object *obj, const char *key) {
    const char *s = json_object_get_string(json_object_object_get(obj, key));
    return s ? s : "";
}
static int intfield(json_object *obj, const char *key) {
    return json_object_get_int(json_object_object_get(obj, key));
}
static GtkWidget *button(GtkWidget *box, const char *title, GCallback clicked) {
    GtkWidget *b = pack(box, gtk_button_new_with_label(title), FALSE);
    if (clicked) g_signal_connect_swapped(b, "clicked", clicked, NULL);
    return b;
}
static void feedback(const char *message) {
    gtk_widget_set_visible(notice,*message != 0);
    gtk_label_set_text(GTK_LABEL(notice), message);
    gtk_widget_set_tooltip_text(notice, message);
}
static void reveal_item(guint64 id) {
    if (live_mode) nav_work(NULL,0);
    requested_id = id;
    for (int i = 0; i < 4; i++) gtk_combo_box_set_active(GTK_COMBO_BOX(filters[i]), 0);
    gtk_entry_set_text(GTK_ENTRY(search), "");
    gtk_widget_grab_focus(tree);
    event = MIN(event, FILTER);
}
static void send_request(const char *op, const char *tag, json_object *obj) {
    json_object_object_add(obj, "op", json_object_new_string(op));
    if (tag) json_object_object_add(obj, "tag", json_object_new_string(tag));
    puts(json_object_to_json_string_ext(obj, JSON_C_TO_STRING_PLAIN));
    fflush(stdout);
    json_object_put(obj);
}
static void request_api(const char *tag, const char *method, const char *path, json_object *body) {
    json_object *obj = json_object_new_object();
    json_object_object_add(obj, "method", json_object_new_string(method));
    json_object_object_add(obj, "path", json_object_new_string(path));
    if (body) json_object_object_add(obj, "body", body);
    send_request("api", tag, obj);
}
static void request_image(const char *tag, int id) {
    json_object *obj = json_object_new_object();
    json_object_object_add(obj, "id", json_object_new_int(id));
    send_request("image", tag, obj);
}
static void refresh_board(void) {
    send_request("refresh", NULL, json_object_new_object());
    if (current_id) editor_refresh();
}
// A list or activity reply can open a modal window. Let the input watch
// return first so live updates continue to drain while the window is open.
static gboolean show_panel_reply(gpointer ptr) {
    json_object *msg = ptr;
    if (event != CLOSE) panel_reply(strfield(msg,"tag"),intfield(msg,"ok"),
        json_object_object_get(msg,"data"),strfield(msg,"error"));
    json_object_put(msg);
    return G_SOURCE_REMOVE;
}
static gboolean receive_line(GIOChannel *source, GIOCondition condition, gpointer unused) {
    gchar *line = NULL;
    GIOStatus status = g_io_channel_read_line(source, &line, NULL, NULL, NULL);
    if (status == G_IO_STATUS_AGAIN) return TRUE;
    if (status != G_IO_STATUS_NORMAL) {
        gtk_widget_destroy(window);
        return FALSE;
    }
    json_object *msg = json_tokener_parse(line);
    g_free(line);
    const char *type = strfield(msg, "type");
    if (!strcmp(type, "board") && json_object_is_type(json_object_object_get(msg, "items"), json_type_array)) {
        json_object_put(pending_board);
        pending_board = json_object_get(msg);
    } else if (!strcmp(type, "status")) {
        const char *info = strfield(msg, "message");
        feedback(info);
        gtk_label_set_text(GTK_LABEL(connection), *info ? "Check connection" :
            intfield(board_data, "cloud") ? "Cloud" : "Local");
    } else if (!strcmp(type, "reply")) {
        const char *tag = strfield(msg, "tag");
        gboolean ok = intfield(msg, "ok");
        json_object *data = json_object_object_get(msg, "data");
        const char *error = strfield(msg, "error");
        if (g_str_has_prefix(tag,"agents:") || g_str_has_prefix(tag,"inbox:") ||
            g_str_has_prefix(tag,"lists:") || g_str_has_prefix(tag,"project:") || g_str_has_prefix(tag,"nav:"))
            nav_reply(tag,ok,data,error);
        else if (g_str_has_prefix(tag, "edit:")) editor_reply(tag, ok, data, error);
        else if (g_str_has_prefix(tag,"list:") || g_str_has_prefix(tag,"activity:"))
            g_idle_add(show_panel_reply,json_object_get(msg));
        else panel_reply(tag, ok, data, error);
    }
    json_object_put(msg);
    return TRUE;
}
static void start_session(void) {
    GIOChannel *channel = g_io_channel_unix_new(0);
    g_io_channel_set_encoding(channel, NULL, NULL);
    g_io_channel_set_flags(channel, G_IO_FLAG_NONBLOCK, NULL);
    g_io_add_watch(channel, G_IO_IN | G_IO_HUP | G_IO_ERR, receive_line, NULL);
    g_io_channel_unref(channel);
}

static json_object *wire;
uint64_t desk_incoming(void) {
    json_object *items = json_object_object_get(pending_board, "items");
    json_object *list = json_object_new_array();
    wire = json_object_new_object();
    json_object_object_add(wire, "items", list);
    for (size_t i = 0; i < json_object_array_length(items); i++) {
        json_object *item = json_object_array_get_idx(items, i);
        json_object *row = json_object_new_object();
        const char *fields[] = {"id", "ref", "project", "title", "body", "kind", "status", "owner", "priority", NULL};
        for (int k = 0; fields[k]; k++)
            json_object_object_add(row, fields[k], json_object_get(json_object_object_get(item, fields[k])));
        if (!json_object_object_get(row, "body")) json_object_object_add(row, "body", json_object_new_string(""));
        json_object_object_add(row, "mine", json_object_new_boolean(intfield(item, "mine")));
        json_object_object_add(row, "deferred", json_object_new_boolean(intfield(item, "deferred")));
        json_object_array_add(list, row);
    }
    return strlen(json_object_to_json_string_ext(wire, JSON_C_TO_STRING_PLAIN));
}
uint64_t desk_receive(char *dest, size_t capacity) {
    const char *text = json_object_to_json_string_ext(wire, JSON_C_TO_STRING_PLAIN);
    size_t n = MIN(capacity, strlen(text));
    memcpy(dest, text, n);
    json_object_put(wire);
    wire = NULL;
    return n;
}
void desk_consume(int valid) {
    if (valid) {
        json_object_put(board_data);
        board_data = pending_board;
        refreshed = TRUE;
        gtk_label_set_text(GTK_LABEL(connection), intfield(board_data, "cloud") ? "Cloud" : "Local");
    } else {
        json_object_put(pending_board);
        feedback("Invalid board data. Keeping the last successful view.");
    }
    pending_board = NULL;
}

static char *saved_filter[3];
void desk_reset(void) {
    updating = TRUE;
    for (int i = 1; i <= 2; i++) {
        GtkComboBoxText *c = GTK_COMBO_BOX_TEXT(filters[i]);
        saved_filter[i] = gtk_combo_box_text_get_active_text(c);
        gtk_combo_box_text_remove_all(c);
        gtk_combo_box_text_append_text(c, i == 1 ? "All statuses" : "All projects");
        gtk_combo_box_set_active(GTK_COMBO_BOX(c), 0);
    }
}
void desk_restored(void) {
    for (int i = 1; i <= 2; i++) g_clear_pointer(&saved_filter[i], g_free);
    updating = FALSE;
    nav_board();
}
