// The inline and first-run settings views share all validation and requests.
// Only one may own the section widgets and their outstanding replies at a time.
#pragma once
static struct {
    GtkWidget *root, *search, *tabs[G_N_ELEMENTS(st_pages)], *no_match, *title, *scope;
    GtkWidget *body, *status, *save, *scroll;
    guint reload;
    gboolean changing;
} sv;
static const struct { int page; const char *name, *icon, *topics; } sv_tabs[] = {
    {ST_PROJECTS,"Projects","folder-symbolic","rules repositories folders archive ordering instructions"},
    {ST_AGENTS,"Agents","utilities-terminal-symbolic","permissions daily cost limits command model effort schedule autopilot vault"},
    {ST_DESKTOP,"Notifications","preferences-system-notifications-symbolic","start login desktop tray updates"},
    {ST_DATA,"Data","drive-harddisk-symbolic","export backups compact retention history readings tidy restore"},
    {ST_PEOPLE,"People & devices","system-users-symbolic","invite phone pair member join access guest"},
    {ST_ORGS,"Organizations","folder-publicshare-symbolic","groups move projects order"},
    {ST_PRIVACY,"Privacy & sharing","changes-prevent-symbolic","links public report data sources secrets vault"},
    {ST_YOU,"Your board","avatar-default-symbolic","name day starts owner"},
    {ST_OWNERS,"Assignments","view-list-symbolic","deadlines asks days cap default kind owner"},
    {ST_HEALTH,"Health checks","emblem-ok-symbolic","diagnostics service errors troubleshooting"},
    {ST_ABOUT,"About","help-about-symbolic","version updates board server"},
    {ST_SETUP,"Setup guide","help-browser-symbolic","welcome getting started instructions"}
};
static gboolean sv_allowed(int page) {
    return !intfield(board_data,"member") || page == ST_DESKTOP || page == ST_ABOUT ||
           page == ST_PEOPLE || page == ST_ORGS;
}
static void sv_search(GtkEditable *entry, gpointer unused) {
    g_autofree char *q = g_utf8_casefold(gtk_entry_get_text(GTK_ENTRY(entry)),-1);
    g_strstrip(q);
    int matched = 0;
    for (size_t i = 0; i < G_N_ELEMENTS(sv_tabs); ++i) {
        int page = sv_tabs[i].page;
        g_autofree char *words = g_strjoin(" ",st_pages[page].title,sv_tabs[i].name,sv_tabs[i].topics,NULL);
        g_autofree char *folded = g_utf8_casefold(words,-1);
        gboolean show = sv_allowed(page) && strstr(folded,q);
        gtk_widget_set_visible(sv.tabs[page],show);
        if (show) matched++;
    }
    gtk_widget_set_visible(sv.no_match,matched == 0);
}
static gboolean settings_view_can_close(void) {
    if (!st.embedded) return TRUE;
    if (st.wait || sv.changing) return FALSE;
    if (!st.dirty) return TRUE;
    sv.changing = TRUE;
    gboolean discard = st_confirm("Discard unsaved changes in this section?","Discard");
    sv.changing = FALSE;
    return discard;
}
static void sv_cancel_reload(void) {
    if (sv.reload) { g_source_remove(sv.reload); sv.reload = 0; }
}
static gboolean settings_view_leave(void) {
    if (!st.embedded) return TRUE;
    if (!settings_view_can_close()) return FALSE;
    sv_cancel_reload();
    gtk_container_foreach(GTK_CONTAINER(st.body),(GtkCallback)gtk_widget_destroy,NULL);
    g_hash_table_unref(st.fields);
    g_ptr_array_unref(st.responses);
    g_free(st.focus);
    memset(&st,0,sizeof st);
    return TRUE;
}
static void sv_draw(void) {
    sv_cancel_reload();
    sv.changing = TRUE;
    for (size_t i = 0; i < G_N_ELEMENTS(st_pages); i++) {
        GtkStyleContext *style = gtk_widget_get_style_context(sv.tabs[i]);
        if (st.page == i) gtk_style_context_add_class(style,"current");
        else gtk_style_context_remove_class(style,"current");
    }
    gtk_label_set_text(GTK_LABEL(sv.title),st_pages[st.page].title);
    gtk_label_set_text(GTK_LABEL(sv.scope),st.page == ST_DESKTOP ? "This app" :
        st.page == ST_ABOUT || st.page == ST_PROJECTS ? "" : "This board");
    st_draw();
    if (!st.quit) {
        gtk_widget_show_all(st.body);
        gtk_widget_set_visible(st.save,g_hash_table_size(st.fields) != 0);
        gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(sv.scroll)),0);
    }
    sv.changing = FALSE;
}
static gboolean sv_deferred_reload(gpointer unused) {
    sv.reload = 0;
    if (st.embedded && !st.quit && settings_view_can_close()) sv_draw();
    return G_SOURCE_REMOVE;
}
static void settings_view_reload(void) {
    // Defer widget destruction until the current button/selection callback returns.
    if (!sv.reload && !st.quit && !st.wait && !sv.changing)
        sv.reload = g_idle_add(sv_deferred_reload,NULL);
}
static void sv_save(void) {
    if (!st.embedded || st.wait || sv.changing || !st.dirty) return;
    if (st_save_fields() && !st.quit) {
        sv_draw();
        if (!st.quit && !*gtk_label_get_text(GTK_LABEL(st.status))) st_status("Saved.");
    }
}
static void settings_view_enter(const char *section) {
    if (!sv.root || st.quit || (!st.embedded && st.dialog)) return;
    int page = intfield(board_data,"member") ? ST_DESKTOP : ST_PROJECTS;
    if (section) for (size_t i = 0; i < G_N_ELEMENTS(st_pages); ++i)
        if (!strcmp(section,st_pages[i].id) && sv_allowed(i)) page = i;
    if (st.embedded && st.page == page) return;
    if (!settings_view_can_close()) return;
    if (!st.embedded) {
        st.embedded = TRUE;
        st.dialog = window;
        st.responses = g_ptr_array_new_with_free_func(st_release);
        st.fields = g_hash_table_new(g_str_hash,g_str_equal);
        st.body = sv.body;
        st.save = sv.save;
        st.status = sv.status;
    }
    st.page = page;
    st.step = -1;
    g_clear_pointer(&st.focus,g_free);
    gtk_entry_set_text(GTK_ENTRY(sv.search),"");
    sv_search(GTK_EDITABLE(sv.search),NULL);
    sv_draw();
}
static void sv_pick(GtkButton *button, gpointer data) {
    settings_view_enter(st_pages[GPOINTER_TO_INT(data)].id);
}
static void sv_first(GtkEntry *entry, gpointer unused) {
    for (size_t i = 0; i < G_N_ELEMENTS(sv_tabs); i++) {
        int page = sv_tabs[i].page;
        if (gtk_widget_get_visible(sv.tabs[page])) {
            settings_view_enter(st_pages[page].id);
            break;
        }
    }
}
static void sv_shutdown(GtkWidget *widget, gpointer unused) {
    sv_cancel_reload();
    if (st.embedded) st_exit(widget,NULL);
}
static GtkWidget *settings_view_new(void) {
    sv.root = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,24);
    gtk_widget_set_name(sv.root,"sv");
    GtkWidget *tabs = gtk_box_new(GTK_ORIENTATION_VERTICAL,2);
    GtkWidget *left = pack(sv.root,gtk_scrolled_window_new(NULL,NULL),FALSE);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(left),GTK_POLICY_NEVER,GTK_POLICY_AUTOMATIC);
    gtk_container_add(GTK_CONTAINER(left),tabs);
    gtk_widget_set_size_request(tabs,196,-1);
    sv.search = pack(tabs,gtk_search_entry_new(),FALSE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(sv.search),"Find a setting");
    gtk_entry_set_width_chars(GTK_ENTRY(sv.search),12);
    gtk_widget_set_margin_bottom(sv.search,10);
    g_signal_connect(sv.search,"changed",G_CALLBACK(sv_search),NULL);
    g_signal_connect(sv.search,"activate",G_CALLBACK(sv_first),NULL);
    for (size_t i = 0; i < G_N_ELEMENTS(sv_tabs); i++) {
        int page = sv_tabs[i].page;
        GtkWidget *btn = sv.tabs[page] = pack(tabs,gtk_button_new(),FALSE);
        gtk_widget_set_name(btn,"sv-tab");
        gtk_widget_set_tooltip_text(btn,st_pages[page].title);
        atk_object_set_name(gtk_widget_get_accessible(btn),st_pages[page].title);
        GtkWidget *line = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,9);
        gtk_container_add(GTK_CONTAINER(btn),line);
        pack(line,gtk_image_new_from_icon_name(sv_tabs[i].icon,GTK_ICON_SIZE_MENU),FALSE);
        GtkWidget *caption = pack(line,gtk_label_new(sv_tabs[i].name),TRUE);
        gtk_label_set_xalign(GTK_LABEL(caption),0);
        gtk_label_set_ellipsize(GTK_LABEL(caption),PANGO_ELLIPSIZE_END);
        g_signal_connect(btn,"clicked",G_CALLBACK(sv_pick),GINT_TO_POINTER(page));
    }
    sv.no_match = st_label(tabs,"No matching sections","reference");
    GtkWidget *panel = group(sv.root,"sv-panel",GTK_ORIENTATION_VERTICAL,12,TRUE);
    GtkWidget *bar = group(panel,"sv-bar",GTK_ORIENTATION_HORIZONTAL,12,FALSE);
    sv.title = pack(bar,gtk_label_new(""),FALSE);
    gtk_widget_set_name(sv.title,"sv-title");
    sv.scope = pack(bar,gtk_label_new(""),TRUE);
    gtk_label_set_xalign(GTK_LABEL(sv.scope),0);
    gtk_widget_set_name(sv.scope,"sv-scope");
    button(bar,"Reload",G_CALLBACK(st_reload));
    sv.body = gtk_box_new(GTK_ORIENTATION_VERTICAL,12);
    gtk_widget_set_name(sv.body,"sv-body");
    sv.scroll = scroller(panel,sv.body);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(sv.scroll),GTK_POLICY_AUTOMATIC,GTK_POLICY_AUTOMATIC);
    GtkWidget *foot = group(panel,"sv-bottom",GTK_ORIENTATION_HORIZONTAL,12,FALSE);
    sv.status = pack(foot,gtk_label_new(""),TRUE);
    gtk_label_set_xalign(GTK_LABEL(sv.status),0);
    gtk_label_set_line_wrap(GTK_LABEL(sv.status),TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(sv.status),PANGO_ELLIPSIZE_END);
    gtk_label_set_lines(GTK_LABEL(sv.status),3);
    sv.save = button(foot,"Save changes",G_CALLBACK(sv_save));
    g_signal_connect(window,"destroy",G_CALLBACK(sv_shutdown),NULL);
    return sv.root;
}

// Keep archived projects separate. Movement swaps two unarchived slugs from
// the same organization without disrupting the other organizations.
static int sv_neighbor(int pos, int step) {
    json_object *p = ed_at(st.list,pos);
    for (int i = pos + step; i >= 0 && i < ed_count(st.list); i += step) {
        json_object *next = ed_at(st.list,i);
        if (!*strfield(next,"archived_at") && ed_is(next,"org",strfield(p,"org"))) return i;
    }
    return -1;
}
static void sv_move(GtkWidget *button, gpointer data) {
    int pos = GPOINTER_TO_INT(data);
    int next = sv_neighbor(pos,GPOINTER_TO_INT(g_object_get_data(G_OBJECT(button),"step")));
    if (next < 0) return;
    json_object *slugs = json_object_new_array();
    for (int i = 0; i < ed_count(st.list); i++) {
        json_object *p = ed_at(st.list,i == pos ? next : i == next ? pos : i);
        if (!*strfield(p,"archived_at")) json_object_array_add(slugs,json_object_new_string(strfield(p,"slug")));
    }
    json_object *body = json_object_new_object();
    json_object_object_add(body,"slugs",slugs);
    st_update("PUT","/api/project-order",body);
}
static void sv_project_button(GtkWidget *row, const char *label, json_object *p, const char *key) {
    GtkWidget *b = st_action(row,label,G_CALLBACK(st_project_action),key);
    g_object_set_data(G_OBJECT(b),"project",p);
}
static void sv_expand_project(GtkExpander *exp, GParamSpec *prop, gpointer data) {
    if (!gtk_expander_get_expanded(exp) || gtk_bin_get_child(GTK_BIN(exp))) return;
    json_object *p = data, *folders = st_get(p,"folders");
    GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL,8);
    gtk_container_add(GTK_CONTAINER(exp),box);
    GtkWidget *tools = group(box,"sv-tools",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
    gboolean archived = *strfield(p,"archived_at");
    sv_project_button(tools,"Rename…",p,"name");
    sv_project_button(tools,archived ? "Unarchive" : "Archive…",p,"archive");
    if (archived) sv_project_button(tools,"Remove empty project…",p,"remove");
    if (st_get(p,"agents") && !archived) {
        GtkWidget *row = group(box,"sv-tools",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
        sv_project_button(row,"Copy instructions…",p,"rules");
        sv_project_button(row,"Update with agent…",p,"update");
    }
    for (size_t i = 0; i < ed_count(folders); ++i) {
        json_object *f = ed_at(folders,i);
        GtkWidget *row = group(box,"sv-tools",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
        g_autofree char *text = g_strdup_printf("%s · %s",strfield(f,"name"),strfield(f,"path"));
        gtk_widget_set_hexpand(st_label(row,text,"caption"),TRUE);
        g_autofree char *key = g_strdup_printf("%zu",i);
        sv_project_button(row,"Set folder…",p,key);
    }
    gtk_widget_show_all(box);
}
static void sv_projects(json_object *projects) {
    st.list = projects;
    if (!ed_count(projects)) { st_hint("Add a project to see its folder and agent rules here."); return; }
    st_hint("Expand a project to change its name, folders or agent rules. The arrows set the order in the sidebar.");
    for (int archived = 0; archived <= 1; ++archived) {
        GtkWidget *list = NULL;
        for (int i = 0; i < ed_count(projects); i++) {
            json_object *p = ed_at(projects,i);
            if (!!*strfield(p,"archived_at") != archived) continue;
            if (!list) {
                if (archived) st_title("Archived");
                list = group(st.body,"sv-options",GTK_ORIENTATION_VERTICAL,0,FALSE);
            }
            GtkWidget *row = group(list,"sv-option",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
            if (!archived) {
                GtkWidget *order = group(row,"sv-order",GTK_ORIENTATION_VERTICAL,0,FALSE);
                gtk_widget_set_valign(order,GTK_ALIGN_START);
                for (int step = -1; step <= 1; step += 2) {
                    const char *icon = step < 0 ? "go-up-symbolic" : "go-down-symbolic";
                    GtkWidget *b = pack(order,gtk_button_new_from_icon_name(icon,GTK_ICON_SIZE_MENU),FALSE);
                    gtk_widget_set_tooltip_text(b,step < 0 ? "Move up" : "Move down");
                    gtk_widget_set_sensitive(b,sv_neighbor(i,step) >= 0);
                    g_object_set_data(G_OBJECT(b),"step",GINT_TO_POINTER(step));
                    g_signal_connect(b,"clicked",G_CALLBACK(sv_move),GINT_TO_POINTER(i));
                }
            }
            GtkWidget *exp = pack(row,gtk_expander_new(NULL),TRUE);
            gtk_expander_set_label_fill(GTK_EXPANDER(exp),TRUE);
            GtkWidget *head = gtk_box_new(GTK_ORIENTATION_VERTICAL,3);
            GtkWidget *line = group(head,"sv-name",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
            GtkWidget *name = pack(line,gtk_label_new(strfield(p,"name")),TRUE);
            gtk_label_set_xalign(GTK_LABEL(name),0);
            gtk_label_set_ellipsize(GTK_LABEL(name),PANGO_ELLIPSIZE_END);
            g_autofree char *info = g_strdup_printf("%d open  ·  %d reports",intfield(p,"open"),intfield(st_get(p,"usage"),"reports"));
            if (!archived) st_label(line,info,"reference");
            const char *folder = strfield(p,"path");
            GtkWidget *path = pack(head,gtk_label_new(*folder ? folder : "No folder"),FALSE);
            gtk_widget_set_name(path,"reference");
            gtk_widget_set_tooltip_text(path,folder);
            gtk_label_set_ellipsize(GTK_LABEL(path),PANGO_ELLIPSIZE_MIDDLE);
            gtk_label_set_xalign(GTK_LABEL(path),0);
            json_object *rules = st_get(p,"agents");
            if (!archived && rules) st_label(head,ed_is(rules,"state","current") ? "Agent rules up to date" :
                ed_is(rules,"state","outdated") ? "Agent rules out of date" : ed_is(rules,"state","manual") ?
                "Custom agent rules" : "No agent rules yet","reference");
            gtk_expander_set_label_widget(GTK_EXPANDER(exp),head);
            g_signal_connect(exp,"notify::expanded",G_CALLBACK(sv_expand_project),p);
        }
    }
}
