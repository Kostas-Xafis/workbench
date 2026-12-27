// Secondary views live only while open. Reports and account tools use the
// existing authenticated desktop host, launched only on explicit request.
#pragma once
#include "projects.h"
#define FIELD(x,k) json_object_object_get((x),(k))
static const struct { const char *name, *path, *route; } views[] = {
    {"Agents", "agents?project=*", "#agents"},
    {"Jobs", "jobs", "#jobs"},
    {"Catch up", "catchup", "#catchup"},
    {"Reports", "reports", NULL},
    {"Links", "links", NULL},
    {"Trackers", "trackers", NULL},
    {"Usage", "usage", "#usage"},
    {"Analytics", "analytics", "#analytics"},
    {"Search all items and notes", "items", NULL}
};
enum { AGENTS, JOBS, CATCHUP, REPORTS, LINKS, TRACKERS, USAGE, ANALYTICS, ARCHIVE };

static void record(GtkListStore *model, const char *section, const char *title, const char *detail, json_object *obj) {
    gtk_list_store_insert_with_values(model,NULL,-1,0,section,1,title,2,detail,3,obj,-1);
}
static void jobs_rows(GtkListStore *model, json_object *groups, const char *key) {
    for (size_t i = 0; i < ed_count(groups); i++) {
        json_object *group = ed_at(groups,i);
        const char *source = strfield(group,key);
        const char *types[] = {"running","recent"};
        for (int j = 0; j < 2; j++) {
            json_object *jobs = FIELD(group,types[j]);
            for (size_t n = 0; n < ed_count(jobs); n++) {
                json_object *job = ed_at(jobs,n);
                const char *title = strfield(job,"title");
                g_autofree char *state = g_strdup_printf("%s  %s",strfield(job,"status"),strfield(job,"step"));
                record(model,source,*title ? title : strfield(job,"workflow"),state,FIELD(job,"item"));
            }
        }
    }
}

static void usage_rows(GtkListStore *model, json_object *data) {
    // Same compact row schema as ui/usage.js. Only aggregate on opening Usage.
    json_object *projects = FIELD(data,"projects"), *entries = FIELD(data,"rows");
    typedef struct { double cost; gint64 tokens, requests; } Total;
    g_autofree Total *totals = g_new0(Total,ed_count(projects));
    for (size_t n = 0; n < ed_count(entries); n++) {
        json_object *row = ed_at(entries,n);
        size_t p = json_object_get_int(ed_at(row,2));
        if (p >= ed_count(projects)) continue;
        totals[p].requests += json_object_get_int64(ed_at(row,6));
        for (int i = 7; i <= 13; i++) {
            if (i == 12) totals[p].cost += json_object_get_double(ed_at(row,i));
            else totals[p].tokens += json_object_get_int64(ed_at(row,i));
        }
    }
    for (size_t i = 0; i < ed_count(projects); i++) {
        Total t = totals[i];
        if (!t.requests && !t.tokens) continue;
        g_autofree char *counts = g_strdup_printf("%"G_GINT64_FORMAT" requests · %"G_GINT64_FORMAT" tokens",t.requests,t.tokens);
        g_autofree char *price = g_strdup_printf("$%.2f estimated",t.cost);
        record(model,strfield(ed_at(projects,i),"name"),counts,price,NULL);
    }
}
static void analytics_rows(GtkListStore *model, json_object *data) {
    json_object *entries = FIELD(data,"rows");
    const char *keys[] = {"visits","signups","users","paying","trials","revenue"};
    for (size_t n = ed_count(entries); n; n--) {
        json_object *row = ed_at(entries,n-1);
        GString *text = g_string_new("");
        for (int i = 0; i < G_N_ELEMENTS(keys); i++) {
            if (FIELD(row,keys[i]))
                g_string_append_printf(text,"%s%s %s",text->len ? "   " : "",keys[i],strfield(row,keys[i]));
        }
        record(model,strfield(row,"project"),text->str,strfield(row,"date"),NULL);
        g_string_free(text,TRUE);
    }
}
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
static const char *populate(GtkListStore *model, int index, json_object *data) {
    if (index == JOBS) {
        jobs_rows(model,FIELD(data,"devices"),"device");
        jobs_rows(model,FIELD(FIELD(data,"github"),"projects"),"project");
    } else if (index == AGENTS) {
        const char *types[] = {"running","ready","lost","stuck","waits_on_you","finished"};
        const char *names[] = {"Running","Ready to merge","Branch missing","Stuck","Waiting on you","Finished"};
        for (int i = 0; i < G_N_ELEMENTS(types); i++) {
            json_object *group = FIELD(data,types[i]);
            for (size_t n = 0; n < ed_count(group); n++) {
                json_object *item = FIELD(ed_at(group,n),"item");
                record(model,names[i],strfield(item,"title"),strfield(item,"project"),item);
            }
        }
    } else if (index == USAGE) usage_rows(model,data);
    else if (index == ANALYTICS) analytics_rows(model,data);
    else {
        const char *until = "";
        json_object *list = index == CATCHUP ? FIELD(data,"done") : data;
        for (size_t n = 0; n < ed_count(list); n++) {
            json_object *row = ed_at(list,n);
            const char *title = strfield(row,index == LINKS ? "label" : "title");
            const char *detail = strfield(row,"status");
            g_autofree char *text = NULL;
            if (index == REPORTS) detail = strfield(row,"updated_at");
            if (index == LINKS) detail = strfield(row,"url");
            if (index == TRACKERS) detail = text = tracker_values(row);
            if (index == CATCHUP) {
                detail = strfield(row,"done_at");
                if (strcmp(detail,until) > 0) until = detail;
            }
            record(model,strfield(row,"project"),title,detail,row);
        }
        return until;
    }
    return "";
}
static void panel_load(int index) {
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
    gboolean link = index == LINKS;
    int id = intfield(row,"id");
    GtkWidget *d = ed_dialog(link ? "Board link" : "Manual tracker","Save",&box);
    const char *fields[] = {link ? "label" : "title",link ? "url" : "name", "project",link ? "grp" : "unit"};
    const char *names[] = {"Name",link ? "URL" : "Identifier", "Project slug",link ? "Group" : "Unit"};
    GtkWidget *entries[4];
    for (int i = 0; i < 4; i++) {
        ed_line(box,names[i],"project");
        entries[i] = ed_entry(box,"",strfield(row,fields[i]));
    }
    if (ed_show(d) == GTK_RESPONSE_OK) {
        json_object *body = json_object_new_object();
        for (int i = 0; i < 4; i++) ed_set(body,fields[i],gtk_entry_get_text(GTK_ENTRY(entries[i])));
        if (!link) ed_set(body,"kind","manual");
        g_autofree char *path = id ? g_strdup_printf("/api/%s/%d",views[index].path,id) : g_strdup_printf("/api/%s",views[index].path);
        request_api("saved",id ? "PATCH" : "POST",path,body);
    }
    gtk_widget_destroy(d);
}
static void panel_action(int index, json_object *row) {
    int id = intfield(row,"id");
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
        g_autofree char *route = g_strdup_printf("#report/%d",id);
        open_board(route);
    } else if (index == TRACKERS) {
        gboolean manual = ed_is(row,"kind","manual");
        g_autofree char *path = g_strdup_printf("/api/trackers/%d/%s",id,manual ? "reading" : "refresh");
        GtkWidget *box;
        GtkWidget *d = ed_dialog(strfield(row,"title"),manual ? "Record" : "Refresh",&box);
        g_autofree char *text = tracker_values(row);
        ed_line(box,text,"status");
        GtkWidget *e = manual ? ed_entry(box,"New reading","") : NULL;
        if (ed_show(d) == GTK_RESPONSE_OK) {
            json_object *body = json_object_new_object();
            if (manual) ed_set(body,"text",gtk_entry_get_text(GTK_ENTRY(e)));
            request_api("saved","POST",path,body);
        }
        gtk_widget_destroy(d);
    } else reveal_item(id);
}
static void activate_row(GtkTreeView *view, GtkTreePath *path, GtkTreeViewColumn *column, gpointer d) {
    gtk_dialog_response(GTK_DIALOG(d),GTK_RESPONSE_OK);
}
static void panel_show(int index, json_object *data) {
    GtkWidget *box;
    GtkListStore *model = gtk_list_store_new(4,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_POINTER);
    const char *until = populate(model,index,data);
    int count = gtk_tree_model_iter_n_children(GTK_TREE_MODEL(model),NULL);
    gboolean actionable = count && index != USAGE && index != ANALYTICS;
    GtkWidget *d = ed_dialog(views[index].name,actionable ? index == TRACKERS ? "Reading…" : "Open" : NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(d),870,540);
    g_autofree char *summary = g_strdup_printf("%s   ·   %d",views[index].name,count);
    ed_line(box,summary,"brand");
    GtkWidget *list = gtk_tree_view_new_with_model(GTK_TREE_MODEL(model));
    g_object_unref(model);
    const char *headers[] = {"Group","Name","Details"};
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
    if (actionable) g_signal_connect(list,"row-activated",G_CALLBACK(activate_row),d);
    GtkWidget *scroll = scroller(box,list);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_AUTOMATIC,GTK_POLICY_AUTOMATIC);
    if (!count) ed_line(box,"Nothing to show here yet.","empty");
    if (views[index].route) gtk_dialog_add_button(GTK_DIALOG(d),"Full view",1);
    if (*until) gtk_dialog_add_button(GTK_DIALOG(d),"Mark as seen",2);
    if (index == TRACKERS || index == LINKS) gtk_dialog_add_button(GTK_DIALOG(d),"Add…",3);
    if (index == LINKS && count) gtk_dialog_add_button(GTK_DIALOG(d),"Edit…",4);
    if (index != ARCHIVE) gtk_dialog_add_button(GTK_DIALOG(d),"Reload",5);
    int response = ed_show(d);
    json_object *row = NULL;
    GtkTreeIter iter;
    if (gtk_tree_selection_get_selected(gtk_tree_view_get_selection(GTK_TREE_VIEW(list)),NULL,&iter))
        gtk_tree_model_get(GTK_TREE_MODEL(model),&iter,3,&row,-1);
    gtk_widget_destroy(d);
    if (response == 1) open_board(views[index].route);
    if (response == 2) {
        json_object *body = json_object_new_object();
        ed_set(body,"until",until);
        request_api("saved","PUT","/api/catchup",body);
    }
    if (response == 3 || (response == 4 && row)) panel_form(index,response == 3 ? NULL : row);
    if (response == 5) panel_load(index);
    if (response == GTK_RESPONSE_OK && actionable) panel_action(index,row);
}

static void panel_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (g_str_has_prefix(tag,"proj:")) { projects_reply(tag,ok,data,error); return; }
    if (!ok) { feedback(error); return; }
    if (!strcmp(tag,"saved")) { feedback("Saved."); return; }
    if (g_str_has_prefix(tag,"list:")) {
        int index = atoi(tag+5);
        feedback("");
        if (index >= 0 && index < G_N_ELEMENTS(views)) panel_show(index,data);
    }
}
static void workspace_action(GtkWidget *item, gpointer key) {
    const char *action = key;
    if (*action == '#') open_board(action);
    else if (!strcmp(action,"projects") || !strcmp(action,"goals") || !strcmp(action,"rulings")) projects_open(action);
    else for (int i = 0; i < G_N_ELEMENTS(views); i++) if (!strcmp(action,views[i].path)) panel_load(i);
}
static void workspace_entry(GtkWidget *menu, const char *label, const char *action) {
    GtkWidget *item = label ? gtk_menu_item_new_with_label(label) : gtk_separator_menu_item_new();
    gtk_menu_shell_append(GTK_MENU_SHELL(menu),item);
    if (action) g_signal_connect(item,"activate",G_CALLBACK(workspace_action),(gpointer)action);
}
static void panel_menu(GtkWidget *top) {
    GtkWidget *b = pack(top,gtk_menu_button_new(),FALSE);
    gtk_button_set_label(GTK_BUTTON(b),"Workspace ▾");
    GtkWidget *menu = gtk_menu_new();
    workspace_entry(menu,"Projects","projects");
    workspace_entry(menu,"Goals","goals");
    workspace_entry(menu,"Rulings","rulings");
    workspace_entry(menu,NULL,NULL);
    for (int i = 0; i < G_N_ELEMENTS(views); i++) workspace_entry(menu,views[i].name,views[i].path);
    workspace_entry(menu,NULL,NULL);
    workspace_entry(menu,"Vault ↗","#vault");
    workspace_entry(menu,"Settings ↗","#settings");
    workspace_entry(menu,"Setup ↗","#welcome");
    workspace_entry(menu,"Full board ↗","#inbox");
    gtk_widget_show_all(menu);
    gtk_menu_button_set_popup(GTK_MENU_BUTTON(b),menu);
}
#undef FIELD
