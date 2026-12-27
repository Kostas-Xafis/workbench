// The server decides membership. This local switch narrows lists without
// preventing a direct link or search from opening another visible project.
#pragma once

typedef struct {
    char *key;
    const char *name;
    GPtrArray *projects;
    gboolean folded;
} NavGroup;
static struct {
    GtkWidget *picker, *caption;
    json_object *orgs;
    GPtrArray *groups;
    GHashTable *by_project;
    NavGroup *active, *personal;
    gboolean member;
    char *prefs;
} scope;

static const char *nav_group_id(void) { return scope.active ? scope.active->key : ""; }
static gboolean nav_scoped(void) { return scope.active != NULL; }
static gboolean nav_in_group(const char *slug) {
    if (!nav_scoped()) return TRUE;
    if (!slug || !*slug) return FALSE;
    NavGroup *g = g_hash_table_lookup(scope.by_project,slug);
    return (g ? g : scope.personal) == scope.active;
}
static void nav_group_free(gpointer ptr) {
    NavGroup *g = ptr;
    g_ptr_array_unref(g->projects);
    g_free(g->key);
    g_free(g);
}
static NavGroup *nav_group_new(json_object *org) {
    NavGroup *g = g_new0(NavGroup,1);
    g->key = org ? g_strconcat("org:",strfield(org,"slug"),NULL) : g_strdup("personal");
    g->name = org ? strfield(org,"name") : "Personal";
    g->folded = g_key_file_get_boolean(shell.prefs,scope.prefs,g->key,NULL);
    g->projects = g_ptr_array_new();
    g_ptr_array_add(scope.groups,g);
    return g;
}
static void nav_draw_projects(gboolean rebuild);
static void nav_scope_changed(void);
static void nav_scope_title(void) {
    const char *name = scope.active ? scope.active->name : "All";
    gtk_label_set_text(GTK_LABEL(scope.caption),name);
    g_autofree char *tip = g_strdup_printf("Show projects of · %s",name);
    gtk_widget_set_tooltip_text(scope.picker,tip);
    atk_object_set_name(gtk_widget_get_accessible(scope.picker),tip);
    g_autofree char *title = scope.active && scope.active!=scope.personal ?
        g_strconcat("Workbench · ",name,NULL) : g_strdup("Workbench");
    gtk_window_set_title(GTK_WINDOW(window),title);
}
static void nav_scope_pick(GtkCheckMenuItem *item, gpointer ptr) {
    if (!gtk_check_menu_item_get_active(item) || scope.active==ptr) return;
    scope.active = ptr;
    g_key_file_set_string(shell.prefs,scope.prefs,"selected",nav_group_id());
    shell_save();
    nav_scope_title();
    nav_draw_projects(TRUE);
    nav_scope_changed();
}
static void nav_scope_new(GtkWidget *rail) {
    scope.picker = pack(rail,gtk_menu_button_new(),FALSE);
    gtk_widget_set_no_show_all(scope.picker,TRUE);
    GtkWidget *row = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,6);
    gtk_container_add(GTK_CONTAINER(scope.picker),row);
    scope.caption = pack(row,gtk_label_new("All"),TRUE);
    gtk_label_set_xalign(GTK_LABEL(scope.caption),0);
    gtk_label_set_ellipsize(GTK_LABEL(scope.caption),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(scope.caption),14);
    pack(row,gtk_image_new_from_icon_name("pan-down-symbolic",GTK_ICON_SIZE_MENU),FALSE);
    gtk_widget_show_all(row);
    const char *instance = g_getenv("WB_NATIVE_INSTANCE");
    scope.prefs = g_strconcat("Projects-",instance ? instance : "default",NULL);
    scope.groups = g_ptr_array_new_with_free_func(nav_group_free);
    scope.by_project = g_hash_table_new(g_str_hash,g_str_equal);
}

// Rebuild only when projects, membership or organizations change. The project
// and organization arrays stay referenced for the index's full lifetime.
static gboolean nav_scope_index(void) {
    json_object *projects = json_object_object_get(board_data,"projects");
    json_object *orgs = json_object_object_get(board_data,"orgs");
    gboolean member = intfield(board_data,"member");
    if (nav.logos && scope.member==member && json_object_equal(scope.orgs,orgs) &&
        json_object_equal(nav.logos,projects)) return FALSE;
    gtk_menu_button_set_popup(GTK_MENU_BUTTON(scope.picker),NULL);
    scope.active = NULL;
    scope.member = member;
    g_hash_table_remove_all(scope.by_project);
    g_hash_table_remove_all(nav.logo_cache);
    g_ptr_array_set_size(scope.groups,0);
    json_object_put(scope.orgs);
    scope.orgs = json_object_get(orgs);
    json_object_put(nav.logos);
    nav.logos = json_object_get(projects);
    g_autoptr(GHashTable) by_org = g_hash_table_new(g_str_hash,g_str_equal);
    for (size_t i=0;i<ed_count(orgs);i++) {
        json_object *org = ed_at(orgs,i);
        g_hash_table_insert(by_org,(gpointer)strfield(org,"slug"),nav_group_new(org));
    }
    scope.personal = nav_group_new(NULL);
    for (size_t i=0;i<ed_count(projects);++i) {
        json_object *p = ed_at(projects,i);
        NavGroup *g = g_hash_table_lookup(by_org,strfield(p,"org"));
        if (!g) g = scope.personal;
        g_hash_table_insert(scope.by_project,(gpointer)strfield(p,"slug"),g);
        if (!*strfield(p,"archived_at")) g_ptr_array_add(g->projects,p);
    }

    g_autofree char *saved = g_key_file_get_string(shell.prefs,scope.prefs,"selected",NULL);
    guint groups = scope.groups->len - (member ? 1 : 0), populated = 0;
    for (guint i=0;i<groups;i++) {
        NavGroup *g = g_ptr_array_index(scope.groups,i);
        if (g->projects->len) populated++;
        if (groups>1 && !g_strcmp0(saved,g->key)) scope.active = g;
    }
    gboolean visible = populated>1 || scope.active;
    if (visible) {
        GtkWidget *menu = gtk_menu_new();
        GSList *radio = NULL;
        for (guint i=0;i<=groups;i++) {
            NavGroup *g = i ? g_ptr_array_index(scope.groups,i-1) : NULL;
            g_autofree char *name = g ? g_strdup_printf("%s  (%u)",g->name,g->projects->len) : g_strdup("All");
            GtkWidget *item = gtk_radio_menu_item_new_with_label(radio,name);
            radio = gtk_radio_menu_item_get_group(GTK_RADIO_MENU_ITEM(item));
            if (g==scope.active) gtk_check_menu_item_set_active(GTK_CHECK_MENU_ITEM(item),TRUE);
            g_signal_connect(item,"toggled",G_CALLBACK(nav_scope_pick),g);
            gtk_menu_shell_append(GTK_MENU_SHELL(menu),item);
        }
        gtk_menu_button_set_popup(GTK_MENU_BUTTON(scope.picker),menu);
        gtk_widget_show_all(menu);
    }
    gtk_widget_set_visible(scope.picker,visible);
    nav_scope_title();
    return TRUE;
}
static void nav_group_fold(GtkButton *button, gpointer ptr) {
    NavGroup *g = ptr;
    g->folded = !g->folded;
    g_key_file_set_boolean(shell.prefs,scope.prefs,g->key,g->folded);
    shell_save();
    nav_draw_projects(TRUE);
}
static void nav_group_heading(NavGroup *g) {
    GtkWidget *b = pack(nav.projects,gtk_button_new(),FALSE);
    gtk_widget_set_name(b,"place");
    GtkWidget *row = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,6);
    gtk_container_add(GTK_CONTAINER(b),row);
    pack(row,gtk_image_new_from_icon_name(g->folded ? "pan-end-symbolic" : "pan-down-symbolic",GTK_ICON_SIZE_MENU),FALSE);
    GtkWidget *name = pack(row,gtk_label_new(g->name),TRUE);
    gtk_widget_set_name(name,"section-title");
    gtk_label_set_ellipsize(GTK_LABEL(name),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(name),12);
    gtk_label_set_xalign(GTK_LABEL(name),0);
    g_autofree char *n = g_strdup_printf("%u",g->projects->len);
    GtkWidget *size = pack(row,gtk_label_new(n),FALSE);
    gtk_widget_set_name(size,"snapshot");
    GtkWidget *count = pack(row,gtk_label_new(""),FALSE);
    gtk_widget_set_name(count,"counter");
    g_object_set_data(G_OBJECT(b),"caption",name);
    g_object_set_data(G_OBJECT(b),"size",size);
    g_object_set_data(G_OBJECT(b),"count",count);
    g_object_set_data(G_OBJECT(b),"nav-group",g);
    g_signal_connect(b,"clicked",G_CALLBACK(nav_group_fold),g);
}
static void nav_group_count(GtkWidget *b,NavGroup *g,GHashTable *counts) {
    int mine = 0;
    for (guint i=0;i<g->projects->len;i++)
        mine += GPOINTER_TO_INT(g_hash_table_lookup(counts,strfield(g_ptr_array_index(g->projects,i),"slug")));
    nav_count(g_object_get_data(G_OBJECT(b),"count"),g->folded ? mine : 0);
    g_autofree char *tip = g_strdup_printf("%s %s · %u %s · %d waiting on you",
        g->folded ? "Expand" : "Collapse",g->name,g->projects->len,g->projects->len==1 ? "project" : "projects",mine);
    gtk_widget_set_tooltip_text(b,tip);
    atk_object_set_name(gtk_widget_get_accessible(b),tip);
}
