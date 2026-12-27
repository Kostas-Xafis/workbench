// Visible pictures share one download/decoder and a small cache of scaled
// pixbufs. GTK can map an entire scrolling list, including offscreen rows.
#pragma once
typedef struct {
    int id, width, height;
    GtkWidget *area;
    gboolean crop, queued, failed;
} Preview;
typedef struct {
    int id, width, height;
    GdkPixbuf *pix;
} PreviewCache;
static struct {
    GQueue queue, cache;
    gsize bytes;
    Preview *target;
    gboolean busy;
    guint serial, idle;
} preview;

static gboolean preview_visible(GtkWidget *area) {
    if (!gtk_widget_get_mapped(area)) return FALSE;
    for (GtkWidget *p=gtk_widget_get_parent(area);p;p=gtk_widget_get_parent(p)) {
        if (!GTK_IS_SCROLLED_WINDOW(p)) continue;
        int x,y;
        if (!gtk_widget_translate_coordinates(area,p,0,0,&x,&y) ||
            x>=gtk_widget_get_allocated_width(p) || y>=gtk_widget_get_allocated_height(p) ||
            x+gtk_widget_get_allocated_width(area)<=0 || y+gtk_widget_get_allocated_height(area)<=0) return FALSE;
    }
    return TRUE;
}
static GdkPixbuf *preview_cached(Preview *p) {
    for (GList *l=preview.cache.head;l;l=l->next) {
        PreviewCache *c=l->data;
        if (p->id!=c->id || p->width>c->width || p->height>c->height) continue;
        g_queue_unlink(&preview.cache,l);
        g_queue_push_head_link(&preview.cache,l);
        return c->pix;
    }
    return NULL;
}
static gboolean preview_next(gpointer unused) {
    preview.idle=0;
    while (!preview.busy && !g_queue_is_empty(&preview.queue)) {
        Preview *p=g_queue_pop_head(&preview.queue);
        p->queued=FALSE;
        if (!preview_visible(p->area)) continue;
        if (preview_cached(p)) { gtk_widget_queue_draw(p->area); continue; }
        preview.target=p;
        preview.busy=TRUE;
        g_autofree char *tag=g_strdup_printf("nav:preview:%u",++preview.serial);
        request_image(tag,p->id);
    }
    return G_SOURCE_REMOVE;
}
static void preview_schedule(void) {
    if (!preview.idle && !preview.busy && preview.queue.length) preview.idle=g_idle_add(preview_next,NULL);
}
static void preview_done(GdkPixbuf *pix) {
    Preview *p=preview.target;
    if (p) {
        if (pix) {
            PreviewCache *c=g_new0(PreviewCache,1);
            *c=(PreviewCache){p->id,p->width,p->height,g_object_ref(pix)};
            g_queue_push_head(&preview.cache,c);
            preview.bytes+=gdk_pixbuf_get_byte_length(pix);
            while (preview.cache.length>96 || preview.bytes>16*1024*1024) {
                PreviewCache *old=g_queue_pop_tail(&preview.cache);
                preview.bytes-=gdk_pixbuf_get_byte_length(old->pix);
                g_object_unref(old->pix);
                g_free(old);
            }
        } else p->failed=TRUE;
        gtk_widget_queue_draw(p->area);
    }
    preview.target=NULL;
    preview.busy=FALSE;
    preview_schedule();
}
static void preview_decoded(GObject *source,GAsyncResult *result,gpointer unused) {
    g_autoptr(GdkPixbuf) pix=gdk_pixbuf_new_from_stream_finish(result,NULL);
    preview_done(pix);
}
static void preview_reply(const char *tag,gboolean ok,json_object *data) {
    if (!preview.busy || g_ascii_strtoull(tag+strlen("nav:preview:"),NULL,10)!=preview.serial) return;
    Preview *p=preview.target;
    if (!p || !preview_visible(p->area)) { preview.target=NULL; preview_done(NULL); return; }
    if (!ok || !json_object_is_type(data,json_type_string)) { preview_done(NULL); return; }
    gsize length=0;
    guchar *raw=g_base64_decode(json_object_get_string(data),&length);
    g_autoptr(GInputStream) stream=g_memory_input_stream_new_from_data(raw,length,g_free);
    gdk_pixbuf_new_from_stream_at_scale_async(stream,p->width,p->height,TRUE,NULL,preview_decoded,NULL);
}
static void preview_cancel(GtkWidget *area,Preview *p) {
    if (p==preview.target) preview.target=NULL;
    if (p->queued) { g_queue_remove(&preview.queue,p); p->queued=FALSE; }
}
static gboolean preview_draw(GtkWidget *area,cairo_t *cr,Preview *p) {
    int w=gtk_widget_get_allocated_width(area),h=gtk_widget_get_allocated_height(area);
    GdkPixbuf *pix=preview_cached(p);
    if (!pix) {
        if (!p->failed && !p->queued && p!=preview.target && preview_visible(area)) {
            p->queued=TRUE;
            if (gtk_widget_get_toplevel(area)==window) g_queue_push_tail(&preview.queue,p);
            else g_queue_push_head(&preview.queue,p);
            preview_schedule();
        }
        GtkStyleContext *style=gtk_widget_get_style_context(area);
        gtk_render_background(style,cr,0,0,w,h);
        g_autoptr(PangoLayout) layout=gtk_widget_create_pango_layout(area,p->failed ? "×" : "…");
        gtk_render_layout(style,cr,w/2-6,h/2-9,layout);
        return FALSE;
    }
    int pw=gdk_pixbuf_get_width(pix),ph=gdk_pixbuf_get_height(pix);
    double scale=p->crop ? MAX((double)w/pw,(double)h/ph) : MIN((double)w/pw,(double)h/ph);
    cairo_translate(cr,(w-pw*scale)/2,p->crop ? 0 : (h-ph*scale)/2);
    cairo_scale(cr,scale,scale);
    gdk_cairo_set_source_pixbuf(cr,pix,0,0);
    cairo_paint(cr);
    return FALSE;
}
static GtkWidget *preview_image(int id,int width,int height,gboolean crop) {
    GtkWidget *area=gtk_drawing_area_new();
    gtk_widget_set_name(area,"preview");
    gtk_widget_set_size_request(area,width,height);
    Preview *p=g_new0(Preview,1);
    p->id=id;
    p->area=area;
    p->width=CLAMP(width,1,1920);
    p->height=CLAMP(height,1,1080);
    p->crop=crop;
    p->failed=id<=0;
    g_object_set_data_full(G_OBJECT(area),"preview",p,g_free);
    g_signal_connect(area,"draw",G_CALLBACK(preview_draw),p);
    g_signal_connect(area,"destroy",G_CALLBACK(preview_cancel),p);
    g_signal_connect(area,"unmap",G_CALLBACK(preview_cancel),p);
    return area;
}

// Claim only horizontal touch motion, leaving vertical scrolling to GTK.
static void preview_swipe(GtkGestureDrag *drag,double dx,double dy,GtkWidget *widget) {
    if (ABS(dx)<50 || ABS(dx)<ABS(dy)*1.5 || !gtk_gesture_is_active(GTK_GESTURE(drag))) return;
    if (!gtk_gesture_set_state(GTK_GESTURE(drag),GTK_EVENT_SEQUENCE_CLAIMED)) return;
    void (*step)(GtkWidget *,gpointer)=g_object_get_data(G_OBJECT(widget),"swipe-step");
    gtk_event_controller_reset(GTK_EVENT_CONTROLLER(drag));
    step(widget,GINT_TO_POINTER(dx<0 ? 1 : -1));
}
static void preview_gestures(GtkWidget *widget,void (*step)(GtkWidget *,gpointer)) {
    GtkGesture *drag=gtk_gesture_drag_new(widget);
    gtk_gesture_single_set_touch_only(GTK_GESTURE_SINGLE(drag),TRUE);
    gtk_event_controller_set_propagation_phase(GTK_EVENT_CONTROLLER(drag),GTK_PHASE_CAPTURE);
    g_object_set_data_full(G_OBJECT(widget),"swipe-drag",drag,g_object_unref);
    g_object_set_data(G_OBJECT(widget),"swipe-step",step);
    g_signal_connect(drag,"drag-update",G_CALLBACK(preview_swipe),widget);
}
static void preview_move(GtkWidget *dialog,gpointer delta) {
    gtk_dialog_response(GTK_DIALOG(dialog),GPOINTER_TO_INT(delta)>0 ? 1 : 2);
}
static gboolean preview_key(GtkWidget *dialog,GdkEventKey *key,gpointer data) {
    if (key->keyval!=GDK_KEY_Left && key->keyval!=GDK_KEY_Right) return FALSE;
    gtk_dialog_response(GTK_DIALOG(dialog),key->keyval==GDK_KEY_Right ? 1 : 2);
    return TRUE;
}
static void preview_open(json_object *pics,guint start) {
    guint n=ed_count(pics);
    if (!n) return;
    // The row may be rebuilt by a live update while this dialog is open.
    json_object_get(pics);
    GtkWidget *dlg=gtk_dialog_new_with_buttons("Pictures",GTK_WINDOW(window),GTK_DIALOG_MODAL,
        "Close",GTK_RESPONSE_CLOSE,NULL);
    g_signal_connect_object(window,"destroy",G_CALLBACK(gtk_widget_hide),dlg,G_CONNECT_SWAPPED);
    if (dark) gtk_style_context_add_class(gtk_widget_get_style_context(dlg),"dark");
    GtkWidget *box=gtk_dialog_get_content_area(GTK_DIALOG(dlg));
    gtk_container_set_border_width(GTK_CONTAINER(box),12);
    gtk_box_set_spacing(GTK_BOX(box),8);
    if (n>1) {
        gtk_dialog_add_button(GTK_DIALOG(dlg),"←  Previous",2);
        gtk_dialog_add_button(GTK_DIALOG(dlg),"Next  →",1);
        g_signal_connect(dlg,"key-press-event",G_CALLBACK(preview_key),NULL);
        preview_gestures(dlg,preview_move);
    }
    GdkMonitor *monitor=gdk_display_get_monitor_at_window(gtk_widget_get_display(window),gtk_widget_get_window(window));
    GdkRectangle size={0,0,1024,760};
    if (monitor) gdk_monitor_get_workarea(monitor,&size);
    int w=CLAMP(size.width-100,280,1920),h=CLAMP(size.height-200,170,1080);
    for (guint at=MIN(start,n-1);;) {
        json_object *pic=ed_at(pics,at);
        GtkWidget *view=pack(box,preview_image(intfield(pic,"id"),w,h,FALSE),TRUE);
        const char *caption=strfield(pic,"caption");
        g_autofree char *text=g_strdup_printf("%u of %u%s%s",at+1,n,*caption ? "   ·   " : "",caption);
        GtkWidget *label=pack(box,gtk_label_new(text),FALSE);
        gtk_label_set_line_wrap(GTK_LABEL(label),TRUE);
        gtk_label_set_line_wrap_mode(GTK_LABEL(label),PANGO_WRAP_WORD_CHAR);
        gtk_label_set_max_width_chars(GTK_LABEL(label),95);
        gtk_label_set_ellipsize(GTK_LABEL(label),PANGO_ELLIPSIZE_END);
        gtk_label_set_lines(GTK_LABEL(label),2);
        gtk_widget_set_tooltip_text(label,text);
        int answer=ed_show(dlg);
        if (answer!=1 && answer!=2) break;
        gtk_widget_destroy(view);
        gtk_widget_destroy(label);
        at=(at+(answer==1 ? 1 : n-1))%n;
    }
    gtk_widget_destroy(dlg);
    json_object_put(pics);
}
static void preview_clicked(GtkWidget *btn,gpointer pics) { preview_open(pics,0); }
static GtkWidget *preview_thumb(json_object *pics) {
    GtkWidget *btn=gtk_button_new(),*overlay=gtk_overlay_new();
    gtk_widget_set_name(btn,"picture-thumb");
    gtk_widget_set_valign(btn,GTK_ALIGN_CENTER);
    gtk_container_add(GTK_CONTAINER(btn),overlay);
    json_object *pic=ed_at(pics,0);
    gtk_container_add(GTK_CONTAINER(overlay),preview_image(intfield(pic,"id"),72,48,TRUE));
    if (ed_count(pics)>1) {
        g_autofree char *count=g_strdup_printf("%zu",ed_count(pics));
        GtkWidget *badge=gtk_label_new(count);
        gtk_widget_set_name(badge,"picture-count");
        gtk_widget_set_halign(badge,GTK_ALIGN_END);
        gtk_widget_set_valign(badge,GTK_ALIGN_END);
        gtk_overlay_add_overlay(GTK_OVERLAY(overlay),badge);
    }
    const char *tip=strfield(pic,"caption");
    gtk_widget_set_tooltip_text(btn,*tip ? tip : "View pictures");
    atk_object_set_name(gtk_widget_get_accessible(btn),"View pictures");
    g_signal_connect(btn,"clicked",G_CALLBACK(preview_clicked),pics);
    return btn;
}
