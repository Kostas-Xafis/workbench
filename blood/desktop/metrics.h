// Both dashboards aggregate locally so changing a metric never triggers a scan.
#pragma once
typedef struct {
    GtkWidget *period,*metric,*project,*source,*split,*chart,*summary,*caption;
    GtkListStore *model;
    json_object *data;
    gboolean usage;
    double days[180];
    gboolean known[180];
    int length;
    gint64 end_day;
} Metrics;
typedef struct { double total; gint64 last; int samples; } MetricValue;

static GtkWidget *metric_select(GtkWidget *box,const char *label,const char **values) {
    GtkWidget *w = pack(box,gtk_combo_box_text_new(),TRUE);
    gtk_widget_set_tooltip_text(w,label);
    for (int i = 0; values[i]; i++) gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(w),values[i]);
    gtk_combo_box_set_active(GTK_COMBO_BOX(w),0);
    GList *cells = gtk_cell_layout_get_cells(GTK_CELL_LAYOUT(w));
    g_object_set(cells->data,"ellipsize",PANGO_ELLIPSIZE_END,"width-chars",11,NULL);
    g_list_free(cells);
    return w;
}
static void metric_option(GtkWidget *combo,const char *id,const char *text) {
    gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(combo),id,text);
}
static gint64 metric_day(const char *date) {
    if (!*date) return -1;
    g_autofree char *iso = g_strconcat(date,"T00:00:00Z",NULL);
    g_autoptr(GDateTime) day = g_date_time_new_from_iso8601(iso,NULL);
    return day ? g_date_time_to_unix(day)/86400 : -1;
}
static char *metric_date(gint64 day) {
    g_autoptr(GDateTime) date = g_date_time_new_from_unix_utc(day*86400);
    return date ? g_date_time_format(date,"%Y-%m-%d") : g_strdup("");
}
static const char *metric_group(Metrics *m,json_object *row,int col) {
    const char *fields[] = {"projects","models","apps","sessions"};
    const int indexes[] = {2,1,4,3};
    json_object *group = ed_at(FIELD(m->data,fields[col]),json_object_get_int(ed_at(row,indexes[col])));
    if (col == 0) return strfield(group,"name");
    if (col == 2) return group ? json_object_get_string(group) : "";
    if (col == 3 && *strfield(group,"title")) return strfield(group,"title");
    return strfield(group,"id");
}
static gboolean metric_draw(GtkWidget *w,cairo_t *cr,gpointer ctx) {
    Metrics *m = ctx;
    int width = gtk_widget_get_allocated_width(w), height = gtk_widget_get_allocated_height(w);
    double peak = 0;
    for (int i = 0; i < m->length; ++i) peak = MAX(peak,m->days[i]);
    cairo_set_source_rgba(cr,0.5,0.5,0.5,0.23);
    for (int i = 0; i <= 4; ++i) cairo_rectangle(cr,0,(height-1)*i/4, width,1);
    cairo_fill(cr);
    if (!peak) return FALSE;
    double step = (double)width / m->length;
    for (int i = 0; i < m->length; ++i) {
        if (!m->known[i]) continue;
        double h = MAX(1,(height-6)*m->days[i]/peak);
        cairo_set_source_rgb(cr, dark ? 0.55 : 0.24,dark ? 0.65 : 0.35,0.96);
        cairo_rectangle(cr,i*step+0.5,height-h,MAX(1,step-1.6),h);
        cairo_fill(cr);
    }
    return FALSE;
}
static gboolean metric_tip(GtkWidget *w,int x,int y,gboolean keyboard,GtkTooltip *tooltip,gpointer ctx) {
    Metrics *m = ctx;
    if (keyboard) return FALSE;
    int i = CLAMP(x*m->length/MAX(1,gtk_widget_get_allocated_width(w)),0,m->length-1);
    g_autofree char *date = metric_date(m->end_day-m->length+i+1);
    g_autofree char *s = m->known[i] ? g_strdup_printf("%s UTC · %.2f",date,m->days[i]) :
        g_strdup_printf("%s UTC · No reading",date);
    gtk_tooltip_set_text(tooltip,s);
    return TRUE;
}
static void metric_refresh(GtkWidget *unused,gpointer ctx) {
    Metrics *m = ctx;
    int range = gtk_combo_box_get_active(GTK_COMBO_BOX(m->period));
    int key = gtk_combo_box_get_active(GTK_COMBO_BOX(m->metric));
    int split = gtk_combo_box_get_active(GTK_COMBO_BOX(m->split));
    const char *project = gtk_combo_box_get_active_id(GTK_COMBO_BOX(m->project));
    const char *source = gtk_combo_box_get_active_id(GTK_COMBO_BOX(m->source));
    const char *metrics[] = {"visits","signups","users","paying","trials","revenue"};
    gboolean snapshot = !m->usage && key >= 2 && key <= 4;
    gboolean money = m->usage ? key == 0 : key == 5;
    m->length = (int[]){7,30,90,180,180}[range];
    memset(m->days,0,sizeof m->days);
    memset(m->known,0,sizeof m->known);
    gtk_list_store_clear(m->model);
    gint64 start = m->end_day - m->length + 1;
    g_autoptr(GHashTable) totals = g_hash_table_new_full(g_str_hash,g_str_equal,g_free,g_free);
    json_object *rows = FIELD(m->data,"rows");
    double total = 0;
    for (size_t i = 0; i < ed_count(rows); ++i) {
        json_object *row = ed_at(rows,i);
        gint64 day;
        double v = 0;
        const char *label;
        if (m->usage) {
            day = json_object_get_int64(ed_at(row,0))/86400000;
            if (project && atoi(project) != json_object_get_int(ed_at(row,2))) continue;
            if (source && atoi(source) != json_object_get_int(ed_at(row,4))) continue;
            if (key == 1) {
                for (int j = 7; j <= 13; j++) if (j != 12) v += json_object_get_double(ed_at(row,j));
            } else v = json_object_get_double(ed_at(row, key == 0 ? 12 : key == 2 ? 6 : key == 3 ? 7 : key == 4 ? 11 : 10));
            label = metric_group(m,row,split);
        } else {
            label = strfield(row,"project");
            if (project && strcmp(label,project)) continue;
            if (!FIELD(row,metrics[key]) || (money && g_strcmp0(strfield(row,"currency"),source))) continue;
            day = metric_day(strfield(row,"date"));
            v = json_object_get_double(FIELD(row,metrics[key]));
        }
        if (day < 0 || day > m->end_day || (range != 4 && day < start)) continue;
        if (day >= start) {
            m->days[day-start] += v;
            m->known[day-start] = TRUE;
        }
        MetricValue *value = g_hash_table_lookup(totals,label);
        if (!value) {
            value = g_new0(MetricValue,1);
            g_hash_table_insert(totals,g_strdup(label),value);
        }
        if (snapshot && day < value->last) continue;
        if (snapshot) { total -= value->total; value->total = 0; }
        value->total += v;
        value->last = MAX(value->last,day);
        ++value->samples;
        total += v;
    }
    GHashTableIter iter;
    gpointer label, ptr;
    g_hash_table_iter_init(&iter,totals);
    while (g_hash_table_iter_next(&iter,&label,&ptr)) {
        MetricValue *value = ptr;
        g_autofree char *v = g_strdup_printf(money ? "%.2f" : "%.0f",value->total);
        g_autofree char *date = metric_date(value->last);
        gtk_list_store_insert_with_values(m->model,NULL,-1,0,label,1,v,2,date,3,value->total,-1);
    }
    g_autofree char *unit = gtk_combo_box_text_get_active_text(GTK_COMBO_BOX_TEXT(m->metric));
    g_autofree char *amount = g_hash_table_size(totals) ? g_strdup_printf(money ? "%.2f" : "%.0f",total) : g_strdup("No readings");
    g_autofree char *summary = g_strdup_printf("%s   %s %s",unit,amount,money ? (m->usage ? "USD · estimated" : (source ? source : "")) : "");
    gtk_label_set_text(GTK_LABEL(m->summary),summary);
    g_autofree char *from = metric_date(start), *until = metric_date(m->end_day);
    g_autofree char *caption = g_strdup_printf("%s — %s UTC    ·    %s",from,until,
        range == 4 ? "All-time totals above, latest 180 days shown" :
        snapshot ? "Latest reading per project · gaps have no reading" :
        "Daily totals · hover for values");
    gtk_label_set_text(GTK_LABEL(m->caption),caption);
    gtk_widget_queue_draw(m->chart);
    if (!m->usage) gtk_widget_set_sensitive(m->source,money);
}
static void metric_add(gboolean feed) {
    GtkWidget *box, *d = ed_dialog(feed ? "Connect traffic" : "Record project metrics","Save",&box);
    GtkWidget *p = metric_select(box,"Project",(const char*[]){NULL});
    json_object *projects = FIELD(board_data,"projects");
    for (size_t n = 0; n < ed_count(projects); ++n) {
        json_object *project = ed_at(projects,n);
        if (nav_in_group(strfield(project,"slug")))
            metric_option(p,strfield(project,"slug"),strfield(project,"name"));
    }
    gtk_combo_box_set_active(GTK_COMBO_BOX(p),0);
    const char *keys[] = {"date","visits","signups","users","paying","trials","revenue","currency"};
    const char *traffic[] = {"account","host","token"};
    GtkWidget *entries[8];
    int count = feed ? 3 : 8;
    for (int i = 0; i < count; ++i) {
        const char *name = feed ? traffic[i] : keys[i];
        entries[i] = ed_entry(ed_row(box,name),feed ? "" : i == 0 ? "YYYY-MM-DD" : i == 7 ? "EUR" : "Optional","");
        if (feed && i == 2) gtk_entry_set_visibility(GTK_ENTRY(entries[i]),FALSE);
    }
    GtkWidget *err = ed_line(box,"","status");
    while (ed_show(d) == GTK_RESPONSE_OK) {
        const char *slug = gtk_combo_box_get_active_id(GTK_COMBO_BOX(p));
        if (!slug) { gtk_label_set_text(GTK_LABEL(err),"Choose a project."); continue; }
        json_object *body = json_object_new_object(), *row = json_object_new_object();
        ed_set(body,"project",slug);
        gboolean valid = TRUE;
        for (int i = 0; i < count; ++i) {
            const char *s = gtk_entry_get_text(GTK_ENTRY(entries[i]));
            if (!*s) continue;
            if (feed || i == 0 || i == 7) ed_set(row,feed ? traffic[i] : keys[i],s);
            else {
                char *end;
                double n = g_ascii_strtod(s,&end);
                if (*end || !(n >= 0 && n <= 9e15)) valid = FALSE;
                json_object_object_add(row,keys[i],json_object_new_double(n));
            }
        }
        if (!valid) {
            json_object_put(body); json_object_put(row);
            gtk_label_set_text(GTK_LABEL(err),"Enter nonnegative numbers for readings.");
            continue;
        }
        if (feed) json_object_object_add(body,"cloudflare",row);
        else {
            json_object *list = json_object_new_array();
            json_object_array_add(list,row);
            json_object_object_add(body,"rows",list);
        }
        g_autofree char *tag = g_strdup_printf("list:%d",ANALYTICS);
        request_api(tag,"POST","/api/analytics",body);
        break;
    }
    gtk_widget_destroy(d);
}
static void metrics_free(gpointer state) {
    Metrics *m = state;
    g_object_unref(m->model);
    json_object_put(m->data);
    g_free(m);
}
static void metric_refresh_source(gpointer index) {
    int view = GPOINTER_TO_INT(index);
    g_autofree char *tag = g_strdup_printf("list:%d",view);
    feedback("Refreshing…");
    if (view == USAGE) request_api(tag,"GET","/api/usage?fresh=1",NULL);
    else request_api(tag,"POST","/api/analytics/refresh",json_object_new_object());
}
static void metric_record(void) { metric_add(FALSE); }
static void metric_connect(void) { metric_add(TRUE); }
static void metrics_show(int view,json_object *data) {
    // Replies can arrive after the user has left this dashboard.
    const char *name = views[view].path;
    if (g_strcmp0(gtk_stack_get_visible_child_name(GTK_STACK(pages)),name)) return;
    if (*strfield(data,"error")) { feedback(strfield(data,"error")); return; }
    GtkWidget *page = gtk_stack_get_visible_child(GTK_STACK(pages));
    g_autoptr(GList) old = gtk_container_get_children(GTK_CONTAINER(page));
    for (GList *p=old;p;p=p->next) gtk_widget_destroy(p->data);
    GtkWidget *box = group(page,"dashboard",GTK_ORIENTATION_VERTICAL,14,TRUE);
    Metrics *m = g_new0(Metrics,1);
    g_object_set_data_full(G_OBJECT(box),"metrics",m,metrics_free);
    m->usage = view == USAGE;
    m->data = json_object_get(data);
    m->end_day = m->usage ? g_get_real_time()/G_TIME_SPAN_DAY : metric_day(strfield(data,"today"));
    GtkWidget *bar = group(box,"metrics",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    m->project = metric_select(bar,"Project",(const char*[]){"All projects",NULL});
    json_object *projects = FIELD(m->usage ? data : board_data,"projects");
    for (size_t i = 0; i < ed_count(projects); i++) {
        json_object *p = ed_at(projects,i);
        if (!m->usage && !nav_in_group(strfield(p,"slug"))) continue;
        g_autofree char *index = g_strdup_printf("%zu",i);
        metric_option(m->project,m->usage ? index : strfield(p,"slug"),strfield(p,"name"));
    }
    m->period = metric_select(bar,"Period",(const char*[]){"7 days","30 days","90 days","180 days",m->usage ? "All time" : NULL,NULL});
    gtk_combo_box_set_active(GTK_COMBO_BOX(m->period),1);
    m->metric = metric_select(bar,"Metric",m->usage ?
        (const char*[]){"Cost","Tokens","Requests","Input","Output","Cache reads",NULL} :
        (const char*[]){"Visits","Signups","Users","Paying users","Trials","Revenue",NULL});
    m->source = metric_select(bar,m->usage ? "App" : "Currency",(const char*[]){m->usage ? "All apps" : NULL,NULL});
    if (m->usage) {
        json_object *apps = FIELD(data,"apps");
        for (size_t i = 0; i < ed_count(apps); ++i) {
            g_autofree char *id = g_strdup_printf("%zu",i);
            metric_option(m->source,id,json_object_get_string(ed_at(apps,i)));
        }
        m->split = metric_select(bar,"Breakdown",(const char*[]){"By project","By model","By app","By session",NULL});
    } else {
        g_autoptr(GHashTable) seen = g_hash_table_new(g_str_hash,g_str_equal);
        json_object *rows = FIELD(data,"rows");
        for (size_t i = 0; i < ed_count(rows); i++) {
            const char *currency = strfield(ed_at(rows,i),"currency");
            if (*currency && g_hash_table_add(seen,(gpointer)currency)) metric_option(m->source,currency,currency);
        }
        if (!g_hash_table_size(seen)) metric_option(m->source,"","Currency");
        gtk_combo_box_set_active(GTK_COMBO_BOX(m->source),0);
        m->split = metric_select(bar,"Breakdown",(const char*[]){"By project",NULL});
        gtk_widget_set_no_show_all(m->split,TRUE);
    }
    m->summary = ed_line(box,"","brand");
    m->chart = pack(box,gtk_drawing_area_new(),FALSE);
    gtk_widget_set_size_request(m->chart,-1,150);
    gtk_widget_set_has_tooltip(m->chart,TRUE);
    g_signal_connect(m->chart,"draw",G_CALLBACK(metric_draw),m);
    g_signal_connect(m->chart,"query-tooltip",G_CALLBACK(metric_tip),m);
    m->caption = ed_line(box,"","project");
    if (m->usage && ed_count(FIELD(data,"unpriced"))) ed_line(box,"Estimates exclude models without a known price.","status");
    json_object *errors = FIELD(data,"errors");
    for (size_t i = 0; i < ed_count(errors); ++i) ed_line(box,strfield(ed_at(errors,i),"message"),"status");
    m->model = gtk_list_store_new(4,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_STRING,G_TYPE_DOUBLE);
    GtkWidget *list = gtk_tree_view_new_with_model(GTK_TREE_MODEL(m->model));
    const char *headers[] = {"Group","Value","Latest reading"};
    for (int i = 0; i < 3; i++) {
        GtkCellRenderer *cell = gtk_cell_renderer_text_new();
        g_object_set(cell,"ellipsize",PANGO_ELLIPSIZE_END,"xpad",12,"ypad",8,NULL);
        GtkTreeViewColumn *col = gtk_tree_view_column_new_with_attributes(headers[i],cell,"text",i,NULL);
        gtk_tree_view_column_set_expand(col,i == 0);
        gtk_tree_view_column_set_min_width(col,i == 0 ? 300 : 160);
        gtk_tree_view_column_set_sort_column_id(col,i == 1 ? 3 : i);
        gtk_tree_view_append_column(GTK_TREE_VIEW(list),col);
    }
    gtk_tree_sortable_set_sort_column_id(GTK_TREE_SORTABLE(m->model),3,GTK_SORT_DESCENDING);
    scroller(box,list);
    GtkWidget *controls[] = {m->project,m->period,m->metric,m->source,m->split};
    for (int i = 0; i < G_N_ELEMENTS(controls); ++i)
        g_signal_connect(controls[i],"changed",G_CALLBACK(metric_refresh),m);
    metric_refresh(NULL,m);
    GtkWidget *actions = group(box,"metrics-footer",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    pack(actions,gtk_box_new(GTK_ORIENTATION_HORIZONTAL,0),TRUE);
    GtkWidget *refresh = button(actions,m->usage ? "Rescan usage" : "Refresh readings",NULL);
    g_signal_connect_swapped(refresh,"clicked",G_CALLBACK(metric_refresh_source),GINT_TO_POINTER(view));
    if (!m->usage) {
        button(actions,"Connect traffic…",G_CALLBACK(metric_connect));
        gtk_widget_set_name(button(actions,"Record readings…",G_CALLBACK(metric_record)),"primary");
    }
    gtk_widget_show_all(box);
}
