// Secondary views keep their data only while open.
#pragma once
#define FIELD(x,k) json_object_object_get((x),(k))
static const struct { const char *name, *path; } views[] = {
    {"Agents", "agents?project=*"},
    {"Permissions", "permissions"},
    {"Jobs", "jobs"},
    {"Catch up", "catchup"},
    {"Reports", "reports"},
    {"Links", "links"},
    {"Trackers", "trackers"},
    {"Usage", "usage"},
    {"Analytics", "analytics"},
    {"Search all items and notes", "items"}
};
enum { AGENTS, PERMISSIONS, JOBS, CATCHUP, REPORTS, LINKS, TRACKERS, USAGE, ANALYTICS, ARCHIVE };
static void panel_load(int index);
#include "activity.h"
#include "tracker.h"
#include "metrics.h"

static char *tracker_values(json_object *obj) {
    json_object *meters = FIELD(FIELD(obj,"reading"),"meters");
    GString *text = g_string_new(strfield(obj,"error"));
    for (size_t i = 0; i < ed_count(meters); i++) {
        json_object *m = ed_at(meters,i);
        if (text->len) g_string_append(text," · ");
        g_string_append_printf(text,"%s %s%s%s%s",strfield(m,"label"),
            FIELD(m,"value") ? strfield(m,"value") : strfield(m,"text"),
            FIELD(m,"max") ? "/" : "",strfield(m,"max"),strfield(m,"unit"));
    }
    if (!text->len) g_string_append(text,"No reading");
    return g_string_free(text,FALSE);
}
static void panel_load(int index) {
    if (index != ARCHIVE && index != USAGE && index != ANALYTICS) {
        nav_select(views[index].path);
        return;
    }
    const char *path = views[index].path;
    g_autofree char *tag = g_strdup_printf("list:%d",index);
    g_autofree char *query = NULL;
    if (index == ARCHIVE) {
        GtkWidget *box;
        GtkWidget *d = ed_dialog(views[index].name,"Search",&box);
        GtkWidget *e = ed_entry(box,"Search titles, descriptions and notes",gtk_entry_get_text(GTK_ENTRY(search)));
        gtk_entry_set_activates_default(GTK_ENTRY(e),TRUE);
        if (ed_show(d) == GTK_RESPONSE_OK) query = g_uri_escape_string(gtk_entry_get_text(GTK_ENTRY(e)),NULL,FALSE);
        gtk_widget_destroy(d);
        if (!query || !*query) return;
    }
    g_autofree char *api = g_strconcat("/api/",path,query ? "?q=" : "",query,NULL);
    feedback("Loading…");
    request_api(tag,"GET",api,NULL);
}
static void panel_form(int index, json_object *row) {
    GtkWidget *box;
    if (index == TRACKERS) { tracker_show(row); return; }
    int id = intfield(row,"id");
    GtkWidget *d = ed_dialog("Board link","Save",&box);
    const char *fields[] = {"label","url","project","grp"};
    const char *names[] = {"Name","URL","Project slug","Group"};
    GtkWidget *entries[4];
    for (int i = 0; i < 4; i++) {
        ed_line(box,names[i],"project");
        entries[i] = ed_entry(box,"",strfield(row,fields[i]));
    }
    if (ed_show(d) == GTK_RESPONSE_OK) {
        json_object *body = json_object_new_object();
        for (int i = 0; i < 4; i++) ed_set(body,fields[i],gtk_entry_get_text(GTK_ENTRY(entries[i])));
        g_autofree char *path = id ? g_strdup_printf("/api/%s/%d",views[index].path,id) : g_strdup_printf("/api/%s",views[index].path);
        request_api("saved",id ? "PATCH" : "POST",path,body);
    }
    gtk_widget_destroy(d);
}
static void panel_action(int index, json_object *row) {
    int id = intfield(row,"id");
    if (index == JOBS || index == AGENTS || index == CATCHUP || index == PERMISSIONS) {
        activity_show(row,index);
        return;
    }
    if (index == LINKS) {
        const char *url = strfield(row,"url");
        if (!g_str_has_prefix(url,"https://") && !g_str_has_prefix(url,"http://")) {
            feedback("Only HTTP and HTTPS links can open here.");
            return;
        }
        GError *error = NULL;
        if (!gtk_show_uri_on_window(GTK_WINDOW(window),url,GDK_CURRENT_TIME,&error)) {
            feedback(error->message);
            g_error_free(error);
        }
    } else if (!id) feedback("No linked work item.");
    else if (index == REPORTS) {
        reports_open(id);
    } else if (index == TRACKERS) tracker_show(row);
    else reveal_item(id);
}
static void activate_row(GtkTreeView *view, GtkTreePath *path, GtkTreeViewColumn *column, gpointer d) {
    gtk_dialog_response(GTK_DIALOG(d),GTK_RESPONSE_OK);
}
// The archive search is a transient result picker above the current page.
static void archive_results(json_object *data) {
    GtkWidget *box;
    GtkListStore *model = gtk_list_store_new(4,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_POINTER);
    int count = ed_count(data);
    for (int i=0;i<count;++i) {
        json_object *row = ed_at(data,i);
        gtk_list_store_insert_with_values(model,NULL,-1,0,strfield(row,"project"),
            1,strfield(row,"title"),2,strfield(row,"status"),3,row,-1);
    }
    GtkWidget *d = ed_dialog(views[ARCHIVE].name,count ? "Open" : NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(d),870,540);
    g_autofree char *summary = g_strdup_printf("Search results   ·   %d",count);
    ed_line(box,summary,"brand");
    GtkWidget *list = gtk_tree_view_new_with_model(GTK_TREE_MODEL(model));
    g_object_unref(model);
    const char *headers[] = {"Project","Title","Status"};
    for (int i = 0; i < 3; i++) {
        GtkCellRenderer *cell = gtk_cell_renderer_text_new();
        g_object_set(cell,"ellipsize",PANGO_ELLIPSIZE_END,"xpad",10,"ypad",11,NULL);
        GtkTreeViewColumn *col = gtk_tree_view_column_new_with_attributes(headers[i],cell,"text",i,NULL);
        gtk_tree_view_column_set_resizable(col,TRUE);
        gtk_tree_view_column_set_sizing(col,GTK_TREE_VIEW_COLUMN_FIXED);
        gtk_tree_view_column_set_fixed_width(col,i==0 ? 150 : i==1 ? 350 : 205);
        gtk_tree_view_column_set_expand(col,i==1);
        gtk_tree_view_append_column(GTK_TREE_VIEW(list),col);
    }
    gtk_tree_view_set_search_column(GTK_TREE_VIEW(list),1);
    gtk_tree_view_set_tooltip_column(GTK_TREE_VIEW(list),2);
    if (count) g_signal_connect(list,"row-activated",G_CALLBACK(activate_row),d);
    GtkWidget *scroll = scroller(box,list);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_AUTOMATIC,GTK_POLICY_AUTOMATIC);
    if (!count) ed_line(box,"Nothing to show here yet.","empty");

    int response = ed_show(d);
    json_object *row = NULL;
    GtkTreeIter iter;
    if (gtk_tree_selection_get_selected(gtk_tree_view_get_selection(GTK_TREE_VIEW(list)),NULL,&iter))
        gtk_tree_model_get(GTK_TREE_MODEL(model),&iter,3,&row,-1);
    gtk_widget_destroy(d);

    if (response == GTK_RESPONSE_OK && row) reveal_item(intfield(row,"id"));
}

static void panel_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (g_str_has_prefix(tag,"tracker:")) { tracker_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"vault:")) { vault_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"settings:")) { settings_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"desktop:")) { desktop_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"reports:")) { reports_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"activity:")) { activity_reply(tag,ok,data,error); return; }
    if (g_str_has_prefix(tag,"proj:")) { projects_reply(tag,ok,data,error); return; }
    if (!ok) { feedback(error); return; }
    if (!strcmp(tag,"saved")) { feedback("Saved."); return; }
    if (g_str_has_prefix(tag,"list:")) {
        int index = atoi(tag+5);
        feedback("");
        if (index == USAGE || index == ANALYTICS) metrics_show(index,data);
        else if (index == ARCHIVE) archive_results(data);
    }
}
static void workspace_action(GtkWidget *item, gpointer key) {
    nav_select(key);
}
static void workspace_tools(GtkWidget *menu) {
    const char *entries[][2] = {
        {"Manage projects…","projects"},{"Goals…","goals"},{"Rulings…","rulings"},
        {"Reports","reports"},{"Trackers","trackers"},{"Links","links"},{"Permissions","permissions"},
        {"Search all items and notes…","archive"},{"Setup guide…","welcome"}
    };
    for (guint i=0;i<G_N_ELEMENTS(entries);i++) {
        GtkWidget *entry = gtk_menu_item_new_with_label(entries[i][0]);
        gtk_menu_shell_append(GTK_MENU_SHELL(menu),entry);
        g_signal_connect(entry,"activate",G_CALLBACK(workspace_action),(gpointer)entries[i][1]);
    }
    gtk_menu_shell_append(GTK_MENU_SHELL(menu),gtk_separator_menu_item_new());
}
#undef FIELD
