// Project Next up follows the server's item order. The board-wide preview uses
// /queue instead, which skips blocked work and projects already on Autopilot.
#pragma once
enum queue_step { Q_ITEMS, Q_AUTO, Q_SWITCH, Q_ORDER, Q_PLAN, Q_LIMITS, Q_START };
static struct {
    GtkWidget *dialog, *content, *tree, *status, *toggle, *summary, *apply, *goal;
    GtkListStore *rows;
    const char *slug;
    json_object *next;
    enum queue_step step;
    gboolean on;
    int count, sent, started, ids[4];
    char *failed;
} queue_ui;
static guint queue_serial;

static void queue_call(enum queue_step step, const char *path, json_object *body) {
    g_autofree char *tag = g_strdup_printf("proj:queue:%u", ++queue_serial);
    queue_ui.step = step;
    gtk_widget_set_sensitive(queue_ui.content, FALSE);
    gtk_label_set_text(GTK_LABEL(queue_ui.status), !body ? "Loading…" : step == Q_START ? "Starting…" : "Saving…");
    request_api(tag, !body ? "GET" : step == Q_START ? "POST" : "PUT", path, body);
}
static void queue_load(void) {
    gtk_list_store_clear(queue_ui.rows);
    gtk_widget_set_sensitive(queue_ui.apply, FALSE);
    if (!queue_ui.slug) { queue_call(Q_PLAN, "/api/queue", NULL); return; }
    gtk_widget_set_sensitive(queue_ui.toggle, FALSE);
    const char *goal = gtk_combo_box_get_active_id(GTK_COMBO_BOX(queue_ui.goal));
    g_autofree char *path = g_strdup_printf("/api/items?project=%s&owner=agent&status=todo&goal=%s",
        queue_ui.slug, goal ? goal : "");
    queue_call(Q_ITEMS, path, NULL);
}
static void queue_toggle(void) {
    if (!queue_ui.on && !ed_confirm(queue_ui.dialog,
        "Turn on Autopilot? An agent may start immediately. The board will keep starting eligible items in the saved order, one at a time, within your agent limits.",
        "Turn on Autopilot")) return;
    json_object *body = json_object_new_object();
    json_object_object_add(body, "on", json_object_new_boolean(!queue_ui.on));
    g_autofree char *path = g_strdup_printf("/api/projects/%s/autopilot", queue_ui.slug);
    queue_call(Q_SWITCH, path, body);
}
static void queue_autopilot(json_object *state) {
    gboolean archived = *strfield(proj.selected, "archived_at");
    queue_ui.on = archived ? intfield(proj.selected, "autopilot") : intfield(state, "on");
    const char *why = strfield(state, "why");
    const char *ref = strfield(json_object_object_get(state, "run"), "ref");
    g_autofree char *running = g_strdup_printf("Running wb-%s", ref);
    gtk_label_set_text(GTK_LABEL(queue_ui.summary), archived ? "This project is archived." :
        !queue_ui.on ? "Autopilot is off." : *ref ? running : *why ? why : "Autopilot starts eligible work when a slot is free.");
    gtk_button_set_label(GTK_BUTTON(queue_ui.toggle), queue_ui.on ? "Turn off Autopilot" : "Turn on Autopilot…");
    gtk_widget_set_sensitive(queue_ui.toggle, !archived || queue_ui.on);
}
static void queue_move(int step) {
    GtkTreeIter iter, other;
    GtkTreeSelection *selection = gtk_tree_view_get_selection(GTK_TREE_VIEW(queue_ui.tree));
    if (!gtk_tree_selection_get_selected(selection, NULL, &iter)) return;
    other = iter;
    GtkTreeModel *model = GTK_TREE_MODEL(queue_ui.rows);
    if (!(step < 0 ? gtk_tree_model_iter_previous(model, &other) : gtk_tree_model_iter_next(model, &other))) return;
    gtk_list_store_swap(queue_ui.rows, &iter, &other);
    GtkTreePath *path = gtk_tree_model_get_path(model, &iter);
    gtk_tree_view_set_cursor(GTK_TREE_VIEW(queue_ui.tree), path, NULL, FALSE);
    gtk_tree_path_free(path);
}
static void queue_up(void) { queue_move(-1); }
static void queue_down(void) { queue_move(1); }
static gboolean queue_key(GtkWidget *tree, GdkEventKey *key, gpointer unused) {
    if (!(key->state & GDK_MOD1_MASK) || (key->keyval != GDK_KEY_Up && key->keyval != GDK_KEY_Down)) return FALSE;
    queue_move(key->keyval == GDK_KEY_Up ? -1 : 1);
    return TRUE;
}
static void queue_save(void) {
    if (queue_ui.on && !ed_confirm(queue_ui.dialog, "Autopilot is on. Use this order for future starts?", "Save order")) return;
    GtkTreeModel *model = GTK_TREE_MODEL(queue_ui.rows);
    GtkTreeIter iter;
    if (!gtk_tree_model_get_iter_first(model, &iter)) return;
    json_object *refs = json_object_new_array();
    do {
        g_autofree char *ref = NULL;
        gtk_tree_model_get(model, &iter, 0, &ref, -1);
        json_object_array_add(refs, json_object_new_string(ref));
    } while (gtk_tree_model_iter_next(model, &iter));
    json_object *body = json_object_new_object();
    json_object_object_add(body, "refs", refs);
    g_autofree char *path = g_strdup_printf("/api/projects/%s/order", queue_ui.slug);
    queue_call(Q_ORDER, path, body);
}
static void queue_append(json_object *item) {
    g_autofree char *ref = g_strdup_printf("wb-%s", strfield(item, "ref"));
    g_autofree char *line = g_markup_printf_escaped("<b>%s</b>\n<small>%s   ·   %s   ·   P%d</small>",
        strfield(item, "title"), strfield(item, "project"), ref, intfield(item, "priority"));
    gtk_list_store_insert_with_values(queue_ui.rows, NULL, -1, 0, ref, 1, line, 2, intfield(item, "id"), -1);
}
static void queue_show(void) {
    GtkTreeIter iter;
    int id;
    if (!gtk_tree_selection_get_selected(gtk_tree_view_get_selection(GTK_TREE_VIEW(queue_ui.tree)), NULL, &iter)) return;
    gtk_tree_model_get(GTK_TREE_MODEL(queue_ui.rows), &iter, 2, &id, -1);
    reveal_item(id);
    gtk_dialog_response(GTK_DIALOG(queue_ui.dialog), GTK_RESPONSE_CLOSE);
    if (proj.dialog) gtk_dialog_response(GTK_DIALOG(proj.dialog), GTK_RESPONSE_CLOSE);
}
static void queue_candidates(json_object *info) {
    int slots = MIN(intfield(info, "atOnce") - intfield(info, "running"), intfield(info, "perDay") - intfield(info, "today"));
    if (!intfield(info, "on") || !intfield(info, "allowed") || intfield(info, "limited")) slots = 0;
    int limit = slots > 0 ? MIN(4, slots) : 4;
    json_object *folders = json_object_object_get(info, "folders"), *active = json_object_object_get(info, "active");
    queue_ui.count = 0;
    for (size_t i = 0; i < ed_count(queue_ui.next) && queue_ui.count < limit; i++) {
        json_object *item = ed_at(queue_ui.next, i);
        if (!nav_in_group(strfield(item,"project"))) continue;
        gboolean found = FALSE;
        for (size_t j = 0; j < ed_count(folders); j++)
            if (ed_is(item, "project", json_object_get_string(ed_at(folders, j)))) found = TRUE;
        for (size_t j = 0; j < ed_count(active); j++)
            if (intfield(ed_at(active, j), "item_id") == intfield(item, "id")) found = FALSE;
        if (!found) continue;
        queue_append(item);
        queue_ui.ids[queue_ui.count++] = intfield(item, "id");
    }
    const char *why = strfield(info, "why");
    gtk_label_set_text(GTK_LABEL(queue_ui.status), slots <= 0 ? (*why ? why : "No free agent slots.") :
        !queue_ui.count ? "No eligible work in projects with available folders." : "One item per project, within your current limits.");
    gtk_widget_set_sensitive(queue_ui.apply, slots > 0 && queue_ui.count);
}
static void queue_send(void) {
    json_object *body = json_object_new_object();
    json_object_object_add(body, "item", json_object_new_int(queue_ui.ids[queue_ui.sent++]));
    queue_call(Q_START, "/api/runs", body);
}
static void queue_start(void) {
    g_autofree char *ask = g_strdup_printf("Start %d agent%s on the listed work in the project folders?",
        queue_ui.count, queue_ui.count == 1 ? "" : "s");
    if (!ed_confirm(queue_ui.dialog, ask, "Start agents")) return;
    queue_ui.sent = queue_ui.started = 0;
    g_clear_pointer(&queue_ui.failed, g_free);
    queue_send();
}
static void queue_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    g_autofree char *expected = g_strdup_printf("proj:queue:%u", queue_serial);
    if (!queue_ui.dialog || strcmp(tag, expected)) { if (!ok) feedback(error); return; }
    if (!ok && data && queue_ui.step == Q_START && choose_computer(queue_ui.dialog,tag,data)) return;
    gtk_widget_set_sensitive(queue_ui.content, TRUE);
    gtk_label_set_text(GTK_LABEL(queue_ui.status), ok ? "" : error);
    if (!ok && queue_ui.step != Q_START) return;
    switch (queue_ui.step) {
        case Q_ITEMS: {
            int n = 0;
            for (size_t i = 0; i < ed_count(data); i++) {
                json_object *item = ed_at(data, i);
                if (ed_is(item, "kind", "idea")) continue;
                queue_append(item);
                n++;
            }
            gtk_widget_set_sensitive(queue_ui.apply, n > 1);
            queue_call(Q_AUTO, "/api/autopilot", NULL);
            break;
        }
        case Q_AUTO: {
            json_object *state = NULL;
            for (size_t i = 0; i < ed_count(data); i++)
                if (ed_is(ed_at(data, i), "slug", queue_ui.slug)) state = ed_at(data, i);
            queue_autopilot(state);
            if (!gtk_tree_model_iter_n_children(GTK_TREE_MODEL(queue_ui.rows), NULL))
                gtk_label_set_text(GTK_LABEL(queue_ui.status), "No agent to-dos in this selection.");
            break;
        }
        case Q_SWITCH:
            if (*strfield(proj.selected, "archived_at"))
                json_object_object_add(proj.selected, "autopilot", json_object_new_boolean(FALSE));
            queue_autopilot(json_object_object_get(data, "autopilot"));
            break;
        case Q_ORDER:
            gtk_label_set_text(GTK_LABEL(queue_ui.status), "Order saved.");
            break;
        case Q_PLAN:
            json_object_put(queue_ui.next);
            queue_ui.next = json_object_get(json_object_object_get(data, "next"));
            queue_call(Q_LIMITS, "/api/runs", NULL);
            break;
        case Q_LIMITS: queue_candidates(data); break;
        case Q_START:
            if (ok) queue_ui.started++;
            else if (!queue_ui.failed) queue_ui.failed = g_strdup(error);
            if (queue_ui.sent < queue_ui.count) queue_send();
            else {
                g_autofree char *summary = g_strdup_printf("Started %d of %d. %s", queue_ui.started, queue_ui.count,
                    queue_ui.failed ? queue_ui.failed : "Refresh for the next items.");
                gtk_label_set_text(GTK_LABEL(queue_ui.status), summary);
                gtk_widget_set_sensitive(queue_ui.apply, FALSE);
            }
            break;
    }
}
static void queue_open(const char *slug) {
    if (queue_ui.dialog) return;
    queue_ui.slug = slug;
    g_autofree char *title = slug ? g_strdup_printf("Next up · %s", slug) : g_strdup(nav_scoped() ? "Start next · Selected group" : "Start next · All projects");
    GtkWidget *box;
    queue_ui.dialog = ed_dialog(title, NULL, &box);
    gtk_window_set_transient_for(GTK_WINDOW(queue_ui.dialog), GTK_WINDOW(proj.dialog ? proj.dialog : window));
    gtk_window_set_default_size(GTK_WINDOW(queue_ui.dialog), 640, 490);
    queue_ui.content = group(box, "queue", GTK_ORIENTATION_VERTICAL, 10, TRUE);
    if (slug) {
        GtkWidget *line = group(queue_ui.content, "toolbar", GTK_ORIENTATION_HORIZONTAL, 12, FALSE);
        queue_ui.toggle = button(line, "Autopilot", G_CALLBACK(queue_toggle));
        queue_ui.summary = ed_line(line, "", "reference");
        queue_ui.goal = ed_choice(queue_ui.content, "Goal", "", NULL);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(queue_ui.goal), "", "All goals");
        json_object *goals = json_object_object_get(board_data, "goals");
        for (size_t i = 0; i < ed_count(goals); i++) {
            json_object *g = ed_at(goals, i);
            if (ed_is(g, "project", slug)) gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(queue_ui.goal), strfield(g, "id"), strfield(g, "title"));
        }
        gtk_combo_box_set_active(GTK_COMBO_BOX(queue_ui.goal), 0);
        g_signal_connect_swapped(queue_ui.goal, "changed", G_CALLBACK(queue_load), NULL);
        ed_line(queue_ui.content, "Drag or use Alt+↑/↓, then save before changing goals or closing.", "reference");
    }
    queue_ui.rows = gtk_list_store_new(3, G_TYPE_STRING, G_TYPE_STRING, G_TYPE_INT);
    queue_ui.tree = gtk_tree_view_new_with_model(GTK_TREE_MODEL(queue_ui.rows));
    g_object_unref(queue_ui.rows);
    gtk_tree_view_set_headers_visible(GTK_TREE_VIEW(queue_ui.tree), FALSE);
    GtkCellRenderer *cell = gtk_cell_renderer_text_new();
    g_object_set(cell, "ellipsize", PANGO_ELLIPSIZE_END, "xpad", 10, "ypad", 8, NULL);
    gtk_tree_view_insert_column_with_attributes(GTK_TREE_VIEW(queue_ui.tree), -1, "", cell, "markup", 1, NULL);
    scroller(queue_ui.content, queue_ui.tree);
    GtkWidget *actions = group(queue_ui.content, "actions", GTK_ORIENTATION_HORIZONTAL, 8, FALSE);
    button(actions, "Refresh", G_CALLBACK(queue_load));
    button(actions, "Show item", G_CALLBACK(queue_show));
    if (slug) {
        gtk_tree_view_set_reorderable(GTK_TREE_VIEW(queue_ui.tree), TRUE);
        g_signal_connect(queue_ui.tree, "key-press-event", G_CALLBACK(queue_key), NULL);
        button(actions, "Move up", G_CALLBACK(queue_up));
        button(actions, "Move down", G_CALLBACK(queue_down));
    }
    queue_ui.apply = button(actions, slug ? "Save order" : "Start listed work…", slug ? G_CALLBACK(queue_save) : G_CALLBACK(queue_start));
    gtk_widget_set_name(queue_ui.apply, "primary");
    queue_ui.status = ed_line(box, "", "status");
    queue_load();
    ed_show(queue_ui.dialog);
    gtk_widget_destroy(queue_ui.dialog);
    json_object_put(queue_ui.next);
    g_free(queue_ui.failed);
    memset(&queue_ui, 0, sizeof(queue_ui));
}
static void queue_project(void) { queue_open(strfield(proj.selected, "slug")); }
static void queue_preview(void) { queue_open(NULL); }
