// The server's queue supplies assignment, deadlines and priority order. The
// board gives us the brief immediately, while images and notes load on demand.
#pragma once
#define IB_FIELD(item,key) json_object_object_get((item),(key))
static struct {
    GtkWidget *view, *column, *project, *team, *tabs[3], *list, *scroll, *reader, *brief;
    GtkWidget *aux, *focus, *position, *prev, *next, *accept;
    GPtrArray *shown, *buttons, *choices;
    json_object *queue, *detail, *batch;
    int tab, at, selected, batch_at;
    GHashTable *ticks;
    gboolean changing, all, focus_mode, folded[5], busy, initial, sweep;
    guint serial, generation, delay, held;
    char *slug;
} ib;
static const char *ib_tabs[] = {"Decide","Do","Review"};
static void ib_layout(void);
static void ib_select(int at);
static void ib_read(void);
static void ib_load(void);
static void ib_action(GtkWidget *widget, gpointer key);
static void ib_clear(GtkWidget *w) {
    g_autoptr(GList) children = gtk_container_get_children(GTK_CONTAINER(w));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
}
static GtkWidget *ib_label(GtkWidget *box,const char *s,const char *name,int lines,gboolean expand) {
    GtkWidget *w = pack(box,gtk_label_new(s),expand);
    gtk_widget_set_name(w,name);
    gtk_label_set_xalign(GTK_LABEL(w),0);
    gtk_label_set_max_width_chars(GTK_LABEL(w),lines > 0 ? 1 : 64);
    gtk_label_set_line_wrap(GTK_LABEL(w),lines != 1);
    gtk_label_set_line_wrap_mode(GTK_LABEL(w),PANGO_WRAP_WORD_CHAR);
    if (lines > 0) {
        gtk_label_set_lines(GTK_LABEL(w),lines);
        gtk_label_set_ellipsize(GTK_LABEL(w),PANGO_ELLIPSIZE_END);
    }
    return w;
}
static GtkWidget *ib_button(GtkWidget *box,const char *title,const char *name,const char *action) {
    GtkWidget *w = button(box,title,NULL);
    gtk_widget_set_name(w,name);
    if (action) g_signal_connect(w,"clicked",G_CALLBACK(ib_action),(gpointer)action);
    return w;
}
static int ib_tab(json_object *i) {
    return ed_is(i,"kind","decision") ? 0 : ed_is(i,"kind","review") || ed_is(i,"kind","notice") ? 2 : 1;
}
// As on the web board, only Decide and Do contribute to action badges.
static gboolean ib_needs_action(json_object *i) {
    return intfield(i,"mine") && ib_tab(i)!=2;
}
static const char *ib_kind(json_object *i) {
    if (!ib_tab(i)) return ed_is(i,"pick","many") ? "Pick any" : "Decide";
    if (ib_tab(i)==2) return ed_is(i,"kind","notice") ? "For info" : "Review";
    return ed_is(i,"kind","check") ? "Test" : ed_is(i,"kind","setup") ? "Set up" : "To do";
}
static const char *ib_project_name(const char *slug) {
    json_object *projects = IB_FIELD(board_data,"projects");
    for (size_t n=0; n<ed_count(projects); n++)
        if (ed_is(ed_at(projects,n),"slug",slug)) return strfield(ed_at(projects,n),"name");
    return slug;
}
static int ib_age(json_object *item) {
    g_autofree char *date = g_strconcat(strfield(item,"created_at"),"Z",NULL);
    g_autoptr(GDateTime) created = g_date_time_new_from_iso8601(date,NULL);
    return created ? MAX(0,(g_get_real_time()/G_USEC_PER_SEC - g_date_time_to_unix(created))/60) : 0;
}
static int ib_group(json_object *i) {
    if (intfield(i,"unblocks")>0) return 0;
    if (ib.tab==2) return ed_is(i,"kind","notice") ? 2 : 1;
    if (!ib.tab) return 1;
    if (intfield(i,"priority")!=1 && ib_age(i)>43200) return 4;
    return ed_is(i,"where","phone") ? 1 : ed_is(i,"where","people") ? 3 : 2;
}
static json_object *ib_current(void) {
    if (!ib.shown || ib.at<0 || ib.at>=(int)ib.shown->len) return NULL;
    return g_ptr_array_index(ib.shown,ib.at);
}
static json_object *ib_known(void) {
    if (ib.detail && intfield(ib.detail,"id")==ib.selected) return ib.detail;
    json_object *items = IB_FIELD(board_data,"items");
    for (size_t i=0; i<ed_count(items); i++)
        if (intfield(ed_at(items,i),"id")==ib.selected) return ed_at(items,i);
    return ib_current();
}
static gboolean ib_recommended(json_object *i,json_object *option) {
    json_object *rec = ed_list(i,"recommended");
    gboolean found = FALSE;
    for (size_t n=0; n<ed_count(rec); n++) if (json_object_equal(ed_at(rec,n),option)) found=TRUE;
    if (!ed_count(rec)) found = g_str_has_suffix(json_object_get_string(option),"(recommended)");
    json_object_put(rec);
    return found;
}
static json_object *ib_default(json_object *i) {
    if (ib_tab(i)) return NULL;
    json_object *options = ed_list(i,"options"), *value = NULL;
    for (size_t n=0; n<ed_count(options); n++) {
        json_object *o = ed_at(options,n);
        if (!ib_recommended(i,o)) continue;
        if (!ed_is(i,"pick","many")) { value=json_object_get(o); break; }
        if (!value) value=json_object_new_array();
        json_object_array_add(value,json_object_get(o));
    }
    json_object_put(options);
    return value;
}
static void ib_post(int id,const char *suffix,json_object *body) {
    g_autofree char *path = g_strdup_printf("/api/items/%d%s",id,suffix);
    ib.busy=TRUE;
    gtk_widget_set_sensitive(ib.view,FALSE);
    request_api("inbox:save",*suffix ? "POST" : "PATCH",path,body);
}
static void ib_answer(int id,json_object *answer) {
    if (!answer) return;
    json_object *body = json_object_new_object();
    json_object_object_add(body,"answer",answer);
    ib_post(id,"/answer",body);
}
static void ib_accept(void) {
    json_object *pending = json_object_new_array();
    GString *text = g_string_new("Answer these decisions with the recommendations?\n");
    for (guint n=0; n<ib.shown->len; n++) {
        json_object *i = g_ptr_array_index(ib.shown,n), *v=ib_default(i);
        if (!v) continue;
        g_string_append_printf(text,"\n• %s → %s",strfield(i,"title"),json_object_get_string(v));
        json_object *row = json_object_new_object();
        json_object_object_add(row,"id",json_object_get(IB_FIELD(i,"id")));
        json_object_object_add(row,"answer",v);
        json_object_array_add(pending,row);
    }
    GtkWidget *box, *d = ed_dialog("Accept recommendations","Accept",&box);
    GtkWidget *detail = ed_text(box,text->str,300);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(detail),FALSE);
    g_string_free(text,TRUE);
    if (ed_show(d)==GTK_RESPONSE_OK && ed_count(pending)) {
        ib.batch=json_object_get(pending);
        ib.batch_at=0;
        json_object *first = ed_at(ib.batch,0);
        ib_answer(intfield(first,"id"),json_object_get(IB_FIELD(first,"answer")));
    }
    gtk_widget_destroy(d);
    json_object_put(pending);
}
static void ib_pick(GtkWidget *w,gpointer value) {
    if (ib.busy || !ib_current()) return;
    json_object *options=ed_list(ib_current(),"options");
    ib_answer(ib.selected,json_object_get(ed_at(options,GPOINTER_TO_UINT(value))));
    json_object_put(options);
}
static void ib_tick(GtkToggleButton *button,gpointer unused) {
    const char *name=g_object_get_data(G_OBJECT(button),"option");
    g_hash_table_replace(ib.ticks,g_strdup(name),GINT_TO_POINTER(gtk_toggle_button_get_active(button) ? 2 : 1));
}
static void ib_submit_ticks(void) {
    json_object *options=ed_list(ib_current(),"options"), *answer=json_object_new_array();
    for (guint n=0; n<ib.choices->len; n++)
        if (gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(g_ptr_array_index(ib.choices,n))))
            json_object_array_add(answer,json_object_get(ed_at(options,n)));
    json_object_put(options);
    ib_answer(ib.selected,answer);
}
static void ib_action(GtkWidget *widget,gpointer key) {
    if (ib.busy) return;
    const char *action=key;
    if (!strcmp(action,"focus") || !strcmp(action,"sweep")) {
        ib.focus_mode=!ib.focus_mode;
        ib.sweep=!strcmp(action,"sweep");
        ib_layout();
        return;
    }
    if (!strcmp(action,"prev")) { ib_select(ib.at-1); return; }
    if (!strcmp(action,"next")) { ib_select(ib.at+1); return; }
    if (!strcmp(action,"catch")) { panel_load(CATCHUP); return; }
    if (!strcmp(action,"plan")) { queue_preview(); return; }
    if (!strcmp(action,"accept")) { ib_accept(); return; }
    if (!ib_current()) return;
    int id=ib.selected;
    json_object *item=json_object_get(ib_known());
    if (!strcmp(action,"open")) reveal_item(id);
    else if (!strcmp(action,"edit")) ed_form(item);
    else if (!strcmp(action,"check")) {
        g_autofree char *path=g_strdup_printf("/api/items/%d/check",id), *tag=g_strdup_printf("edit:check:%d",id);
        request_api(tag,"GET",path,NULL);
    } else if (!strcmp(action,"answer") || !strcmp(action,"object")) ed_answer(item,!strcmp(action,"object"));
    else if (!strcmp(action,"ticks")) ib_submit_ticks();
    else if (!strcmp(action,"ack")) ib_post(id,"/ack",json_object_new_object());
    else if (!strcmp(action,"done") || !strcmp(action,"dropped")) {
        if (strcmp(action,"dropped") || ed_confirm(window,"Drop this item and release anything waiting on it?","Drop")) {
            json_object *body=json_object_new_object();
            ed_set(body,"status",action);
            ib_post(id,"",body);
        }
    } else if (!strcmp(action,"note") || !strcmp(action,"give-back") || !strcmp(action,"defer")) {
        gboolean give=!strcmp(action,"give-back"), later=!strcmp(action,"defer");
        g_autofree char *path=g_strdup_printf("/api/items/%d/%s",id,give ? "give-back" : later ? "defer" : "notes");
        ed_prompt(give ? "Give back to the agent" : later ? "Defer until a date (YYYY-MM-DD) or next week" : "Add a note",
            give ? "Give back" : later ? "Defer" : "Add note",later ? "tomorrow" : "",give,path,later ? "until" : "text");
    }
    json_object_put(item);
}
// Treat all board text as data. Escape it first, then emit only the small,
// fixed set of Pango tags used in this document reader. Never load a URL.
static char *ib_markup(const char *text) {
    g_auto(GStrv) lines=g_strsplit(text,"\n",-1);
    GString *out=g_string_new(NULL);
    gboolean code=FALSE;
    for (guint n=0; lines[n]; n++) {
        const char *s=g_strchomp(lines[n]);
        if (g_str_has_prefix(s,"```")) { code=!code; continue; }
        if (n && out->len) g_string_append_c(out,'\n');
        if (code) {
            g_autofree char *safe=g_markup_escape_text(s,-1);
            g_string_append_printf(out,"<tt>%s</tt>",safe);
            continue;
        }
        int hashes=strspn(s,"#");
        gboolean title=hashes>0 && hashes<=6 && s[hashes]==' ';
        if (title) { s+=hashes+1; g_string_append(out,"<b><big>"); }
        if (g_str_has_prefix(s,"- ") || g_str_has_prefix(s,"* ")) {
            s+=2;
            g_string_append(out,"•  ");
        }
        g_autofree char *safe=g_markup_escape_text(s,-1);
        const char *p=safe;
        while (*p) {
            const char *mark=strpbrk(p,"*`");
            if (!mark) { g_string_append(out,p); break; }
            g_string_append_len(out,p,mark-p);
            gboolean bold=mark[0]=='*' && mark[1]=='*';
            const char *start=mark+(bold ? 2 : 1);
            const char *end=bold ? strstr(start,"**") : mark[0]=='`' ? strchr(start,'`') : NULL;
            if (!end || end==start) {
                g_string_append_len(out,mark,start-mark);
                p=start;
                continue;
            }
            g_string_append(out,bold ? "<b>" : "<tt>");
            g_string_append_len(out,start,end-start);
            g_string_append(out,bold ? "</b>" : "</tt>");
            p=end+(bold ? 2 : 1);
        }
        if (title) g_string_append(out,"</big></b>");
    }
    return g_string_free(out,FALSE);
}
static void ib_picture(GtkWidget *w,gpointer value) {
    int id=GPOINTER_TO_INT(value);
    g_autofree char *tag=g_strdup_printf("inbox:picture:%d",id);
    request_image(tag,id);
}
static void ib_details(void) {
    ib_clear(ib.aux);
    json_object *notes=IB_FIELD(ib.detail,"notes"), *images=IB_FIELD(ib.detail,"images");
    for (size_t n=0; n<ed_count(images); n++) {
        json_object *img=ed_at(images,n);
        g_autofree char *caption=g_strdup_printf("Picture %zu    %s",n+1,strfield(img,"caption"));
        GtkWidget *b=ib_button(ib.aux,caption,"ib-tool",NULL);
        gtk_label_set_ellipsize(GTK_LABEL(gtk_bin_get_child(GTK_BIN(b))),PANGO_ELLIPSIZE_END);
        g_signal_connect(b,"clicked",G_CALLBACK(ib_picture),GINT_TO_POINTER(intfield(img,"id")));
    }
    if (ed_count(notes)) {
        g_autofree char *s=g_strdup_printf("HISTORY   %zu",ed_count(notes));
        ib_label(ib.aux,s,"ib-eyebrow",0,FALSE);
        for (size_t n=ed_count(notes); n>0 && n+5>ed_count(notes); n--) {
            json_object *note=ed_at(notes,n-1);
            const char *author=strfield(note,"author");
            g_autofree char *context=g_strdup_printf("%s   ·   %s UTC",*author ? author : "Workbench",strfield(note,"at"));
            ib_label(ib.aux,context,"ib-caption",0,FALSE);
            GtkWidget *text=ib_label(ib.aux,"","ib-note",0,FALSE);
            g_autofree char *note_text=ib_markup(strfield(note,"text"));
            gtk_label_set_markup(GTK_LABEL(text),note_text);
            gtk_label_set_selectable(GTK_LABEL(text),TRUE);
        }
    }
    gtk_widget_show_all(ib.aux);
}
static gboolean ib_fetch(gpointer unused) {
    ib.delay=0;
    if (event!=CLOSE && ib.selected) {
        g_autofree char *tag=g_strdup_printf("inbox:item:%u",ib.generation);
        g_autofree char *path=g_strdup_printf("/api/items/%d",ib.selected);
        request_api(tag,"GET",path,NULL);
    }
    return G_SOURCE_REMOVE;
}
static void ib_read(void) {
    if (ib.delay) { g_source_remove(ib.delay); ib.delay=0; }
    ib.generation++;
    g_ptr_array_set_size(ib.choices,0);
    ib_clear(ib.reader);
    ib.aux=ib.brief=NULL;
    gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(ib.scroll)),0);
    json_object *i=ib_current();
    if (!i) {
        GtkWidget *empty=group(ib.reader,"ib-empty",GTK_ORIENTATION_VERTICAL,9,TRUE);
        gtk_widget_set_halign(empty,GTK_ALIGN_CENTER);
        gtk_widget_set_valign(empty,GTK_ALIGN_CENTER);
        const char *titles[]={"Nothing to answer","No errands","Nothing to look at"};
        const char *s=!ib.queue ? "Loading inbox…" : !ed_count(IB_FIELD(ib.queue,"items")) ?
            "Nothing waits on you" : titles[ib.tab];
        ib_label(empty,s,"ib-title",0,FALSE);
        if (ib.queue) ib_label(empty,ib.sweep ? "No more old items in this group." :
            "You’re caught up here.","ib-caption",0,FALSE);
        gtk_widget_show_all(ib.reader);
        return;
    }
    GtkWidget *box=ib.reader;
    g_autofree char *context=g_strdup_printf("%s   ·   %s   ·   wb-%s   ·   P%d",
        ib_project_name(strfield(i,"project")),ib_kind(i),strfield(i,"ref"),intfield(i,"priority"));
    ib_label(box,context,"ib-caption",0,FALSE);
    gtk_label_set_selectable(GTK_LABEL(ib_label(box,strfield(i,"title"),"ib-title",0,FALSE)),TRUE);
    const char *due=strfield(i,"decide_by"), *def=strfield(i,"default_answer");
    if (*due && (*def || ed_is(i,"kind","notice"))) {
        g_autofree char *lead=g_strdup_printf("%s%s   ·   %.10s",*def ? "Goes ahead with " : "Closes as seen",def,due);
        ib_label(box,lead,"ib-caption",0,FALSE);
    }
    const char *body=strfield(ib_known(),"body");
    GtkWidget *summary=box;
    if (ib.tab==0) {
        summary=group(box,"ib-decision",GTK_ORIENTATION_VERTICAL,0,FALSE);
        json_object *choices=ed_list(i,"options");
        const char *hint=!ed_count(choices) ? "Write an answer" : ed_is(i,"pick","many") ? "Pick any" : "Choose one";
        ib_label(summary,hint,"ib-prompt",0,FALSE);
        json_object_put(choices);
    }
    GtkWidget *brief=ib.brief=ib_label(summary,"","ib-brief",0,FALSE);
    g_autofree char *brief_markup=ib_markup(*body ? body : strfield(i,"summary"));
    gtk_label_set_markup(GTK_LABEL(brief),brief_markup);
    gtk_label_set_selectable(GTK_LABEL(brief),TRUE);
    GtkWidget *tools=group(box,"ib-tools",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib_button(tools,"Edit brief","ib-link","edit");
    ib_button(tools,"Add note","ib-link","note");
    ib_button(tools,"Open item","ib-link","open");
    if (ib.tab==0) {
        json_object *options=ed_list(i,"options");
        gboolean many=ed_count(options) && ed_is(i,"pick","many");
        if (ed_count(options)) ib_label(box,many ? "PICK ANY" : "YOUR ANSWER","ib-eyebrow",0,FALSE);
        for (size_t n=0; n<ed_count(options); n++) {
            json_object *option=ed_at(options,n);
            gboolean rec=ib_recommended(i,option);
            GtkWidget *w=pack(box,many ? gtk_check_button_new() : gtk_button_new(),FALSE);
            gtk_widget_set_name(w,rec ? "ib-rec" : "ib-option");
            GtkWidget *line=gtk_box_new(GTK_ORIENTATION_HORIZONTAL,8);
            gtk_container_add(GTK_CONTAINER(w),line);
            if (n<9) {
                g_autofree char *num=g_strdup_printf("%zu",n+1);
                pack(line,gtk_label_new(num),FALSE);
            }
            ib_label(line,json_object_get_string(option),"ib-answer",0,TRUE);
            if (rec) gtk_widget_set_name(pack(line,gtk_label_new("Recommended"),FALSE),"ib-recommended");
            if (many) {
                const char *name=json_object_get_string(option);
                int tick=GPOINTER_TO_INT(g_hash_table_lookup(ib.ticks,name));
                gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(w),tick ? tick==2 : rec);
                g_object_set_data_full(G_OBJECT(w),"option",g_strdup(name),g_free);
                g_signal_connect(w,"toggled",G_CALLBACK(ib_tick),NULL);
            } else g_signal_connect(w,"clicked",G_CALLBACK(ib_pick),GUINT_TO_POINTER(n));
            g_ptr_array_add(ib.choices,w);
        }
        json_object_put(options);
        if (many) ib_button(box,"Submit selection","primary","ticks");
        ib_button(box,"Write an answer…","ib-tool","answer");
    } else {
        GtkWidget *actions=group(box,"ib-actions",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
        if (ib.tab==2) {
            ib_button(actions,ed_is(i,"kind","notice") ? "Got it" : "No objections","primary","ack");
            ib_button(actions,"Object…","ib-tool","object");
        } else {
            if (ed_is(i,"kind","check") && ed_count(IB_FIELD(i,"steps")))
                ib_button(actions,"Test step by step","primary","check");
            ib_button(actions,"Mark done","ib-tool","done");
        }
    }
    GtkWidget *line=group(box,"ib-tools",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib_button(line,"Later…","ib-link","defer");
    ib_button(line,"Give back…","ib-link","give-back");
    ib_button(line,"Drop…","ib-link","dropped");
    ib.aux=group(box,"ib-history",GTK_ORIENTATION_VERTICAL,6,FALSE);
    gtk_widget_show_all(box);
    if (ib.detail) ib_details();
    ib.delay=g_timeout_add(110,ib_fetch,NULL);
}
static void ib_select(int at) {
    if (!ib.shown->len) at=-1;
    else at=CLAMP(at,0,(int)ib.shown->len-1);
    if (ib.at>=0 && ib.at<(int)ib.buttons->len) gtk_widget_set_name(g_ptr_array_index(ib.buttons,ib.at),"ib-row");
    ib.at=at;
    if (ib.selected!=intfield(ib_current(),"id")) g_hash_table_remove_all(ib.ticks);
    ib.selected=intfield(ib_current(),"id");
    if (ib.detail && intfield(ib.detail,"id")!=ib.selected) { json_object_put(ib.detail); ib.detail=NULL; }
    if (at>=0) {
        GtkWidget *b=g_ptr_array_index(ib.buttons,at);
        gtk_widget_set_name(b,"ib-selected");
        if (!ib.focus_mode && gtk_widget_get_mapped(b)) gtk_widget_grab_focus(b);
    }
    gtk_widget_set_sensitive(ib.prev,at>0);
    gtk_widget_set_sensitive(ib.next,at+1<(int)ib.shown->len);
    g_autofree char *position=g_strdup_printf("%s   ·   %d of %u",ib.sweep ? "Over a month" : ib_tabs[ib.tab],at+1,ib.shown->len);
    gtk_label_set_text(GTK_LABEL(ib.position),position);
    ib_read();
}
static void ib_row_click(GtkWidget *button,gpointer at) { ib_select(GPOINTER_TO_INT(at)); }
static void ib_row(json_object *i) {
    GtkWidget *b=pack(ib.list,gtk_button_new(),FALSE);
    gtk_widget_set_name(b,"ib-row");
    GtkWidget *row=gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
    gtk_container_add(GTK_CONTAINER(b),row);
    GtkWidget *head=group(row,"ib-row-head",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib_label(head,strfield(i,"title"),"ib-subject",2,TRUE);
    int minutes=ib_age(i);
    g_autofree char *age=minutes<60 ? g_strdup_printf("%dm",minutes) : minutes<1440 ?
        g_strdup_printf("%dh",minutes/60) : g_strdup_printf("%dd",minutes/1440);
    gtk_widget_set_name(pack(head,gtk_label_new(age),FALSE),"ib-age");
    GString *meta=g_string_new(ib_kind(i));
    if (intfield(i,"priority")==1) g_string_append(meta," · P1");
    if (!ib.slug) g_string_append_printf(meta," · %s",ib_project_name(strfield(i,"project")));
    if (ib.all && *strfield(i,"for_name")) g_string_append_printf(meta," · for %s",strfield(i,"for_name"));
    if (intfield(i,"unblocks")) g_string_append_printf(meta," · unblocks %d",intfield(i,"unblocks"));
    if (intfield(i,"minutes")) g_string_append_printf(meta," · %d min",intfield(i,"minutes"));
    if (!ib.tab) {
        g_autofree char *rec=ed_lines(i,"recommended");
        if (*rec) g_string_append_printf(meta," · recommends %s",rec);
    }
    if (*strfield(i,"decide_by")) g_string_append_printf(meta," · due %.10s",strfield(i,"decide_by"));
    ib_label(row,meta->str,"ib-meta",2,FALSE);
    gtk_widget_set_tooltip_text(b,strfield(i,"title"));
    g_string_free(meta,TRUE);
    g_signal_connect(b,"clicked",G_CALLBACK(ib_row_click),GINT_TO_POINTER(ib.shown->len));
    g_ptr_array_add(ib.shown,i);
    g_ptr_array_add(ib.buttons,b);
}
static void ib_fold(GtkWidget *w,gpointer value) {
    int index=GPOINTER_TO_INT(value);
    ib.folded[index]=!ib.folded[index];
    g_autofree char *key=g_strdup_printf("group%d",index);
    if (shell.prefs) g_key_file_set_boolean(shell.prefs,"Inbox",key,ib.folded[index]);
    ib_layout();
}
static void ib_layout(void) {
    ib.changing=TRUE;
    ib_clear(ib.list);
    g_ptr_array_set_size(ib.shown,0);
    g_ptr_array_set_size(ib.buttons,0);
    json_object *items=IB_FIELD(ib.queue,"items"), *later=IB_FIELD(ib.queue,"deferred");
    int counts[3]={0}, groups[5]={0}, recommended=0, deferred=0;
    for (size_t n=0; n<ed_count(items); n++) {
        json_object *i=ed_at(items,n);
        if (!ib.slug || ed_is(i,"project",ib.slug)) counts[ib_tab(i)]++;
    }
    if (!ib.initial && ib.queue && ed_count(items)) {
        if (!counts[ib.tab]) ib.tab=counts[1] ? 1 : counts[2] ? 2 : 0;
        ib.initial=TRUE;
    }
    for (size_t n=0; n<ed_count(items); n++) {
        json_object *i=ed_at(items,n);
        if (ib_tab(i)!=ib.tab || (ib.slug && !ed_is(i,"project",ib.slug))) continue;
        groups[ib_group(i)]++;
        json_object *rec=ib_default(i);
        if (rec) { recommended++; json_object_put(rec); }
    }
    for (int n=0; n<3; n++) {
        g_autofree char *text=g_strdup_printf("%s  %d",ib_tabs[n],counts[n]);
        gtk_button_set_label(GTK_BUTTON(ib.tabs[n]),text);
        gtk_widget_set_name(ib.tabs[n],n==ib.tab ? "ib-on" : "ib-tab");
    }
    const char *heads[]={"Holds up agents",ib.tab==1 ? "On your phone" : !ib.tab ? "Decide" : "Reviews",
        ib.tab==1 ? "At the computer" : "Notices · just so you know","With someone else","Waiting over a month"};
    for (int k=0; k<5; k++) {
        if (!groups[k] || (ib.sweep && k!=4)) continue;
        if (k && ib.tab==1) {
            GtkWidget *heading=group(ib.list,"ib-fold",GTK_ORIENTATION_HORIZONTAL,4,FALSE);
            g_autofree char *s=g_strdup_printf("%s  %s   %d",ib.folded[k] ? "▸" : "▾",heads[k],groups[k]);
            GtkWidget *b=ib_button(heading,s,"ib-link",NULL);
            g_signal_connect(b,"clicked",G_CALLBACK(ib_fold),GINT_TO_POINTER(k));
            if (k==4) ib_button(heading,"Go through","ib-link","sweep");
            if (ib.folded[k] && !ib.focus_mode) continue;
        } else if (k==0 || groups[k]!=counts[ib.tab]) {
            g_autofree char *s=g_utf8_strup(heads[k],-1);
            ib_label(ib.list,s,"ib-heading",1,FALSE);
        }
        for (size_t n=0; n<ed_count(items); n++) {
            json_object *i=ed_at(items,n);
            if (ib_tab(i)==ib.tab && (!ib.slug || ed_is(i,"project",ib.slug)) && ib_group(i)==k) ib_row(i);
        }
    }
    const char *date="";
    for (size_t n=0; n<ed_count(later); n++) {
        json_object *d=ed_at(later,n);
        if (ib_tab(d)!=ib.tab || (ib.slug && !ed_is(d,"project",ib.slug))) continue;
        if (!deferred++) date=strfield(d,"until");
    }
    if (deferred) {
        g_autofree char *s=g_strdup_printf("%d deferred · next back %.10s",deferred,date);
        ib_label(ib.list,s,"ib-heading",1,FALSE);
    }
    g_autofree char *accept=g_strdup_printf("Accept %d recommendations",recommended);
    gtk_button_set_label(GTK_BUTTON(ib.accept),accept);
    gtk_widget_set_visible(ib.accept,recommended>1);
    gtk_button_set_label(GTK_BUTTON(ib.focus),ib.focus_mode ? "Show list" : "One at a time");
    gtk_widget_set_visible(ib.column,!ib.focus_mode);
    gtk_widget_show_all(ib.list);
    int target=ib.at;
    for (guint n=0; n<ib.shown->len; n++)
        if (intfield(g_ptr_array_index(ib.shown,n),"id")==ib.selected) target=n;
    ib_select(target);
    ib.changing=FALSE;
}
static void ib_choose_tab(GtkWidget *w,gpointer value) {
    ib.tab=GPOINTER_TO_INT(value);
    if (shell.prefs) g_key_file_set_integer(shell.prefs,"Inbox","tab",ib.tab);
    ib.sweep=FALSE;
    ib.initial=TRUE;
    ib.at=0;
    ib_layout();
}
static void ib_filter(GtkComboBox *w,gpointer unused) {
    if (ib.changing) return;
    if (GTK_WIDGET(w)==ib.team) { ib.all=gtk_combo_box_get_active(w)==1; ib_load(); return; }
    g_free(ib.slug);
    ib.slug=gtk_combo_box_get_active(w)>0 ? g_strdup(gtk_combo_box_get_active_id(w)) : NULL;
    ib.at=0;
    ib_layout();
}
static void ib_filters(void) {
    ib.changing=TRUE;
    GtkComboBoxText *c=GTK_COMBO_BOX_TEXT(ib.project);
    gtk_combo_box_text_remove_all(c);
    json_object *items=IB_FIELD(ib.queue,"items"), *projects=IB_FIELD(board_data,"projects");
    g_autofree char *all=g_strdup_printf("All projects  (%zu)",ed_count(items));
    gtk_combo_box_text_append(c,"",all);
    for (size_t n=0; n<ed_count(projects); n++) {
        json_object *p=ed_at(projects,n);
        const char *slug=strfield(p,"slug");
        int count=0;
        for (size_t j=0; j<ed_count(items); j++) if (ed_is(ed_at(items,j),"project",slug)) count++;
        if (!count && g_strcmp0(ib.slug,slug)) continue;
        g_autofree char *name=g_strdup_printf("%s  (%d)",strfield(p,"name"),count);
        gtk_combo_box_text_append(c,slug,name);
    }
    if (!ib.slug || !gtk_combo_box_set_active_id(GTK_COMBO_BOX(c),ib.slug)) {
        g_clear_pointer(&ib.slug,g_free);
        gtk_combo_box_set_active(GTK_COMBO_BOX(c),0);
    }
    gtk_widget_set_visible(ib.team,intfield(ib.queue,"team"));
    ib.changing=FALSE;
}
static void ib_load(void) {
    if (!board_data || !ib.view || ib.batch) return;
    g_autofree char *tag=g_strdup_printf("inbox:queue:%u",++ib.serial);
    request_api(tag,"GET",ib.all ? "/api/queue?all=1" : "/api/queue",NULL);
}
static void inbox_view_update(json_object *board) {
    if (board && ib.view) ib_load();
}
static void inbox_view_mode(int mode) {
    if (mode>=6 && mode<=8) ib_choose_tab(NULL,GINT_TO_POINTER(mode-6));
}
static void inbox_view_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (!ib.view) return;
    if (!strcmp(tag,"inbox:save")) {
        if (ok && ib.batch && ++ib.batch_at<(int)ed_count(ib.batch)) {
            json_object *next=ed_at(ib.batch,ib.batch_at);
            ib_answer(intfield(next,"id"),json_object_get(IB_FIELD(next,"answer")));
            return;
        }
        json_object_put(ib.batch);
        ib.batch=NULL;
        ib.busy=FALSE;
        gtk_widget_set_sensitive(ib.view,TRUE);
        feedback(ok ? "Saved." : error);
        ib_load();
    } else if (g_str_has_prefix(tag,"inbox:queue:") && g_ascii_strtoull(tag+12,NULL,10)==ib.serial) {
        if (!ok) {
            feedback(error);
            if (!ib.queue) {
                ib_clear(ib.reader);
                ib_label(ib.reader,"Could not load the inbox","ib-title",0,FALSE);
                ib_label(ib.reader,error,"ib-caption",0,FALSE);
                gtk_widget_show_all(ib.reader);
            }
            return;
        }
        if (ib.queue && json_object_equal(ib.queue,data)) {
            if (ib.selected && !ib.delay) ib_fetch(NULL);
            return;
        }
        json_object_put(ib.queue);
        ib.queue=json_object_get(data);
        json_object_put(ib.detail);
        ib.detail=NULL;
        ib_filters();
        ib_layout();
    } else if (g_str_has_prefix(tag,"inbox:picture:")) {
        if (!ok) { feedback(error); return; }
        if (!gtk_widget_get_mapped(ib.view)) return;
        json_object *images=IB_FIELD(ib.detail,"images");
        for (size_t n=0; n<ed_count(images); n++) {
            json_object *image=ed_at(images,n);
            if (intfield(image,"id")==atoi(tag+14)) {
                ed_picture(image,data);
                return;
            }
        }
    } else if (g_str_has_prefix(tag,"inbox:item:") && g_ascii_strtoull(tag+11,NULL,10)==ib.generation) {
        if (ok && intfield(data,"id")==ib.selected && ib.aux) {
            if (ib.detail && json_object_equal(ib.detail,data)) return;
            json_object_put(ib.detail);
            ib.detail=json_object_get(data);
            if (*strfield(data,"body")) {
                g_autofree char *markup=ib_markup(strfield(data,"body"));
                gtk_label_set_markup(GTK_LABEL(ib.brief),markup);
            }
            ib_details();
        }
    }
}
static gboolean ib_key_up(GtkWidget *w,GdkEventKey *k,gpointer unused) {
    if (gdk_keyval_to_lower(k->keyval)==ib.held) ib.held=0;
    return FALSE;
}
static gboolean inbox_view_key(GdkEventKey *k) {
    if (!ib.view || ib.busy || !gtk_widget_get_mapped(ib.view) ||
        k->state&(GDK_CONTROL_MASK|GDK_MOD1_MASK|GDK_SUPER_MASK|GDK_SHIFT_MASK)) return FALSE;
    GtkWidget *f=gtk_window_get_focus(GTK_WINDOW(window));
    if (GTK_IS_ENTRY(f) || GTK_IS_TEXT_VIEW(f) || GTK_IS_COMBO_BOX(f) ||
        (f && gtk_widget_get_ancestor(f,GTK_TYPE_COMBO_BOX))) return FALSE;
    guint code=gdk_keyval_to_lower(k->keyval);
    switch (code) {
        case GDK_KEY_j: case GDK_KEY_Down: ib_select(ib.at+1); return TRUE;
        case GDK_KEY_k: case GDK_KEY_Up: ib_select(ib.at-1); return TRUE;
        case GDK_KEY_Escape: if (!ib.focus_mode) return FALSE; G_GNUC_FALLTHROUGH;
        case GDK_KEY_q: case GDK_KEY_f: ib_action(NULL,"focus"); return TRUE;
    }
    if (!ib_current()) return FALSE;
    // Holding Enter or a choice number must never settle the next item.
    if (code==GDK_KEY_Return || (code>=GDK_KEY_1 && code<=GDK_KEY_9)) {
        if (ib.held==code) return TRUE;
        ib.held=code;
    }
    if (code>=GDK_KEY_1 && code<=GDK_KEY_9 && code-GDK_KEY_1<ib.choices->len) {
        gtk_button_clicked(GTK_BUTTON(g_ptr_array_index(ib.choices,code-GDK_KEY_1)));
        return TRUE;
    }
    switch (code) {
        case GDK_KEY_e: ib_action(NULL,"edit"); break;
        case GDK_KEY_x: ib_action(NULL,"dropped"); break;
        case GDK_KEY_d: ib_action(NULL,"defer"); break;
        case GDK_KEY_g: ib_action(NULL,"give-back"); break;
        case GDK_KEY_r: ib_action(NULL,"open"); break;
        case GDK_KEY_Return:
            if (GTK_IS_BUTTON(f) && !gtk_widget_is_ancestor(f,ib.list)) return FALSE;
            if (ib.tab==2) ib_action(NULL,"ack");
            else if (!ib.tab && ib.choices->len && ed_is(ib_current(),"pick","many")) ib_submit_ticks();
            else if (!ib.tab) ib_answer(ib.selected,ib_default(ib_current()));
            else ib_action(NULL,"open");
            break;
        default: return FALSE;
    }
    return TRUE;
}
static GtkWidget *inbox_view_new(void) {
    ib.view=gtk_box_new(GTK_ORIENTATION_HORIZONTAL,0);
    gtk_widget_set_name(ib.view,"ib-view");
    ib.shown=g_ptr_array_new();
    ib.ticks=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    ib.buttons=g_ptr_array_new();
    ib.choices=g_ptr_array_new();
    ib.folded[4]=TRUE;
    g_signal_connect(window,"key-release-event",G_CALLBACK(ib_key_up),NULL);
    if (shell.prefs) {
        int tab=g_key_file_get_integer(shell.prefs,"Inbox","tab",NULL);
        if (tab>=0 && tab<3) ib.tab=tab;
        for (int n=1;n<5;n++) {
            g_autofree char *key=g_strdup_printf("group%d",n);
            if (g_key_file_has_key(shell.prefs,"Inbox",key,NULL))
                ib.folded[n]=g_key_file_get_boolean(shell.prefs,"Inbox",key,NULL);
        }
    }
    ib.column=group(ib.view,"ib-column",GTK_ORIENTATION_VERTICAL,0,FALSE);
    gtk_widget_set_size_request(ib.column,340,-1);
    GtkWidget *head=group(ib.column,"ib-head",GTK_ORIENTATION_VERTICAL,8,FALSE);
    GtkWidget *top=group(head,"ib-quick",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib_button(top,"Catch up","ib-link","catch");
    ib_button(top,"Start next…","ib-link","plan");
    GtkWidget *picks=group(head,"ib-picks",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib.project=pack(picks,gtk_combo_box_text_new(),TRUE);
    g_autoptr(GList) cells=gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(ib.project));
    if (cells) g_object_set(cells->data,"ellipsize",PANGO_ELLIPSIZE_END,"width-chars",12,NULL);
    ib.team=pack(picks,gtk_combo_box_text_new(),FALSE);
    gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(ib.team),"Mine");
    gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(ib.team),"Everyone’s");
    gtk_combo_box_set_active(GTK_COMBO_BOX(ib.team),0);
    gtk_widget_set_no_show_all(ib.team,TRUE);
    g_signal_connect(ib.project,"changed",G_CALLBACK(ib_filter),NULL);
    g_signal_connect(ib.team,"changed",G_CALLBACK(ib_filter),NULL);
    GtkWidget *tabs=group(ib.column,"ib-tabs",GTK_ORIENTATION_HORIZONTAL,5,FALSE);
    for (int n=0; n<3; n++) {
        ib.tabs[n]=ib_button(tabs,ib_tabs[n],"ib-tab",NULL);
        g_signal_connect(ib.tabs[n],"clicked",G_CALLBACK(ib_choose_tab),GINT_TO_POINTER(n));
    }
    ib.accept=ib_button(ib.column,"Accept recommendations","ib-tool","accept");
    gtk_widget_set_no_show_all(ib.accept,TRUE);
    gtk_widget_set_margin_start(ib.accept,12);
    gtk_widget_set_margin_end(ib.accept,12);
    gtk_widget_set_margin_top(ib.accept,8);
    gtk_widget_set_margin_bottom(ib.accept,8);
    ib.list=gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
    scroller(ib.column,ib.list);
    GtkWidget *pane=group(ib.view,"ib-pane",GTK_ORIENTATION_VERTICAL,0,TRUE);
    GtkWidget *nav=group(pane,"ib-nav",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
    ib.position=ib_label(nav,"","ib-caption",1,TRUE);
    ib.focus=ib_button(nav,"One at a time","ib-link","focus");
    ib.prev=ib_button(nav,"↑","ib-tool","prev");
    ib.next=ib_button(nav,"↓","ib-tool","next");
    gtk_widget_set_tooltip_text(ib.prev,"Previous item (K)");
    gtk_widget_set_tooltip_text(ib.next,"Next item (J)");
    gtk_widget_set_tooltip_text(ib.focus,"Toggle focus (F)");
    ib.reader=gtk_box_new(GTK_ORIENTATION_VERTICAL,10);
    gtk_widget_set_name(ib.reader,"ib-reader");
    ib.scroll=scroller(pane,ib.reader);
    ib_layout();
    return ib.view;
}
#undef IB_FIELD
