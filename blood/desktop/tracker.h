// One transient tracker dialog. A rejected write leaves the form intact.
#pragma once
#include <math.h>

#define TR(obj,key) json_object_object_get((obj),(key))
static struct {
    GtkWidget *dialog, *body, *status, *reading, *title, *name, *project, *source;
    GtkWidget *extra, *command, *interval, *maximum, *unit, *warn, *bad, *url;
    json_object *item, *presets;
    int id;
} tr;
static guint tr_generation;

static void tr_detail(void);
static void tr_edit(void);
static void tr_clear(GtkWidget *box) {
    GList *children = gtk_container_get_children(GTK_CONTAINER(box));
    for (GList *p = children; p; p = p->next) gtk_widget_destroy(p->data);
    g_list_free(children);
}
static void tr_message(const char *text) {
    gtk_label_set_text(GTK_LABEL(tr.status),text);
}
static void tr_call(const char *action, const char *method, const char *suffix, json_object *body) {
    g_autofree char *tag = g_strdup_printf("tracker:%u:%s",++tr_generation,action);
    g_autofree char *path = !strcmp(action,"presets") ? g_strdup("/api/tracker-presets") :
        tr.id ? g_strdup_printf("/api/trackers/%d%s",tr.id,suffix) : g_strdup("/api/trackers");
    tr_message(!strcmp(method,"GET") ? "Loading…" : "Updating…");
    gtk_widget_set_sensitive(tr.body,FALSE);
    request_api(tag,method,path,body);
}
static void tr_load(void) { tr_call("load","GET","",NULL); }
static void tr_delete(void) {
    if (ed_confirm(tr.dialog,"Delete this tracker and all of its readings?","Delete"))
        tr_call("delete","DELETE","",NULL);
}
static void tr_record(void) {
    gboolean manual = ed_is(tr.item,"kind","manual");
    json_object *body = json_object_new_object();
    if (manual) {
        g_autofree char *val = ed_value(tr.reading);
        if (!*g_strstrip(val)) { json_object_put(body); tr_message("Enter a reading first."); return; }
        ed_set(body,"text",val);
    }
    tr_call("record","POST",manual ? "/reading" : "/refresh",body);
}

static char *tr_meter_text(json_object *m, gboolean raw) {
    const char *label = strfield(m,"label");
    if (!TR(m,"value")) return g_strdup_printf("%s%s%s",label,*label ? ": " : "",strfield(m,"text"));
    gboolean limit = TR(m,"max") && (!raw || !json_object_equal(TR(m,"max"),TR(tr.item,"max")));
    const char *unit = raw ? "" : strfield(m,"unit");
    return g_strdup_printf("%s%s%s%s%s%s%s",label,*label ? " " : "",strfield(m,"value"),
        limit ? "/" : "",limit ? strfield(m,"max") : "",*unit ? " " : "",unit);
}
static json_object *tr_meters(json_object *point) { return TR(TR(point,"reading"),"meters"); }
static const char *tr_palette[] = {"#4764ff","#009e82","#b357df","#808c9e"};
static gboolean tr_chart(GtkWidget *area, cairo_t *cr, gpointer unused) {
    json_object *history = TR(tr.item,"history");
    size_t n = ed_count(history);
    if (n < 2) return FALSE;
    double width = gtk_widget_get_allocated_width(area) - 24;
    double height = gtk_widget_get_allocated_height(area) - 22;
    double low = 0, high = 0;
    for (size_t i = 0; i < n; i++) {
        json_object *meters = tr_meters(ed_at(history,i));
        for (size_t j = 0; j < ed_count(meters); j++) {
            json_object *m = ed_at(meters,j);
            low = MIN(low,json_object_get_double(TR(m,"value")));
            high = MAX(high,json_object_get_double(TR(m,"value")));
            high = MAX(high,json_object_get_double(TR(m,"max")));
        }
    }
    if (high == low) return FALSE;
    cairo_translate(cr,12,10);
    cairo_set_source_rgba(cr,0.5,0.5,0.5,0.25);
    for (int line = 0; line < 3; line++) {
        cairo_move_to(cr,0,height*line/2);
        cairo_line_to(cr,width,height*line/2);
    }
    cairo_stroke(cr);
    // Keep distinct named meters together even when their order changes.
    json_object *current = tr_meters(tr.item);
    for (size_t k = 0; k < ed_count(current); k++) {
        GdkRGBA color;
        gdk_rgba_parse(&color,tr_palette[k % G_N_ELEMENTS(tr_palette)]);
        gdk_cairo_set_source_rgba(cr,&color);
        gboolean start = TRUE;
        for (size_t i = 0; i < n; i++) {
            json_object *meters = tr_meters(ed_at(history,i));
            gboolean found = FALSE;
            for (size_t j = 0; j < ed_count(meters); j++) {
                json_object *m = ed_at(meters,j);
                if (!TR(m,"value") || !ed_is(m,"label",strfield(ed_at(current,k),"label"))) continue;
                double x = width*i/(n-1), y = height*(high-json_object_get_double(TR(m,"value")))/(high-low);
                if (start) cairo_move_to(cr,x,y);
                else cairo_line_to(cr,x,y);
                found = TRUE;
                break;
            }
            start = !found;
        }
        cairo_stroke(cr);
    }
    return FALSE;
}
static void tr_history(GtkWidget *box) {
    json_object *history = TR(tr.item,"history");
    GString *rows = g_string_new("");
    for (size_t i = ed_count(history); i > 0; i--) {
        json_object *point = ed_at(history,i-1), *meters = tr_meters(point);
        g_string_append_printf(rows,"%s UTC   %s\n",strfield(point,"at"),
            ed_is(point,"author","kostas") ? "Board owner" : strfield(point,"author"));
        for (size_t j = 0; j < ed_count(meters); j++) {
            g_autofree char *desc = tr_meter_text(ed_at(meters,j),FALSE);
            g_string_append_printf(rows,"%s\n",desc);
        }
        const char *note = strfield(TR(point,"reading"),"note");
        if (*note) g_string_append_printf(rows,"%s\n",note);
        g_string_append_c(rows,'\n');
    }
    GtkWidget *history_text = ed_text(box,rows->len ? rows->str : "No readings yet.",170);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(history_text),FALSE);
    gtk_text_view_set_cursor_visible(GTK_TEXT_VIEW(history_text),FALSE);
    g_string_free(rows,TRUE);
}
static void tr_detail(void) {
    tr_clear(tr.body);
    json_object *r = TR(tr.item,"reading"), *meters = tr_meters(tr.item);
    gboolean manual = ed_is(tr.item,"kind","manual"), owner = ed_is(board_data,"person","kostas");
    GtkWidget *head = group(tr.body,"tracker-head",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    GtkWidget *label = ed_line(head,strfield(tr.item,"title"),"brand");
    gtk_widget_set_hexpand(label,TRUE);
    if (owner) {
        button(head,"Edit…",G_CALLBACK(tr_edit));
        button(head,"Delete…",G_CALLBACK(tr_delete));
    }
    g_autofree char *caption = g_strdup_printf("%s   ·   %s   ·   %s",strfield(tr.item,"ref"),
        strfield(tr.item,"kind"),*strfield(tr.item,"read_at") ? strfield(tr.item,"read_at") : "No reading yet");
    gtk_label_set_selectable(GTK_LABEL(ed_line(tr.body,caption,"reference")),TRUE);
    GtkWidget *tabs = pack(tr.body,gtk_notebook_new(),TRUE);
    GtkWidget *p = ed_page(tabs,"Reading");
    GtkWidget *list = gtk_box_new(GTK_ORIENTATION_VERTICAL,7);
    scroller(p,list);
    if (*strfield(tr.item,"error")) ed_line(list,strfield(tr.item,"error"),"status");
    if (intfield(tr.item,"stale")) ed_line(list,"This reading may be out of date.","status");
    GString *fill = g_string_new("");
    for (size_t j = 0; j < ed_count(meters); j++) {
        json_object *m = ed_at(meters,j);
        g_autofree char *desc = tr_meter_text(m,FALSE), *raw = tr_meter_text(m,TRUE);
        g_autofree char *s = g_strdup_printf("%s%s%s%s%s",desc,TR(m,"left") ? "   ·   " : "",strfield(m,"left"),
            TR(m,"left") ? " left   " : "   ",strfield(m,"level"));
        ed_line(list,s,"status");
        double max = json_object_get_double(TR(m,"max"));
        if (max > 0 && TR(m,"value")) {
            GtkWidget *meter = pack(list,gtk_progress_bar_new(),FALSE);
            gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(meter),CLAMP(json_object_get_double(TR(m,"value")) / max,0,1));
        }
        if (j) g_string_append_c(fill,'\n');
        g_string_append(fill,raw);
    }
    if (*strfield(r,"note")) ed_line(list,strfield(r,"note"),"reference");
    if (*strfield(r,"resets_at")) {
        g_autofree char *resets = g_strdup_printf("Resets %s",strfield(r,"resets_at"));
        ed_line(list,resets,"reference");
    }
    const char *url = *strfield(r,"url") ? strfield(r,"url") : strfield(tr.item,"url");
    if (g_str_has_prefix(url,"https://") || g_str_has_prefix(url,"http://"))
        pack(list,gtk_link_button_new_with_label(url,"Open tracker details"),FALSE);
    if (!manual && *strfield(tr.item,"due_at")) {
        g_autofree char *due = g_strdup_printf("Next reading · %s UTC",strfield(tr.item,"due_at"));
        ed_line(list,due,"reference");
    }
    if (owner) {
        if (manual) {
            ed_line(p,"One reading per line, such as Builds 12/15 or In review.","reference");
            tr.reading = ed_text(p,fill->str,94);
        }
        button(p,manual ? "Record reading" : "Refresh now",G_CALLBACK(tr_record));
    }
    g_string_free(fill,TRUE);
    GtkWidget *past = ed_page(tabs,"History");
    GString *legend = g_string_new("");
    for (size_t j = 0; j < ed_count(meters); ++j) {
        json_object *m = ed_at(meters,j);
        if (!TR(m,"value")) continue;
        const char *name = *strfield(m,"label") ? strfield(m,"label") : strfield(tr.item,"title");
        g_autofree char *safe = g_markup_escape_text(name,-1);
        g_string_append_printf(legend,"<span foreground='%s'>●</span> %s    ",tr_palette[j % G_N_ELEMENTS(tr_palette)],safe);
    }
    if (legend->len && ed_count(TR(tr.item,"history")) > 1) {
        GtkWidget *key = ed_line(past,"","reference");
        gtk_label_set_markup(GTK_LABEL(key),legend->str);
        gtk_label_set_ellipsize(GTK_LABEL(key),PANGO_ELLIPSIZE_END);
        gtk_label_set_single_line_mode(GTK_LABEL(key),TRUE);
        GtkWidget *area = pack(past,gtk_drawing_area_new(),FALSE);
        gtk_widget_set_size_request(area,-1,125);
        g_signal_connect(area,"draw",G_CALLBACK(tr_chart),NULL);
    }
    g_string_free(legend,TRUE);
    tr_history(past);
    gtk_widget_show_all(tr.body);
}
static void tr_source(GtkComboBox *source, gpointer unused) {
    tr_clear(tr.extra);
    tr.command = NULL;
    const char *kind = gtk_combo_box_get_active_id(source);
    if (!kind || !strcmp(kind,"manual")) {
        gtk_widget_set_sensitive(tr.interval,FALSE);
        return;
    }
    gtk_widget_set_sensitive(tr.interval,TRUE);
    if (!strcmp(kind,"command")) {
        ed_line(tr.extra,"Saving a shell command can run it on this board’s computer.","reference");
        tr.command = ed_text(tr.extra,strfield(tr.item,"command"),88);
        gtk_widget_set_sensitive(tr.command,!intfield(board_data,"cloud"));
    } else {
        json_object *p = TR(tr.presets,kind), *opts = TR(p,"options");
        ed_line(tr.extra,strfield(p,"about"),"reference");
        if (!tr.id && !*gtk_entry_get_text(GTK_ENTRY(tr.title))) gtk_entry_set_text(GTK_ENTRY(tr.title),strfield(p,"title"));
        if (!tr.id && intfield(p,"every")) gtk_spin_button_set_value(GTK_SPIN_BUTTON(tr.interval),intfield(p,"every"));
        if (json_object_is_type(opts,json_type_object)) {
            json_object_object_foreach(opts,key,option) {
                json_object *orig = ed_is(tr.item,"kind",kind) ? TR(tr.item,"options") : NULL;
                GtkWidget *input = ed_entry(ed_row(tr.extra,key),strfield(option,"default"),strfield(orig,key));
                gtk_widget_set_tooltip_text(input,strfield(option,"about"));
                g_object_set_data_full(G_OBJECT(input),"option",g_strdup(key),g_free);
            }
        }
    }
    gtk_widget_show_all(tr.extra);
}
static void tr_save(void) {
    g_autofree char *kind = ed_value(tr.source), *max = ed_value(tr.maximum);
    g_strstrip(max);
    char *end = NULL;
    double limit = g_ascii_strtod(max,&end);
    if (*max && (*end || limit < 0 || !isfinite(limit))) { tr_message("Enter a nonnegative maximum or leave it blank."); return; }
    json_object *body = json_object_new_object();
    struct { const char *key; GtkWidget *input; } fields[] = {
        {"title",tr.title},{"name",tr.name},{"project",tr.project},{"kind",tr.source},
        {"warn",tr.warn},{"bad",tr.bad},{"unit",tr.unit},{"url",tr.url}
    };
    for (size_t i = 0; i < G_N_ELEMENTS(fields); i++) {
        g_autofree char *v = ed_value(fields[i].input);
        ed_set(body,fields[i].key,g_strstrip(v));
    }
    json_object_object_add(body,"max",*max ? json_object_new_double(limit) : NULL);
    json_object_object_add(body,"every",json_object_new_int(!strcmp(kind,"manual") ? 0 :
        gtk_spin_button_get_value_as_int(GTK_SPIN_BUTTON(tr.interval))));
    if (tr.command && !intfield(board_data,"cloud")) {
        g_autofree char *cmd = ed_value(tr.command);
        if (!ed_is(tr.item,"command",cmd)) {
            if (!ed_confirm(tr.dialog,"Save this command and allow the board to run it here?","Save command")) {
                json_object_put(body);
                return;
            }
            ed_set(body,"command",cmd);
        }
    } else if (TR(tr.presets,kind)) {
        json_object *options = json_object_new_object();
        GList *children = gtk_container_get_children(GTK_CONTAINER(tr.extra));
        for (GList *a = children; a; a = a->next) {
            if (!GTK_IS_BOX(a->data)) continue;
            GList *fields = gtk_container_get_children(GTK_CONTAINER(a->data));
            for (GList *b = fields; b; b = b->next) {
                const char *name = g_object_get_data(G_OBJECT(b->data),"option");
                if (!name) continue;
                g_autofree char *v = ed_value(b->data);
                ed_set(options,name,g_strstrip(v));
            }
            g_list_free(fields);
        }
        g_list_free(children);
        json_object_object_add(body,"options",options);
    }
    tr_call("save",tr.id ? "PATCH" : "POST","",body);
}
static void tr_edit(void) {
    tr_clear(tr.body);
    GtkWidget *tabs = pack(tr.body,gtk_notebook_new(),TRUE);
    GtkWidget *base = ed_page(tabs,"Tracker");
    tr.title = ed_entry(ed_row(base,"Title"),"Tracker title",strfield(tr.item,"title"));
    tr.name = ed_entry(ed_row(base,"Identifier"),"lowercase-name",strfield(tr.item,"name"));
    tr.project = ed_choice(base,"Project","",(const char *[]){"","Every project",NULL});
    json_object *projects = TR(board_data,"projects");
    for (size_t i = 0; i < ed_count(projects); i++) {
        json_object *p = ed_at(projects,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(tr.project),strfield(p,"slug"),strfield(p,"name"));
    }
    const char *slug = strfield(tr.item,"project");
    if (*slug && !gtk_combo_box_set_active_id(GTK_COMBO_BOX(tr.project),slug)) {
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(tr.project),slug,slug);
        gtk_combo_box_set_active_id(GTK_COMBO_BOX(tr.project),slug);
    }
    tr.source = ed_choice(base,"Source","manual",(const char *[]){"manual","By hand",NULL});
    if (!intfield(board_data,"cloud") || ed_is(tr.item,"kind","command"))
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(tr.source),"command","Shell command");
    if (tr.presets) {
        json_object_object_foreach(tr.presets,key,p) {
            gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(tr.source),key,strfield(p,"title"));
        }
    }
    if (tr.id) gtk_combo_box_set_active_id(GTK_COMBO_BOX(tr.source),strfield(tr.item,"kind"));
    tr.interval = pack(ed_row(base,"Interval (s)"),gtk_spin_button_new_with_range(0,2592000,60),TRUE);
    gtk_widget_set_tooltip_text(tr.interval,"Use 0 for manual refresh or 60 to 2592000 seconds.");
    gtk_spin_button_set_value(GTK_SPIN_BUTTON(tr.interval),tr.id ? intfield(tr.item,"every") : 3600);
    tr.extra = gtk_box_new(GTK_ORIENTATION_VERTICAL,6);
    scroller(base,tr.extra);
    tr_source(GTK_COMBO_BOX(tr.source),NULL);
    g_signal_connect(tr.source,"changed",G_CALLBACK(tr_source),NULL);
    GtkWidget *limits = ed_page(tabs,"Limits and details");
    tr.maximum = ed_entry(ed_row(limits,"Maximum"),"No limit",strfield(tr.item,"max"));
    tr.unit = ed_entry(ed_row(limits,"Unit"),"Optional",strfield(tr.item,"unit"));
    tr.warn = ed_entry(ed_row(limits,"Warn"),"e.g. 75%",strfield(tr.item,"warn"));
    tr.bad = ed_entry(ed_row(limits,"Critical"),"e.g. 90%",strfield(tr.item,"bad"));
    tr.url = ed_entry(ed_row(limits,"Details link"),"https://",strfield(tr.item,"url"));
    GtkWidget *actions = group(tr.body,"actions",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    if (tr.id) button(actions,"Cancel editing",G_CALLBACK(tr_detail));
    GtkWidget *save = button(actions,tr.id ? "Save changes" : "Create tracker",G_CALLBACK(tr_save));
    gtk_style_context_add_class(gtk_widget_get_style_context(save),"suggested-action");
    gtk_widget_show_all(tr.body);
    gtk_widget_grab_focus(tr.title);
}
static void tracker_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!tr.dialog || g_ascii_strtoull(tag+8,NULL,10) != tr_generation) return;
    gtk_widget_set_sensitive(tr.body,TRUE);
    if (!ok) { tr_message(error); return; }
    tr_message("");
    if (g_str_has_suffix(tag,":presets")) {
        tr.presets = json_object_get(data);
        if (tr.id) tr_load();
        else tr_edit();
    } else if (g_str_has_suffix(tag,":load")) {
        json_object_put(tr.item);
        tr.item = json_object_get(data);
        tr_detail();
    } else if (g_str_has_suffix(tag,":delete")) {
        feedback("Tracker deleted.");
        gtk_dialog_response(GTK_DIALOG(tr.dialog),GTK_RESPONSE_CLOSE);
    } else {
        if (!tr.id) tr.id = intfield(data,"id");
        feedback("Tracker saved.");
        tr_load();
    }
}
static gboolean tr_open(gpointer data) {
    if (tr.dialog) { gtk_window_present(GTK_WINDOW(tr.dialog)); return G_SOURCE_REMOVE; }
    tr.id = GPOINTER_TO_INT(data);
    if (!tr.id && !ed_is(board_data,"person","kostas")) {
        feedback("Only the board owner can create a tracker.");
        return G_SOURCE_REMOVE;
    }
    GtkWidget *box;
    tr.dialog = ed_dialog(tr.id ? "Tracker" : "New tracker",NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(tr.dialog),620,620);
    tr.body = group(box,"tracker-body",GTK_ORIENTATION_VERTICAL,10,TRUE);
    tr.status = ed_line(box,"","status");
    tr_call("presets","GET","",NULL);
    ed_show(tr.dialog);
    gtk_widget_destroy(tr.dialog);
    json_object_put(tr.item);
    json_object_put(tr.presets);
    memset(&tr,0,sizeof tr);
    return G_SOURCE_REMOVE;
}
static void tracker_show(json_object *row) {
    // Menu replies are dispatched by the input source, which nested dialogs
    // must keep available for their own reads and writes.
    g_idle_add(tr_open,GINT_TO_POINTER(intfield(row,"id")));
}
#undef TR
