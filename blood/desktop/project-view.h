// The project page owns just the current project's supplementary data.
// Keep the composer alive across board replacements, and scope replies to
// the project that requested them.
#pragma once
#define PJ(obj,key) json_object_object_get((obj),(key))
enum { PJ_WORK, PJ_PAGES, PJ_RULES, PJ_DONE };
static const char *pj_kinds[] = {"task","bug","idea"};
static const char *pj_titles[] = {"Work","Pages","Rulings","Done"};
static struct {
    GtkWidget *scroll, *head, *tabs[4], *compose, *text, *hint, *kind[3], *body;
    json_object *extra, *project, *items, *goal;
    GHashTable *drafts;
    char *slug, *pending;
    guint serial, tab, type, limit;
    int goal_id, focus;
    gboolean saving, expanded;
} pj;
static void pj_draw(void);
static void pj_head(void);
static void pj_fetch(const char *key, const char *path) {
    g_autofree char *tag = g_strdup_printf("project:%u:%s",pj.serial,key);
    request_api(tag,"GET",path,NULL);
}
static void pj_load_tab(void) {
    if (pj.tab == PJ_PAGES) {
        pj_fetch("links","/api/links");
        pj_fetch("sources","/api/sources");
    } else if (pj.tab == PJ_DONE) {
        g_autofree char *tag = g_strdup_printf("project:%u:done",pj.serial);
        json_object *msg = json_object_new_object();
        ed_set(msg,"slug",pj.slug);
        json_object_object_add(msg,"limit",json_object_new_int(pj.limit));
        send_request("history",tag,msg);
    }
}
static void pj_clear(GtkWidget *box) {
    g_autoptr(GList) children = gtk_container_get_children(GTK_CONTAINER(box));
    for (GList *p=children; p; p=p->next) gtk_widget_destroy(p->data);
}
static GtkWidget *pj_label(GtkWidget *box,const char *name,const char *text,gboolean expand) {
    GtkWidget *l = pack(box,gtk_label_new(text),expand);
    gtk_widget_set_name(l,name);
    gtk_label_set_xalign(GTK_LABEL(l),0);
    gtk_label_set_single_line_mode(GTK_LABEL(l),TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(l),PANGO_ELLIPSIZE_END);
    gtk_widget_set_tooltip_text(l,text);
    return l;
}
static GtkWidget *pj_button(GtkWidget *box,const char *name,const char *title,GCallback cb,gpointer data) {
    GtkWidget *b = pack(box,gtk_button_new_with_label(title),FALSE);
    gtk_widget_set_name(b,name);
    gtk_widget_set_valign(b,GTK_ALIGN_CENTER);
    if (cb) g_signal_connect(b,"clicked",cb,data);
    return b;
}
static GtkWidget *pj_icon(GtkWidget *box,const char *icon,const char *tip,GCallback cb,gpointer data) {
    GtkWidget *b = pj_button(box,"pj-icon","",cb,data);
    gtk_button_set_image(GTK_BUTTON(b),gtk_image_new_from_icon_name(icon,GTK_ICON_SIZE_MENU));
    gtk_button_set_always_show_image(GTK_BUTTON(b),TRUE);
    gtk_widget_set_tooltip_text(b,tip);
    atk_object_set_name(gtk_widget_get_accessible(b),tip);
    return b;
}
static GtkWidget *pj_heading(GtkWidget *box,const char *title,int n) {
    GtkWidget *h = group(box,"pj-heading",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    pj_label(h,"pj-bold",title,FALSE);
    g_autofree char *count = n ? g_strdup_printf("%d",n) : NULL;
    pj_label(h,"pj-muted",count,TRUE);
    return h;
}
static void pj_manage(GtkWidget *b,gpointer what) {
    projects_open(what);
    if (!strcmp(what,"rulings")) pj_fetch("rulings","/api/rulings");
}
static void pj_inbox(void) { inbox_view_project(pj.slug); }
static void pj_agents(void) { nav_agents(pj.slug); }
static void pj_open(GtkWidget *b,gpointer id) { reveal_item(GPOINTER_TO_INT(id)); }
static void pj_track(GtkWidget *b,gpointer t) { tracker_show(t); }
static void pj_filter(void) {
    pj.goal_id = pj.goal_id ? 0 : intfield(pj.goal,"id");
    pj.tab = PJ_WORK;
    pj_draw();
    pj_head();
}
static void pj_auto(GtkWidget *b,gpointer unused) {
    gboolean on = intfield(pj.project,"autopilot");
    if (!on && !ed_confirm(window,"Turn on Autopilot? Agents may start immediately, one item at a time in the saved order, within the board’s limits.","Turn on")) return;
    json_object *body = json_object_new_object();
    json_object_object_add(body,"on",json_object_new_boolean(!on));
    g_autofree char *url = g_strdup_printf("/api/projects/%s/autopilot",pj.slug);
    request_api("saved","PUT",url,body);
}
static void pj_head(void) {
    pj_clear(pj.head);
    GtkWidget *line = group(pj.head,"pj-line",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
    const char *name = strfield(pj.project,"name");
    if (!*name) name = pj.slug;
    g_autofree char *letter = g_utf8_strup(name,g_utf8_next_char(name)-name);
    GtkWidget *logo = pj_label(line,"pj-logo",letter,FALSE);
    gtk_label_set_xalign(GTK_LABEL(logo),0.5);
    gtk_widget_set_valign(logo,GTK_ALIGN_CENTER);
    GtkWidget *identity = group(line,"pj-identity",GTK_ORIENTATION_VERTICAL,2,TRUE);
    pj_label(identity,"pj-name",name,FALSE);
    json_object *git = ed_at(PJ(pj.extra,"git"),0);
    if (intfield(git,"ok")) {
        GString *info = g_string_new(*strfield(git,"branch") ? strfield(git,"branch") : "Detached");
        int status[] = {ed_count(PJ(git,"dirty")),intfield(git,"ahead"),intfield(git,"behind"),ed_count(PJ(git,"unmerged")),ed_count(PJ(git,"worktrees"))};
        const char *fields[] = {"uncommitted","unpushed","behind","unmerged","worktrees"};
        gboolean clean = TRUE;
        for (int n=0;n<5;n++) if (status[n]) {
            g_string_append_printf(info,"  ·  %d %s",status[n],fields[n]);
            clean = FALSE;
        }
        if (clean) g_string_append(info,"  ·  clean");
        GtkWidget *repo = pj_label(identity,"pj-muted",info->str,FALSE);
        if (*strfield(git,"lastCommit")) gtk_widget_set_tooltip_text(repo,strfield(git,"lastCommit"));
        g_string_free(info,TRUE);
    } else pj_label(identity,"pj-muted",git ? "No repository" : pj.slug,FALSE);
    gboolean on = intfield(pj.project,"autopilot");
    pj_button(line,on ? "pj-on" : "pj-ghost",on ? "Autopilot on" : "Autopilot off",G_CALLBACK(pj_auto),NULL);
    if (pj.goal) {
        int total = 0, done = 0;
        for (size_t i=0;i<ed_count(pj.items);i++) {
            json_object *item=ed_at(pj.items,i);
            if (intfield(item,"goal_id")!=intfield(pj.goal,"id") || ed_is(item,"status","dropped")) continue;
            total++;
            if (ed_is(item,"status","done")) done++;
        }
        GtkWidget *goal = pack(line,gtk_button_new(),FALSE);
        gtk_widget_set_name(goal,pj.goal_id ? "pj-on" : "pj-ghost");
        gtk_widget_set_tooltip_text(goal,pj.goal_id ? "Show all work" : "Show only this goal’s work");
        GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL,3);
        gtk_container_add(GTK_CONTAINER(goal),box);
        gtk_widget_set_size_request(box,175,-1);
        gtk_label_set_max_width_chars(GTK_LABEL(pj_label(box,"pj-bold",strfield(pj.goal,"title"),FALSE)),24);
        GtkWidget *progress = pack(box,gtk_progress_bar_new(),FALSE);
        gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(progress),total ? (double)done/total : 0);
        const char *due = strfield(pj.goal,"due");
        g_autofree char *summary = g_strdup_printf("%d of %d done%s%s",done,total,*due ? "  ·  " : "",due);
        pj_label(box,"pj-muted",summary,FALSE);
        g_signal_connect(goal,"clicked",G_CALLBACK(pj_filter),NULL);
        pj_icon(line,"document-edit-symbolic","Edit goals",G_CALLBACK(pj_manage),"goals");
    } else pj_button(line,"pj-ghost","Add a goal",G_CALLBACK(pj_manage),"goals");
    pj_icon(line,"list-add-symbolic","Add tracker",G_CALLBACK(pj_track),NULL);
    json_object *trackers = PJ(pj.extra,"trackers");
    GtkWidget *row = NULL;
    int n = 0;
    for (size_t i=0;i<ed_count(trackers);i++) {
        json_object *t = ed_at(trackers,i);
        if (*strfield(t,"project") && !ed_is(t,"project",pj.slug)) continue;
        if (!(n++ % 3)) {
            row = group(pj.head,"pj-trackers",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
            gtk_box_set_homogeneous(GTK_BOX(row),TRUE);
        }
        GtkWidget *b = pack(row,gtk_button_new(),TRUE);
        gtk_widget_set_name(b,"pj-ghost");
        GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
        gtk_container_add(GTK_CONTAINER(b),box);
        pj_label(box,"pj-bold",strfield(t,"title"),FALSE);
        g_autofree char *values = tracker_values(t);
        pj_label(box,"pj-muted",values,FALSE);
        json_object *meter = ed_at(PJ(PJ(t,"reading"),"meters"),0);
        double max = json_object_get_double(PJ(meter,"max"));
        if (max>0) {
            GtkWidget *bar = pack(box,gtk_progress_bar_new(),FALSE);
            gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(bar),CLAMP(json_object_get_double(PJ(meter,"value"))/max,0,1));
        }
        g_signal_connect(b,"clicked",G_CALLBACK(pj_track),t);
    }
    gtk_widget_show_all(pj.head);
}

// Preserve a draft on failure or while viewing another project.
static void pj_submit(gboolean run,gboolean full) {
    if (pj.pending || !pj.project) return;
    g_autofree char *text = ed_value(pj.text);
    g_strstrip(text);
    if (!*text && !full) { gtk_widget_grab_focus(pj.text); return; }
    char *details = strchr(text,'\n');
    if (details) *details++ = 0;
    json_object *body = json_object_new_object();
    ed_set(body,"title",g_strstrip(text));
    ed_set(body,"body",details ? g_strstrip(details) : "");
    ed_set(body,"project",pj.slug);
    ed_set(body,"kind",pj_kinds[pj.type]);
    ed_set(body,"owner","agent");
    if (pj.goal_id) json_object_object_add(body,"goal_id",json_object_new_int(pj.goal_id));
    if (full) {
        if (ed_form(body)) gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(pj.text)),"",-1);
        json_object_put(body);
        return;
    }
    pj.pending = g_strdup(pj.slug);
    gtk_widget_set_sensitive(pj.compose,FALSE);
    request_api(run && pj.type!=2 ? "project:run" : "project:file","POST","/api/items",body);
}
static gboolean pj_key(GtkWidget *w,GdkEventKey *key,gpointer data) {
    if (key->keyval == GDK_KEY_Escape && pj.goal_id) { pj_filter(); return TRUE; }
    if ((key->keyval!=GDK_KEY_Return && key->keyval!=GDK_KEY_KP_Enter) || key->state&GDK_SHIFT_MASK) return FALSE;
    pj_submit(key->state&GDK_CONTROL_MASK,FALSE);
    return TRUE;
}
static void pj_file(void) { pj_submit(FALSE,FALSE); }
static void pj_more(void) { pj_submit(FALSE,TRUE); }
static void pj_set_kind(GtkWidget *b,gpointer data) {
    pj.type = GPOINTER_TO_UINT(data);
    for (guint n=0;n<3;n++) gtk_widget_set_name(pj.kind[n],n==pj.type ? "pj-kind-on" : "pj-kind");
    gtk_label_set_text(GTK_LABEL(pj.hint),pj.type==2 ? "Enter to file" : "Enter to file  ·  Ctrl Enter to run");
}

// Both a grip drag and Alt+arrows save the visible queue's order. Let the
// server reinsert the other goals' items in their own slots.
static void pj_move(GtkWidget *row, GtkWidget *target) {
    if (!target || row==target || pj.saving) return;
    GtkWidget *parent = gtk_widget_get_parent(row);
    if (!parent || gtk_widget_get_parent(target)!=parent) return;
    if (intfield(pj.project,"autopilot") && !ed_confirm(window,"Autopilot is on. Use this order for future starts?","Save order")) return;
    int pos;
    gtk_container_child_get(GTK_CONTAINER(parent),target,"position",&pos,NULL);
    gtk_box_reorder_child(GTK_BOX(parent),row,pos);
    json_object *refs=json_object_new_array();
    g_autoptr(GList) rows=gtk_container_get_children(GTK_CONTAINER(parent));
    for (GList *p=rows;p;p=p->next) {
        const char *ref = g_object_get_data(G_OBJECT(p->data),"ref");
        json_object_array_add(refs,json_object_new_string(ref));
    }
    json_object *body = json_object_new_object();
    json_object_object_add(body,"refs",refs);
    g_autofree char *url = g_strdup_printf("/api/projects/%s/order",pj.slug);
    g_autofree char *tag = g_strdup_printf("project:%u:order",pj.serial);
    pj.saving = TRUE;
    pj.focus = GPOINTER_TO_INT(g_object_get_data(G_OBJECT(row),"id"));
    request_api(tag,"PUT",url,body);
}
static gboolean pj_move_key(GtkWidget *w,GdkEventKey *key,gpointer row) {
    if (!(key->state&GDK_MOD1_MASK) || (key->keyval!=GDK_KEY_Up && key->keyval!=GDK_KEY_Down)) return FALSE;
    g_autoptr(GList) list = gtk_container_get_children(GTK_CONTAINER(gtk_widget_get_parent(row)));
    GList *here = g_list_find(list,row);
    if (here) {
        GList *to = key->keyval==GDK_KEY_Up ? here->prev : here->next;
        if (to) pj_move(row,to->data);
    }
    return TRUE;
}
static gboolean pj_drop(GtkWidget *target,GdkDragContext *ctx,int x,int y,guint time,gpointer unused) {
    GtkWidget *grip = gtk_drag_get_source_widget(ctx);
    if (!grip) return FALSE;
    GtkWidget *row = gtk_widget_get_parent(grip);
    if (!row || gtk_widget_get_parent(row)!=gtk_widget_get_parent(target)) return FALSE;
    pj_move(row,target);
    gtk_drag_finish(ctx,TRUE,FALSE,time);
    return TRUE;
}
static void pj_run(GtkWidget *b,gpointer item) { ed_agent(item,"start",NULL); }
static void pj_task(GtkWidget *b,gpointer item) { ed_send(intfield(item,"id"),"","kind","task"); }
static void pj_wait(const char *key,json_object *item);
static void pj_item(GtkWidget *list,json_object *item,int lane) {
    int id = intfield(item,"id");
    GtkWidget *row = group(list,"pj-row",GTK_ORIENTATION_HORIZONTAL,4,FALSE);
    if (lane==1) {
        static GtkTargetEntry target = {"application/x-workbench-next",GTK_TARGET_SAME_APP,0};
        GtkWidget *grip = pj_button(row,"pj-grip","⠿",NULL,NULL);
        gtk_widget_set_tooltip_text(grip,"Drag to reorder or press Alt + ↑ / ↓ on the item");
        gtk_drag_source_set(grip,GDK_BUTTON1_MASK,&target,1,GDK_ACTION_MOVE);
        gtk_drag_dest_set(row,GTK_DEST_DEFAULT_MOTION|GTK_DEST_DEFAULT_HIGHLIGHT,&target,1,GDK_ACTION_MOVE);
        g_signal_connect(row,"drag-drop",G_CALLBACK(pj_drop),NULL);
        g_object_set_data_full(G_OBJECT(row),"ref",g_strdup_printf("wb-%s",strfield(item,"ref")),g_free);
        g_object_set_data(G_OBJECT(row),"id",GINT_TO_POINTER(id));
    }
    GtkWidget *b = pack(row,gtk_button_new(),TRUE);
    gtk_widget_set_name(b,"pj-open");
    g_signal_connect(b,"clicked",G_CALLBACK(pj_open),GINT_TO_POINTER(id));
    if (lane==1) {
        g_signal_connect(b,"key-press-event",G_CALLBACK(pj_move_key),row);
        if (pj.focus==id) { gtk_widget_grab_focus(b); pj.focus = 0; }
    }
    GtkWidget *inline_row = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,10);
    gtk_container_add(GTK_CONTAINER(b),inline_row);
    gboolean bug=ed_is(item,"kind","bug"), idea=ed_is(item,"kind","idea");
    GtkWidget *icon = pack(inline_row,gtk_image_new_from_icon_name(bug ? "dialog-error-symbolic" :
        idea ? "starred-symbolic" : lane==4 ? "object-select-symbolic" : "emblem-default-symbolic",GTK_ICON_SIZE_MENU),FALSE);
    gtk_widget_set_name(icon,bug ? "pj-bug" : idea ? "pj-idea" : "pj-task");
    GtkWidget *col = group(inline_row,"pj-col",GTK_ORIENTATION_VERTICAL,3,TRUE);
    pj_label(col,"pj-title",strfield(item,"title"),FALSE);
    const char *area = strfield(item,"area");
    g_autofree char *summary = g_strdup_printf("wb-%s  ·  P%d%s%s%s%s",strfield(item,"ref"),intfield(item,"priority"),
        *area ? "  ·  " : "",area,*strfield(item,"branch") ? "  ·  " : "",strfield(item,"branch"));
    const char *meta = lane==4 ? strfield(item,"outcome") : summary;
    GtkWidget *l = pj_label(col,"pj-muted",*meta ? meta : "No finishing note",FALSE);
    if (lane==2) {
        g_autofree char *key = g_strdup_printf("wait%d",id);
        g_autofree char *path = g_strdup_printf("/api/items/%d",id);
        g_object_set_data(G_OBJECT(list),key,l);
        json_object *cached = PJ(pj.extra,key);
        if (cached) {
            if (*strfield(cached,"text")) {
                gtk_label_set_text(GTK_LABEL(l),strfield(cached,"text"));
                gtk_widget_set_tooltip_text(l,strfield(cached,"text"));
            }
        } else pj_fetch(key,path);
    }
    if (lane==1) pj_button(row,"pj-small","▷  Run",G_CALLBACK(pj_run),item);
    else if (lane==3) pj_button(row,"pj-small","Make it a task",G_CALLBACK(pj_task),item);
    else if (lane==4) {
        g_autofree char *date = g_strndup(strfield(item,"done_at"),10);
        if (ed_count(PJ(item,"pics"))) pack(row,preview_thumb(PJ(item,"pics")),FALSE);
        pj_label(row,"pj-muted",date,FALSE);
    } else if (intfield(item,"alive")) pj_label(row,"pj-live","●   Running",FALSE);
}
static void pj_expand(GtkExpander *expander,GParamSpec *spec,gpointer data) {
    pj.expanded = gtk_expander_get_expanded(expander);
}
static void pj_work(void) {
    GPtrArray *lanes[4] = {g_ptr_array_new(),g_ptr_array_new(),g_ptr_array_new(),g_ptr_array_new()};
    int mine = 0;
    for (size_t i=0;i<ed_count(pj.items);i++) {
        json_object *v = ed_at(pj.items,i);
        if (pj.goal_id && intfield(v,"goal_id")!=pj.goal_id) continue;
        if (ed_is(v,"status","done") || ed_is(v,"status","dropped")) continue;
        if (ib_needs_action(v)) mine++;
        if (ed_is(v,"kind","idea") && !ed_is(v,"status","doing")) g_ptr_array_add(lanes[3],v);
        else if (ed_is(v,"owner","agent"))
            g_ptr_array_add(lanes[ed_is(v,"status","doing") ? 0 : ed_is(v,"status","todo") ? 1 : 2],v);
    }
    if (pj.goal_id) pj_button(pj.body,"pj-on","Showing this goal only   ·   Show all work",G_CALLBACK(pj_filter),NULL);
    if (mine) {
        g_autofree char *text = g_strdup_printf("%d in your inbox   →",mine);
        gtk_widget_set_halign(pj_button(pj.body,"pj-link",text,G_CALLBACK(pj_inbox),NULL),GTK_ALIGN_START);
    }
    const char *names[] = {"In progress","Next up","Waiting","Ideas"};
    for (int n=0;n<4;n++) {
        g_autoptr(GPtrArray) lane = lanes[n];
        if (!lane->len && n!=1) continue;
        GtkWidget *list;
        if (n==3) {
            g_autofree char *title = g_strdup_printf("Ideas   %u",lane->len);
            GtkWidget *fold = pack(pj.body,gtk_expander_new(title),FALSE);
            gtk_expander_set_expanded(GTK_EXPANDER(fold),pj.expanded);
            g_signal_connect(fold,"notify::expanded",G_CALLBACK(pj_expand),NULL);
            list = gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
            gtk_widget_set_name(list,"pj-list");
            gtk_container_add(GTK_CONTAINER(fold),list);
        } else {
            GtkWidget *h = pj_heading(pj.body,names[n],lane->len);
            if (!n) pj_button(h,"pj-link","Agents   →",G_CALLBACK(pj_agents),NULL);
            if (n==1 && lane->len>1) pj_label(h,"pj-muted","Drag to reorder  ·  Alt + ↑ / ↓",FALSE);
            list = group(pj.body,"pj-list",GTK_ORIENTATION_VERTICAL,0,FALSE);
        }
        if (!lane->len) pj_label(list,"pj-empty","Nothing next. Add work for an agent above.",FALSE);
        if (n==2) g_object_set_data(G_OBJECT(pj.body),"waiting",list);
        for (guint i=0;i<lane->len;i++) pj_item(list,g_ptr_array_index(lane,i),n);
    }
}
static void pj_wait(const char *key,json_object *item) {
    GtkWidget *list = g_object_get_data(G_OBJECT(pj.body),"waiting");
    if (!list) return;
    GtkWidget *meta = g_object_get_data(G_OBJECT(list),key);
    if (!meta) return;
    GString *info = g_string_new("");
    json_object *blockers=PJ(item,"waits_on"), *notes=PJ(item,"notes");
    for (size_t i=0;i<ed_count(blockers);i++)
        g_string_append_printf(info,"%s%s",i ? ", " : "Waiting on ",strfield(ed_at(blockers,i),"title"));
    for (size_t n=ed_count(notes);n;n--) {
        const char *text = strfield(ed_at(notes,n-1),"text");
        if (!*text || !strcmp(text,"created") || strstr(text," → ") || g_str_has_prefix(text,"Waits on ") || g_str_has_prefix(text,"Unblocked:")) continue;
        if (info->len) g_string_append(info,"  ·  ");
        g_autofree char *shortened = g_utf8_substring(text,0,MIN(160,g_utf8_strlen(text,-1)));
        g_string_append(info,shortened);
        break;
    }
    if (info->len) {
        gtk_label_set_text(GTK_LABEL(meta),info->str);
        gtk_widget_set_tooltip_text(meta,info->str);
    }
    json_object *cached = json_object_new_object();
    ed_set(cached,"updated_at",strfield(item,"updated_at"));
    ed_set(cached,"text",info->str);
    json_object_object_add(pj.extra,key,cached);
    g_string_free(info,TRUE);
}

static void pj_report(GtkWidget *b,gpointer report) { panel_action(REPORTS,report); }
static void pj_link(GtkWidget *b,gpointer row) { panel_action(LINKS,row); }
static void pj_edit_link(GtkWidget *b,gpointer row) {
    json_object *link = row ? json_object_get(row) : json_object_new_object();
    if (!row) ed_set(link,"project",pj.slug);
    panel_form(LINKS,link);
    json_object_put(link);
    pj_fetch("links","/api/links");
}
static void pj_edit_rule(GtkWidget *b,gpointer row) {
    int id = intfield(row,"id");
    g_autofree char *value = ed_prompt(id ? "Edit ruling" : "New ruling","Save",strfield(row,"text"),FALSE,NULL,NULL);
    if (!value) return;
    json_object *body = json_object_new_object();
    ed_set(body,"text",value);
    if (!id) ed_set(body,"project",pj.slug);
    g_autofree char *path = id ? g_strdup_printf("/api/rulings/%d",id) : g_strdup("/api/rulings");
    request_api("saved",id ? "PATCH" : "POST",path,body);
    pj_fetch("rulings","/api/rulings");
}
static gboolean pj_match(json_object *obj) { return ed_is(obj,"project",pj.slug); }
static int pj_count(const char *key) {
    int count = 0;
    json_object *list = PJ(pj.extra,key);
    for (size_t i=0;i<ed_count(list);i++) {
        json_object *v=ed_at(list,i);
        if (!pj_match(v) && !( !strcmp(key,"links") && !*strfield(v,"project"))) continue;
        if (!intfield(v,"archived") && !*strfield(v,"retired_at")) count++;
    }
    return count;
}
// Named groups use the project's saved order, then alphabetic order.
// Ungrouped pages remain last; old day pages have a separate disclosure.
static int pj_group_rank(json_object *order,const char *name) {
    for (size_t i=0;i<ed_count(order);++i)
        if (!g_strcmp0(json_object_get_string(ed_at(order,i)),name)) return i;
    return ed_count(order);
}
static gint pj_group_compare(gconstpointer a,gconstpointer b,gpointer order) {
    const char *x=*(const char *const *)a, *y=*(const char *const *)b;
    int difference=pj_group_rank(order,x)-pj_group_rank(order,y);
    return difference ? difference : g_utf8_collate(x,y);
}
static gint pj_newest_day(gconstpointer a,gconstpointer b) {
    return strcmp(strfield(*(json_object *const *)b,"name"),strfield(*(json_object *const *)a,"name"));
}
static void pj_move_group(GtkWidget *button,gpointer step) {
    GPtrArray *names=g_object_get_data(G_OBJECT(button),"groups");
    int at=GPOINTER_TO_INT(g_object_get_data(G_OBJECT(button),"index"));
    int next=at+GPOINTER_TO_INT(step);
    if (next<0 || next>=(int)names->len) return;
    json_object *order=json_object_new_array(), *body=json_object_new_object();
    for (int i=0;i<(int)names->len;++i) {
        const char *name=g_ptr_array_index(names,i==next ? at : i==at ? next : i);
        json_object_array_add(order,json_object_new_string(name));
    }
    json_object_object_add(body,"groups",order);
    g_autofree char *path=g_strdup_printf("/api/projects/%s/report-order",pj.slug);
    request_api("saved","PUT",path,body);
}
static void pj_page_rows(GtkWidget *box,GPtrArray *pages) {
    gboolean days=TRUE;
    for (guint n=0;n<pages->len;++n)
        if (!g_str_has_prefix(strfield(g_ptr_array_index(pages,n),"name"),"day-")) days=FALSE;
    if (days) g_ptr_array_sort(pages,pj_newest_day);
    for (guint n=0;n<pages->len;++n) {
        json_object *v=g_ptr_array_index(pages,n);
        GtkWidget *row=group(box,"pj-row",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
        GtkWidget *button=pack(row,gtk_button_new(),TRUE);
        gtk_widget_set_name(button,"pj-open");
        GtkWidget *content=gtk_box_new(GTK_ORIENTATION_VERTICAL,3);
        gtk_container_add(GTK_CONTAINER(button),content);
        pj_label(content,"pj-bold",strfield(v,"title"),FALSE);
        pj_label(content,"pj-muted",strfield(v,"updated_at"),FALSE);
        g_signal_connect(button,"clicked",G_CALLBACK(pj_report),v);
    }
}
static void pj_pages(GtkWidget *parent) {
    json_object *list=PJ(pj.extra,"reports");
    g_autoptr(GPtrArray) names=g_ptr_array_new_with_free_func(g_free);
    g_autoptr(GPtrArray) archive=g_ptr_array_new();
    g_autoptr(GHashTable) groups=g_hash_table_new_full(g_str_hash,g_str_equal,NULL,(GDestroyNotify)g_ptr_array_unref);
    for (size_t i=0;i<ed_count(list);++i) {
        json_object *page=ed_at(list,i);
        if (!pj_match(page)) continue;
        if (intfield(page,"archived")) { g_ptr_array_add(archive,page); continue; }
        const char *name=strfield(page,"grp");
        GPtrArray *rows=g_hash_table_lookup(groups,name);
        if (!rows) {
            rows=g_ptr_array_new();
            g_hash_table_insert(groups,(gpointer)name,rows);
            if (*name) g_ptr_array_add(names,g_strdup(name));
        }
        g_ptr_array_add(rows,page);
    }
    json_object *order=ed_list(pj.project,"report_order");
    g_ptr_array_sort_with_data(names,pj_group_compare,order);
    json_object_put(order);
    for (guint i=0;i<=names->len;++i) {
        const char *group_name=i<names->len ? g_ptr_array_index(names,i) : "";
        GPtrArray *rows=g_hash_table_lookup(groups,group_name);
        if (!rows) continue;
        GtkWidget *head=pj_heading(parent,*group_name ? group_name : "Pages",rows->len);
        if (*group_name && names->len>1) for (int step=-1;step<=1;step+=2) {
            GtkWidget *arrow=pj_icon(head,step<0 ? "go-up-symbolic" : "go-down-symbolic",
                step<0 ? "Move group up" : "Move group down",G_CALLBACK(pj_move_group),GINT_TO_POINTER(step));
            gtk_widget_set_sensitive(arrow,step<0 ? i>0 : i+1<names->len);
            g_object_set_data_full(G_OBJECT(arrow),"groups",g_ptr_array_ref(names),(GDestroyNotify)g_ptr_array_unref);
            g_object_set_data(G_OBJECT(arrow),"index",GUINT_TO_POINTER(i));
        }
        pj_page_rows(group(parent,"pj-list",GTK_ORIENTATION_VERTICAL,0,FALSE),rows);
    }
    if (archive->len) {
        GtkWidget *old=pack(parent,gtk_expander_new("Earlier days"),FALSE);
        GtkWidget *box=gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
        gtk_container_add(GTK_CONTAINER(old),box);
        pj_page_rows(box,archive);
    } else if (!g_hash_table_size(groups)) pj_label(parent,"pj-empty",list ? "No published pages yet." : "Loading…",FALSE);
}
static void pj_resources(GtkWidget *parent,const char *key,const char *heading) {
    gboolean links = !strcmp(key,"links"), rules = !strcmp(key,"rulings");
    int n = pj_count(key);
    if (!n && !links && !rules) return;
    GtkWidget *head = pj_heading(parent,heading,n);
    if (rules) {
        pj_button(head,"pj-ghost","Manage rulings…",G_CALLBACK(pj_manage),"rulings");
        pj_icon(head,"list-add-symbolic","Add ruling",G_CALLBACK(pj_edit_rule),NULL);
    } else if (links) pj_icon(head,"list-add-symbolic","Add link",G_CALLBACK(pj_edit_link),NULL);
    json_object *list = PJ(pj.extra,key);
    GtkWidget *box = group(parent,"pj-list",GTK_ORIENTATION_VERTICAL,0,FALSE);
    if (!n) pj_label(box,"pj-empty",!list ? "Loading…" : rules ? "No current rulings." :
        links ? "No links yet." : "No published pages yet.",FALSE);
    for (size_t i=0;i<ed_count(list);i++) {
        json_object *v = ed_at(list,i);
        if (!pj_match(v) && !(links && !*strfield(v,"project"))) continue;
        if (intfield(v,"archived") || *strfield(v,"retired_at")) continue;
        GtkWidget *row=group(box,"pj-row",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
        if (rules) {
            GtkWidget *text = ed_line(row,strfield(v,"text"),"pj-rule");
            gtk_widget_set_hexpand(text,TRUE);
            if (intfield(v,"drafted")) pj_label(row,"pj-muted","Draft",FALSE);
            pj_icon(row,"document-edit-symbolic","Edit ruling",G_CALLBACK(pj_edit_rule),v);
        } else if (links) {
            GtkWidget *button = pack(row,gtk_button_new(),TRUE);
            gtk_widget_set_name(button,"pj-open");
            GtkWidget *content = gtk_box_new(GTK_ORIENTATION_VERTICAL,3);
            gtk_container_add(GTK_CONTAINER(button),content);
            pj_label(content,"pj-bold",strfield(v,"label"),FALSE);
            pj_label(content,"pj-muted",strfield(v,"url"),FALSE);
            g_signal_connect(button,"clicked",G_CALLBACK(pj_link),v);
            if (links) pj_icon(row,"document-edit-symbolic","Edit link",G_CALLBACK(pj_edit_link),v);
        } else {
            pj_label(row,"pj-rule",strfield(v,"name"),TRUE);
            pj_label(row,"pj-muted",intfield(v,"write") ? "Read and write" : "Read only",FALSE);
            gtk_widget_set_tooltip_text(row,strfield(v,"base_url"));
        }
    }
}
static void pj_tabs(void) {
    int counts[4] = {0,pj_count("reports"),pj_count("rulings"),0};
    for (size_t i=0;i<ed_count(pj.items);i++) {
        json_object *item=ed_at(pj.items,i);
        if (ed_is(item,"owner","agent") && ed_is(item,"status","done")) counts[PJ_DONE]++;
    }
    for (guint i=0;i<4;i++) {
        g_autofree char *text = counts[i] ? g_strdup_printf("%s   %d",pj_titles[i],counts[i]) : g_strdup(pj_titles[i]);
        gtk_button_set_label(GTK_BUTTON(pj.tabs[i]),text);
        gtk_widget_set_name(pj.tabs[i],pj.tab==i ? "pj-tab-on" : "pj-tab");
    }
}
static void pj_older(GtkButton *button,gpointer unused) {
    gtk_widget_set_sensitive(GTK_WIDGET(button),FALSE);
    gtk_button_set_label(button,"Loading…");
    pj.limit = ed_count(PJ(PJ(pj.extra,"done"),"done")) + 20;
    pj_load_tab();
}
static void pj_draw(void) {
    pj_tabs();
    gtk_widget_set_visible(pj.compose,pj.tab==PJ_WORK);
    g_object_set_data(G_OBJECT(pj.body),"waiting",NULL);
    pj_clear(pj.body);
    if (pj.tab==PJ_WORK) pj_work();
    if (pj.tab==PJ_PAGES) {
        GtkWidget *cols = group(pj.body,"pj-columns",GTK_ORIENTATION_HORIZONTAL,22,FALSE);
        gtk_box_set_homogeneous(GTK_BOX(cols),TRUE);
        GtkWidget *left = group(cols,"pj-pages",GTK_ORIENTATION_VERTICAL,6,TRUE);
        GtkWidget *right = group(cols,"pj-links",GTK_ORIENTATION_VERTICAL,6,TRUE);
        pj_pages(left);
        pj_resources(right,"links","Links");
        pj_resources(right,"sources","Data sources");
    }
    if (pj.tab==PJ_RULES) pj_resources(pj.body,"rulings","Rulings");
    if (pj.tab==PJ_DONE) {
        json_object *items = PJ(PJ(pj.extra,"done"),"done");
        GtkWidget *list = group(pj.body,"pj-list",GTK_ORIENTATION_VERTICAL,0,FALSE);
        if (!ed_count(items)) pj_label(list,"pj-empty",items ? "No completed agent work yet." : "Loading…",FALSE);
        for (size_t i=0;i<MIN(pj.limit,ed_count(items));i++) pj_item(list,ed_at(items,i),4);
        int left = intfield(PJ(pj.extra,"done"),"total") - (int)ed_count(items);
        if (left>0) {
            g_autofree char *more = g_strdup_printf("Show %d more  ·  %d older",MIN(20,left),left);
            pj_button(pj.body,"pj-ghost",more,G_CALLBACK(pj_older),NULL);
        }
    }
    gtk_widget_show_all(pj.body);
}
static void pj_tab(GtkWidget *b,gpointer index) {
    pj.tab = GPOINTER_TO_UINT(index);
    pj_draw();
    pj_load_tab();
}
static void pj_text_changed(GtkTextBuffer *buffer,gpointer placeholder) {
    gtk_widget_set_visible(placeholder,!gtk_text_buffer_get_char_count(buffer));
}
static GtkWidget *project_view_new(void) {
    pj.drafts = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    pj.scroll = gtk_scrolled_window_new(NULL,NULL);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(pj.scroll),GTK_POLICY_NEVER,GTK_POLICY_AUTOMATIC);
    GtkWidget *page = gtk_box_new(GTK_ORIENTATION_VERTICAL,14);
    gtk_widget_set_name(page,"pj-page");
    gtk_container_add(GTK_CONTAINER(pj.scroll),page);
    pj.head = group(page,"pj-head",GTK_ORIENTATION_VERTICAL,10,FALSE);
    GtkWidget *bar = group(page,"pj-tabs",GTK_ORIENTATION_HORIZONTAL,20,FALSE);
    for (guint i=0;i<4;i++) pj.tabs[i] = pj_button(bar,"pj-tab",pj_titles[i],G_CALLBACK(pj_tab),GUINT_TO_POINTER(i));
    pj.compose = group(page,"pj-compose",GTK_ORIENTATION_VERTICAL,6,FALSE);
    GtkWidget *overlay = pack(pj.compose,gtk_overlay_new(),FALSE);
    GtkWidget *scroll = gtk_scrolled_window_new(NULL,NULL);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_NEVER,GTK_POLICY_AUTOMATIC);
    gtk_scrolled_window_set_min_content_height(GTK_SCROLLED_WINDOW(scroll),32);
    gtk_scrolled_window_set_max_content_height(GTK_SCROLLED_WINDOW(scroll),124);
    gtk_scrolled_window_set_propagate_natural_height(GTK_SCROLLED_WINDOW(scroll),TRUE);
    gtk_container_add(GTK_CONTAINER(overlay),scroll);
    pj.text=gtk_text_view_new();
    gtk_text_view_set_wrap_mode(GTK_TEXT_VIEW(pj.text),GTK_WRAP_WORD_CHAR);
    gtk_text_view_set_accepts_tab(GTK_TEXT_VIEW(pj.text),FALSE);
    gtk_container_add(GTK_CONTAINER(scroll),pj.text);
    GtkWidget *placeholder=gtk_label_new("Write what needs doing…");
    gtk_widget_set_name(placeholder,"pj-placeholder");
    gtk_widget_set_halign(placeholder,GTK_ALIGN_START);
    gtk_widget_set_valign(placeholder,GTK_ALIGN_START);
    gtk_overlay_add_overlay(GTK_OVERLAY(overlay),placeholder);
    gtk_overlay_set_overlay_pass_through(GTK_OVERLAY(overlay),placeholder,TRUE);
    gtk_widget_set_no_show_all(placeholder,TRUE);
    gtk_widget_show(placeholder);
    atk_object_set_name(gtk_widget_get_accessible(pj.text),"Write what needs doing");
    g_signal_connect(gtk_text_view_get_buffer(GTK_TEXT_VIEW(pj.text)),"changed",G_CALLBACK(pj_text_changed),placeholder);
    g_signal_connect(pj.text,"key-press-event",G_CALLBACK(pj_key),NULL);
    GtkWidget *tools=group(pj.compose,"pj-controls",GTK_ORIENTATION_HORIZONTAL,5,FALSE);
    const char *names[] = {"Task","Bug","Idea"};
    for (guint i=0;i<3;i++) pj.kind[i] = pj_button(tools,"pj-kind",names[i],G_CALLBACK(pj_set_kind),GUINT_TO_POINTER(i));
    pj.hint=pj_label(tools,"pj-muted","",TRUE);
    pj_set_kind(NULL,NULL);
    pj_button(tools,"pj-ghost","More…",G_CALLBACK(pj_more),NULL);
    pj_button(tools,"primary","File it",G_CALLBACK(pj_file),NULL);
    pj.body=group(page,"pj-body",GTK_ORIENTATION_VERTICAL,7,FALSE);
    return pj.scroll;
}
static void project_view_update(json_object *board,const char *slug) {
    if (!slug || !*slug) return;
    gboolean changed = g_strcmp0(pj.slug,slug)!=0;
    if (changed) {
        if (pj.slug) g_hash_table_replace(pj.drafts,pj.slug,ed_value(pj.text));
        pj.slug=g_strdup(slug);
        pj.goal_id=0;
        pj.limit=20;
        pj.expanded=FALSE;
        pj.tab=PJ_WORK;
        const char *draft = g_hash_table_lookup(pj.drafts,slug);
        gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(pj.text)),draft ? draft : "",-1);
        gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(pj.scroll)),0);
        json_object_put(pj.extra);
        pj.extra = json_object_new_object();
    }
    pj.serial++;
    pj.saving = FALSE;
    json_object_put(pj.items);
    pj.items=json_object_new_array();
    json_object_put(pj.project);
    json_object_put(pj.goal);
    pj.project = pj.goal = NULL;
    json_object *projects = PJ(board,"projects"), *goals=PJ(board,"goals"), *items=PJ(board,"items");
    for (size_t i=0;i<ed_count(projects);++i)
        if (ed_is(ed_at(projects,i),"slug",slug)) { pj.project=json_object_get(ed_at(projects,i)); break; }
    for (size_t i=0;i<ed_count(goals);i++) {
        json_object *g=ed_at(goals,i);
        if (pj_match(g) && ed_is(g,"status","open") && (!pj.goal || intfield(g,"is_active"))) {
            json_object_put(pj.goal);
            pj.goal = json_object_get(g);
        }
    }
    if (pj.goal_id!=intfield(pj.goal,"id")) pj.goal_id=0;
    for (size_t i=0;i<ed_count(items);i++) {
        json_object *v=ed_at(items,i);
        if (pj_match(v)) {
            json_object_array_add(pj.items,json_object_get(v));
            if (ed_is(v,"status","waiting")) {
                g_autofree char *key=g_strdup_printf("wait%d",intfield(v,"id"));
                if (!ed_is(PJ(pj.extra,key),"updated_at",strfield(v,"updated_at"))) json_object_object_del(pj.extra,key);
            }
        }
    }
    pj_head();
    pj_draw();
    g_autofree char *repo = g_strdup_printf("/api/git?project=%s",slug);
    g_autofree char *reports = g_strdup_printf("/api/reports?project=%s",slug);
    pj_fetch("reports",reports);
    pj_fetch("rulings","/api/rulings");
    pj_fetch("trackers","/api/trackers");
    pj_load_tab();
    pj_fetch("git",repo);
}
static void project_view_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (!strcmp(tag,"project:file") || !strcmp(tag,"project:run")) {
        gboolean here = !g_strcmp0(pj.pending,pj.slug);
        gtk_widget_set_sensitive(pj.compose,TRUE);
        if (ok) {
            g_hash_table_remove(pj.drafts,pj.pending);
            if (here) gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(pj.text)),"",-1);
            if (!strcmp(tag,"project:run")) {
                json_object *body=json_object_new_object();
                json_object_object_add(body,"item",json_object_new_int(intfield(data,"id")));
                request_api("edit:save","POST","/api/runs",body);
            } else feedback("Filed.");
        } else feedback(error);
        if (here && gtk_widget_get_mapped(pj.text)) gtk_widget_grab_focus(pj.text);
        g_clear_pointer(&pj.pending,g_free);
        return;
    }
    g_autofree char *prefix = g_strdup_printf("project:%u:",pj.serial);
    if (!g_str_has_prefix(tag,prefix)) return;
    const char *key = tag+strlen(prefix);
    if (!strcmp(key,"order")) {
        pj.saving=FALSE;
        if (!ok) { feedback(error); pj.focus=0; pj_draw(); }
        return;
    }
    if (!ok) {
        if (g_str_has_prefix(key,"wait") || !strcmp(key,"sources")) return;
        feedback(error);
        if (!strcmp(key,"done") && pj.tab==PJ_DONE && PJ(pj.extra,key)) pj_draw();
        if (!PJ(pj.extra,key) && (!strcmp(key,"done") || !strcmp(key,"reports") || !strcmp(key,"links") || !strcmp(key,"rulings"))) {
            if (!strcmp(key,"done")) {
                json_object *empty=json_object_new_object();
                json_object_object_add(empty,"done",json_object_new_array());
                json_object_object_add(pj.extra,key,empty);
            } else json_object_object_add(pj.extra,key,json_object_new_array());
            if (pj.tab!=PJ_WORK) pj_draw();
        }
        return;
    }
    if (g_str_has_prefix(key,"wait")) {
        // Keep only the rendered reason while this project is open.
        pj_wait(key,data);
        return;
    }
    json_object_object_add(pj.extra,key,json_object_get(data));
    if (!strcmp(key,"git") || !strcmp(key,"trackers")) pj_head();
    else if (pj.tab==PJ_WORK) pj_tabs();
    else pj_draw();
}
#undef PJ
