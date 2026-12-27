// The Blood shell owns the stack. Each view is constructed on first visit.
// Store route keys instead of borrowed pointers to an old board snapshot.
#pragma once
static struct {
    GtkWidget *rail, *projects, *entries, *footer, *brand, *heading, *back;
    GtkWidget *here, *badge, *running, *inbox, *agents, *project;
    GtkWidget *lists, *settings, *dashboards[2];
    int list_index;
    gboolean changing, compact;
    GQueue history, logo_queue;
    GtkWidget *pending;
    guint logo_serial;
    json_object *logos;
} nav;
static const char *nav_page(void) {
    return gtk_stack_get_visible_child_name(GTK_STACK(pages));
}
static gboolean nav_is(const char *key) { return !g_strcmp0(nav_page(),key); }
int desk_list_active(void) { return !live_mode || nav_is("work"); }


static void nav_route(GtkButton *b, gpointer unused) {
    g_autofree char *key = g_strdup(g_object_get_data(G_OBJECT(b),"route"));
    nav_select(key);
}
static GtkWidget *nav_icon(GtkWidget *box,const char *icon_name,const char *tip,GCallback action) {
    GtkWidget *b = pack(box,gtk_button_new_from_icon_name(icon_name,GTK_ICON_SIZE_MENU),FALSE);
    gtk_widget_set_tooltip_text(b,tip);
    gtk_widget_set_name(b,"nav-icon");
    atk_object_set_name(gtk_widget_get_accessible(b),tip);
    g_signal_connect_swapped(b,"clicked",action,NULL);
    return b;
}
static const char *nav_route_key(void) {
    return nav_is("lists") ? views[nav.list_index].path : nav_page();
}
static gboolean nav_can_close(void) {
    return !nav_is("settings") || settings_view_can_close();
}
static void nav_active(GtkWidget *b) {
    const char *key = g_object_get_data(G_OBJECT(b),"route");
    if (!key) return;
    gboolean on = g_str_has_prefix(key,"project/") ? nav_is("project") && !g_strcmp0(key+8,nav_slug) : !g_strcmp0(nav_route_key(),key);
    GtkStyleContext *style = gtk_widget_get_style_context(b);
    if (on) gtk_style_context_add_class(style,"current");
    else gtk_style_context_remove_class(style,"current");
}
static void nav_highlight(void) {
    GtkWidget *groups[] = {nav.entries,nav.projects,nav.footer};
    for (guint i=0;i<G_N_ELEMENTS(groups);i++) {
        g_autoptr(GList) items = gtk_container_get_children(GTK_CONTAINER(groups[i]));
        for (GList *p=items;p;p=p->next) nav_active(p->data);
    }
}
// Draw the board's two chart icons directly. These names are absent from
// several GTK icon themes. Resolve colours from the current GTK state.
static gboolean nav_chart(GtkWidget *widget,cairo_t *cr,gpointer analytics) {
    GtkStyleContext *ctx = gtk_widget_get_style_context(widget);
    GdkRGBA color;
    gtk_style_context_get_color(ctx,gtk_style_context_get_state(ctx),&color);
    gdk_cairo_set_source_rgba(cr,&color);
    cairo_translate(cr,(gtk_widget_get_allocated_width(widget)-16)/2.0,(gtk_widget_get_allocated_height(widget)-16)/2.0);
    cairo_set_line_width(cr,1.5);
    cairo_set_line_cap(cr,CAIRO_LINE_CAP_ROUND);
    cairo_set_line_join(cr,CAIRO_LINE_JOIN_ROUND);
    if (GPOINTER_TO_INT(analytics)) {
        cairo_move_to(cr,2,2.5); cairo_line_to(cr,2,13.5); cairo_line_to(cr,14,13.5);
        cairo_move_to(cr,4.5,9.5); cairo_line_to(cr,7.5,6.5); cairo_line_to(cr,9.5,8); cairo_line_to(cr,14,3.5);
        cairo_move_to(cr,11,3.5); cairo_line_to(cr,14,3.5); cairo_line_to(cr,14,6.5);
    } else {
        for(int i=0;i<3;i++) {
            cairo_move_to(cr,4.5+3.5*i,11); cairo_line_to(cr,4.5+3.5*i,i==1 ? 4.5 : i==2 ? 6.5 : 8);
        }
        cairo_move_to(cr,2.5,13.5); cairo_line_to(cr,13.5,13.5);
    }
    cairo_stroke(cr);
    return TRUE;
}
static GtkWidget *nav_row(GtkWidget *box,const char *key,const char *name,const char *symbol) {
    GtkWidget *row = pack(box,gtk_button_new(),FALSE);
    gtk_widget_set_name(row,"place");
    gtk_widget_set_tooltip_text(row,name);
    gtk_widget_set_focus_on_click(row,FALSE);
    atk_object_set_name(gtk_widget_get_accessible(row),name);
    g_object_set_data_full(G_OBJECT(row),"route",g_strdup(key),g_free);
    g_signal_connect(row,"clicked",G_CALLBACK(nav_route),NULL);
    GtkWidget *line = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,10);
    gtk_container_add(GTK_CONTAINER(row),line);
    if (!strcmp(key,"usage") || !strcmp(key,"analytics")) {
        GtkWidget *chart = pack(line,gtk_drawing_area_new(),FALSE);
        gtk_widget_set_size_request(chart,20,20);
        gtk_widget_set_name(chart,"chart-icon");
        g_signal_connect(chart,"draw",G_CALLBACK(nav_chart),GINT_TO_POINTER(!strcmp(key,"analytics")));
    } else if (symbol) {
        GtkWidget *image = pack(line,gtk_image_new_from_icon_name(symbol,GTK_ICON_SIZE_MENU),FALSE);
        gtk_widget_set_size_request(image,20,20);
    } else {
        g_autofree char *initial = g_utf8_substring(*name ? name : "?",0,1);
        g_autofree char *upper = g_utf8_strup(initial,-1);
        GtkWidget *letter = pack(line,gtk_label_new(upper),FALSE);
        gtk_widget_set_size_request(letter,20,20);
        gtk_widget_set_valign(letter,GTK_ALIGN_CENTER);
        gtk_widget_set_name(letter,"monogram");
        g_object_set_data_full(G_OBJECT(letter),"slug",g_strdup(key+8),g_free);
        g_queue_push_tail(&nav.logo_queue,letter);
        g_autofree char *color = g_strdup_printf("tone%u",g_str_hash(key)%6);
        gtk_style_context_add_class(gtk_widget_get_style_context(letter),color);
    }
    GtkWidget *text = pack(line,gtk_label_new(name),TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(text),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(text),16);
    gtk_label_set_xalign(GTK_LABEL(text),0);
    GtkWidget *count = pack(line,gtk_label_new(""),FALSE);
    gtk_widget_set_name(count,"counter");
    g_object_set_data(G_OBJECT(row),"caption",text);
    g_object_set_data(G_OBJECT(row),"count",count);
    nav_active(row);
    return count;
}
static void nav_count(GtkWidget *label,int count) {
    g_autofree char *str = count ? g_strdup_printf("%d",count) : g_strdup("");
    gtk_label_set_text(GTK_LABEL(label),str);
}
static void nav_agent_count(int count) {
    nav_count(nav.running,count);
}
static void nav_width(gboolean compact) {
    nav.compact = compact;
    gtk_widget_set_size_request(nav.rail,compact ? 56 : 208,-1);
    gtk_widget_set_visible(nav.brand,!compact);
    gtk_widget_set_visible(nav.heading,!compact);
    GtkWidget *groups[] = {nav.entries,nav.projects,nav.footer};
    for (guint i=0;i<G_N_ELEMENTS(groups);i++) {
        g_autoptr(GList) items = gtk_container_get_children(GTK_CONTAINER(groups[i]));
        for (GList *p=items;p;p=p->next) {
            GtkWidget *label = g_object_get_data(G_OBJECT(p->data),"caption");
            if (label) {
                gtk_widget_set_visible(label,!compact);
                gtk_widget_set_visible(g_object_get_data(G_OBJECT(p->data),"count"),!compact);
            } else gtk_widget_set_visible(p->data,!compact);
        }
    }
}
static void nav_resize(GtkWidget *w,GtkAllocation *rect,gpointer unused) {
    if (nav.compact != (rect->width < 1100)) nav_width(rect->width < 1100);
}
static json_object *nav_find(const char *slug) {
    json_object *projects = json_object_object_get(board_data,"projects");
    for (size_t i=0;i<ed_count(projects);++i)
        if (ed_is(ed_at(projects,i),"slug",slug)) return ed_at(projects,i);
    return NULL;
}
// One outstanding logo read at a time. A widget retains only its 20px
// rendition. Stale replies never apply to a new project list.
static void nav_next_logo(void) {
    if (!nav.logos || g_queue_is_empty(&nav.logo_queue)) return;
    GtkWidget *letter = g_queue_pop_head(&nav.logo_queue);
    const char *slug = g_object_get_data(G_OBJECT(letter),"slug");
    json_object *msg = json_object_new_object();
    ed_set(msg,"slug",slug);
    g_autofree char *tag = g_strdup_printf("nav:logo:%u",++nav.logo_serial);
    nav.pending = letter;
    send_request("logo",tag,msg);
}
static void nav_logo_reply(const char *tag,gboolean ok,json_object *data) {
    if (!nav.pending || g_ascii_strtoull(tag+9,NULL,10)!=nav.logo_serial) return;
    GtkWidget *letter = nav.pending;
    nav.pending = NULL;
    if (ok && json_object_is_type(data,json_type_string)) {
        gsize length;
        g_autofree guchar *raw = g_base64_decode(json_object_get_string(data),&length);
        g_autoptr(GInputStream) stream = g_memory_input_stream_new_from_data(raw,length,NULL);
        g_autoptr(GdkPixbuf) icon = gdk_pixbuf_new_from_stream_at_scale(stream,20,20,TRUE,NULL,NULL);
        if (icon) {
            GtkWidget *line = gtk_widget_get_parent(letter);
            GtkWidget *img = pack(line,gtk_image_new_from_pixbuf(icon),FALSE);
            gtk_widget_set_size_request(img,20,20);
            gtk_box_reorder_child(GTK_BOX(line),img,0);
            gtk_widget_destroy(letter);
            gtk_widget_show(img);
        }
    }
    nav_next_logo();
}
static void nav_draw_projects(void) {
    json_object *projects = json_object_object_get(board_data,"projects");
    json_object *items = json_object_object_get(board_data,"items");
    g_autoptr(GHashTable) counts = g_hash_table_new(g_str_hash,g_str_equal);
    int mine = 0;
    for (size_t i=0;i<ed_count(items);++i) {
        json_object *row = ed_at(items,i);
        if (!ib_needs_action(row)) continue;
        mine++;
        const char *slug = strfield(row,"project");
        int n = GPOINTER_TO_INT(g_hash_table_lookup(counts,slug));
        g_hash_table_insert(counts,(gpointer)slug,GINT_TO_POINTER(n+1));
    }
    nav_count(nav.badge,mine);
    g_autoptr(GList) old = gtk_container_get_children(GTK_CONTAINER(nav.projects));
    if (nav.logos && json_object_equal(nav.logos,projects)) {
        for (GList *p=old;p;p=p->next) {
            const char *key = g_object_get_data(G_OBJECT(p->data),"route");
            if (key) nav_count(g_object_get_data(G_OBJECT(p->data),"count"),
                GPOINTER_TO_INT(g_hash_table_lookup(counts,key+8)));
        }
        return;
    }
    json_object_put(nav.logos);
    nav.logos = json_object_get(projects);
    g_queue_clear(&nav.logo_queue);
    nav.pending = NULL;
    for (GList *p=old;p;p=p->next) gtk_widget_destroy(p->data);

    for (size_t i=0;i<ed_count(projects);++i) {
        json_object *pr = ed_at(projects,i);
        if (*strfield(pr,"archived_at")) continue;
        const char *slug = strfield(pr,"slug");
        g_autofree char *key = g_strconcat("project/",slug,NULL);
        nav_count(nav_row(nav.projects,key,strfield(pr,"name"),NULL),GPOINTER_TO_INT(g_hash_table_lookup(counts,slug)));
    }
    gtk_widget_show_all(nav.projects);
    nav_width(nav.compact);
    nav_next_logo();
}
static void nav_filter_project(const char *slug) {
    GtkComboBox *box = GTK_COMBO_BOX(filters[2]);
    GtkTreeModel *model = gtk_combo_box_get_model(box);
    GtkTreeIter iter;
    if (slug && *slug && gtk_tree_model_get_iter_first(model,&iter)) {
        while (gtk_tree_model_iter_next(model,&iter)) {
            g_autofree char *name = NULL;
            gtk_tree_model_get(model,&iter,0,&name,-1);
            if (!strcmp(slug,name)) { gtk_combo_box_set_active_iter(box,&iter); return; }
        }
    }
    gtk_combo_box_set_active(box,0);
}
static void nav_board(void) {
    shell_board(board_data);
    settings_first_board();
    nav_draw_projects();
    if (nav_is("agents")) agents_view_update();
    else request_api("nav:running","GET","/api/agents?project=*",NULL);
    if (nav_is("inbox")) inbox_view_update(board_data);
    if (nav_is("lists") && !lv.busy && nav.list_index != CATCHUP) lists_view_enter(nav.list_index);
    if (nav_is("project")) {
        json_object *p = nav_find(nav_slug);
        if (!p) { nav_inbox(2); return; }
        gtk_label_set_text(GTK_LABEL(nav.here),strfield(p,"name"));
        project_view_update(board_data,nav_slug);
    }
}
static void nav_mount(GtkWidget **widget,const char *key,GtkWidget *(*create)(void)) {
    if (*widget) return;
    *widget = create();
    gtk_stack_add_named(GTK_STACK(pages),*widget,key);
    gtk_widget_show_all(*widget);
}
static gboolean nav_switch(const char *page,const char *title,const char *slug) {
    if (nav_is("settings") && strcmp(page,"settings") && !settings_view_leave()) return FALSE;
    const char *old = nav_route_key();
    gboolean changed_page = g_strcmp0(old,page) || g_strcmp0(nav_slug,slug);
    if (!nav.changing && old && changed_page) {
        g_queue_push_head(&nav.history,nav_is("project") ? g_strconcat("project/",nav_slug,NULL) : g_strdup(old));
        if (nav.history.length > 32) g_free(g_queue_pop_tail(&nav.history));
    }
    if (nav_is("agents") && strcmp(page,"agents")) agents_view_active(FALSE);
    if (nav_is("work") && strcmp(page,"work")) {
        gboolean was_changing = nav.changing;
        nav.changing = TRUE;
        gtk_entry_set_text(GTK_ENTRY(search),"");
        nav.changing = was_changing;
        editor_select(NULL);
        current_id = requested_id = 0;
    }
    g_autofree char *previous = nav_slug;
    nav_slug = g_strdup(slug);
    if (nav_is("usage") || nav_is("analytics")) {
        g_autoptr(GList) old_widgets = gtk_container_get_children(GTK_CONTAINER(gtk_stack_get_visible_child(GTK_STACK(pages))));
        for (GList *p=old_widgets;p;p=p->next) gtk_widget_destroy(p->data);
    }
    gtk_stack_set_visible_child_name(GTK_STACK(pages),page);
    gtk_label_set_text(GTK_LABEL(nav.here),title);
    gtk_widget_set_visible(nav.back,nav.history.length > 0);
    nav_highlight();
    feedback("");
    return TRUE;
}
static void nav_inbox(int mode) {
    nav_mount(&nav.inbox,"inbox",inbox_view_new);
    if (!nav_switch("inbox","Inbox",NULL)) return;
    if (board_data) inbox_view_update(board_data);
    inbox_view_mode(mode);
}
static void nav_agents(const char *slug) {
    nav_mount(&nav.agents,"agents",agents_view_new);
    if (!nav_switch("agents","Agents",NULL)) return;
    agents_view_project(slug);
    agents_view_active(TRUE);
}
static void nav_work(const char *slug,int mode) {
    if (!nav_switch("work","All work",slug)) return;
    gtk_combo_box_set_active(GTK_COMBO_BOX(filters[3]),mode);
    for (int i=0;i<2;++i) gtk_combo_box_set_active(GTK_COMBO_BOX(filters[i]),0);
    nav_filter_project(nav_slug);
    event = MIN(event,FILTER);
}
static void nav_select(const char *key) {
    if (g_str_has_prefix(key,"project/")) {
        json_object *project = nav_find(key+8);
        if (!project) { nav_inbox(2); return; }
        nav_mount(&nav.project,"project",project_view_new);
        if (!nav_switch("project",strfield(project,"name"),key+8)) return;
        nav_filter_project(nav_slug);
        project_view_update(board_data,nav_slug);
    } else if (!strcmp(key,"inbox")) nav_inbox(2);
    else if (!strcmp(key,"agents")) nav_agents(NULL);
    else if (!strcmp(key,"work")) nav_work(NULL,1);
    else if (!strcmp(key,"alerts")) {
        native_notify_set(!native_notifying());
        if (native_notifying()) feedback("Inbox notifications enabled.");
        else if (!shell.app && !*gtk_label_get_text(GTK_LABEL(notice))) feedback("Inbox notifications off.");
    } else if (!strcmp(key,"vault")) vault_open();
    else if (!strcmp(key,"settings")) {
        if (nav_is("settings")) return;
        nav_mount(&nav.settings,"settings",settings_view_new);
        if (nav_switch("settings","Settings",NULL)) settings_view_enter(NULL);
    } else if (!strcmp(key,"welcome")) settings_open("welcome");
    else if (!strcmp(key,"archive")) search_archive();
    else if (!strcmp(key,"projects") || !strcmp(key,"goals") || !strcmp(key,"rulings")) projects_open(key);
    else for (int i=0;i<G_N_ELEMENTS(views);++i) if (!strcmp(key,views[i].path)) {
        if (i==USAGE || i==ANALYTICS) {
            GtkWidget **dashboard = &nav.dashboards[i==USAGE];
            if (!*dashboard) {
                *dashboard = gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
                gtk_stack_add_named(GTK_STACK(pages),*dashboard,key);
                gtk_widget_show(*dashboard);
            }
            if (nav_switch(key,views[i].name,NULL)) panel_load(i);
        } else {
            nav_mount(&nav.lists,"lists",lists_view_new);
            if (nav_is("lists") && nav.list_index==i) { lists_view_enter(i); return; }
            if (!nav_switch("lists",views[i].name,NULL)) return;
            nav.list_index=i;
            nav_highlight();
            lists_view_enter(i);
        }
        break;
    }
}
static void nav_back(void) {
    g_autofree char *last = g_queue_pop_head(&nav.history);
    if (!last) return;
    nav.changing = TRUE;
    nav_select(last);
    if (nav_is("settings") && strcmp(last,"settings")) g_queue_push_head(&nav.history,g_strdup(last));
    nav.changing = FALSE;
}
static void nav_refresh(void) {
    refresh_board();
    if (nav_is("settings")) settings_view_reload();
    if (nav_is("usage")) panel_load(USAGE);
    if (nav_is("analytics")) panel_load(ANALYTICS);
    if (nav_is("lists")) lists_view_enter(nav.list_index);
    if (nav_is("project")) project_view_update(board_data,nav_slug);
    if (nav_is("inbox") && board_data) inbox_view_update(board_data);
    if (nav_is("agents")) av_load();
}
static void nav_search(GtkEditable *entry,gpointer unused) {
    if (nav.changing) return;
    if (live_mode && !nav_is("work") && *gtk_entry_get_text(GTK_ENTRY(entry))) {
        nav_work(NULL,0);
        if (!nav_is("work")) { gtk_entry_set_text(GTK_ENTRY(entry),""); return; }
    }
    changed(NULL,GINT_TO_POINTER(FILTER));
}
static gboolean nav_key(GdkEventKey *k) {
    guint code = gdk_keyval_to_lower(k->keyval);
    if (code == GDK_KEY_Left && (k->state&GDK_MOD1_MASK)) { nav_back(); return TRUE; }
    if (code == GDK_KEY_Escape && *gtk_entry_get_text(GTK_ENTRY(search))) {
        gtk_entry_set_text(GTK_ENTRY(search),"");
        if (nav.history.length) nav_back();
        return TRUE;
    }
    if (code == GDK_KEY_Escape && gtk_widget_has_focus(search)) {
        gtk_window_set_focus(GTK_WINDOW(window),NULL);
        return TRUE;
    }
    if (!gtk_widget_has_focus(search) && nav_is("inbox") && inbox_view_key(k)) return TRUE;
    if ((k->state&GDK_CONTROL_MASK) && code == GDK_KEY_g) { nav_agents(NULL); return TRUE; }
    return FALSE;
}
static void nav_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (g_str_has_prefix(tag,"nav:logo:")) nav_logo_reply(tag,ok,data);
    if (!strcmp(tag,"nav:running") && ok && !nav_is("agents"))
        nav_agent_count(ed_count(json_object_object_get(data,"running")));
    if (nav.lists && g_str_has_prefix(tag,"lists:")) lists_view_reply(tag,ok,data,error);
    if (nav.inbox && g_str_has_prefix(tag,"inbox:")) inbox_view_reply(tag,ok,data,error);
    if (nav.agents && g_str_has_prefix(tag,"agents:")) agents_view_reply(tag,ok,data,error);
    if (nav.project && g_str_has_prefix(tag,"project:")) project_view_reply(tag,ok,data,error);
}
static void nav_manage(void) { projects_open("projects"); }

void desk_sidebar(GtkWidget *rail) {
    nav.rail = rail;
    gtk_widget_set_name(rail,"sidebar");
    gtk_widget_set_size_request(rail,208,-1);
    GtkWidget *brand = group(rail,"identity",GTK_ORIENTATION_HORIZONTAL,9,FALSE);
    GInputStream *stream = g_memory_input_stream_new_from_data(icon,sizeof icon,NULL);
    GdkPixbuf *logo = gdk_pixbuf_new_from_stream_at_scale(stream,22,22,TRUE,NULL,NULL);
    if (logo) {
        gtk_window_set_icon(GTK_WINDOW(window),logo);
        pack(brand,gtk_image_new_from_pixbuf(logo),FALSE);
        g_object_unref(logo);
    }
    g_object_unref(stream);
    nav.brand = label(brand,"identity-title","Workbench",TRUE);
    nav.entries = group(rail,"places",GTK_ORIENTATION_VERTICAL,2,FALSE);
    nav.badge = nav_row(nav.entries,"inbox","Inbox","mail-inbox-symbolic");
    nav.running = nav_row(nav.entries,"agents","Agents","utilities-terminal-symbolic");
    gtk_widget_set_name(nav.running,"running-count");
    nav_row(nav.entries,"work","All work","view-list-symbolic");
    nav_row(nav.entries,"catchup","Catch up","document-open-recent-symbolic");
    GtkWidget *head = group(rail,"nav-head",GTK_ORIENTATION_HORIZONTAL,0,FALSE);
    nav.heading = label(head,"section-title","PROJECTS",TRUE);
    nav_icon(head,"list-add-symbolic","Manage projects",G_CALLBACK(nav_manage));
    nav.projects = gtk_box_new(GTK_ORIENTATION_VERTICAL,2);
    GtkWidget *scroll = scroller(rail,nav.projects);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_EXTERNAL,GTK_POLICY_AUTOMATIC);
    nav.footer = group(rail,"nav-footer",GTK_ORIENTATION_VERTICAL,1,FALSE);
    nav_row(nav.footer,"jobs","Jobs","computer-symbolic");
    nav_row(nav.footer,"settings","Settings","preferences-system-symbolic");
    nav_row(nav.footer,"usage","Usage",NULL);
    nav_row(nav.footer,"analytics","Analytics",NULL);
    nav_row(nav.footer,"vault","Vault","changes-prevent-symbolic");
    nav_row(nav.footer,"alerts","Notifications","preferences-system-notifications-symbolic");
    g_signal_connect(window,"size-allocate",G_CALLBACK(nav_resize),NULL);
}
void desk_header(GtkWidget *top) {
    gtk_widget_set_name(top,"top");
    if (live_mode) nav.back = nav_icon(top,"go-previous-symbolic","Back  ·  Alt Left",G_CALLBACK(nav_back));
    nav.here = label(top,"here",live_mode ? "Inbox" : "Workbench",FALSE);
    gtk_label_set_ellipsize(GTK_LABEL(nav.here),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(nav.here),20);
    search = pack(top,gtk_search_entry_new(),TRUE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(search),"Search");
    gtk_widget_set_tooltip_text(search,"Search work  ·  Ctrl K     Search notes and archive  ·  Ctrl Shift F");
    gtk_entry_set_max_length(GTK_ENTRY(search),256);
    gtk_widget_set_size_request(search,160,-1);
    g_signal_connect(search,"changed",G_CALLBACK(nav_search),NULL);
    connection = label(top,"snapshot",live_mode ? "Connecting…" : "Read-only snapshot",FALSE);
    if (live_mode) nav_icon(top,"view-refresh-symbolic","Refresh  ·  Ctrl R",G_CALLBACK(nav_refresh));
}
static void nav_init(void) {
    nav.changing = TRUE;
    nav_inbox(2);
    nav.changing = FALSE;
    gtk_window_set_focus(GTK_WINDOW(window),NULL);
}
