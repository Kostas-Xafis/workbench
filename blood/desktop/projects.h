// The same master/detail dialog serves projects, goals and rulings. Keep edits in
// the form across failed requests. Never apply replies to a newer dialog.
#pragma once
static struct {
    GtkWidget *dialog, *list, *form, *query, *scope, *status, *content;
    GtkWidget *inputs[8], *linked;
    const char *fields[8], *view;
    int count;
    gboolean project, goal;
    json_object *all, *selected;
    char *focus;
} proj;
static guint proj_request;
#include "queue.h"

static void proj_call(const char *method, const char *path, json_object *body) {
    gtk_widget_set_sensitive(proj.content, FALSE);
    gtk_label_set_text(GTK_LABEL(proj.status), !strcmp(method, "GET") ? "Loading…" : "Saving…");
    g_autofree char *tag = g_strdup_printf("proj:%u:%s", ++proj_request, method);
    request_api(tag, method, path, body);
}
static void proj_load(void) {
    g_autofree char *path = g_strdup_printf("/api/%s", proj.view);
    proj_call("GET", path, NULL);
}
static const char *proj_key(json_object *item) {
    return strfield(item, proj.project ? "slug" : "id");
}
static void proj_write(const char *method, const char *suffix, json_object *body) {
    g_autofree char *path = g_strdup_printf("/api/%s/%s%s", proj.view, proj_key(proj.selected), suffix);
    proj_call(method, path, body);
}
static void proj_toggle(void) {
    json_object *body = json_object_new_object();
    gboolean archived = *strfield(proj.selected, proj.project ? "archived_at" : "retired_at");
    json_object_object_add(body, proj.project ? "archived" : "retired", json_object_new_boolean(!archived));
    proj_write("PATCH", "", body);
}
static void proj_delete(void) {
    if (ed_confirm(proj.dialog, "Remove this empty project permanently?", "Remove"))
        proj_write("DELETE", "", NULL);
}
static void proj_folder(void) {
    g_autofree char *path = ed_prompt("Folder on this computer · leave blank to reset", "Apply",
        strfield(proj.selected, "here"), TRUE, NULL, NULL);
    if (!path) return;
    json_object *body = json_object_new_object();
    ed_set(body, "path", path);
    proj_write("PUT", "/folder", body);
}
static void proj_move(int step) {
    json_object *body = json_object_new_object();
    if (proj.goal) {
        json_object_object_add(body, "move", json_object_new_int(step));
        proj_write("PATCH", "", body);
        return;
    }
    int n = (int)ed_count(proj.all), pos = 0;
    while (pos < n && ed_at(proj.all, pos) != proj.selected) pos++;
    int next = pos + step;
    if (pos == n || next < 0 || next >= n) { json_object_put(body); return; }
    json_object *slugs = json_object_new_array();
    for (int i = 0; i < n; i++) {
        int idx = i == pos ? next : i == next ? pos : i;
        json_object_array_add(slugs, json_object_new_string(proj_key(ed_at(proj.all, idx))));
    }
    json_object_object_add(body, "slugs", slugs);
    proj_call("PUT", "/api/project-order", body);
}
static void proj_up(void) { proj_move(-1); }
static void proj_down(void) { proj_move(1); }
static void proj_action(GtkWidget *menu, const char *label, GCallback action) {
    GtkWidget *entry = gtk_menu_item_new_with_label(label);
    g_signal_connect_swapped(entry, "activate", action, NULL);
    gtk_menu_shell_append(GTK_MENU_SHELL(menu), entry);
}
static void proj_active(void) {
    json_object *body = json_object_new_object();
    json_object_object_add(body, "active", json_object_new_boolean(TRUE));
    proj_write("PATCH", "", body);
}
static void proj_open_item(void) {
    const char *id = gtk_combo_box_get_active_id(GTK_COMBO_BOX(proj.linked));
    if (id) {
        reveal_item(g_ascii_strtoull(id, NULL, 10));
        gtk_dialog_response(GTK_DIALOG(proj.dialog), GTK_RESPONSE_CLOSE);
    }
}
static void proj_linked(json_object *item) {
    json_object *items = json_object_object_get(board_data, "items");
    proj.linked = NULL;
    for (size_t i = 0; i < ed_count(items); i++) {
        json_object *row = ed_at(items, i);
        if (proj.goal ? intfield(row, "goal_id") != intfield(item, "id") :
            proj.project ? !ed_is(row, "project", strfield(item, "slug")) :
            intfield(row, "id") != intfield(item, "item_id")) continue;
        if (!proj.linked) {
            proj.linked = ed_choice(proj.form, "Items", "", NULL);
            GtkWidget *row_box = gtk_widget_get_parent(proj.linked);
            button(row_box, "Show", G_CALLBACK(proj_open_item));
        }
        g_autofree char *title = g_strdup_printf("%s · %s", strfield(row, "title"), strfield(row, "status"));
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(proj.linked), strfield(row, "id"), title);
    }
    if (proj.linked) gtk_combo_box_set_active(GTK_COMBO_BOX(proj.linked), 0);
}
static void proj_save(void) {
    json_object *body = json_object_new_object();
    for (int i = 0; i < proj.count; i++) {
        g_autofree char *value = ed_value(proj.inputs[i]);
        const char *field = proj.fields[i];
        if (!proj.selected || !ed_is(proj.selected, field, value) ||
            (!strcmp(field, "text") && intfield(proj.selected, "drafted")))
            ed_set(body, field, value);
    }
    if (!json_object_object_length(body)) {
        gtk_label_set_text(GTK_LABEL(proj.status), "No changes to save.");
        json_object_put(body);
    } else if (proj.selected) {
        proj_write("PATCH", "", body);
    } else {
        g_autofree char *path = g_strdup_printf("/api/%s", proj.view);
        proj_call("POST", path, body);
    }
}
static void proj_field(const char *field, GtkWidget *input) {
    proj.fields[proj.count] = field;
    proj.inputs[proj.count++] = input;
}
static void proj_entry(const char *field, const char *name, const char *hint) {
    proj_field(field, ed_entry(ed_row(proj.form, name), hint, strfield(proj.selected, field)));
}
static void proj_choices(GtkWidget *choice, gboolean all, const char *selected) {
    json_object *projects = json_object_object_get(board_data, "projects");
    if (all) gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(choice), "", "All projects");
    for (size_t i = 0; i < ed_count(projects); i++) {
        json_object *p = ed_at(projects, i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(choice), strfield(p, "slug"), strfield(p, "name"));
    }
    if (!selected || !gtk_combo_box_set_active_id(GTK_COMBO_BOX(choice), selected))
        gtk_combo_box_set_active(GTK_COMBO_BOX(choice), 0);
}
static void proj_clear(void) {
    gtk_container_foreach(GTK_CONTAINER(proj.form), (GtkCallback)gtk_widget_destroy, NULL);
    proj.count = 0;
    proj.selected = NULL;
}
static void proj_show(json_object *item) {
    proj_clear();
    proj.selected = item;
    g_free(proj.focus);
    proj.focus = g_strdup(proj_key(item));
    gtk_label_set_text(GTK_LABEL(proj.status), "");
    GtkWidget *box = proj.form;
    if (proj.project) {
        if (item) {
            g_autofree char *summary = g_strdup_printf("%s   ·   %d open   ·   %d for you%s",
                proj_key(item), intfield(item, "open"), intfield(item, "mine"),
                *strfield(item, "archived_at") ? "   ·   Archived" : "");
            ed_line(box, summary, "status");
        } else proj_entry("slug", "Slug", "my-project");
        proj_entry("name", "Name", "Project name");
        proj_entry("path", "Folder", "Project path");
        proj_entry("icon", "Icon", "Automatic");
        if (item) {
            proj_entry("org", "Organization", "Slug or blank for personal");
            GtkWidget *folder = ed_row(box, "This device");
            const char *here = strfield(item, "here");
            GtkWidget *path = pack(folder, gtk_label_new(*here ? here : "Automatic"), TRUE);
            gtk_label_set_xalign(GTK_LABEL(path), 0);
            gtk_label_set_ellipsize(GTK_LABEL(path), PANGO_ELLIPSIZE_MIDDLE);
            gtk_widget_set_tooltip_text(path, here);
            button(folder, "Change", G_CALLBACK(proj_folder));
        }
    } else {
        if (!item || !proj.goal) {
            GtkWidget *project = ed_choice(box, "Project", "", NULL);
            proj_choices(project, FALSE, item ? strfield(item, "project") :
                gtk_combo_box_get_active_id(GTK_COMBO_BOX(proj.scope)));
            proj_field("project", project);
        }
        if (proj.goal) {
            if (item) {
                json_object *stats = json_object_object_get(item, "stats");
                size_t blockers = ed_count(json_object_object_get(stats, "blockers"));
                g_autofree char *summary = g_strdup_printf("%s%s   ·   %d of %d done   ·   %zu %s",
                    strfield(item, "project"), intfield(item, "is_active") ? "   ·   Active" : "",
                    intfield(stats, "done"), intfield(stats, "total"), blockers, blockers == 1 ? "blocker" : "blockers");
                ed_line(box, summary, "status");
                const char *states[] = { "open", "Open", "done", "Done", "dropped", "Dropped", NULL };
                proj_field("status", ed_choice(box, "Status", strfield(item, "status"), states));
            }
            proj_entry("title", "Title", "What are we working toward?");
            proj_entry("due", "Target date", "YYYY-MM-DD");
            ed_line(box, "Description", "reference");
            proj_field("body", ed_text(box, strfield(item, "body"), 110));
        } else {
            if (*strfield(item, "question")) ed_line(box, strfield(item, "question"), "reference");
            ed_line(box, intfield(item, "drafted") ? "Draft · save to confirm" : "Ruling", "status");
            proj_field("text", ed_text(box, strfield(item, "text"), 128));
        }
    }
    if (item) proj_linked(item);
    GtkWidget *actions = group(box, "actions", GTK_ORIENTATION_HORIZONTAL, 6, FALSE);
    gtk_widget_set_name(button(actions, item ? "Save" : "Create", G_CALLBACK(proj_save)), "primary");
    if (item && !proj.goal) {
        gboolean retired = *strfield(item, proj.project ? "archived_at" : "retired_at");
        button(actions, retired ? "Restore" : proj.project ? "Archive" : "Retire", G_CALLBACK(proj_toggle));
    }
    if (item && proj.project) {
        button(actions, "Next up & Autopilot", G_CALLBACK(queue_project));
        GtkWidget *more = pack(actions, gtk_menu_button_new(), FALSE);
        gtk_button_set_label(GTK_BUTTON(more), "More ▾");
        GtkWidget *menu = gtk_menu_new();
        proj_action(menu, "Move up", G_CALLBACK(proj_up));
        proj_action(menu, "Move down", G_CALLBACK(proj_down));
        proj_action(menu, "Remove…", G_CALLBACK(proj_delete));
        gtk_widget_show_all(menu);
        gtk_menu_button_set_popup(GTK_MENU_BUTTON(more), menu);
    }
    if (item && proj.goal && ed_is(item, "status", "open")) {
        if (!intfield(item, "is_active")) button(actions, "Make active", G_CALLBACK(proj_active));
        button(actions, "Move up", G_CALLBACK(proj_up));
        button(actions, "Move down", G_CALLBACK(proj_down));
    }
    gtk_widget_show_all(box);
}
static void proj_new(void) {
    gtk_tree_selection_unselect_all(gtk_tree_view_get_selection(GTK_TREE_VIEW(proj.list)));
    proj_show(NULL);
}
static void proj_pick(GtkTreeSelection *selection, gpointer data) {
    GtkTreeIter iter;
    GtkTreeModel *model;
    if (!gtk_tree_selection_get_selected(selection, &model, &iter)) return;
    int index;
    gtk_tree_model_get(model, &iter, 0, &index, -1);
    proj_show(ed_at(proj.all, index));
}
static void proj_filter(void) {
    GtkTreeView *list = GTK_TREE_VIEW(proj.list);
    GtkListStore *store = GTK_LIST_STORE(gtk_tree_view_get_model(list));
    gtk_list_store_clear(store);
    const char *scope = proj.scope ? gtk_combo_box_get_active_id(GTK_COMBO_BOX(proj.scope)) : NULL;
    g_autofree char *query = g_utf8_casefold(gtk_entry_get_text(GTK_ENTRY(proj.query)), -1);
    GtkTreeIter target;
    gboolean found = FALSE;
    for (size_t i = 0; i < ed_count(proj.all); i++) {
        json_object *p = ed_at(proj.all, i);
        if (scope && *scope && !ed_is(p, "project", scope)) continue;
        const char *title = strfield(p, proj.project ? "name" : proj.goal ? "title" : "text");
        const char *project = strfield(p, proj.project ? "slug" : "project");
        const char *state = proj.project ? (*strfield(p, "archived_at") ? "archived" : "project") :
            proj.goal ? (intfield(p, "is_active") ? "active" : strfield(p, "status")) :
            *strfield(p, "retired_at") ? "retired" : intfield(p, "drafted") ? "draft" : "live";
        if (*query) {
            g_autofree char *haystack = g_strjoin(" ", title, project, state, strfield(p, "question"), strfield(p, "body"), NULL);
            g_autofree char *folded = g_utf8_casefold(haystack, -1);
            if (!strstr(folded, query)) continue;
        }
        g_autofree char *line = g_markup_printf_escaped("<b>%s</b>\n<small>%s   ·   %s</small>", title, project, state);
        GtkTreeIter iter;
        gtk_list_store_insert_with_values(store, &iter, -1, 0, (int)i, 1, line, -1);
        if (!found || !g_strcmp0(proj.focus, proj_key(p))) target = iter;
        found = TRUE;
    }
    if (found) {
        GtkTreePath *path = gtk_tree_model_get_path(GTK_TREE_MODEL(store), &target);
        gtk_tree_view_set_cursor(list, path, NULL, FALSE);
        gtk_tree_view_scroll_to_cell(list, path, NULL, FALSE, 0, 0);
        gtk_tree_path_free(path);
    } else {
        proj_clear();
        gtk_widget_show(ed_line(proj.form, "No matches. Use New to add one.", "reference"));
    }
}
static void projects_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (g_str_has_prefix(tag, "proj:queue:")) { queue_reply(tag, ok, data, error); return; }
    g_autofree char *prefix = g_strdup_printf("proj:%u:", proj_request);
    if (!proj.dialog || !g_str_has_prefix(tag, prefix)) {
        if (!ok) feedback(error);
        return;
    }
    gtk_widget_set_sensitive(proj.content, TRUE);
    gtk_label_set_text(GTK_LABEL(proj.status), ok ? "" : error);
    if (!ok) return;
    if (!g_str_has_suffix(tag, ":GET")) {
        if (g_str_has_suffix(tag, ":POST") && !proj.goal) {
            g_free(proj.focus);
            proj.focus = g_strdup(proj_key(data));
        }
        proj_load();
        return;
    }
    json_object_put(proj.all);
    proj.all = json_object_get(data);
    proj_filter();
}
static void projects_open(const char *view) {
    if (proj.dialog) return;
    proj.view = view;
    proj.project = !strcmp(view, "projects");
    proj.goal = !strcmp(view, "goals");
    GtkWidget *box;
    proj.dialog = ed_dialog(proj.project ? "Projects" : proj.goal ? "Goals" : "Rulings", NULL, &box);
    gtk_window_set_default_size(GTK_WINDOW(proj.dialog), 900, 590);
    proj.content = group(box, "project-panel", GTK_ORIENTATION_VERTICAL, 12, TRUE);
    GtkWidget *bar = group(proj.content, "toolbar", GTK_ORIENTATION_HORIZONTAL, 8, FALSE);
    proj.query = pack(bar, gtk_search_entry_new(), TRUE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(proj.query), "Filter by name or status");
    if (!proj.project) {
        proj.scope = pack(bar, gtk_combo_box_text_new(), FALSE);
        g_autofree char *slug = gtk_combo_box_get_active(GTK_COMBO_BOX(filters[2])) > 0 ?
            gtk_combo_box_text_get_active_text(GTK_COMBO_BOX_TEXT(filters[2])) : NULL;
        proj_choices(proj.scope, TRUE, slug);
        g_signal_connect_swapped(proj.scope, "changed", G_CALLBACK(proj_filter), NULL);
    }
    button(bar, "Refresh", G_CALLBACK(proj_load));
    if (proj.project) button(bar, "Start next…", G_CALLBACK(queue_preview));
    button(bar, "New", G_CALLBACK(proj_new));
    GtkWidget *split = group(proj.content, "columns", GTK_ORIENTATION_HORIZONTAL, 18, TRUE);
    GtkListStore *store = gtk_list_store_new(2, G_TYPE_INT, G_TYPE_STRING);
    proj.list = gtk_tree_view_new_with_model(GTK_TREE_MODEL(store));
    g_object_unref(store);
    gtk_tree_view_set_headers_visible(GTK_TREE_VIEW(proj.list), FALSE);
    GtkCellRenderer *cell = gtk_cell_renderer_text_new();
    g_object_set(cell, "ellipsize", PANGO_ELLIPSIZE_END, "xpad", 12, "ypad", 9, NULL);
    gtk_tree_view_insert_column_with_attributes(GTK_TREE_VIEW(proj.list), -1, "", cell, "markup", 1, NULL);
    gtk_widget_set_size_request(scroller(split, proj.list), 300, -1);
    proj.form = gtk_box_new(GTK_ORIENTATION_VERTICAL, 9);
    gtk_widget_set_size_request(scroller(split, proj.form), 460, -1);
    proj.status = ed_line(box, "", "status");
    g_signal_connect(gtk_tree_view_get_selection(GTK_TREE_VIEW(proj.list)), "changed", G_CALLBACK(proj_pick), NULL);
    g_signal_connect_swapped(proj.query, "changed", G_CALLBACK(proj_filter), NULL);
    proj_load();
    ed_show(proj.dialog);
    gtk_widget_destroy(proj.dialog);
    json_object_put(proj.all);
    g_free(proj.focus);
    memset(&proj, 0, sizeof(proj));
}
