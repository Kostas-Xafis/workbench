// Inline pages for the secondary workspace tools. Only the visible live pages
// poll. The catch-up walk holds its initial snapshot until explicitly reloaded.
#pragma once
#define LV(o,k) json_object_object_get((o),(k))
static struct {
    GtkWidget *page,*scroll,*body,*query,*scope,*status,*tool,*picture;
    int index;
    guint serial, timer, limit, image_seq, position, pic;
    json_object *data;
    char *until;
    GHashTable *folds;
    gboolean changing,busy;
} lv;
static void lv_draw(void);
static void lv_load(void);
static const char *lv_name(const char *slug) {
    json_object *projects = LV(board_data,"projects");
    for (size_t i=0;i<ed_count(projects);i++) {
        json_object *p=ed_at(projects,i);
        if (ed_is(p,"slug",slug)) return strfield(p,"name");
    }
    return *slug ? slug : "All projects";
}
static void lv_status(const char *text) {
    gtk_label_set_text(GTK_LABEL(lv.status),text);
    gtk_widget_set_tooltip_text(lv.status,text);
}
static void lv_badge(GtkWidget *box,const char *label,const char *state) {
    const char *style = !strcmp(state,"bad") || !strcmp(state,"failed") ? "lv-bad" :
        !strcmp(state,"warn") || !strcmp(state,"stuck") ? "lv-warn" :
        !strcmp(state,"ok") || !strcmp(state,"running") || !strcmp(state,"done") ? "lv-good" : "lv-muted";
    pj_label(box,style,label,FALSE);
}
static void lv_progress(GtkWidget *box,double ratio,const char *state) {
    GtkWidget *bar = pack(box,gtk_progress_bar_new(),FALSE);
    gtk_widget_set_name(bar,state);
    gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(bar),CLAMP(ratio,0.0,1.0));
}
static gboolean lv_matches(json_object *row) {
    const char *scope = gtk_combo_box_get_active_id(GTK_COMBO_BOX(lv.scope));
    if (scope && *scope && *strfield(row,"project") && !ed_is(row,"project",scope)) return FALSE;
    const char *query = gtk_entry_get_text(GTK_ENTRY(lv.query));
    if (!*query) return TRUE;
    g_autofree char *q = g_utf8_casefold(query,-1);
    const char *keys[] = {"title","workflow","label","url","name","project","grp","tool","what","status","note","branch",NULL};
    for (int i=0;keys[i];i++) {
        g_autofree char *s = g_utf8_casefold(strfield(row,keys[i]),-1);
        if (strstr(s,q)) return TRUE;
    }
    return FALSE;
}
static void lv_more(void) { lv.limit+=60; lv_draw(); }
static void lv_action(GtkWidget *w,gpointer value) {
    // The modal may outlive a refresh on the underlying page.
    json_object *row = json_object_get(value);
    int index = lv.index;
    if (index==TRACKERS) tr_open(GINT_TO_POINTER(intfield(row,"id")));
    else panel_action(index,row);
    json_object_put(row);
    if (lv.index==index && (index==PERMISSIONS || index==TRACKERS)) lv_load();
}
static void lv_edit(GtkWidget *w,gpointer data) {
    json_object *row = json_object_get(data);
    panel_form(LINKS,row);
    json_object_put(row);
    lv_load();
}
static void lv_write(const char *method,const char *path,json_object *body,const char *key) {
    g_autofree char *tag=g_strdup_printf("lists:%u:%s",++lv.serial,key);
    lv_status("Saving…");
    lv.busy=TRUE;
    request_api(tag,method,path,body);
}
static void lv_remove(GtkWidget *w,gpointer value) {
    int id=intfield(value,"id");
    if (!ed_confirm(window,"Remove this link from the board?","Remove")) return;
    g_autofree char *path=g_strdup_printf("/api/links/%d",id);
    lv_write("DELETE",path,NULL,"saved");
}
static void lv_seen(void) {
    if (!lv.until || !*lv.until || lv.busy) return;
    json_object *body=json_object_new_object();
    ed_set(body,"until",lv.until);
    lv_write("PUT","/api/catchup",body,"saved");
}
static void lv_tool(void) {
    if (lv.index==CATCHUP) lv_seen();
    if (lv.index==LINKS) lv_edit(NULL,NULL);
    if (lv.index==TRACKERS) lv_action(NULL,NULL);
}
static GtkWidget *lv_card(GtkWidget *box,gpointer row) {
    GtkWidget *b=pack(box,gtk_button_new(),TRUE);
    gtk_widget_set_name(b,"lv-card");
    g_signal_connect(b,"clicked",G_CALLBACK(lv_action),row);
    GtkWidget *content=gtk_box_new(GTK_ORIENTATION_VERTICAL,5);
    gtk_container_add(GTK_CONTAINER(b),content);
    return content;
}
static void lv_job(GtkWidget *parent,json_object *row,gboolean running) {
    GtkWidget *line=group(parent,"lv-row",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    GtkWidget *content=lv_card(line,row);
    GtkWidget *top=group(content,"lv-line",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
    const char *status=strfield(row,"status"), *title=strfield(row,"title");
    gboolean lost=intfield(row,"lost");
    lv_badge(top,"●",lost ? "warn" : status);
    pj_label(top,"lv-title",*title ? title : strfield(row,"workflow"),TRUE);
    lv_badge(top,lost ? "No recent update" : status,lost ? "warn" : status);
    GString *info=g_string_new(lv_name(strfield(row,"project")));
    if (*strfield(row,"branch")) g_string_append_printf(info,"  ·  %s",strfield(row,"branch"));
    if (*strfield(row,running ? "started_at" : "ended_at"))
        g_string_append_printf(info,"  ·  %s %s UTC",running ? "Started" : "Ended",strfield(row,running ? "started_at" : "ended_at"));
    if (running && *strfield(row,"eta_at")) g_string_append_printf(info,"  ·  ETA %s UTC",strfield(row,"eta_at"));
    if (running && LV(row,"progress"))
        g_string_append_printf(info,"  ·  %.0f%%",100*json_object_get_double(LV(row,"progress")));
    pj_label(content,"lv-muted",info->str,FALSE);
    g_string_free(info,TRUE);
    if (running && LV(row,"progress")) lv_progress(content,json_object_get_double(LV(row,"progress")),lost ? "warn" : "running");
    const char *note = *strfield(row,"step") ? strfield(row,"step") : strfield(row,"note");
    if (*note) pj_label(content,"lv-log",note,FALSE);
    json_object *item=LV(row,"item");
    if (intfield(item,"id")) {
        g_autofree char *ref=g_strdup_printf("wb-%s",strfield(item,"ref"));
        pj_button(line,"lv-link",ref,G_CALLBACK(pj_open),GINT_TO_POINTER(intfield(item,"id")));
    }
}
static void lv_expanded(GtkExpander *expander,GParamSpec *spec,gpointer data) {
    const char *key = g_object_get_data(G_OBJECT(expander),"group");
    if (gtk_expander_get_expanded(expander)) g_hash_table_add(lv.folds,g_strdup(key));
    else g_hash_table_remove(lv.folds,key);
}
static int lv_jobs(json_object *groups,gboolean github,int *active) {
    int total=0;
    for (size_t i=0;i<ed_count(groups);i++) {
        json_object *device=ed_at(groups,i);
        const char *key=strfield(device,github ? "project" : "device");
        json_object *runs=LV(device,"running"), *recent=LV(device,"recent");
        int live=0,finished=0;
        for (size_t j=0;j<ed_count(runs);j++) if (lv_matches(ed_at(runs,j))) live++;
        for (size_t j=0;j<ed_count(recent);j++) if (lv_matches(ed_at(recent,j))) finished++;
        if (!live && !finished && !*strfield(device,"error")) continue;
        GtkWidget *card=group(lv.body,"lv-group",GTK_ORIENTATION_VERTICAL,0,FALSE);
        GtkWidget *head=group(card,"lv-head",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
        pack(head,gtk_image_new_from_icon_name(github ? "folder-remote-symbolic" : "computer-symbolic",GTK_ICON_SIZE_MENU),FALSE);
        g_autofree char *title=github ? g_strdup_printf("GitHub  ·  %s",lv_name(key)) : g_strdup(key);
        pj_label(head,"lv-strong",title,TRUE);
        g_autofree char *count=g_strdup_printf("%d running",live);
        lv_badge(head,count,live ? "running" : "");
        if (*strfield(device,"error")) ed_line(card,strfield(device,"error"),"lv-bad");
        for (size_t j=0;j<ed_count(runs);j++) if (lv_matches(ed_at(runs,j))) lv_job(card,ed_at(runs,j),TRUE);
        if (finished) {
            g_autofree char *caption=g_strdup_printf("Recently finished   %d",finished);
            GtkWidget *fold=pack(card,gtk_expander_new(caption),FALSE);
            gtk_expander_set_expanded(GTK_EXPANDER(fold),g_hash_table_contains(lv.folds,title) || *gtk_entry_get_text(GTK_ENTRY(lv.query)));
            g_object_set_data_full(G_OBJECT(fold),"group",g_strdup(title),g_free);
            g_signal_connect(fold,"notify::expanded",G_CALLBACK(lv_expanded),NULL);
            GtkWidget *body=gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
            gtk_container_add(GTK_CONTAINER(fold),body);
            for (size_t j=0;j<ed_count(recent);j++) if (lv_matches(ed_at(recent,j))) lv_job(body,ed_at(recent,j),FALSE);
        }
        total+=live+finished;
        *active+=live;
    }
    return total;
}
static void lv_resource(GtkWidget *groupbox,json_object *obj) {
    GtkWidget *row=group(groupbox,"lv-row",GTK_ORIENTATION_HORIZONTAL,5,FALSE);
    GtkWidget *box=lv_card(row,obj);
    GtkWidget *line=group(box,"lv-line",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
    const char *icon=lv.index==REPORTS ? "text-x-generic-symbolic" : lv.index==LINKS ? "web-browser-symbolic" :
        lv.index==PERMISSIONS ? "dialog-password-symbolic" : "utilities-system-monitor-symbolic";
    pack(line,gtk_image_new_from_icon_name(icon,GTK_ICON_SIZE_MENU),FALSE);
    const char *title = strfield(obj,lv.index==PERMISSIONS ? "what" : lv.index==LINKS ? "label" : "title");
    pj_label(line,"lv-title",title,TRUE);
    if (lv.index==LINKS) {
        pj_label(box,"lv-muted",strfield(obj,"url"),FALSE);
        pj_icon(row,"document-edit-symbolic","Edit link",G_CALLBACK(lv_edit),obj);
        pj_icon(row,"edit-delete-symbolic","Remove link",G_CALLBACK(lv_remove),obj);
    } else if (lv.index==REPORTS) {
        g_autofree char *version=g_strdup_printf("v%d  ·  %.10s",intfield(obj,"version"),strfield(obj,"updated_at"));
        pj_label(line,"lv-muted",version,FALSE);
    } else if (lv.index==PERMISSIONS) {
        pj_label(line,"lv-warn",strfield(obj,"tool"),FALSE);
        pj_label(box,"lv-muted",strfield(obj,"title"),FALSE);
        ed_line(box,strfield(obj,"detail"),"lv-command");
        pj_button(row,"lv-link","Review…",G_CALLBACK(lv_action),obj);
    } else {
        const char *level=strfield(obj,"level");
        if (*strfield(obj,"error")) lv_badge(line,"Read failed","bad");
        else if (intfield(obj,"stale")) lv_badge(line,"Stale","warn");
        else if (*strfield(obj,"read_at")) lv_badge(line,strfield(obj,"read_at"),level);
        json_object *reading=LV(obj,"reading"), *meters=LV(reading,"meters");
        if (!ed_count(meters)) pj_label(box,"lv-muted","No reading yet",FALSE);
        for (size_t i=0;i<ed_count(meters);i++) {
            json_object *meter=ed_at(meters,i);
            const char *state=strfield(meter,"level");
            GtkWidget *header=group(box,"lv-meter",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
            pj_label(header,"lv-muted",strfield(meter,"label"),TRUE);
            g_autofree char *value=g_strdup_printf("%s%s%s%s",LV(meter,"value") ? strfield(meter,"value") : strfield(meter,"text"),
                LV(meter,"max") ? " / " : "",strfield(meter,"max"),strfield(meter,"unit"));
            lv_badge(header,value,state);
            double max=json_object_get_double(LV(meter,"max"));
            if (max>0) lv_progress(box,json_object_get_double(LV(meter,"value"))/max,state);
        }
        if (*strfield(reading,"note")) pj_label(box,"lv-muted",strfield(reading,"note"),FALSE);
    }
}
static int lv_resources(void) {
    g_autoptr(GHashTable) groups=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    int count=0;
    // Keep archived reports accessible after the current pages.
    for (int archived=0;archived<=(lv.index==REPORTS);archived++) {
        for (size_t i=0;i<ed_count(lv.data);i++) {
            json_object *obj=ed_at(lv.data,i);
            if ((lv.index==REPORTS && !!intfield(obj,"archived")!=archived) || !lv_matches(obj)) continue;
            if (++count>(int)lv.limit) continue;
            const char *grp=strfield(obj,"grp");
            g_autofree char *name=g_strdup_printf("%s%s%s%s",lv_name(strfield(obj,"project")),
                *grp ? "  ·  " : "",grp,archived ? "  ·  Archived" : "");
            GtkWidget *box=g_hash_table_lookup(groups,name);
            if (!box) {
                pj_label(lv.body,"lv-strong",name,FALSE);
                box=group(lv.body,"lv-group",GTK_ORIENTATION_VERTICAL,0,FALSE);
                g_hash_table_insert(groups,g_strdup(name),box);
            }
            lv_resource(box,obj);
        }
    }
    if (count>(int)lv.limit) pj_button(lv.body,"lv-link","Show more",G_CALLBACK(lv_more),NULL);
    return count;
}

// Fetch only the current picture. Advancing invalidates any late image reply.
static void lv_slide(GtkWidget *b,gpointer delta) {
    int pos=(int)lv.position+GPOINTER_TO_INT(delta);
    if (pos<0 || pos>=(int)ed_count(LV(lv.data,"done"))) return;
    lv.position=pos;
    lv.pic=0;
    lv_draw();
    gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(lv.scroll)),0);
    gtk_widget_grab_focus(lv.page);
}
static void lv_picture(GtkWidget *b,gpointer direction) {
    json_object *pics=LV(ed_at(LV(lv.data,"done"),lv.position),"pics");
    int n=(int)lv.pic+GPOINTER_TO_INT(direction);
    if (n<0 || n>=(int)ed_count(pics)) return;
    lv.pic=n;
    lv_draw();
    gtk_widget_grab_focus(lv.page);
}
static void lv_changes(GtkWidget *b,gpointer id) {
    if (lv.busy) return;
    g_autofree char *message=ed_prompt("Ask for changes","Send to agent","",FALSE,NULL,NULL);
    if (!message) return;
    g_autofree char *path=g_strdup_printf("/api/items/%d/notes",GPOINTER_TO_INT(id));
    g_autofree char *key=g_strdup_printf("note:%d",GPOINTER_TO_INT(id));
    json_object *note=json_object_new_object();
    ed_set(note,"text",message);
    lv_write("POST",path,note,key);
}
static gboolean lv_key(GtkWidget *w,GdkEventKey *key,gpointer data) {
    if (lv.index!=CATCHUP || !lv.data || (key->state&(GDK_CONTROL_MASK|GDK_MOD1_MASK))) return FALSE;
    json_object *item=ed_at(LV(lv.data,"done"),lv.position);
    if (!item) return FALSE;
    switch (gdk_keyval_to_lower(key->keyval)) {
        case GDK_KEY_Return:
            if (!gtk_widget_has_focus(lv.page)) return FALSE;
            G_GNUC_FALLTHROUGH;
        case GDK_KEY_Right: lv_slide(NULL,GINT_TO_POINTER(1)); break;
        case GDK_KEY_Left: lv_slide(NULL,GINT_TO_POINTER(-1)); break;
        case GDK_KEY_Up: lv_picture(NULL,GINT_TO_POINTER(-1)); break;
        case GDK_KEY_Down: lv_picture(NULL,GINT_TO_POINTER(1)); break;
        case GDK_KEY_r: reveal_item(intfield(item,"id")); break;
        case GDK_KEY_o: lv_changes(NULL,GINT_TO_POINTER(intfield(item,"id"))); break;
        default: return FALSE;
    }
    return TRUE;
}
static void lv_catchup(void) {
    json_object *list=LV(lv.data,"done");
    guint n=ed_count(list);
    g_clear_pointer(&lv.until,g_free);
    gtk_widget_set_visible(lv.tool,n>0);
    if (!n) {
        lv_status("You're caught up");
        ed_line(lv.body,"No newly finished work.","lv-empty");
        return;
    }
    const char *until="";
    for (guint i=0;i<n;i++) {
        const char *date=strfield(ed_at(list,i),"done_at");
        if (strcmp(date,until)>0) until=date;
    }
    lv.until=g_strdup(until);
    lv.position=MIN(lv.position,n-1);
    json_object *item=ed_at(list,lv.position), *pics=LV(item,"pics");
    g_autofree char *count=g_strdup_printf("%u of %u finished",lv.position+1,n);
    lv_status(count);
    GtkWidget *nav=group(lv.body,"lv-line",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    pj_label(nav,"lv-strong",lv_name(strfield(item,"project")),TRUE);
    gtk_widget_set_sensitive(pj_button(nav,"lv-button","←  Previous",G_CALLBACK(lv_slide),GINT_TO_POINTER(-1)),lv.position>0);
    if (lv.position+1<n) pj_button(nav,"primary","Next  →",G_CALLBACK(lv_slide),GINT_TO_POINTER(1));
    else pj_button(nav,"primary","Finish",G_CALLBACK(lv_seen),NULL);
    lv_progress(lv.body,(double)(lv.position+1)/n,"running");
    GtkWidget *card=group(lv.body,"lv-slide",GTK_ORIENTATION_VERTICAL,12,FALSE);
    if (ed_count(pics)) {
        lv.pic=MIN(lv.pic,ed_count(pics)-1);
        json_object *pic=ed_at(pics,lv.pic);
        lv.picture=pack(card,gtk_image_new_from_icon_name("image-loading-symbolic",GTK_ICON_SIZE_DIALOG),FALSE);
        gtk_widget_set_size_request(lv.picture,-1,165);
        g_autofree char *tag=g_strdup_printf("lists:image:%u",lv.image_seq);
        request_image(tag,intfield(pic,"id"));
        GtkWidget *strip=group(card,"lv-line",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
        pj_label(strip,"lv-muted",strfield(pic,"caption"),TRUE);
        if (ed_count(pics)>1) {
            g_autofree char *caption=g_strdup_printf("%u / %zu",lv.pic+1,ed_count(pics));
            gtk_widget_set_sensitive(pj_icon(strip,"go-previous-symbolic","Previous picture",G_CALLBACK(lv_picture),GINT_TO_POINTER(-1)),lv.pic>0);
            pj_label(strip,"lv-muted",caption,FALSE);
            gtk_widget_set_sensitive(pj_icon(strip,"go-next-symbolic","Next picture",G_CALLBACK(lv_picture),GINT_TO_POINTER(1)),lv.pic+1<ed_count(pics));
        }
    }
    ed_line(card,strfield(item,"title"),"lv-caption");
    ed_line(card,*strfield(item,"outcome") ? strfield(item,"outcome") : strfield(item,"note"),"lv-description");
    GtkWidget *tools=group(card,"lv-line",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    pj_label(tools,"lv-muted",strfield(item,"done_at"),TRUE);
    gpointer id=GINT_TO_POINTER(intfield(item,"id"));
    pj_button(tools,"lv-button","Open item",G_CALLBACK(pj_open),id);
    pj_button(tools,"lv-button","Ask for changes…",G_CALLBACK(lv_changes),id);
}
static void lv_draw(void) {
    if (lv.changing || !lv.data) return;
    lv.image_seq++;
    lv.picture=NULL;
    pj_clear(lv.body);
    if (lv.index==CATCHUP) lv_catchup();
    else {
        int n, running=0;
        if (lv.index==JOBS) {
            n=lv_jobs(LV(lv.data,"devices"),FALSE,&running);
            n+=lv_jobs(LV(LV(lv.data,"github"),"projects"),TRUE,&running);
        } else n=lv_resources();
        g_autofree char *count=lv.index==JOBS ? g_strdup_printf("%d running  ·  %d recent",running,n-running) :
            g_strdup_printf("%d %s",n,n==1 ? "result" : "results");
        lv_status(count);
        if (!n) {
            const char *none=*gtk_entry_get_text(GTK_ENTRY(lv.query)) || gtk_combo_box_get_active(GTK_COMBO_BOX(lv.scope))>0 ?
                "No matches. Try another project or search." : lv.index==PERMISSIONS ? "No agents are waiting for permission." :
                lv.index==JOBS ? "Nothing running and no recent jobs." : lv.index==REPORTS ? "No reports have been published yet." :
                lv.index==TRACKERS ? "Add a tracker to follow a reading over time." : "No saved links yet.";
            ed_line(lv.body,none,"lv-empty");
        }
    }
    gtk_widget_show_all(lv.body);
}
static void lv_filter(void) { lv.limit=60; lv_draw(); }
static void lv_load(void) {
    if (lv.busy || lv.index<0) return;
    lv.busy=TRUE;
    if (!lv.data) lv_status("Loading…");
    g_autofree char *tag=g_strdup_printf("lists:%u:list",++lv.serial);
    g_autofree char *path=g_strdup_printf("/api/%s",views[lv.index].path);
    request_api(tag,"GET",path,NULL);
}
static gboolean lv_poll(gpointer data) {
    if (!gtk_widget_get_mapped(lv.page)) { lv.timer=0; return G_SOURCE_REMOVE; }
    if (!lv.busy && !gtk_grab_get_current()) lv_load();
    return G_SOURCE_CONTINUE;
}
static void lv_stop(void) {
    if (lv.timer) { g_source_remove(lv.timer); lv.timer=0; }
    if (lv.picture && !gtk_widget_get_mapped(lv.page)) {
        lv.image_seq++;
        gtk_image_clear(GTK_IMAGE(lv.picture));
    }
}
static GtkWidget *lists_view_new(void) {
    lv.index=-1;
    lv.folds=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    lv.page=gtk_box_new(GTK_ORIENTATION_VERTICAL,12);
    gtk_widget_set_name(lv.page,"lv-page");
    gtk_widget_set_can_focus(lv.page,TRUE);
    GtkWidget *bar=group(lv.page,"lv-header",GTK_ORIENTATION_HORIZONTAL,10,FALSE);
    lv.status=pj_label(bar,"lv-muted","",TRUE);
    lv.query=pack(bar,gtk_search_entry_new(),FALSE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(lv.query),"Filter results");
    gtk_entry_set_width_chars(GTK_ENTRY(lv.query),16);
    lv.scope=pack(bar,gtk_combo_box_text_new(),FALSE);
    g_autoptr(GList) cells=gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(lv.scope));
    if (cells) g_object_set(cells->data,"width-chars",17,"ellipsize",PANGO_ELLIPSIZE_END,NULL);
    lv.tool=pj_button(bar,"primary","Add",G_CALLBACK(lv_tool),NULL);
    lv.body=gtk_box_new(GTK_ORIENTATION_VERTICAL,12);
    gtk_widget_set_name(lv.body,"lv-body");
    lv.scroll=scroller(lv.page,lv.body);
    g_signal_connect_swapped(lv.query,"search-changed",G_CALLBACK(lv_filter),NULL);
    g_signal_connect_swapped(lv.scope,"changed",G_CALLBACK(lv_filter),NULL);
    g_signal_connect_swapped(lv.page,"unmap",G_CALLBACK(lv_stop),NULL);
    g_signal_connect(lv.page,"key-press-event",G_CALLBACK(lv_key),NULL);
    return lv.page;
}
static void lists_view_enter(int index) {
    lv_stop();
    lv.changing=TRUE;
    if (lv.index!=index) {
        lv.serial++;
        lv.image_seq++;
        lv.busy=FALSE;
        lv.index=index;
        lv.position=lv.pic=0;
        lv.picture=NULL;
        lv.limit=60;
        pj_clear(lv.body);
        json_object_put(lv.data);
        lv.data=NULL;
        g_clear_pointer(&lv.until,g_free);
        gtk_entry_set_text(GTK_ENTRY(lv.query),"");
        gtk_combo_box_set_active(GTK_COMBO_BOX(lv.scope),0);
        gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(lv.scroll)),0);
    }
    g_autofree char *scope=ed_value(lv.scope);
    gtk_combo_box_text_remove_all(GTK_COMBO_BOX_TEXT(lv.scope));
    gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(lv.scope),"","All projects");
    json_object *projects=LV(board_data,"projects");
    for (size_t i=0;i<ed_count(projects);++i) {
        json_object *p=ed_at(projects,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(lv.scope),strfield(p,"slug"),strfield(p,"name"));
    }
    if (!gtk_combo_box_set_active_id(GTK_COMBO_BOX(lv.scope),scope)) gtk_combo_box_set_active(GTK_COMBO_BOX(lv.scope),0);
    gtk_widget_set_visible(lv.scope,index!=CATCHUP);
    gtk_widget_set_visible(lv.query,index!=CATCHUP);
    gtk_button_set_label(GTK_BUTTON(lv.tool),index==CATCHUP ? "Mark all as seen" : index==TRACKERS ? "Add tracker…" : "Add link…");
    gtk_widget_set_visible(lv.tool,index==LINKS || index==TRACKERS || (index==CATCHUP && lv.until && *lv.until));
    lv.changing=FALSE;
    if (index==CATCHUP) gtk_widget_grab_focus(lv.page);
    lv_load();
    if (index==JOBS || index==PERMISSIONS) lv.timer=g_timeout_add_seconds(5,lv_poll,NULL);
}
static void lists_view_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (g_str_has_prefix(tag,"lists:image:")) {
        if (!lv.picture || g_ascii_strtoull(tag+12,NULL,10)!=lv.image_seq) return;
        gsize n=0;
        g_autofree guchar *raw=ok ? g_base64_decode(json_object_get_string(data),&n) : NULL;
        g_autoptr(GInputStream) stream=raw ? g_memory_input_stream_new_from_data(raw,n,NULL) : NULL;
        g_autoptr(GdkPixbuf) image=stream ? gdk_pixbuf_new_from_stream_at_scale(stream,
            MAX(240,gtk_widget_get_allocated_width(lv.page)-110),
            MAX(180,gtk_widget_get_allocated_height(lv.page)-380),TRUE,NULL,NULL) : NULL;
        if (image) gtk_image_set_from_pixbuf(GTK_IMAGE(lv.picture),image);
        else {
            gtk_image_set_from_icon_name(GTK_IMAGE(lv.picture),"image-missing-symbolic",GTK_ICON_SIZE_DIALOG);
            lv_status(ok ? "Unreadable picture" : error);
        }
        return;
    }
    g_autofree char *prefix=g_strdup_printf("lists:%u:",lv.serial);
    gboolean current=g_str_has_prefix(tag,prefix);
    const char *op=strchr(tag+6,':');
    if (!op) return;
    op++;
    // Finish the requested handoff even if navigation changed while the
    // note was being saved. A failed note must never reopen an item.
    if (ok && g_str_has_prefix(op,"note:")) {
        g_autofree char *path=g_strdup_printf("/api/items/%d",atoi(op+5));
        json_object *body=json_object_new_object();
        ed_set(body,"status","todo");
        if (current) lv_write("PATCH",path,body,"saved");
        else request_api("saved","PATCH",path,body);
        return;
    }
    if (!current) {
        if (!ok && strcmp(op,"list")) feedback(error);
        return;
    }
    lv.busy=FALSE;
    if (!ok) { lv_status(error); return; }
    if (strcmp(op,"list")) { lv_load(); return; }
    if (lv.index==CATCHUP && lv.until && !ed_is(ed_at(LV(data,"done"),0),"done_at",lv.until)) lv.position=lv.pic=0;
    json_object_put(lv.data);
    lv.data=json_object_get(data);
    lv_draw();
}
#undef LV
