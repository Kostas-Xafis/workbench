// The server's queue supplies assignment, deadlines and priority order. The
// board gives us the brief immediately, while images and notes load on demand.
#pragma once
#define IB_FIELD(item,key) json_object_object_get((item),(key))
static struct {
    GtkWidget *view, *column, *project, *team, *tabs[4], *list, *scroll, *reader, *brief;
    GtkWidget *aux, *focus, *position, *prev, *next, *accept;
    GtkWidget *fold, *composer;
    GtkWidget *strip, *undo, *reply, *mode, *send, *agent, *swipe_row;
    GPtrArray *shown, *buttons, *choices;
    json_object *queue, *detail, *batch, *catchup;
    int tab, at, selected, batch_at;
    GHashTable *drafts;
    int saving, undo_id, swipe_id;
    const char *operation;
    gboolean submitted, awaiting, swipe_armed;
    guint undo_timeout;
    gboolean changing, all, focus_mode, folded[5], busy, initial, sweep;
    guint serial, generation, delay, held;
    char *slug;
} ib;
enum { IB_ALL=3 };
static const char *ib_tabs[] = {"Decide","Do","Review","All"};
static void ib_layout(void);
static void ib_strip(void);
static void ib_cancel_swipe(void);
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
static gboolean ib_needs_action(json_object *i) {
    return intfield(i,"mine") && !ed_is(i,"kind","notice");
}
static gboolean ib_matches(json_object *i) {
    return ib.tab==IB_ALL || ib_tab(i)==ib.tab;
}
static gboolean ib_explicit(json_object *i) {
    return ed_is(i,"kind","decision") && !ed_is(i,"approval","routine");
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
    if (ed_is(i,"kind","notice")) return 2;
    if (intfield(i,"unblocks")>0) return 0;
    if (ib.tab!=1) return 1;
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
// Unsent words and checkbox changes belong to one item. They survive
// navigation and live redraws, but never go into the desktop settings.
typedef struct {
    char *text, *mode;
    GHashTable *ticks;
} IbDraft;
static void ib_forget(gpointer data) {
    IbDraft *draft=data;
    g_free(draft->text);
    g_free(draft->mode);
    if (draft->ticks) g_hash_table_unref(draft->ticks);
    g_free(draft);
}
static IbDraft *ib_draft(int id,gboolean create) {
    IbDraft *draft=g_hash_table_lookup(ib.drafts,GINT_TO_POINTER(id));
    if (!draft && create) {
        draft=g_new0(IbDraft,1);
        g_hash_table_insert(ib.drafts,GINT_TO_POINTER(id),draft);
    }
    return draft;
}
static gboolean ib_recommended(json_object *i,json_object *option) {
    json_object *rec = ed_list(i,"recommended");
    gboolean found = FALSE;
    for (size_t n=0; n<ed_count(rec); n++) if (json_object_equal(ed_at(rec,n),option)) found=TRUE;
    if (!ed_count(rec)) {
        g_autofree char *lower=g_ascii_strdown(json_object_get_string(option),-1);
        found=g_str_has_suffix(g_strchomp(lower),"(recommended)");
    }
    json_object_put(rec);
    return found;
}
static gboolean ib_checked(json_object *i,json_object *option) {
    IbDraft *d=ib_draft(intfield(i,"id"),FALSE);
    int tick=d && d->ticks ? GPOINTER_TO_INT(g_hash_table_lookup(d->ticks,json_object_get_string(option))) : 0;
    return tick ? tick==2 : ed_is(i,"approval","routine") && ib_recommended(i,option);
}
static json_object *ib_default(json_object *i) {
    if (ib_tab(i) || !ed_is(i,"approval","routine")) return NULL;
    json_object *options = ed_list(i,"options"), *value = NULL;
    for (size_t n=0; n<ed_count(options); n++) {
        json_object *o = ed_at(options,n);
        if (!ib_recommended(i,o)) continue;
        if (!ed_is(i,"pick","many")) { value=json_object_get(o); break; }
        value=json_object_new_array();
        for (size_t j=0; j<ed_count(options); j++) {
            json_object *v=ed_at(options,j);
            if (ib_checked(i,v)) json_object_array_add(value,json_object_get(v));
        }
        break;
    }
    json_object_put(options);
    return value;
}
static void ib_submit(int id,const char *suffix,json_object *body,gboolean run) {
    ib.saving=id;
    ib.operation=suffix;
    ib.serial++; // Discard any queue reply already in flight before this write.
    g_autofree char *path = g_strdup_printf("/api/items/%d%s",id,suffix);
    ib.busy=TRUE;
    gtk_widget_set_sensitive(ib.view,FALSE);
    if (run) json_object_object_add(body,"item",json_object_new_int(id));
    request_api("inbox:save",*suffix ? "POST" : "PATCH",run ? "/api/runs" : path,body);
}
static void ib_post(int id,const char *suffix,json_object *body) { ib_submit(id,suffix,body,FALSE); }
static void ib_answer_mode(int id,json_object *answer,gboolean run,gboolean shortcut) {
    if (!answer) return;
    json_object *body = json_object_new_object();
    json_object_object_add(body,"answer",answer);
    if (shortcut) json_object_object_add(body,"shortcut",json_object_new_boolean(TRUE));
    ib_submit(id,"/answer",body,run);
}
static void ib_answer(int id,json_object *answer,gboolean run) {
    ib_answer_mode(id,answer,run,FALSE);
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
        ib_answer_mode(intfield(first,"id"),json_object_get(IB_FIELD(first,"answer")),FALSE,TRUE);
    }
    gtk_widget_destroy(d);
    json_object_put(pending);
}
static gboolean ib_run(void) {
    return ib.agent && gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(ib.agent));
}
static void ib_pick(GtkWidget *w,gpointer value) {
    if (ib.busy || !ib_current()) return;
    json_object *options=ed_list(ib_current(),"options");
    ib_answer(ib.selected,json_object_get(ed_at(options,GPOINTER_TO_UINT(value))),ib_run());
    json_object_put(options);
}
static void ib_tick(GtkToggleButton *button,gpointer unused) {
    const char *name=g_object_get_data(G_OBJECT(button),"option");
    IbDraft *d=ib_draft(ib.selected,TRUE);
    if (!d->ticks) d->ticks=g_hash_table_new_full(g_str_hash,g_str_equal,g_free,NULL);
    g_hash_table_replace(d->ticks,g_strdup(name),GINT_TO_POINTER(gtk_toggle_button_get_active(button) ? 2 : 1));
}
static void ib_submit_ticks(gboolean shortcut) {
    json_object *options=ed_list(ib_current(),"options"), *answer=json_object_new_array();
    for (guint n=0; n<ib.choices->len; n++)
        if (gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(g_ptr_array_index(ib.choices,n))))
            json_object_array_add(answer,json_object_get(ed_at(options,n)));
    json_object_put(options);
    ib_answer_mode(ib.selected,answer,ib_run(),shortcut);
}
static void ib_reply_mode(GtkComboBox *w,gpointer unused) {
    const char *mode=gtk_combo_box_get_active_id(w);
    if (!mode) return;
    if (ib.agent && strcmp(mode,"answer") && strcmp(mode,"object"))
        gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(ib.agent),FALSE);
    if (unused) {
        IbDraft *d=ib_draft(ib.selected,TRUE);
        g_free(d->mode);
        d->mode=g_strdup(mode);
        gtk_widget_grab_focus(ib.reply);
    }
    const char *send=!strcmp(mode,"answer") ? "Answer" : !strcmp(mode,"object") ? "Object" :
        !strcmp(mode,"notes") ? "Add note" : "Give back";
    gtk_button_set_label(GTK_BUTTON(ib.send),send);
}
static void ib_reply_changed(GtkTextBuffer *buffer,gpointer data) {
    IbDraft *d=ib_draft(GPOINTER_TO_INT(data),TRUE);
    g_free(d->text);
    GtkTextIter start,end;
    gtk_text_buffer_get_bounds(buffer,&start,&end);
    d->text=gtk_text_buffer_get_text(buffer,&start,&end,FALSE);
}
static void ib_reply_send(void) {
    if (ib.busy || !ib_current()) return;
    const char *mode=gtk_combo_box_get_active_id(GTK_COMBO_BOX(ib.mode));
    g_autofree char *words=ed_value(ib.reply);
    if (!*g_strstrip(words) && strcmp(mode,"give-back")) {
        gtk_widget_grab_focus(ib.reply);
        feedback("Write a reply before sending.");
        return;
    }
    ib.submitted=TRUE;
    if (!strcmp(mode,"answer")) ib_answer(ib.selected,json_object_new_string(words),ib_run());
    else {
        gboolean object=!strcmp(mode,"object"), run=object && ib_run();
        json_object *body=json_object_new_object();
        ed_set(body,run ? "object" : "text",words);
        ib_submit(ib.selected,object ? "/object" : !strcmp(mode,"notes") ? "/notes" : "/give-back",body,run);
    }
}
static void ib_write(const char *mode) {
    if (mode) gtk_combo_box_set_active_id(GTK_COMBO_BOX(ib.mode),mode);
    gtk_widget_grab_focus(ib.reply);
}
// GTK keeps the text cursor visible. Also bring the send controls into
// view when the composer gains focus or moves after an asynchronous update.
static void ib_reveal_reply(void) {
    if (!ib.reply || !gtk_widget_has_focus(ib.reply) || !gtk_widget_get_mapped(ib.composer)) return;
    GtkAdjustment *v=gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(ib.scroll));
    int x,y, height=gtk_widget_get_allocated_height(ib.composer);
    if (height>1 && gtk_widget_translate_coordinates(ib.composer,ib.reader,0,0,&x,&y))
        gtk_adjustment_clamp_page(v,MAX(0,y-8),y+height+14);
}
static void ib_composer(GtkWidget *box) {
    IbDraft *draft=ib_draft(ib.selected,FALSE);
    GtkWidget *reply=ib.composer=group(box,"ib-composer",GTK_ORIENTATION_VERTICAL,6,FALSE);
    ib.reply=ed_text(reply,draft && draft->text ? draft->text : "",64);
    gtk_widget_set_name(ib.reply,"ib-reply");
    g_signal_connect_swapped(ib.reply,"notify::has-focus",G_CALLBACK(ib_reveal_reply),NULL);
    g_signal_connect_swapped(reply,"size-allocate",G_CALLBACK(ib_reveal_reply),NULL);
    gtk_text_view_set_accepts_tab(GTK_TEXT_VIEW(ib.reply),FALSE);
    gtk_widget_set_tooltip_text(ib.reply,"Enter to send · Shift+Enter for a new line");
    g_signal_connect(gtk_text_view_get_buffer(GTK_TEXT_VIEW(ib.reply)),"changed",
        G_CALLBACK(ib_reply_changed),GINT_TO_POINTER(ib.selected));
    GtkWidget *actions=group(reply,"ib-reply-actions",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib.mode=pack(actions,gtk_combo_box_text_new(),FALSE);
    GtkComboBoxText *modes=GTK_COMBO_BOX_TEXT(ib.mode);
    if (ib_tab(ib_current())==0) gtk_combo_box_text_append(modes,"answer","Your own answer");
    gtk_combo_box_text_append(modes,"notes","Add a note");
    if (ib_tab(ib_current())==2) gtk_combo_box_text_append(modes,"object","Raise an objection");
    if (!ib_explicit(ib_current())) gtk_combo_box_text_append(modes,"give-back","Give back to agent");
    if (!draft || !draft->mode || !gtk_combo_box_set_active_id(GTK_COMBO_BOX(modes),draft->mode))
        gtk_combo_box_set_active(GTK_COMBO_BOX(modes),0);
    ib_label(actions,"Enter to send","ib-caption",1,TRUE);
    ib.send=ib_button(actions,"Send","primary","submit");
    gtk_style_context_add_class(gtk_widget_get_style_context(ib.send),"suggested-action");
    ib_reply_mode(GTK_COMBO_BOX(modes),NULL);
    g_signal_connect(modes,"changed",G_CALLBACK(ib_reply_mode),GINT_TO_POINTER(1));
}
static gboolean ib_hide_undo(gpointer unused) {
    ib.undo_timeout=0;
    ib.undo_id=0;
    if (event!=CLOSE) gtk_widget_hide(ib.undo);
    return G_SOURCE_REMOVE;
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
    if (!strcmp(action,"undo")) {
        if (ib.undo_id) ib_post(ib.undo_id,"/reopen",json_object_new_object());
        return;
    }
    if (!ib_current()) return;
    if (!strcmp(action,"give-back") && ib_explicit(ib_current())) { feedback("Choose an answer first."); return; }
    if (!strcmp(action,"submit")) { ib_reply_send(); return; }
    if (!strcmp(action,"notes") || !strcmp(action,"object") || !strcmp(action,"give-back")) {
        ib_write(action);
        return;
    }
    int id=ib.selected;
    json_object *item=json_object_get(ib_known());
    if (!strcmp(action,"open")) reveal_item(id);
    else if (!strcmp(action,"edit")) ed_form(item);
    else if (!strcmp(action,"attach")) ed_attach(id,"/images");
    else if (!strcmp(action,"check")) {
        g_autofree char *path=g_strdup_printf("/api/items/%d/check",id), *tag=g_strdup_printf("edit:check:%d",id);
        request_api(tag,"GET",path,NULL);
    }
    else if (!strcmp(action,"ticks")) ib_submit_ticks(FALSE);
    else if (!strcmp(action,"ack")) ib_post(id,"/ack",json_object_new_object());
    else if (!strcmp(action,"done") || !strcmp(action,"dropped")) {
        if (strcmp(action,"dropped") || ed_confirm(window,"Drop this item and release anything waiting on it?","Drop")) {
            json_object *body=json_object_new_object();
            ed_set(body,"status",action);
            ib_post(id,"",body);
        }
    } else if (!strcmp(action,"defer")) {
        g_autofree char *path=g_strdup_printf("/api/items/%d/defer",id);
        ed_prompt("Defer until a date (YYYY-MM-DD) or next week","Defer","tomorrow",FALSE,path,"until");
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
static void ib_prose(GtkWidget *box,const char *text) {
    GtkWidget *label=ib_label(box,"","ib-brief",0,FALSE);
    g_autofree char *markup=ib_markup(text);
    gtk_label_set_markup(GTK_LABEL(label),markup);
    gtk_label_set_selectable(GTK_LABEL(label),TRUE);
}
static void ib_expand(GtkExpander *expander,GParamSpec *pspec,gpointer unused) {
    if (!gtk_expander_get_expanded(expander) || gtk_bin_get_child(GTK_BIN(expander))) return;
    GtkWidget *box=gtk_box_new(GTK_ORIENTATION_VERTICAL,0);
    gtk_container_add(GTK_CONTAINER(expander),box);
    ib_prose(box,g_object_get_data(G_OBJECT(expander),"source"));
    gtk_widget_show_all(box);
}
// Match the board reader's request-first presentation. Quote an explicit
// request when present. Keep the unabridged text accessible with B or Tab.
static void ib_render_brief(const char *source) {
    if (!g_strcmp0(source,g_object_get_data(G_OBJECT(ib.brief),"source"))) return;
    g_object_set_data_full(G_OBJECT(ib.brief),"source",g_strdup(source),g_free);
    gboolean expanded=ib.fold && gtk_expander_get_expanded(GTK_EXPANDER(ib.fold));
    ib.fold=NULL;
    ib_clear(ib.brief);
    json_object *item=ib_current();
    const char *hint=ed_is(item,"kind","review") ? "What to review" :
        ed_is(item,"kind","notice") ? "What changed" : ed_is(item,"kind","check") ? "What to test" :
        ed_is(item,"kind","setup") ? "What to do" : NULL;
    if (ib_tab(item)==0) {
        json_object *choices=ed_list(item,"options");
        hint=!ed_count(choices) ? "Give your answer" : ed_is(item,"pick","many") ? "Choose any that apply" : "Choose one";
        json_object_put(choices);
    }
    g_autofree char *body=g_strdup(source);
    g_strstrip(body);
    if (!hint || !*body) {
        if (*body) ib_prose(ib.brief,body);
        gtk_widget_show_all(ib.brief);
        return;
    }
    static GRegex *request;
    if (!request) request=g_regex_new("^(?:#{1,6} +)?(?:\\*\\*)?(what (?:i need from you|to (?:judge|review|decide|check|test|do)|changed)|your (?:task|call|decision)|to judge|question|decide)(?:[.:?](?:\\*\\*)?|\\*\\*[.:]?)\\s*(.+)$",G_REGEX_CASELESS,0,NULL);
    g_auto(GStrv) lines=g_strsplit(body,"\n",-1);
    int lead=-1, nlines=g_strv_length(lines);
    gboolean fenced=FALSE,steps=FALSE;
    g_autofree char *quote=NULL;
    for (int n=0; n<nlines; n++) {
        const char *s=lines[n];
        if (g_str_has_prefix(s,"```")) { fenced=!fenced; continue; }
        if (fenced || !*s || g_ascii_isspace(*s) || *s=='>' || g_str_has_prefix(s,"- ") ||
            g_str_has_prefix(s,"* ") || g_str_has_prefix(s,"![")) continue;
        size_t digits=strspn(s,"0123456789");
        if (digits && (s[digits]=='.' || s[digits]==')') && s[digits+1]==' ') { steps=TRUE; continue; }
        g_autoptr(GMatchInfo) m=NULL;
        if (!quote && g_regex_match(request,s,0,&m)) {
            g_autofree char *what=g_match_info_fetch(m,1);
            if (g_ascii_strcasecmp(what,"what changed") || ed_is(item,"kind","notice")) {
                quote=g_match_info_fetch(m,2);
                if (g_str_has_prefix(s,"**") && g_str_has_suffix(quote,"**")) quote[strlen(quote)-2]=0;
                lead=n;
            }
        }
        if (lead<0 && *s!='#') lead=n;
    }
    gboolean fold=!ed_is(item,"kind","setup") && (g_utf8_strlen(body,-1)>420 || nlines>7 ||
        (steps && ed_is(item,"kind","check")));
    const char *text=quote ? quote : lead>=0 ? lines[lead] : "";
    GtkWidget *callout=group(ib.brief,"ib-decision",GTK_ORIENTATION_VERTICAL,0,FALSE);
    ib_label(callout,hint,"ib-prompt",0,FALSE);
    g_autofree char *rest=NULL;
    if (g_utf8_strlen(text,-1)>280) {
        g_autofree char *shortened=g_utf8_substring(text,0,277);
        char *space=strrchr(shortened,' ');
        if (space && space>shortened+150) *space=0;
        g_autofree char *summary=g_strconcat(shortened,"…",NULL);
        ib_prose(callout,summary);
    } else if (*text && (fold || quote || !lead)) {
        ib_prose(callout,text);
        if (!fold) {
            *lines[lead]=0;
            rest=g_strjoinv("\n",lines);
        }
    }
    if (fold) {
        int count=0;
        gboolean word=FALSE;
        for (const char *p=body; *p; p=g_utf8_next_char(p)) {
            gboolean space=g_unichar_isspace(g_utf8_get_char(p));
            if (!word && !space) count++;
            word=!space;
        }
        g_autofree char *title=g_strdup_printf("Full brief    %d words",count);
        ib.fold=pack(ib.brief,gtk_expander_new(title),FALSE);
        gtk_widget_set_tooltip_text(ib.fold,"Show or hide the full brief (B)");
        g_object_set_data_full(G_OBJECT(ib.fold),"source",g_strdup(body),g_free);
        g_signal_connect(ib.fold,"notify::expanded",G_CALLBACK(ib_expand),NULL);
        gtk_expander_set_expanded(GTK_EXPANDER(ib.fold),expanded);
    } else if (!rest || *g_strstrip(rest)) ib_prose(ib.brief,rest ? rest : body);
    gtk_widget_show_all(ib.brief);
}
static void ib_picture(GtkWidget *w,gpointer value) {
    preview_open(IB_FIELD(ib.detail,"images"),GPOINTER_TO_UINT(value));
}
static void ib_details(void) {
    ib_clear(ib.aux);
    json_object *notes=IB_FIELD(ib.detail,"notes"), *images=IB_FIELD(ib.detail,"images");
    for (size_t n=0; n<ed_count(images); n++) {
        json_object *img=ed_at(images,n);
        GtkWidget *b=pack(ib.aux,gtk_button_new(),FALSE);
        gtk_widget_set_name(b,"ib-tool");
        GtkWidget *line=gtk_box_new(GTK_ORIENTATION_HORIZONTAL,10);
        gtk_container_add(GTK_CONTAINER(b),line);
        pack(line,preview_image(intfield(img,"id"),112,66,TRUE),FALSE);
        g_autofree char *caption=g_strdup_printf("Picture %zu    %s",n+1,strfield(img,"caption"));
        ib_label(line,caption,"ib-caption",3,TRUE);
        g_signal_connect(b,"clicked",G_CALLBACK(ib_picture),GUINT_TO_POINTER(n));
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
    ib.fold=ib.composer=ib.aux=ib.brief=ib.agent=ib.mode=ib.reply=ib.send=NULL;
    ib_clear(ib.reader);
    gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(ib.scroll)),0);
    json_object *i=ib_current();
    if (!i) {
        GtkWidget *empty=group(ib.reader,"ib-empty",GTK_ORIENTATION_VERTICAL,9,TRUE);
        gtk_widget_set_halign(empty,GTK_ALIGN_CENTER);
        gtk_widget_set_valign(empty,GTK_ALIGN_CENTER);
        const char *titles[]={"Nothing to answer","No errands","Nothing to look at","Nothing waits on you"};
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
    if (ib_explicit(i)) ib_label(box,"Choose an answer to continue. No automatic default.","ib-caption",0,FALSE);
    else if (*due && (*def || ed_is(i,"kind","notice"))) {
        g_autofree char *lead=g_strdup_printf("%s%s   ·   %.10s",*def ? "Goes ahead with " : "Closes as seen",def,due);
        ib_label(box,lead,"ib-caption",0,FALSE);
    }
    const char *body=strfield(ib_known(),"body");
    ib.brief=group(box,"ib-document",GTK_ORIENTATION_VERTICAL,8,FALSE);
    ib_render_brief(*body ? body : strfield(i,"summary"));
    GtkWidget *tools=group(box,"ib-tools",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    ib_button(tools,"Edit brief","ib-link","edit");
    ib_button(tools,"Add image","ib-link","attach");
    ib_button(tools,"Add note","ib-link","notes");
    ib_button(tools,"Open item","ib-link","open");
    if (ib_tab(i)!=1 && !intfield(board_data,"member")) {
        ib.agent=pack(box,gtk_check_button_new_with_label(ib_tab(i) ?
            "Start an agent with my objection" : "Start an agent with my answer"),FALSE);
        gtk_widget_set_name(ib.agent,"ib-agent");
    }
    if (ib_tab(i)==0) {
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
                gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(w),ib_checked(i,option));
                g_object_set_data_full(G_OBJECT(w),"option",g_strdup(name),g_free);
                g_signal_connect(w,"toggled",G_CALLBACK(ib_tick),NULL);
            } else g_signal_connect(w,"clicked",G_CALLBACK(ib_pick),GUINT_TO_POINTER(n));
            g_ptr_array_add(ib.choices,w);
        }
        json_object_put(options);
        if (many) ib_button(box,"Submit selection","primary","ticks");
    } else {
        GtkWidget *actions=group(box,"ib-actions",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
        if (ib_tab(i)==2) {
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
    if (!ib_explicit(i)) ib_button(line,"Give back…","ib-link","give-back");
    ib_button(line,"Drop…","ib-link","dropped");
    ib_composer(box);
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
// Dragging a row sideways shows a preview. Leave ordinary taps and
// vertical scrolling to GTK, and commit only on release past the threshold.
// A queue redraw, cancellation or page switch always abandons the drag.
static void ib_cancel_swipe(void) {
    if (ib.swipe_row) {
        GtkWidget *stack=gtk_bin_get_child(GTK_BIN(ib.swipe_row));
        gtk_stack_set_visible_child_name(GTK_STACK(stack),"row");
        gtk_widget_set_has_tooltip(ib.swipe_row,TRUE);
        gtk_widget_set_name(ib.swipe_row,ib.selected==ib.swipe_id ? "ib-selected" : "ib-row");
    }
    ib.swipe_row=NULL;
    ib.swipe_id=0;
    ib.swipe_armed=FALSE;
}
static void ib_drag_cancel(GtkGesture *gesture,GdkEventSequence *sequence,gpointer unused) {
    ib_cancel_swipe();
}
static void ib_drag_begin(GtkGestureDrag *drag,double x,double y,gpointer unused) {
    ib_cancel_swipe();
    if (ib.busy) return;
    for (guint n=0; n<ib.buttons->len; n++) {
        GtkWidget *b=g_ptr_array_index(ib.buttons,n);
        int px,py;
        if (gtk_widget_translate_coordinates(ib.list,b,x,y,&px,&py) && px>=0 && py>=0 &&
            px<gtk_widget_get_allocated_width(b) && py<gtk_widget_get_allocated_height(b)) {
            ib.swipe_id=intfield(g_ptr_array_index(ib.shown,n),"id");
            ib.swipe_row=b;
            break;
        }
    }
}
static json_object *ib_drag_item(void) {
    if (!ib.swipe_row || ib.busy || !gtk_widget_get_mapped(ib.swipe_row)) return NULL;
    for (guint n=0; n<ib.shown->len; n++) {
        json_object *item=g_ptr_array_index(ib.shown,n);
        if (intfield(item,"id")==ib.swipe_id) return item;
    }
    return NULL;
}
static void ib_drag_move(GtkGestureDrag *drag,double dx,double dy,gpointer unused) {
    json_object *item=ib_drag_item();
    if (!item) return;
    if (!ib.swipe_armed) {
        if (ABS(dy)>12 && ABS(dy)>=ABS(dx)) {
            ib_cancel_swipe();
            gtk_gesture_set_state(GTK_GESTURE(drag),GTK_EVENT_SEQUENCE_DENIED);
            return;
        }
        if (ABS(dx)<12 || ABS(dx)<ABS(dy)*1.5) return;
        if (!gtk_gesture_set_state(GTK_GESTURE(drag),GTK_EVENT_SEQUENCE_CLAIMED)) return;
        ib.swipe_armed=TRUE;
        gtk_widget_set_has_tooltip(ib.swipe_row,FALSE);
    }
    json_object *answer=dx>0 ? ib_default(item) : NULL;
    gboolean ack=ib_tab(item)==2;
    const char *what=dx<0 ? "Later · tomorrow" : answer ? json_object_get_string(answer) :
        ack ? (ed_is(item,"kind","notice") ? "Got it" : "No objections") : ib_explicit(item) ? "Open to answer" : "Nothing recommended";
    gboolean ready=(dx<0 || ack || answer) && ABS(dx)>90 && ABS(dx)>ABS(dy)*1.5;
    GtkStack *stack=GTK_STACK(gtk_bin_get_child(GTK_BIN(ib.swipe_row)));
    GtkLabel *hint=GTK_LABEL(gtk_stack_get_child_by_name(stack,"hint"));
    g_autofree char *text=g_strdup_printf("%s    %s",dx<0 ? "←" : "→",what);
    gtk_label_set_text(hint,text);
    gtk_stack_set_visible_child_name(stack,"hint");
    gtk_widget_set_name(ib.swipe_row,!ready ? "ib-swipe" : dx<0 ? "ib-later" : "ib-confirm");
    json_object_put(answer);
}
static void ib_drag_end(GtkGestureDrag *drag,double dx,double dy,gpointer unused) {
    json_object *item=ib_drag_item();
    gboolean commit=ib.swipe_armed && item && ABS(dx)>90 && ABS(dx)>ABS(dy)*1.5;
    int id=ib.swipe_id;
    ib_cancel_swipe();
    if (!commit) return;
    if (dx<0) {
        json_object *body=json_object_new_object();
        ed_set(body,"until","tomorrow");
        ib_post(id,"/defer",body);
    } else if (ib_tab(item)==2) ib_post(id,"/ack",json_object_new_object());
    else ib_answer_mode(id,ib_default(item),FALSE,TRUE);
}
static void ib_row_click(GtkWidget *button,gpointer at) { ib_select(GPOINTER_TO_INT(at)); }
static void ib_row(json_object *i) {
    GtkWidget *b=pack(ib.list,gtk_button_new(),FALSE);
    gtk_widget_set_name(b,"ib-row");
    GtkWidget *row=gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
    GtkWidget *stack=gtk_stack_new();
    gtk_container_add(GTK_CONTAINER(b),stack);
    gtk_stack_add_named(GTK_STACK(stack),row,"row");
    GtkWidget *hint=gtk_label_new("");
    gtk_label_set_ellipsize(GTK_LABEL(hint),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(hint),1);
    gtk_stack_add_named(GTK_STACK(stack),hint,"hint");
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
    if (!ib_tab(i)) {
        g_autofree char *rec=ed_lines(i,"recommended");
        if (*rec) g_string_append_printf(meta," · recommends %s",rec);
    }
    if (!ib_explicit(i) && *strfield(i,"decide_by")) g_string_append_printf(meta," · due %.10s",strfield(i,"decide_by"));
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
static gboolean ib_in_project(json_object *item) {
    return ib.slug ? ed_is(item,"project",ib.slug) : nav_in_group(strfield(item,"project"));
}
static void ib_layout(void) {
    ib_cancel_swipe();
    ib.changing=TRUE;
    ib_clear(ib.list);
    g_ptr_array_set_size(ib.shown,0);
    g_ptr_array_set_size(ib.buttons,0);
    json_object *items=IB_FIELD(ib.queue,"items"), *later=IB_FIELD(ib.queue,"deferred");
    int counts[4]={0}, groups[5]={0}, recommended=0, deferred=0;
    for (size_t n=0; n<ed_count(items); n++) {
        json_object *i=ed_at(items,n);
        if (ib_in_project(i) && !ed_is(i,"kind","notice")) {
            counts[ib_tab(i)]++;
            counts[IB_ALL]++;
        }
    }
    if (!ib.initial) { ib.tab=IB_ALL; ib.initial=TRUE; }
    for (size_t n=0; n<ed_count(items); n++) {
        json_object *i=ed_at(items,n);
        if (!ib_matches(i) || !ib_in_project(i)) continue;
        groups[ib_group(i)]++;
        json_object *rec=ib_default(i);
        if (rec) { recommended++; json_object_put(rec); }
    }
    for (int n=0; n<4; n++) {
        g_autofree char *text=g_strdup_printf("%s  %d",ib_tabs[n],counts[n]);
        gtk_button_set_label(GTK_BUTTON(ib.tabs[n]),text);
        gtk_widget_set_name(ib.tabs[n],n==ib.tab ? "ib-on" : "ib-tab");
    }
    const char *heads[]={"Unblocks work",ib.tab==IB_ALL ? "Other actions" : ib.tab==1 ? "On your phone" : !ib.tab ? "Decide" : "Reviews",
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
        } else if (k==0 || k==2 || groups[k]!=counts[ib.tab]) {
            g_autofree char *s=g_utf8_strup(heads[k],-1);
            ib_label(ib.list,s,"ib-heading",1,FALSE);
        }
        for (size_t n=0; n<ed_count(items); n++) {
            json_object *i=ed_at(items,n);
            if (ib_matches(i) && ib_in_project(i) && ib_group(i)==k) ib_row(i);
        }
    }
    const char *date="";
    for (size_t n=0; n<ed_count(later); n++) {
        json_object *d=ed_at(later,n);
        if (!ib_matches(d) || !ib_in_project(d) || ed_is(d,"kind","notice")) continue;
        if (!deferred++) date=strfield(d,"until");
    }
    if (deferred) {
        g_autofree char *s=g_strdup_printf("%d deferred · next back %.10s",deferred,date);
        ib_label(ib.list,s,"ib-heading",1,FALSE);
    }
    g_autofree char *accept=g_strdup_printf("Accept %d recommendations",recommended);
    gtk_button_set_label(GTK_BUTTON(ib.accept),accept);
    gtk_widget_set_visible(ib.accept,ib.tab==0 && recommended>1);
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
    int total=0;
    for (size_t n=0; n<ed_count(items); n++)
        if (nav_in_group(strfield(ed_at(items,n),"project")) && !ed_is(ed_at(items,n),"kind","notice")) total++;
    g_autofree char *all=g_strdup_printf("All projects  (%d)",total);
    gtk_combo_box_text_append(c,"",all);
    for (size_t n=0; n<ed_count(projects); n++) {
        json_object *p=ed_at(projects,n);
        const char *slug=strfield(p,"slug");
        if (!nav_in_group(slug) && g_strcmp0(ib.slug,slug)) continue;
        int count=0;
        gboolean present=FALSE;
        for (size_t j=0; j<ed_count(items); j++) if (ed_is(ed_at(items,j),"project",slug)) {
            present=TRUE;
            if (!ed_is(ed_at(items,j),"kind","notice")) count++;
        }
        if (!present && g_strcmp0(ib.slug,slug)) continue;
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
static void ib_strip(void) {
    ib_clear(ib.strip);
    json_object *done=IB_FIELD(ib.catchup,"done");
    int count=0,pics=0;
    GtkWidget *line=gtk_box_new(GTK_ORIENTATION_HORIZONTAL,4);
    gtk_container_add(GTK_CONTAINER(ib.strip),line);
    for (size_t n=0; n<ed_count(done); n++) {
        json_object *row=ed_at(done,n), *images=IB_FIELD(row,"pics");
        if (!nav_in_group(strfield(row,"project"))) continue;
        count++;
        if (pics<3 && ed_count(images)) {
            pack(line,preview_image(intfield(ed_at(images,0),"id"),33,36,TRUE),FALSE);
            pics++;
        }
    }
    GtkWidget *summary=group(line,"ib-summary",GTK_ORIENTATION_VERTICAL,1,TRUE);
    g_autofree char *title=g_strdup_printf("%d finished",count);
    ib_label(summary,title,"ib-prompt",1,FALSE);
    g_autofree char *when=av_time(strfield(ib.catchup,"since"),FALSE);
    g_autofree char *since=g_strdup_printf("since %s",when);
    ib_label(summary,since,"ib-caption",1,FALSE);
    ib_label(line,"Catch up","ib-prompt",0,FALSE);
    gtk_widget_show_all(line);
    gtk_widget_set_visible(ib.strip,count>0);
}
static void inbox_view_scope(void) {
    if (!ib.view) return;
    g_clear_pointer(&ib.slug,g_free);
    ib.at=0;
    ib.initial=FALSE;
    ib.sweep=FALSE;
    ib_filters();
    ib_strip();
    ib_layout();
}
static void inbox_view_project(const char *slug) {
    g_autofree char *project=g_strdup(slug);
    nav_inbox(2);
    if (!ib.view || !gtk_widget_get_mapped(ib.view)) return;
    g_free(ib.slug);
    ib.slug=g_steal_pointer(&project);
    ib.initial=ib.focus_mode=ib.sweep=FALSE;
    ib.at=0;
    ib_filters();
    ib_layout();
}
static void ib_load(void) {
    if (!board_data || !ib.view || ib.batch || (ib.busy && !ib.awaiting)) return;
    g_autofree char *tag=g_strdup_printf("inbox:queue:%u",++ib.serial);
    request_api(tag,"GET",ib.all ? "/api/queue?all=1" : "/api/queue",NULL);
    g_autofree char *summary=g_strdup_printf("inbox:catch:%u",ib.serial);
    request_api(summary,"GET","/api/catchup",NULL);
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
        if (!ok && data && choose_computer(window,tag,data)) return;
        if (ok) {
            if (!ib.batch && !strcmp(ib.operation,"/answer")) {
                if (ib.undo_timeout) g_source_remove(ib.undo_timeout);
                ib.undo_id=ib.saving;
                gtk_widget_show(ib.undo);
                ib.undo_timeout=g_timeout_add_seconds(15,ib_hide_undo,NULL);
            } else if (!strcmp(ib.operation,"/reopen")) {
                ib.selected=ib.saving;
                if (ib.undo_timeout) g_source_remove(ib.undo_timeout);
                ib_hide_undo(NULL);
            }
            if (ib.submitted && ib.selected==ib.saving && ib.reply) {
                gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(ib.reply)),"",-1);
                gtk_combo_box_set_active(GTK_COMBO_BOX(ib.mode),0);
            }
            if (strcmp(ib.operation,"/defer")) g_hash_table_remove(ib.drafts,GINT_TO_POINTER(ib.saving));
        }
        gboolean retry=!ok && ib.submitted && ib.saving==ib.selected;
        ib.submitted=FALSE;
        if (ok && ib.batch && ++ib.batch_at<(int)ed_count(ib.batch)) {
            json_object *next=ed_at(ib.batch,ib.batch_at);
            ib_answer_mode(intfield(next,"id"),json_object_get(IB_FIELD(next,"answer")),FALSE,TRUE);
            return;
        }
        json_object_put(ib.batch);
        ib.batch=NULL;
        // Keep actions locked through the next queue read. The old row may
        // still be visible after a successful write, especially over a WAN.
        ib.awaiting=ib.busy=ok;
        gtk_widget_set_sensitive(ib.view,!ok);
        if (retry && ib.reply && gtk_widget_get_mapped(ib.view)) gtk_widget_grab_focus(ib.reply);
        feedback(ok ? "Saved." : error);
        ib_load();
    } else if (g_str_has_prefix(tag,"inbox:queue:") && g_ascii_strtoull(tag+12,NULL,10)==ib.serial) {
        if (ib.awaiting) {
            ib.awaiting=ib.busy=FALSE;
            gtk_widget_set_sensitive(ib.view,TRUE);
        }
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
        gboolean writing=ib.reply && gtk_widget_has_focus(ib.reply);
        int was=ib.selected;
        int caret=0;
        if (writing) {
            GtkTextBuffer *buf=gtk_text_view_get_buffer(GTK_TEXT_VIEW(ib.reply));
            GtkTextIter pos;
            gtk_text_buffer_get_iter_at_mark(buf,&pos,gtk_text_buffer_get_insert(buf));
            caret=gtk_text_iter_get_offset(&pos);
        }
        json_object_put(ib.queue);
        ib.queue=json_object_get(data);
        json_object_put(ib.detail);
        ib.detail=NULL;
        ib_filters();
        ib_layout();
        if (writing && ib.selected==was && ib.reply) {
            GtkTextBuffer *buf=gtk_text_view_get_buffer(GTK_TEXT_VIEW(ib.reply));
            GtkTextIter pos;
            gtk_text_buffer_get_iter_at_offset(buf,&pos,caret);
            gtk_text_buffer_place_cursor(buf,&pos);
            gtk_widget_grab_focus(ib.reply);
        }
    } else if (g_str_has_prefix(tag,"inbox:catch:") && g_ascii_strtoull(tag+12,NULL,10)==ib.serial) {
        if (ok && !json_object_equal(ib.catchup,data)) {
            json_object_put(ib.catchup);
            ib.catchup=json_object_get(data);
            ib_strip();
        }
    } else if (g_str_has_prefix(tag,"inbox:item:") && g_ascii_strtoull(tag+11,NULL,10)==ib.generation) {
        if (ok && intfield(data,"id")==ib.selected && ib.aux) {
            if (ib.detail && json_object_equal(ib.detail,data)) return;
            json_object_put(ib.detail);
            ib.detail=json_object_get(data);
            if (IB_FIELD(data,"body")) ib_render_brief(strfield(data,"body"));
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
    if (ib.reply && f==ib.reply) {
        if (k->keyval==GDK_KEY_Escape) {
            if (ib.focus_mode) gtk_widget_grab_focus(ib.focus);
            else if (ib_current()) gtk_widget_grab_focus(g_ptr_array_index(ib.buttons,ib.at));
            return TRUE;
        }
        if (k->keyval==GDK_KEY_Return || k->keyval==GDK_KEY_KP_Enter) {
            if (ib.held!=k->keyval) { ib.held=k->keyval; ib_reply_send(); }
            return TRUE;
        }
    }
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
    int tab=ib_tab(ib_current());
    // Holding Enter or a choice number must never settle the next item.
    if (code==GDK_KEY_Return || code==GDK_KEY_m || code==GDK_KEY_a || (code>=GDK_KEY_1 && code<=GDK_KEY_9)) {
        if (ib.held==code) return TRUE;
        ib.held=code;
    }
    if (code>=GDK_KEY_1 && code<=GDK_KEY_9 && code-GDK_KEY_1<ib.choices->len) {
        gtk_button_clicked(GTK_BUTTON(g_ptr_array_index(ib.choices,code-GDK_KEY_1)));
        return TRUE;
    }
    switch (code) {
        case GDK_KEY_b:
            if (ib.fold) gtk_expander_set_expanded(GTK_EXPANDER(ib.fold),!gtk_expander_get_expanded(GTK_EXPANDER(ib.fold)));
            break;
        case GDK_KEY_o: ib_write(!tab ? "answer" : tab==2 ? "object" : "notes"); break;
        case GDK_KEY_a: if (tab==2) ib_action(NULL,"ack"); break;
        case GDK_KEY_m: if (tab==1) ib_action(NULL,"done"); break;
        case GDK_KEY_e: ib_action(NULL,"edit"); break;
        case GDK_KEY_x: ib_action(NULL,"dropped"); break;
        case GDK_KEY_d: ib_action(NULL,"defer"); break;
        case GDK_KEY_g: ib_action(NULL,"give-back"); break;
        case GDK_KEY_r: ib_action(NULL,"open"); break;
        case GDK_KEY_Return:
            if (GTK_IS_EXPANDER(f) || (GTK_IS_BUTTON(f) && !gtk_widget_is_ancestor(f,ib.list))) return FALSE;
            IbDraft *draft=ib_draft(ib.selected,FALSE);
            if (draft && draft->text && *draft->text) ib_write(NULL);
            else if (tab==2) ib_action(NULL,"ack");
            else if (!tab && !ib_explicit(ib_current()) && ib.choices->len && ed_is(ib_current(),"pick","many")) ib_submit_ticks(TRUE);
            else if (!tab) {
                json_object *answer=ib_default(ib_current());
                if (answer) ib_answer_mode(ib.selected,answer,ib_run(),TRUE);
                else feedback("Choose an option or press O to write an answer.");
            }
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
    ib.drafts=g_hash_table_new_full(g_direct_hash,g_direct_equal,NULL,ib_forget);
    ib.buttons=g_ptr_array_new();
    ib.choices=g_ptr_array_new();
    ib.folded[4]=TRUE;
    g_signal_connect(window,"key-release-event",G_CALLBACK(ib_key_up),NULL);
    if (shell.prefs) {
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
    ib.strip=pack(top,gtk_button_new(),TRUE);
    gtk_widget_set_name(ib.strip,"ib-strip");
    gtk_widget_set_no_show_all(ib.strip,TRUE);
    g_signal_connect(ib.strip,"clicked",G_CALLBACK(ib_action),"catch");
    ib_button(head,"Start next…","ib-link","plan");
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
    for (int pos=0; pos<4; pos++) {
        int n=(pos+IB_ALL)%4;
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
    GtkGesture *drag=gtk_gesture_drag_new(ib.list);
    gtk_event_controller_set_propagation_phase(GTK_EVENT_CONTROLLER(drag),GTK_PHASE_CAPTURE);
    g_signal_connect(drag,"drag-begin",G_CALLBACK(ib_drag_begin),NULL);
    g_signal_connect(drag,"drag-update",G_CALLBACK(ib_drag_move),NULL);
    g_signal_connect(drag,"drag-end",G_CALLBACK(ib_drag_end),NULL);
    g_signal_connect(drag,"cancel",G_CALLBACK(ib_drag_cancel),NULL);
    g_signal_connect_swapped(ib.list,"unmap",G_CALLBACK(ib_cancel_swipe),NULL);
    g_object_set_data_full(G_OBJECT(ib.list),"ib-drag",drag,g_object_unref);
    GtkWidget *pane=group(ib.view,"ib-pane",GTK_ORIENTATION_VERTICAL,0,TRUE);
    GtkWidget *nav=group(pane,"ib-nav",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
    ib.position=ib_label(nav,"","ib-caption",1,TRUE);
    ib.undo=ib_button(nav,"Undo answer","ib-tool","undo");
    gtk_widget_set_no_show_all(ib.undo,TRUE);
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
