// Included by gtk.c. Keep one item detail in memory and fetch pictures only on demand.
// A modal editor works on its original snapshot and PATCHes only changed fields.
#pragma once
#include <glib/gstdio.h>

static GtkWidget *ed_box;
static json_object *ed_item, *ed_runs;
static guint ed_generation;
static int ed_id;
static void editor_refresh(void);
static void ed_render(void);

static gboolean ed_is(json_object *obj, const char *key, const char *value) {
    return !strcmp(strfield(obj, key), value);
}
static size_t ed_count(json_object *a) {
    return json_object_is_type(a, json_type_array) ? json_object_array_length(a) : 0;
}
static json_object *ed_at(json_object *a, size_t i) {
    return i < ed_count(a) ? json_object_array_get_idx(a, i) : NULL;
}
static json_object *ed_list(json_object *item, const char *key) {
    json_object *a = json_object_object_get(item, key);
    if (json_object_is_type(a, json_type_array)) return json_object_get(a);
    return json_tokener_parse(strfield(item, key));
}
static void ed_set(json_object *body, const char *key, const char *value) {
    json_object_object_add(body, key, json_object_new_string(value));
}
static void ed_call(int id, const char *method, const char *suffix, json_object *body) {
    g_autofree char *path = g_strdup_printf("/api/items/%d%s", id, suffix);
    request_api("edit:save", method, path, body);
}
static void ed_send(int id, const char *suffix, const char *key, const char *value) {
    json_object *body = json_object_new_object();
    if (key) ed_set(body, key, value);
    ed_call(id, *suffix ? "POST" : "PATCH", suffix, body);
}
static GtkWidget *ed_line(GtkWidget *box, const char *text, const char *name) {
    GtkWidget *l = pack(box, gtk_label_new(text), FALSE);
    gtk_label_set_line_wrap(GTK_LABEL(l), TRUE);
    gtk_label_set_line_wrap_mode(GTK_LABEL(l), PANGO_WRAP_WORD_CHAR);
    gtk_label_set_max_width_chars(GTK_LABEL(l), 38);
    gtk_label_set_xalign(GTK_LABEL(l), 0);
    gtk_widget_set_name(l, name);
    return l;
}
static GtkWidget *ed_dialog(const char *title, const char *ok, GtkWidget **content) {
    GtkWidget *d = gtk_dialog_new_with_buttons(title, GTK_WINDOW(window), GTK_DIALOG_MODAL,
        ok ? "Cancel" : "Close", GTK_RESPONSE_CANCEL, NULL);
    if (dark) gtk_style_context_add_class(gtk_widget_get_style_context(d), "dark");
    if (ok) {
        GtkWidget *save = gtk_dialog_add_button(GTK_DIALOG(d), ok, GTK_RESPONSE_OK);
        gtk_style_context_add_class(gtk_widget_get_style_context(save),"suggested-action");
        gtk_dialog_set_default_response(GTK_DIALOG(d), GTK_RESPONSE_OK);
    }
    gtk_window_set_default_size(GTK_WINDOW(d), 520, -1);
    g_signal_connect_object(window,"destroy",G_CALLBACK(gtk_widget_hide),d,G_CONNECT_SWAPPED);
    *content = group(gtk_dialog_get_content_area(GTK_DIALOG(d)), "editor", GTK_ORIENTATION_VERTICAL, 9, TRUE);
    gtk_container_set_border_width(GTK_CONTAINER(*content), 16);
    return d;
}
static int ed_show(GtkWidget *dialog) {
    gtk_widget_show_all(dialog);
    return gtk_dialog_run(GTK_DIALOG(dialog));
}
// Keep the editor open while the server validates the draft. The nested GTK
// loop still drains the connection. Only called from user-initiated dialogs,
// never from a reply handler (which already owns the input channel).
static GtkWidget *ed_saving, *ed_error;
static gboolean ed_submit(GtkWidget *d, GtkWidget *err, const char *method, const char *path, json_object *body) {
    GtkWidget *focused = gtk_window_get_focus(GTK_WINDOW(d));
    ed_saving = d;
    ed_error = err;
    gtk_label_set_text(GTK_LABEL(err),"Saving…");
    gtk_widget_set_sensitive(d,FALSE);
    request_api(!strcmp(path,"/api/items") ? "edit:create" : "edit:submit",method,path,body);
    int response = gtk_dialog_run(GTK_DIALOG(d));
    gtk_widget_set_sensitive(d,TRUE);
    if (focused) gtk_widget_grab_focus(focused);
    ed_saving = ed_error = NULL;
    return response == GTK_RESPONSE_APPLY || response == GTK_RESPONSE_NONE;
}
static gboolean ed_confirm(GtkWidget *parent, const char *text, const char *yes) {
    GtkWidget *d = gtk_message_dialog_new(GTK_WINDOW(parent), GTK_DIALOG_MODAL, GTK_MESSAGE_QUESTION,
        GTK_BUTTONS_CANCEL, "%s", text);
    gtk_dialog_add_button(GTK_DIALOG(d), yes, GTK_RESPONSE_OK);
    gtk_dialog_set_default_response(GTK_DIALOG(d), GTK_RESPONSE_CANCEL);
    gboolean ok = ed_show(d) == GTK_RESPONSE_OK;
    gtk_widget_destroy(d);
    return ok;
}
static GtkWidget *ed_entry(GtkWidget *box, const char *hint, const char *initial) {
    GtkWidget *e = pack(box, gtk_entry_new(), TRUE);
    gtk_entry_set_placeholder_text(GTK_ENTRY(e), hint);
    gtk_entry_set_text(GTK_ENTRY(e), initial);
    return e;
}
static GtkWidget *ed_text(GtkWidget *box, const char *initial, int height) {
    GtkWidget *scroll = pack(box, gtk_scrolled_window_new(NULL, NULL), TRUE);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll), GTK_POLICY_NEVER, GTK_POLICY_AUTOMATIC);
    gtk_scrolled_window_set_shadow_type(GTK_SCROLLED_WINDOW(scroll), GTK_SHADOW_IN);
    gtk_widget_set_size_request(scroll, -1, height);
    GtkWidget *w = gtk_text_view_new();
    gtk_text_view_set_wrap_mode(GTK_TEXT_VIEW(w), GTK_WRAP_WORD_CHAR);
    gtk_container_set_border_width(GTK_CONTAINER(w), 9);
    gtk_text_buffer_set_text(gtk_text_view_get_buffer(GTK_TEXT_VIEW(w)), initial, -1);
    gtk_container_add(GTK_CONTAINER(scroll), w);
    return w;
}
static char *ed_value(GtkWidget *w) {
    if (GTK_IS_COMBO_BOX(w)) {
        const char *s = gtk_combo_box_get_active_id(GTK_COMBO_BOX(w));
        return g_strdup(s ? s : "");
    }
    if (GTK_IS_ENTRY(w)) return g_strdup(gtk_entry_get_text(GTK_ENTRY(w)));
    GtkTextIter start, end;
    GtkTextBuffer *b = gtk_text_view_get_buffer(GTK_TEXT_VIEW(w));
    gtk_text_buffer_get_bounds(b, &start, &end);
    return gtk_text_buffer_get_text(b, &start, &end, FALSE);
}
static GtkWidget *ed_row(GtkWidget *box, const char *title) {
    GtkWidget *row = group(box, "field", GTK_ORIENTATION_HORIZONTAL, 12, FALSE);
    GtkWidget *l = ed_line(row, title, "reference");
    gtk_widget_set_size_request(l, 104, -1);
    return row;
}
// Values and their labels are alternating strings, terminated by NULL.
static GtkWidget *ed_choice(GtkWidget *box, const char *label, const char *initial, const char **pairs) {
    GtkWidget *w = pack(ed_row(box, label), gtk_combo_box_text_new(), TRUE);
    GList *cells = gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(w));
    g_object_set(cells->data, "ellipsize", PANGO_ELLIPSIZE_END, "width-chars", 22, NULL);
    g_list_free(cells);
    for (int i = 0; pairs && pairs[i]; i += 2)
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(w), pairs[i], pairs[i+1]);
    if (pairs && !gtk_combo_box_set_active_id(GTK_COMBO_BOX(w), initial))
        gtk_combo_box_set_active(GTK_COMBO_BOX(w), 0);
    return w;
}
static GtkWidget *ed_page(GtkWidget *tabs, const char *name) {
    GtkWidget *p = gtk_box_new(GTK_ORIENTATION_VERTICAL, 9);
    gtk_container_set_border_width(GTK_CONTAINER(p), 14);
    gtk_notebook_append_page(GTK_NOTEBOOK(tabs), p, gtk_label_new(name));
    return p;
}
static char *ed_lines(json_object *item, const char *field) {
    json_object *a = ed_list(item, field);
    GString *s = g_string_new(NULL);
    for (size_t i = 0; i < ed_count(a); ++i) {
        if (i) g_string_append_c(s, '\n');
        g_string_append(s, json_object_get_string(ed_at(a,i)));
    }
    json_object_put(a);
    return g_string_free(s, FALSE);
}
static json_object *ed_options(const char *text) {
    json_object *a = json_object_new_array();
    g_auto(GStrv) lines = g_strsplit(text, "\n", -1);
    for (char **s = lines; *s; ++s)
        if (*g_strstrip(*s)) json_object_array_add(a, json_object_new_string(*s));
    return a;
}
static void ed_goals(GtkComboBox *project, GtkComboBoxText *goal) {
    const char *slug = gtk_combo_box_get_active_id(project);
    json_object *goals = json_object_object_get(board_data,"goals");
    gtk_combo_box_text_remove_all(goal);
    gtk_combo_box_text_append(goal,"0","No goal");
    for (size_t i = 0; slug && i < ed_count(goals); ++i) {
        json_object *g = ed_at(goals,i);
        if (ed_is(g,"project",slug))
            gtk_combo_box_text_append(goal,strfield(g,"id"),strfield(g,"title"));
    }
    gtk_combo_box_set_active(GTK_COMBO_BOX(goal),0);
}
static gboolean ed_form(json_object *item) {
    gboolean saved = FALSE;
    int id = intfield(item, "id");
    GtkWidget *box, *d = ed_dialog(id ? "Edit item" : "New item", id ? "Save changes" : "Create item", &box);
    GtkWidget *title = ed_entry(box, "Title", strfield(item, "title"));
    gtk_entry_set_activates_default(GTK_ENTRY(title),TRUE);
    GtkWidget *tabs = pack(box, gtk_notebook_new(), TRUE);
    GtkWidget *p = ed_page(tabs, "Details");
    GtkWidget *project = ed_choice(p, "Project", "", NULL);
    json_object *projects = json_object_object_get(board_data, "projects");
    const char *slug = strfield(*strfield(item,"project") ? item : ed_item, "project");
    for (size_t n = 0; n < ed_count(projects); ++n) {
        json_object *pr = ed_at(projects,n);
        if (!*strfield(pr,"archived_at") || (id && ed_is(pr,"slug",slug)))
            gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(project), strfield(pr,"slug"), strfield(pr,"name"));
    }
    if (!gtk_combo_box_set_active_id(GTK_COMBO_BOX(project), slug)) {
        if (id) {
            gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(project), slug, slug);
            gtk_combo_box_set_active_id(GTK_COMBO_BOX(project), slug);
        } else gtk_combo_box_set_active(GTK_COMBO_BOX(project), 0);
    }
    GtkWidget *kind = ed_choice(p,"Kind",strfield(item,"kind"), (const char *[]){
        "task","Task","bug","Bug","idea","Idea","decision","Decision","review","Review",
        "notice","Notice","setup","Setup","check","Check",NULL});
    GtkWidget *owner = ed_choice(p,"Who acts",strfield(item,"owner"), (const char *[]){
        "","Board default","agent","Agent","kostas","Person",NULL} + (id ? 2 : 0));
    GtkWidget *priority = ed_choice(p,"Priority",strfield(item,"priority"), (const char *[]){
        "1","P1 · Launch blocker","2","P2 · Before launch","3","P3 · Later",NULL});
    gtk_combo_box_set_active(GTK_COMBO_BOX(priority), intfield(item,"priority") ? intfield(item,"priority")-1 : 1);
    ed_line(p, "Brief", "reference");
    GtkWidget *body = ed_text(p, strfield(item,"body"), 126);
    p = ed_page(tabs, "Assignment");
    GtkWidget *goal = ed_choice(p,"Goal","",NULL);
    ed_goals(GTK_COMBO_BOX(project), GTK_COMBO_BOX_TEXT(goal));
    if (intfield(item,"goal_id") && !gtk_combo_box_set_active_id(GTK_COMBO_BOX(goal),strfield(item,"goal_id"))) {
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(goal),strfield(item,"goal_id"),"Current goal");
        gtk_combo_box_set_active_id(GTK_COMBO_BOX(goal),strfield(item,"goal_id"));
    }
    g_signal_connect_object(project,"changed",G_CALLBACK(ed_goals),goal,0);
    GtkWidget *person = ed_choice(p,"For","",(const char *[]){"","Board owner","*","Anyone",NULL});
    const char *target = strfield(item,"for_person");
    json_object *people = json_object_object_get(board_data,"people");
    for (size_t n = 0; n < ed_count(people); ++n) {
        json_object *person_row = ed_at(people,n);
        if (!ed_is(person_row,"id","kostas"))
            gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(person),strfield(person_row,"id"),strfield(person_row,"name"));
    }
    if (*target && strcmp(target,"*") && !gtk_combo_box_set_active_id(GTK_COMBO_BOX(person),target))
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(person),target,strfield(item,"for_name"));
    gtk_combo_box_set_active_id(GTK_COMBO_BOX(person),target);
    GtkWidget *area = ed_entry(ed_row(p,"Area"), "Optional", strfield(item,"area"));
    GtkWidget *branch = ed_entry(ed_row(p,"Branch"), "Git branch", strfield(item,"branch"));
    GtkWidget *session = ed_entry(ed_row(p,"Session"), "Agent session", strfield(item,"session"));
    p = ed_page(tabs, "Decisions & reviews");
    GtkWidget *pick = ed_choice(p, "Decision", strfield(item,"pick"), (const char *[]){
        "one","Choose one","many","Choose several",NULL});
    GtkWidget *approval = ed_choice(p, "Approval", strfield(item,"approval"), (const char *[]){
        "explicit","Explicit answer","routine","Routine choice · timer allowed",NULL});
    gtk_widget_set_sensitive(approval,!intfield(board_data,"member"));
    g_autofree char *options = ed_lines(item,"options"), *rec = ed_lines(item,"recommended");
    ed_line(p, "Choices · one per line", "reference");
    GtkWidget *choices = ed_text(p, options, 80);
    ed_line(p, "Recommended choices · one per line", "reference");
    GtkWidget *recommended = ed_text(p, rec, 60);
    GtkWidget *fallback = ed_entry(ed_row(p,"Default"), "If unanswered", strfield(item,"default_answer"));
    GtkWidget *due = ed_entry(ed_row(p,"Deadline"), "YYYY-MM-DD or none", strfield(item,"decide_by"));
    GtkWidget *err = ed_line(box, "", "status");
    gtk_widget_grab_focus(title);
    while (ed_show(d) == GTK_RESPONSE_OK) {
        g_autofree char *name = ed_value(title), *selected = ed_value(project), *type = ed_value(kind);
        if (!*g_strstrip(name) || !*selected) {
            gtk_label_set_text(GTK_LABEL(err), "Choose a project and enter a title.");
            gtk_notebook_set_current_page(GTK_NOTEBOOK(tabs), 0);
            continue;
        }
        json_object *patch = json_object_new_object();
        struct {const char *key; GtkWidget *widget;} fields[] = {
            {"project",project},{"title",title},{"body",body},{"kind",kind},{"owner",owner},
            {"area",area},{"branch",branch},{"session",session},{"default_answer",fallback},
            {"decide_by",due},{"pick",pick},{"approval",approval},{"for_person",person}
        };
        for (size_t i = 0; i < G_N_ELEMENTS(fields); ++i) {
            const char *key = fields[i].key;
            g_autofree char *v = ed_value(fields[i].widget);
            if ((!strcmp(key,"pick") || !strcmp(key,"approval")) && strcmp(type,"decision")) continue;
            if (!strcmp(key,"approval") && intfield(board_data,"member")) continue;
            if (id ? !ed_is(item,key,v) : *v != 0) ed_set(patch,key,v);
        }
        int level = gtk_combo_box_get_active(GTK_COMBO_BOX(priority)) + 1;
        int goal_id = atoi(gtk_combo_box_get_active_id(GTK_COMBO_BOX(goal)));
        if (goal_id != (id ? intfield(item,"goal_id") : 0))
            json_object_object_add(patch,"goal_id",goal_id ? json_object_new_int(goal_id) : NULL);
        if (!id || level != intfield(item,"priority")) json_object_object_add(patch,"priority",json_object_new_int(level));
        if (!strcmp(type,"decision")) {
            g_autofree char *opts = ed_value(choices), *recs = ed_value(recommended);
            if (strcmp(opts,options)) json_object_object_add(patch,"options",ed_options(opts));
            if (strcmp(recs,rec)) json_object_object_add(patch,"recommended",ed_options(recs));
        }
        g_autofree char *path = id ? g_strdup_printf("/api/items/%d",id) : g_strdup("/api/items");
        if (ed_submit(d,err,id ? "PATCH" : "POST",path,patch)) { saved = TRUE; break; }
    }
    gtk_widget_destroy(d);
    return saved;
}
static void editor_new(void) {
    json_object *empty = json_object_new_object();
    if (nav_slug && *nav_slug) ed_set(empty,"project",nav_slug);
    ed_form(empty);
    json_object_put(empty);
}

static char *ed_prompt(const char *title, const char *action, const char *initial, gboolean optional,
                       const char *path, const char *key) {
    GtkWidget *box, *d = ed_dialog(title,action,&box);
    GtkWidget *text = ed_text(box, initial, 130);
    GtkWidget *err = ed_line(box,"","status");
    char *result = NULL;
    while (ed_show(d) == GTK_RESPONSE_OK) {
        result = ed_value(text);
        if (*g_strstrip(result) || optional) {
            if (!path) break;
            json_object *body = json_object_new_object();
            ed_set(body,key,result);
            g_clear_pointer(&result,g_free);
            if (ed_submit(d,err,"POST",path,body)) break;
            continue;
        }
        g_clear_pointer(&result, g_free);
        gtk_label_set_text(GTK_LABEL(err), "Enter a message first.");
    }
    gtk_widget_destroy(d);
    return result;
}
static void ed_answer(json_object *item, gboolean object) {
    GtkWidget *box, *d = ed_dialog(object ? "Raise an objection" : "Answer decision", "Submit", &box);
    ed_line(box, strfield(item,"title"), "status");
    gboolean many = ed_is(item,"pick","many");
    json_object *a = object ? NULL : ed_list(item,"options");
    g_autofree char *rec = ed_lines(item,"recommended");
    if (*rec && !object) {
        g_autofree char *hint = g_strdup_printf("Recommended · %s",rec);
        ed_line(box,hint,"reference");
    }
    GtkWidget *one = NULL;
    g_autoptr(GPtrArray) checks = g_ptr_array_new();
    if (many && ed_count(a)) {
        ed_line(box, "Choose any that apply. Leave all unchecked to select none.", "reference");
        GtkWidget *scroll = pack(box,gtk_scrolled_window_new(NULL,NULL),TRUE);
        gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll),GTK_POLICY_NEVER,GTK_POLICY_AUTOMATIC);
        gtk_widget_set_size_request(scroll,-1,MIN(185,40*(int)ed_count(a)));
        GtkWidget *list = gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
        gtk_container_add(GTK_CONTAINER(scroll),list);
        for (size_t i = 0; i < ed_count(a); ++i) {
            GtkWidget *c = pack(list,gtk_check_button_new_with_label(json_object_get_string(ed_at(a,i))),FALSE);
            GtkLabel *l = GTK_LABEL(gtk_bin_get_child(GTK_BIN(c)));
            gtk_label_set_line_wrap(l,TRUE);
            gtk_label_set_line_wrap_mode(l,PANGO_WRAP_WORD_CHAR);
            gtk_label_set_max_width_chars(l,38);
            g_ptr_array_add(checks,c);
        }
    } else if (ed_count(a)) {
        one = ed_choice(box,"Choice","",NULL);
        gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(one),"Write my own answer");
        for (size_t i = 0; i < ed_count(a); ++i)
            gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(one),json_object_get_string(ed_at(a,i)));
        gtk_combo_box_set_active(GTK_COMBO_BOX(one),0);
    }
    ed_line(box,object ? "What should change?" : ed_count(a) ? "Or write your own answer instead" : "Your answer","reference");
    GtkWidget *text = ed_text(box,"",90);
    GtkWidget *agent = pack(box,gtk_check_button_new_with_label("Also start an agent in the project folder"),FALSE);
    GtkWidget *err = ed_line(box,"","status");
    while (ed_show(d) == GTK_RESPONSE_OK) {
        g_autofree char *v = ed_value(text);
        json_object *answer;
        if (*g_strstrip(v)) answer = json_object_new_string(v);
        else if (checks->len) {
            answer = json_object_new_array();
            for (guint i = 0; i < checks->len; ++i)
                if (gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(g_ptr_array_index(checks,i))))
                    json_object_array_add(answer,json_object_get(ed_at(a,i)));
        } else if (one && gtk_combo_box_get_active(GTK_COMBO_BOX(one)) > 0) {
            answer = json_object_get(ed_at(a,gtk_combo_box_get_active(GTK_COMBO_BOX(one))-1));
        } else {
            gtk_label_set_text(GTK_LABEL(err),"An answer is required.");
            continue;
        }
        gboolean run = gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(agent));
        json_object *b = json_object_new_object();
        json_object_object_add(b,object ? (run ? "object" : "text") : "answer",answer);
        int id = intfield(item,"id");
        if (run) json_object_object_add(b,"item",json_object_new_int(id));
        g_autofree char *path = run ? g_strdup("/api/runs") :
            g_strdup_printf("/api/items/%d/%s",id,object ? "object" : "answer");
        if (ed_submit(d,err,"POST",path,b)) break;
    }
    json_object_put(a);
    gtk_widget_destroy(d);
}

static void ed_attach(int id, const char *suffix) {
    GtkWidget *f = gtk_file_chooser_dialog_new("Attach a picture",GTK_WINDOW(window),GTK_FILE_CHOOSER_ACTION_OPEN,
        "Cancel",GTK_RESPONSE_CANCEL,"Open",GTK_RESPONSE_OK,NULL);
    GtkFileFilter *filter = gtk_file_filter_new();
    gtk_file_filter_add_mime_type(filter,"image/*");
    gtk_file_filter_set_name(filter,"Pictures");
    gtk_file_chooser_add_filter(GTK_FILE_CHOOSER(f),filter);
    g_autofree char *path = ed_show(f) == GTK_RESPONSE_OK ? gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(f)) : NULL;
    gtk_widget_destroy(f);
    if (!path) return;
    GStatBuf file;
    if (g_stat(path,&file) || !S_ISREG(file.st_mode) || file.st_size > 20*1024*1024) {
        feedback("Choose a picture up to 20 MB.");
        return;
    }
    g_autofree char *caption = !strcmp(suffix,"/images") ? ed_prompt("Picture caption","Attach","",TRUE,NULL,NULL) : g_strdup("");
    if (!caption) return;
    g_autofree char *bytes = NULL;
    gsize len;
    if (!g_file_get_contents(path,&bytes,&len,NULL)) { feedback("Could not read the file."); return; }
    g_autofree char *data = g_base64_encode((const guchar *)bytes,len);
    json_object *body = json_object_new_object();
    ed_set(body,"caption",caption);
    ed_set(body,"data",data);
    ed_call(id,"POST",suffix,body);
}
static void ed_picture(json_object *image, json_object *data) {
    gsize n = 0;
    g_autofree guchar *raw = g_base64_decode(json_object_get_string(data),&n);
    g_autoptr(GInputStream) in = g_memory_input_stream_new_from_data(raw,n,NULL);
    g_autoptr(GdkPixbuf) pix = gdk_pixbuf_new_from_stream_at_scale(in,
        MAX(380, gtk_widget_get_allocated_width(window)-120), MAX(250,gtk_widget_get_allocated_height(window)-210),
        TRUE,NULL,NULL);
    if (!pix) { feedback("Could not decode this picture."); return; }
    GtkWidget *box, *d = ed_dialog("Picture","Save caption",&box);
    pack(box,gtk_image_new_from_pixbuf(pix),TRUE);
    GtkWidget *caption = ed_entry(box,"Caption",strfield(image,"caption"));
    gtk_dialog_add_button(GTK_DIALOG(d),"Remove…",1);
    int response = ed_show(d);
    g_autofree char *path = g_strdup_printf("/api/images/%d",intfield(image,"id"));
    if (response == GTK_RESPONSE_OK) {
        json_object *b = json_object_new_object();
        ed_set(b,"caption",gtk_entry_get_text(GTK_ENTRY(caption)));
        request_api("edit:save","PATCH",path,b);
    } else if (response == 1 && ed_confirm(d,"Remove this picture from the item?","Remove")) {
        request_api("edit:save","DELETE",path,NULL);
    }
    gtk_widget_destroy(d);
}

static void ed_agent(json_object *item, const char *action, json_object *run) {
    if (!strcmp(action,"start") || !strcmp(action,"explain")) {
        gboolean explain = !strcmp(action,"explain");
        gboolean transfer = ed_is(item,"kind","idea") || !ed_is(item,"owner","agent");
        if (!ed_confirm(window,explain ? "Start an agent to explain this item?" :
            transfer ? "Hand this item to an agent and start work in the project folder?" :
            "Start an agent in the project folder on this item?", "Start agent")) return;
        json_object *b = json_object_new_object();
        json_object_object_add(b,"item",json_object_new_int(intfield(item,"id")));
        if (explain || transfer) json_object_object_add(b,explain ? "explain" : "take",json_object_new_boolean(TRUE));
        request_api("edit:save","POST","/api/runs",b);
        return;
    }
    if (!run) return;
    g_autofree char *path = g_strdup_printf("/api/runs/%d/%s",intfield(run,"id"),action);
    if (!strcmp(action,"stop")) {
        if (ed_confirm(window,"Stop this agent? Work already done stays in the project.","Stop agent"))
            request_api("edit:save","POST",path,json_object_new_object());
    } else {
        ed_prompt("Message to the agent",!strcmp(action,"tell") ? "Send" : "Continue session","",FALSE,path,"message");
    }
}

// A step is saved to the board before advancing, so another device can resume the same check.
static void ed_check(json_object *data) {
    json_object *steps = json_object_object_get(data,"steps"), *results = json_object_object_get(data,"results");
    int count = ed_count(steps), id = intfield(json_object_object_get(data,"item"),"id");
    if (!count || count != (int)ed_count(results) || !id) { feedback("No check steps available."); return; }
    int at = -1, failed = 0;
    for (int n = 0; n < count; ++n) {
        json_object *r = ed_at(results,n);
        if (!*strfield(r,"result") && at == -1) at = n;
        if (ed_is(r,"result","fail")) ++failed;
    }
    gboolean complete = at < 0;
    if (complete) at = count-1;
    while (TRUE) {
        json_object *step = ed_at(steps,at), *result = ed_at(results,at);
        g_autofree char *title = g_strdup_printf("Check · %d of %d",at+1,count);
        GtkWidget *box, *d = ed_dialog(title,complete ? "Finish…" : NULL,&box);
        ed_line(box,strfield(step,"title"),"status");
        if (*strfield(step,"detail")) {
            GtkWidget *detail = ed_text(box,strfield(step,"detail"),95);
            gtk_text_view_set_editable(GTK_TEXT_VIEW(detail),FALSE);
        }
        GtkWidget *status = ed_choice(box,"Result",strfield(result,"result"),
            (const char *[]){"","Not tried","pass","Pass","fail","Fail",NULL});
        ed_line(box,"Describe what went wrong or attach a picture if the step failed.","reference");
        GtkWidget *words = ed_text(box,strfield(result,"words"),92);
        size_t photos = ed_count(json_object_object_get(result,"images"));
        g_autofree char *hint = photos ? g_strdup_printf("Attached pictures · %zu", photos) : g_strdup("");
        GtkWidget *err = ed_line(box,hint,"status");
        gtk_dialog_add_button(GTK_DIALOG(d),"Attach picture…",5);
        if (at) gtk_dialog_add_button(GTK_DIALOG(d),"Previous",1);
        if (at+1<count) gtk_dialog_add_button(GTK_DIALOG(d),"Next",2);
        gtk_dialog_add_button(GTK_DIALOG(d),"Save step",3);
        if (json_object_get_boolean(json_object_object_get(data,"started")))
            gtk_dialog_add_button(GTK_DIALOG(d),"Reset…",4);
        int action;
        g_autofree char *text = NULL, *value = NULL;
        for (;;) {
            action = ed_show(d);
            g_free(text); g_free(value);
            text = ed_value(words); value = ed_value(status);
            if (action == 3 && !strcmp(value,"fail") && !*g_strstrip(text) && !photos) {
                gtk_label_set_text(GTK_LABEL(err),"Pick a result and describe any failure.");
                continue;
            }
            if ((action == GTK_RESPONSE_OK || action == 1 || action == 2 || action == 5) &&
                (!ed_is(result,"words",text) || (action != 5 && !ed_is(result,"result",value)))) {
                gtk_label_set_text(GTK_LABEL(err),"Save this step before moving on.");
                continue;
            }
            break;
        }
        gtk_widget_destroy(d);
        if (action == 1 || action == 2) { at += action == 1 ? -1 : 1; continue; }
        g_autofree char *path = g_strdup_printf("/api/items/%d/check/steps/%d",id,at+1);
        g_autofree char *tag = g_strdup_printf("edit:check:%d",id);
        if (action == 3) {
            json_object *b = json_object_new_object();
            ed_set(b,"result",value); ed_set(b,"words",text);
            request_api(tag,"PUT",path,b);
        } else if (action == 5) {
            g_autofree char *suffix = g_strdup_printf("/check/steps/%d/photos",at+1);
            ed_attach(id,suffix);
        } else if (action == 4 && ed_confirm(window,"Clear all check results and start over?","Reset"))
            ed_send(id,"/check/reset",NULL,NULL);
        else if (action == GTK_RESPONSE_OK && complete && ed_confirm(window,failed ?
            "File a bug for each failed step and wait on those bugs?" : "All steps passed. Mark this check done?", "Finish"))
            ed_send(id,"/check/finish",NULL,NULL);
        return;
    }
}

static void ed_action(GtkWidget *unused, gpointer data) {
    (void)unused;
    const char *action = data;
    json_object *i = json_object_get(ed_item);
    if (!i) return;
    int id = intfield(i,"id");
    if (!strcmp(action,"edit")) ed_form(i);
    else if (!strcmp(action,"answer") || !strcmp(action,"object")) ed_answer(i,!strcmp(action,"object"));
    else if (!strcmp(action,"ack")) ed_send(id,"/ack",NULL,NULL);
    else if (!strcmp(action,"reopen")) {
        if (ed_confirm(window,"Take back this decision and choose again?","Take back answer"))
            ed_send(id,"/reopen",NULL,NULL);
    } else if (!strcmp(action,"note") || !strcmp(action,"give-back") || !strcmp(action,"later")) {
        gboolean give = !strcmp(action,"give-back"), later = !strcmp(action,"later");
        g_autofree char *path = g_strdup_printf("/api/items/%d/%s",id,give ? "give-back" : later ? "defer" : "notes");
        ed_prompt(give ? "Hand back to the agent" : later ? "Defer until a date (YYYY-MM-DD) or next week" : "Add a note",
            give ? "Hand back" : later ? "Defer" : "Add note",later ? "tomorrow" : "",give,path,later ? "until" : "text");
    } else if (!strcmp(action,"now")) ed_send(id,"/defer","until","none");
    else if (!strcmp(action,"release")) {
        if (ed_confirm(window,"Release this assignment?","Release")) ed_call(id,"DELETE","/take",json_object_new_object());
    } else if (!strcmp(action,"take")) {
        gboolean over = *strfield(i,"taken_name") != 0;
        if (!over || ed_confirm(window,"Another person has this item. Take it over?","Take over")) {
            json_object *b = json_object_new_object();
            json_object_object_add(b,"over",json_object_new_boolean(over));
            ed_call(id,"POST","/take",b);
        }
    } else if (!strcmp(action,"check")) {
        g_autofree char *path = g_strdup_printf("/api/items/%d/check",id), *tag = g_strdup_printf("edit:check:%d",id);
        request_api(tag,"GET",path,NULL);
    } else if (!strcmp(action,"attach")) ed_attach(id,"/images");
    else if (!strcmp(action,"approve")) {
        if (ed_confirm(window,"Allow agents to read what members wrote here and start automatically?","Allow"))
            ed_send(id,"/agents-ok",NULL,NULL);
    } else if (!strcmp(action,"diff") || !strcmp(action,"events")) {
        gboolean diff = !strcmp(action,"diff");
        int target = diff ? id : intfield(ed_at(ed_runs,0),"id");
        g_autofree char *path = g_strdup_printf(diff ? "/api/items/%d/diff" : "/api/runs/%d/events",target);
        g_autofree char *tag = g_strdup_printf("activity:%s:%d",action,target);
        request_api(tag,"GET",path,NULL);
    } else if (!strcmp(action,"copy")) {
        g_autofree char *ref = g_strdup_printf("wb-%s",strfield(i,"ref"));
        gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD),ref,-1);
        feedback("Reference copied.");
    } else if (!strcmp(action,"done") || !strcmp(action,"dropped") || !strcmp(action,"todo") ||
               !strcmp(action,"doing") || !strcmp(action,"waiting")) {
        if (strcmp(action,"dropped") || ed_confirm(window,"Drop this item and release anything waiting on it?","Drop item"))
            ed_send(id,"","status",action);
    } else {
        json_object *run = json_object_get(ed_at(ed_runs,0));
        ed_agent(i,action,run);
        json_object_put(run);
    }
    json_object_put(i);
}
static GtkWidget *ed_button(GtkWidget *row, const char *label, const char *action) {
    GtkWidget *btn = pack(row,gtk_button_new_with_label(label),FALSE);
    g_signal_connect(btn,"clicked",G_CALLBACK(ed_action),(gpointer)action);
    return btn;
}
static void ed_menu(GtkWidget *menu, const char *label, const char *action) {
    GtkWidget *entry = action ? gtk_menu_item_new_with_label(label) : gtk_separator_menu_item_new();
    gtk_menu_shell_append(GTK_MENU_SHELL(menu),entry);
    if (action) g_signal_connect(entry,"activate",G_CALLBACK(ed_action),(gpointer)action);
}
static void ed_target(GtkWidget *w, gpointer data) {
    int id = GPOINTER_TO_INT(data);
    if (g_object_get_data(G_OBJECT(w),"picture")) {
        g_autofree char *tag = g_strdup_printf("edit:picture:%d",id);
        request_image(tag,id);
    } else reveal_item(id);
}
static void ed_related(const char *key, const char *heading, gboolean picture) {
    json_object *arr = json_object_object_get(ed_item,key);
    if (!ed_count(arr)) return;
    ed_line(ed_box,heading,"status");
    for (size_t i = 0; i < ed_count(arr); ++i) {
        json_object *r = ed_at(arr,i);
        g_autofree char *s = picture ? g_strdup_printf("%zu · %s",i+1,*strfield(r,"caption") ? strfield(r,"caption") : "Open picture") :
            g_strdup_printf("wb-%s · %s",strfield(r,"ref"),strfield(r,"title"));
        GtkWidget *btn = pack(ed_box,gtk_button_new_with_label(s),FALSE);
        GtkLabel *l = GTK_LABEL(gtk_bin_get_child(GTK_BIN(btn)));
        gtk_label_set_xalign(l,0);
        gtk_label_set_ellipsize(l,PANGO_ELLIPSIZE_END);
        gtk_widget_set_tooltip_text(btn,s);
        if (picture) g_object_set_data(G_OBJECT(btn),"picture",GINT_TO_POINTER(1));
        g_signal_connect(btn,"clicked",G_CALLBACK(ed_target),GINT_TO_POINTER(intfield(r,"id")));
    }
}
static void ed_history(GtkWidget *box) {
    json_object *notes = json_object_object_get(ed_item,"notes");
    if (!ed_count(notes)) return;
    g_autofree char *title = g_strdup_printf("History · %zu",ed_count(notes));
    ed_line(box,title,"status");
    // Use a single selectable text widget, even for an item with hundreds of notes.
    GString *text = g_string_new(NULL);
    for (size_t n = ed_count(notes); n > 0; --n) {
        json_object *note = ed_at(notes,n-1);
        const char *author = ed_is(note,"author","kostas") ? "You" : strfield(note,"author");
        if (text->len) g_string_append(text,"\n\n");
        g_string_append_printf(text,"%s · %s UTC\n%s",*author ? author : "Workbench",strfield(note,"at"),strfield(note,"text"));
    }
    GtkWidget *history = ed_text(box,text->str,200);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(history),FALSE);
    gtk_text_view_set_cursor_visible(GTK_TEXT_VIEW(history),FALSE);
    g_string_free(text,TRUE);
}

static void ed_render(void) {
    GList *children = gtk_container_get_children(GTK_CONTAINER(ed_box));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
    g_list_free(children);
    json_object *i = ed_item;
    if (!i) return;
    gboolean active = !ed_is(i,"status","done") && !ed_is(i,"status","dropped");
    gboolean person = !ed_is(i,"owner","agent");
    gboolean decision = ed_is(i,"kind","decision");
    gboolean check = ed_is(i,"kind","check") && person && !ed_is(i,"status","waiting");
    gboolean review = ed_is(i,"kind","review"), notice_item = ed_is(i,"kind","notice");
    gboolean ask = active && person && (review || notice_item || decision);
    gboolean answered = decision && *strfield(i,"answer");
    gboolean explicit_answer = ask && decision && !ed_is(i,"approval","routine");
    json_object *run = ed_at(ed_runs,0);
    gboolean running = run && !*strfield(run,"ended_at");
    GtkWidget *row = group(ed_box,"actions",GTK_ORIENTATION_HORIZONTAL,6,FALSE);
    GtkWidget *primary;
    if (ask && decision) primary = ed_button(row,"Answer…","answer");
    else if (ask) primary = ed_button(row,review ? "Approve" : "Got it","ack");
    else if (!active) primary = ed_button(row,"Reopen","todo");
    else if (check) primary = ed_button(row,"Check…","check");
    else if (running) primary = ed_button(row,"Tell agent…","tell");
    else primary = ed_button(row,"Done","done");
    gtk_style_context_add_class(gtk_widget_get_style_context(primary),"suggested-action");
    ed_button(row,"Note…","note");
    GtkWidget *edit = ed_button(row,"Edit…","edit");
    if (!active && !json_object_object_get(i,"body")) gtk_widget_set_sensitive(edit,FALSE);
    GtkWidget *more = pack(row,gtk_menu_button_new(),FALSE);
    gtk_button_set_label(GTK_BUTTON(more),"More ▾");
    GtkWidget *menu = gtk_menu_new();
    if (answered) ed_menu(menu,"Take back answer…","reopen");
    if (ask && !decision) ed_menu(menu,"Object…","object");
    if (active) {
        if (person) {
            if (!explicit_answer) ed_menu(menu,"Hand back to agent…","give-back");
            ed_menu(menu,"Defer…","later");
            if (*strfield(i,"deferred_until")) ed_menu(menu,"Bring back now","now");
        }
        if (*strfield(i,"taken_name")) {
            ed_menu(menu,"Release…","release");
            if (!ed_is(i,"taken_by",strfield(board_data,"person"))) ed_menu(menu,"Take over…","take");
        } else ed_menu(menu,"I'll take it","take");
        if (!ed_is(i,"status","todo")) ed_menu(menu,"Move to to-do","todo");
        if (!ed_is(i,"status","doing")) ed_menu(menu,"Mark in progress","doing");
        if (!ed_is(i,"status","waiting")) ed_menu(menu,"Mark waiting","waiting");
        if (!explicit_answer && (check || ask || running)) ed_menu(menu,"Mark done","done");
        ed_menu(menu,"Drop item…","dropped");
        ed_menu(menu,NULL,NULL);
    }
    ed_menu(menu,"Attach picture…","attach");
    ed_menu(menu,"Copy reference","copy");
    if (*strfield(i,"branch")) ed_menu(menu,"Review branch changes…","diff");
    if (run) ed_menu(menu,"Agent activity…","events");
    ed_menu(menu,NULL,NULL);
    if (*strfield(i,"member_wrote")) ed_menu(menu,"Allow agents…","approve");
    if (running) {
        ed_menu(menu,"Message agent…","tell");
        ed_menu(menu,"Stop agent…","stop");
    } else {
        if (active && !ask && !check && !ed_is(i,"kind","setup")) ed_menu(menu,"Run with agent…","start");
        ed_menu(menu,"Explain with agent…","explain");
        if (run && *strfield(run,"session")) ed_menu(menu,"Continue session…","continue");
    }
    gtk_widget_show_all(menu);
    gtk_menu_button_set_popup(GTK_MENU_BUTTON(more),menu);
    if (explicit_answer) ed_line(ed_box,"This decision needs your answer.","reference");
    const char *meta[][2] = {{"taken_name","Taken by"},{"branch","Branch"},{"answer","Answer"},{"answer_source","Answer source"},
        {"deferred_until","Deferred until"},{"default_answer","Default"},{"decide_by","Deadline"}};
    for (size_t j = 0; j < G_N_ELEMENTS(meta); ++j) {
        if (explicit_answer && (!strcmp(meta[j][0],"default_answer") || !strcmp(meta[j][0],"decide_by"))) continue;
        const char *v = strfield(i,meta[j][0]);
        if (*v) {
            g_autofree char *s = g_strdup_printf("%s · %s",meta[j][1],v);
            gtk_label_set_selectable(GTK_LABEL(ed_line(ed_box,s,"reference")),TRUE);
        }
    }
    ed_related("waits_on","Waiting on",FALSE);
    ed_related("blocks","Blocks",FALSE);
    ed_related("images","Pictures",TRUE);
    if (run) {
        g_autofree char *s = g_strdup_printf("Agent · %s · %s UTC",strfield(run,"status"),strfield(run,"started_at"));
        ed_line(ed_box,s,"status");
        const char *output = *strfield(run,"error") ? strfield(run,"error") :
            *strfield(run,"result") ? strfield(run,"result") : strfield(run,"tail");
        if (*output) {
            GtkWidget *log = ed_text(ed_box,output,110);
            gtk_text_view_set_editable(GTK_TEXT_VIEW(log),FALSE);
            gtk_text_view_set_cursor_visible(GTK_TEXT_VIEW(log),FALSE);
        }
    }
    ed_history(ed_box);
    gtk_widget_show_all(ed_box);
}

// Retry only a launch that the board declined pending an explicit choice.
static gboolean choose_computer(GtkWidget *parent, const char *tag, json_object *data) {
    json_object *computers = json_object_object_get(data,"computers");
    json_object *run = json_object_object_get(data,"run");
    if (!ed_count(computers) || !run) return FALSE;
    GtkWidget *box, *d = ed_dialog("Choose a computer","Start agent",&box);
    gtk_window_set_transient_for(GTK_WINDOW(d),GTK_WINDOW(parent));
    ed_line(box,"Which computer should run this agent?","brand");
    GtkWidget *combo = pack(box,gtk_combo_box_text_new(),FALSE);
    for (size_t i = 0; i < ed_count(computers); i++) {
        json_object *c = ed_at(computers,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(combo),strfield(c,"device"),strfield(c,"name"));
    }
    gtk_combo_box_set_active(GTK_COMBO_BOX(combo),0);
    gtk_dialog_set_default_response(GTK_DIALOG(d),GTK_RESPONSE_CANCEL);
    gboolean retry = ed_show(d) == GTK_RESPONSE_OK;
    if (retry) {
        ed_set(run,"computer",gtk_combo_box_get_active_id(GTK_COMBO_BOX(combo)));
        request_api(tag,"POST","/api/runs",json_object_get(run));
    }
    gtk_widget_destroy(d);
    return retry;
}

static void editor_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!ok && data && choose_computer(ed_saving ? ed_saving : window,tag,data)) return;
    if (ed_saving && (!strcmp(tag,"edit:submit") || !strcmp(tag,"edit:create"))) {
        if (!ok) gtk_label_set_text(GTK_LABEL(ed_error),error);
        gtk_dialog_response(GTK_DIALOG(ed_saving),ok ? GTK_RESPONSE_APPLY : GTK_RESPONSE_REJECT);
    }
    gboolean detail = g_str_has_prefix(tag,"edit:item:"), runs = g_str_has_prefix(tag,"edit:runs:");
    if ((detail || runs) && g_ascii_strtoull(tag+10,NULL,10) != ed_generation) return;
    if (!ok) { feedback(error); return; }
    if (detail || runs) {
        json_object **target = detail ? &ed_item : &ed_runs;
        if (detail && intfield(data,"id") != ed_id) return;
        if (detail && (ed_is(data,"status","done") || ed_is(data,"status","dropped")))
            gtk_label_set_text(GTK_LABEL(g_object_get_data(G_OBJECT(window),"body")),strfield(data,"body"));
        if (json_object_equal(*target,data)) return;
        json_object_put(*target);
        *target = json_object_get(data);
        ed_render();
    } else if (g_str_has_prefix(tag,"edit:picture:")) {
        int id = atoi(tag+13);
        json_object *images = json_object_object_get(ed_item,"images");
        for (size_t i = 0; i < ed_count(images); ++i) {
            json_object *m = ed_at(images,i);
            if (intfield(m,"id") == id && json_object_is_type(data,json_type_string)) {
                ed_picture(m,data);
                return;
            }
        }
    } else if (g_str_has_prefix(tag,"edit:check:")) {
        if (atoi(tag+11)==intfield(json_object_object_get(data,"item"),"id")) ed_check(data);
    } else if (!strcmp(tag,"edit:create")) {
        feedback("Item created.");
        reveal_item(intfield(data,"id"));
    } else {
        feedback("Saved.");
        editor_refresh();
    }
}
static guint detail_delay;
static gboolean read_selected(gpointer unused) {
    detail_delay = 0;
    editor_refresh();
    return G_SOURCE_REMOVE;
}
static void editor_refresh(void) {
    if (detail_delay) { g_source_remove(detail_delay); detail_delay = 0; }
    ++ed_generation;
    if (!ed_id) return;
    g_autofree char *tag = g_strdup_printf("edit:item:%u",ed_generation);
    g_autofree char *runs = g_strdup_printf("edit:runs:%u",ed_generation);
    g_autofree char *path = g_strdup_printf("/api/items/%d",ed_id);
    g_autofree char *query = g_strdup_printf("/api/runs?item=%d",ed_id);
    request_api(tag,"GET",path,NULL);
    request_api(runs,"GET",query,NULL);
}
static void editor_select(json_object *item) {
    int id = intfield(item,"id");
    if (id != ed_id) {
        ed_id = id;
        json_object_put(ed_item);
        json_object_put(ed_runs);
        ed_item = json_object_get(item);
        ed_runs = NULL;
        ed_render();
    } else if (id && !json_object_object_get(item,"body") && json_object_object_get(ed_item,"body")) {
        gtk_label_set_text(GTK_LABEL(g_object_get_data(G_OBJECT(window),"body")),strfield(ed_item,"body"));
    }
    // A held arrow key should not enqueue two network requests for every row.
    ++ed_generation;
    if (detail_delay) g_source_remove(detail_delay);
    detail_delay = id ? g_timeout_add(110,read_selected,NULL) : 0;
}
static void editor_init(GtkWidget *top, GtkWidget *reader) {
    GtkWidget *new_button = button(top,"New",G_CALLBACK(editor_new));
    gtk_style_context_add_class(gtk_widget_get_style_context(new_button),"suggested-action");
    ed_box = group(reader,"editor",GTK_ORIENTATION_VERTICAL,10,FALSE);
    gtk_widget_set_margin_top(ed_box,18);
}
