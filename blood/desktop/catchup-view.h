// The server supplies a fixed snapshot. Each slide is an array containing
// either one illustrated item or the remaining text entries for a project.
#pragma once
static struct {
    json_object *slides;
    guint items, projects, cover, end;
    gboolean hidden;
    char *prefs;
} cu;
static json_object *cu_slide(void) {
    return lv.position>=cu.cover && lv.position<cu.end ? ed_at(cu.slides,lv.position-cu.cover) : NULL;
}
static json_object *cu_item(void) {
    json_object *items=cu_slide();
    return ed_count(items) ? ed_at(items,0) : NULL;
}
static json_object *cu_pics(void) { return LV(cu_item(),"pics"); }
static void cu_clear(void) {
    json_object_put(cu.slides);
    cu.slides=NULL;
    cu.items=cu.projects=cu.cover=cu.end=0;
    cu.hidden=FALSE;
    g_clear_pointer(&cu.prefs,g_free);
    g_clear_pointer(&lv.until,g_free);
    lv.position=lv.pic=0;
}
static void cu_start(void) {
    cu_clear();
    json_object *done=LV(lv.data,"done");
    g_autoptr(GHashTable) by_project=g_hash_table_new(g_str_hash,g_str_equal);
    g_autoptr(GPtrArray) order=g_ptr_array_new_with_free_func((GDestroyNotify)g_ptr_array_unref);
    const char *until="";
    for (size_t n=0;n<ed_count(done);n++) {
        json_object *item=ed_at(done,n);
        const char *slug=strfield(item,"project");
        if (!nav_in_group(slug)) continue;
        GPtrArray *rows=g_hash_table_lookup(by_project,slug);
        if (!rows) {
            rows=g_ptr_array_new();
            g_ptr_array_add(order,rows);
            g_hash_table_insert(by_project,(gpointer)slug,rows);
        }
        g_ptr_array_add(rows,item);
        cu.items++;
        if (strcmp(strfield(item,"done_at"),until)>0) until=strfield(item,"done_at");
    }
    cu.slides=json_object_new_array();
    cu.projects=order->len;
    for (guint n=0;n<order->len;n++) {
        GPtrArray *rows=g_ptr_array_index(order,n);
        json_object *rest=json_object_new_array();
        for (guint k=0;k<rows->len;k++) {
            json_object *item=g_ptr_array_index(rows,k), *slide=rest;
            if (ed_count(LV(item,"pics"))) {
                slide=json_object_new_array();
                json_object_array_add(cu.slides,slide);
            }
            json_object_array_add(slide,json_object_get(item));
        }
        if (ed_count(rest)) json_object_array_add(cu.slides,rest);
        else json_object_put(rest);
    }
    cu.cover=ed_count(cu.slides)>2;
    cu.end=ed_count(cu.slides)+cu.cover;
    if (!cu.end) return;
    if (cu.items<ed_count(done)) for (size_t n=0;n<ed_count(done);n++) {
        json_object *item=ed_at(done,n);
        if (!nav_in_group(strfield(item,"project")) && strcmp(strfield(item,"done_at"),until)<=0) {
            cu.hidden=TRUE;
            break;
        }
    }
    lv.until=g_strdup(until);
    const char *instance=g_getenv("WB_NATIVE_INSTANCE");
    cu.prefs=g_strconcat("CatchUp-",instance ? instance : "default","-",nav_group_id(),NULL);
    if (!shell.prefs) return;
    g_autofree char *stamp=g_key_file_get_string(shell.prefs,cu.prefs,"until",NULL);
    guint slide=g_key_file_get_integer(shell.prefs,cu.prefs,"slide",NULL);
    if (!g_strcmp0(stamp,until) && slide<cu.end && cu.end==g_key_file_get_uint64(shell.prefs,cu.prefs,"length",NULL)) {
        lv.position=slide;
        lv.pic=g_key_file_get_integer(shell.prefs,cu.prefs,"picture",NULL);
        if (lv.pic>=ed_count(cu_pics())) lv.pic=0;
    }
}
static void cu_save(void) {
    if (!shell.prefs || !cu.prefs) return;
    g_key_file_set_string(shell.prefs,cu.prefs,"until",lv.until);
    g_key_file_set_integer(shell.prefs,cu.prefs,"slide",lv.position);
    g_key_file_set_integer(shell.prefs,cu.prefs,"picture",lv.pic);
    g_key_file_set_uint64(shell.prefs,cu.prefs,"length",cu.end);
}
static void cu_leave(GtkWidget *widget,gpointer tab) { nav_inbox(GPOINTER_TO_INT(tab)); }
static void lv_seen(void) {
    if (!lv.until || !*lv.until || lv.busy) return;
    // The server's seen date is shared across organizations.
    if (cu.hidden && !ed_confirm(window,"This also marks earlier work outside the current group as seen.","Mark all as seen")) return;
    json_object *body=json_object_new_object();
    ed_set(body,"until",lv.until);
    lv_write("PUT","/api/catchup",body,"seen");
}
static void cu_jump(GtkWidget *widget,gpointer value) {
    guint to=GPOINTER_TO_UINT(value);
    if (lv.index!=CATCHUP || to>cu.end || lv.busy) return;
    if (to==cu.end) { lv_seen(); return; }
    lv.position=to;
    lv.pic=0;
    cu_save();
    lv_draw();
    gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(lv.scroll)),0);
    gtk_widget_grab_focus(lv.page);
}
static void lv_slide(GtkWidget *widget,gpointer delta) {
    if (lv.index!=CATCHUP || !lv.data) return;
    int by=GPOINTER_TO_INT(delta);
    if (!cu.end && by>0) { nav_inbox(2); return; }
    cu_jump(NULL,GUINT_TO_POINTER(lv.position+by));
}
static void cu_picture(GtkWidget *widget,gpointer number) {
    guint n=GPOINTER_TO_UINT(number);
    if (n>=ed_count(cu_pics())) return;
    lv.pic=n;
    cu_save();
    lv_draw();
    gtk_widget_grab_focus(lv.page);
}
static void lv_picture(GtkWidget *widget,gpointer direction) {
    int count=ed_count(cu_pics());
    if (count>1) cu_picture(NULL,GINT_TO_POINTER(((int)lv.pic+GPOINTER_TO_INT(direction)+count)%count));
}
static void cu_zoom(void) { preview_open(cu_pics(),lv.pic); }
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
    json_object *item=cu_item();
    switch (gdk_keyval_to_lower(key->keyval)) {
        case GDK_KEY_Escape: nav_inbox(2); break;
        case GDK_KEY_space: case GDK_KEY_Return:
            if (GTK_IS_BUTTON(gtk_window_get_focus(GTK_WINDOW(window)))) return FALSE;
            G_GNUC_FALLTHROUGH;
        case GDK_KEY_j: case GDK_KEY_Right: lv_slide(NULL,GINT_TO_POINTER(1)); break;
        case GDK_KEY_k: case GDK_KEY_Left: lv_slide(NULL,GINT_TO_POINTER(-1)); break;
        default:
            if (!ed_count(cu_pics())) return FALSE;
            switch (gdk_keyval_to_lower(key->keyval)) {
                case GDK_KEY_Up: lv_picture(NULL,GINT_TO_POINTER(-1)); break;
                case GDK_KEY_Down: lv_picture(NULL,GINT_TO_POINTER(1)); break;
                case GDK_KEY_z: cu_zoom(); break;
                case GDK_KEY_r: reveal_item(intfield(item,"id")); break;
                case GDK_KEY_o: lv_changes(NULL,GINT_TO_POINTER(intfield(item,"id"))); break;
                default: return FALSE;
            }
    }
    return TRUE;
}
static void cu_cover(void) {
    lv_status("Catch up");
    g_autofree char *heading=g_strdup_printf("%u things finished",cu.items);
    ed_line(lv.body,heading,"lv-caption");
    g_autofree char *since=av_time(strfield(lv.data,"since"),FALSE);
    g_autofree char *subtitle=cu.projects>1 ? g_strdup_printf("Since %s, across %u projects",since,cu.projects) :
        g_strdup_printf("Since %s on %s",since,av_name(ed_at(ed_at(cu.slides,0),0)));
    ed_line(lv.body,subtitle,"lv-description");
    GtkWidget *show=pj_button(lv.body,"primary","Show me   →",G_CALLBACK(lv_slide),GINT_TO_POINTER(1));
    gtk_widget_set_halign(show,GTK_ALIGN_START);
    GtkWidget *grid=pack(lv.body,gtk_flow_box_new(),FALSE);
    gtk_flow_box_set_selection_mode(GTK_FLOW_BOX(grid),GTK_SELECTION_NONE);
    gtk_flow_box_set_homogeneous(GTK_FLOW_BOX(grid),TRUE);
    gtk_flow_box_set_min_children_per_line(GTK_FLOW_BOX(grid),1);
    gtk_flow_box_set_max_children_per_line(GTK_FLOW_BOX(grid),5);
    gtk_flow_box_set_column_spacing(GTK_FLOW_BOX(grid),10);
    gtk_flow_box_set_row_spacing(GTK_FLOW_BOX(grid),10);
    guint count=0;
    for (guint n=0;n<ed_count(cu.slides) && count<15;n++) {
        json_object *item=ed_at(ed_at(cu.slides,n),0), *pics=LV(item,"pics");
        if (!ed_count(pics)) continue;
        GtkWidget *btn=gtk_button_new();
        gtk_widget_set_name(btn,"cu-card");
        gtk_widget_set_halign(btn,GTK_ALIGN_CENTER);
        gtk_widget_set_size_request(btn,220,-1);
        gtk_widget_set_tooltip_text(btn,strfield(item,"title"));
        g_signal_connect(btn,"clicked",G_CALLBACK(cu_jump),GUINT_TO_POINTER(n+cu.cover));
        gtk_flow_box_insert(GTK_FLOW_BOX(grid),btn,-1);
        GtkWidget *box=gtk_box_new(GTK_ORIENTATION_VERTICAL,5);
        gtk_container_add(GTK_CONTAINER(btn),box);
        pack(box,preview_image(intfield(ed_at(pics,0),"id"),196,123,TRUE),FALSE);
        gtk_label_set_max_width_chars(GTK_LABEL(pj_label(box,"lv-muted",av_name(item),FALSE)),22);
        gtk_label_set_max_width_chars(GTK_LABEL(av_text(box,"lv-title",strfield(item,"title"),2,FALSE)),22);
        count++;
    }
}
static void cu_agents(GtkWidget *widget,gpointer data) {
    g_autofree char *slug=g_strdup(strfield(cu_item(),"project"));
    nav_agents(slug);
}
static void cu_work(json_object *item,json_object *pics) {
    guint count=ed_count(pics);
    json_object *pic=ed_at(pics,lv.pic);
    int width=gtk_widget_get_allocated_width(lv.page),height=gtk_widget_get_allocated_height(lv.page);
    gboolean wide=width>=860;
    GtkWidget *card=group(lv.body,"lv-slide",wide ? GTK_ORIENTATION_HORIZONTAL : GTK_ORIENTATION_VERTICAL,18,FALSE);
    GtkWidget *stage=group(card,"cu-stage",GTK_ORIENTATION_VERTICAL,10,TRUE);
    GtkWidget *shot=pack(stage,gtk_button_new(),FALSE);
    gtk_widget_set_name(shot,"cu-shot");
    gtk_widget_set_tooltip_text(shot,"Enlarge the picture (Z)");
    atk_object_set_name(gtk_widget_get_accessible(shot),"Enlarge the picture");
    g_signal_connect(shot,"clicked",G_CALLBACK(cu_zoom),NULL);
    int w=CLAMP(width-(wide ? 450 : 120),260,1200),h=CLAMP(wide ? height-320 : height/2,200,720);
    GtkWidget *image=preview_image(intfield(pic,"id"),w,h,FALSE);
    gtk_widget_set_size_request(image,200,h);
    gtk_container_add(GTK_CONTAINER(shot),image);
    const char *caption=strfield(pic,"caption");
    if (*caption) ed_line(stage,caption,"lv-muted");
    if (count>1) {
        GtkWidget *film=group(stage,"cu-film",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
        gtk_widget_set_halign(film,GTK_ALIGN_CENTER);
        pj_icon(film,"go-previous-symbolic","Previous picture (↑)",G_CALLBACK(lv_picture),GINT_TO_POINTER(-1));
        guint shown=MIN(count,(guint)CLAMP(w/86,1,7)),start=MIN(count-shown,lv.pic>shown/2 ? lv.pic-shown/2 : 0);
        for (guint i=start;i<start+shown;i++) {
            GtkWidget *tile=pack(film,gtk_button_new(),FALSE);
            gtk_widget_set_name(tile,i==lv.pic ? "cu-current" : "cu-tile");
            g_autofree char *tip=g_strdup_printf("Picture %u of %u",i+1,count);
            gtk_widget_set_tooltip_text(tile,tip);
            atk_object_set_name(gtk_widget_get_accessible(tile),tip);
            gtk_container_add(GTK_CONTAINER(tile),preview_image(intfield(ed_at(pics,i),"id"),60,42,TRUE));
            g_signal_connect(tile,"clicked",G_CALLBACK(cu_picture),GUINT_TO_POINTER(i));
        }
        pj_icon(film,"go-next-symbolic","Next picture (↓)",G_CALLBACK(lv_picture),GINT_TO_POINTER(1));
    }
    GtkWidget *text=group(card,"cu-text",GTK_ORIENTATION_VERTICAL,12,FALSE);
    gtk_widget_set_valign(text,GTK_ALIGN_CENTER);
    if (wide) gtk_widget_set_size_request(text,300,-1);
    ed_line(text,av_name(item),"lv-strong");
    ed_line(text,strfield(item,"title"),"lv-caption");
    ed_line(text,*strfield(item,"outcome") ? strfield(item,"outcome") : strfield(item,"note"),"lv-description");
    g_autofree char *time=av_time(strfield(item,"done_at"),FALSE);
    ed_line(text,time,"lv-muted");
    gpointer id=GINT_TO_POINTER(intfield(item,"id"));
    if (av.ready && g_hash_table_contains(av.ready,id))
        gtk_widget_set_halign(pj_button(text,"lv-link","Waiting to be merged   →",G_CALLBACK(cu_agents),NULL),GTK_ALIGN_START);
    GtkWidget *tools=group(text,"lv-line",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    pj_button(tools,"lv-button","Open",G_CALLBACK(pj_open),id);
    pj_button(tools,"lv-button","Ask for changes…",G_CALLBACK(lv_changes),id);
}
static void cu_rest(json_object *rows) {
    ed_line(lv.body,av_name(ed_at(rows,0)),"lv-strong");
    json_object *previous=lv.position>cu.cover ? ed_at(cu.slides,lv.position-cu.cover-1) : NULL;
    gboolean same=previous && ed_is(ed_at(previous,0),"project",strfield(ed_at(rows,0),"project"));
    ed_line(lv.body,same ? "Also finished" : "Finished","lv-caption");
    GtkWidget *groupbox=group(lv.body,"lv-group",GTK_ORIENTATION_VERTICAL,0,FALSE);
    for (guint n=0;n<ed_count(rows);n++) {
        json_object *item=ed_at(rows,n);
        GtkWidget *line=group(groupbox,"lv-row",GTK_ORIENTATION_HORIZONTAL,5,FALSE);
        GtkWidget *inside=av_link(line,item,"lv-card");
        gtk_box_set_child_packing(GTK_BOX(line),gtk_widget_get_parent(inside),TRUE,TRUE,0,GTK_PACK_START);
        gtk_orientable_set_orientation(GTK_ORIENTABLE(inside),GTK_ORIENTATION_VERTICAL);
        av_text(inside,"lv-title",strfield(item,"title"),2,FALSE);
        av_text(inside,"lv-muted",*strfield(item,"outcome") ? strfield(item,"outcome") : strfield(item,"note"),2,FALSE);
        pj_button(line,"lv-link","Ask for changes…",G_CALLBACK(lv_changes),GINT_TO_POINTER(intfield(item,"id")));
    }
}
static void cu_end(void) {
    lv_status("You’re caught up");
    GtkWidget *box=group(lv.body,"cu-end",GTK_ORIENTATION_VERTICAL,15,TRUE);
    gtk_widget_set_halign(box,GTK_ALIGN_CENTER);
    gtk_widget_set_valign(box,GTK_ALIGN_CENTER);
    gtk_widget_set_halign(ed_line(box,"You’re caught up","lv-caption"),GTK_ALIGN_CENTER);
    GtkWidget *tools=group(box,"cu-acts",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    guint counts[3]={0};
    json_object *items=LV(board_data,"items");
    for (size_t n=0;n<ed_count(items);n++) {
        json_object *item=ed_at(items,n);
        if (intfield(item,"mine") && nav_in_group(strfield(item,"project"))) counts[ib_tab(item)]++;
    }
    const char *names[]={"to decide","to do","to review"};
    gboolean first=TRUE;
    for (int n=0;n<3;n++) if (counts[n]) {
        g_autofree char *text=g_strdup_printf("%u %s",counts[n],names[n]);
        pj_button(tools,first ? "primary" : "lv-button",text,G_CALLBACK(cu_leave),GINT_TO_POINTER(n+6));
        first=FALSE;
    }
    if (first) pj_button(tools,"primary","To the Inbox",G_CALLBACK(cu_leave),GINT_TO_POINTER(2));
}
static void lv_catchup(void) {
    gtk_widget_set_visible(lv.tool,cu.end>0);
    if (!cu.end) { cu_end(); return; }
    if (lv.position<cu.cover) { cu_cover(); return; }
    g_autofree char *count=g_strdup_printf("%u of %u",lv.position+1-cu.cover,cu.end-cu.cover);
    lv_status(count);
    GtkWidget *nav=group(lv.body,"lv-line",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    gtk_widget_set_sensitive(pj_button(nav,"lv-button","←  Previous",G_CALLBACK(lv_slide),GINT_TO_POINTER(-1)),lv.position>0);
    lv_progress(nav,(double)(lv.position+1)/cu.end,"running");
    pj_button(nav,"primary",lv.position+1<cu.end ? "Next  →" : "Finish",G_CALLBACK(lv_slide),GINT_TO_POINTER(1));
    if (ed_count(cu_pics())) cu_work(cu_item(),cu_pics());
    else cu_rest(cu_slide());
}
