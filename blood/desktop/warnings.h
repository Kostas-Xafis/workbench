// The board supplies tracker levels. Never run tracker commands or refresh
// external services here. The exact reading stays in the tooltip.
#pragma once

static void nav_tracker_load(void) {
    if (nav.loading_trackers) return;
    nav.loading_trackers = TRUE;
    request_api("nav:trackers","GET","/api/trackers",NULL);
}
static void nav_tracker_open(GtkButton *button,gpointer id) {
    tr_open(id);
    nav_tracker_load();
}
static char *nav_short_number(json_object *value) {
    double n = json_object_get_double(value);
    const char *suffix[] = {"","K","M","B","T"};
    int scale = 0;
    while ((n>=1000 || n<=-1000) && scale<4) { n/=1000; scale++; }
    // Match the board's compact decimal rounding at half units.
    if (scale && n>-1000 && n<1000) {
        n = (int)(n*10 + (n<0 ? -0.5 : 0.5))/10.0;
        if ((n>=1000 || n<=-1000) && scale<4) { n/=1000; scale++; }
    }
    char s[400];
    g_ascii_formatd(s,sizeof s,scale ? "%.1f" : "%.2f",n);
    char *end = s+strlen(s);
    if (strchr(s,'.')) {
        while (end>s && end[-1]=='0') *--end=0;
        if (end>s && end[-1]=='.') *--end=0;
    }
    return g_strconcat(s,suffix[scale],NULL);
}
static char *nav_meter_value(json_object *meter) {
    json_object *value = json_object_object_get(meter,"value"), *max = json_object_object_get(meter,"max");
    if (!value) return g_strdup(strfield(meter,"text"));
    const char *unit = strfield(meter,"unit");
    const char *currency = !strcmp(unit,"$") || !strcmp(unit,"€") || !strcmp(unit,"£") ? unit : "";
    g_autofree char *used = nav_short_number(value);
    g_autofree char *limit = max ? nav_short_number(max) : g_strdup("");
    return g_strconcat(currency,used,max ? "/" : "",max ? currency : "",limit,!strcmp(unit,"%") ? "%" : "",NULL);
}
static void nav_warning(json_object *t,json_object *project) {
    json_object *reading = json_object_object_get(t,"reading");
    json_object *meters = json_object_object_get(reading,"meters");
    json_object *m = ed_at(meters,0);
    for (size_t j=0;j<ed_count(meters);++j) {
        json_object *row = ed_at(meters,j);
        if (ed_is(row,"level",strfield(t,"level"))) { m = row; break; }
    }
    const char *title = strfield(t,"title");
    const char *name = project ? strfield(project,"name") : title;
    const char *part = ed_count(meters)>1 && *strfield(m,"label") ? strfield(m,"label") : project ? title : "";
    g_autofree char *what = g_strconcat(name,*part ? " · " : "",part,NULL);
    g_autofree char *value = nav_meter_value(m);
    g_autofree char *exact = tracker_values(t);
    g_autoptr(GString) tip = g_string_new(name);
    if (project) g_string_append_printf(tip," · %s",title);
    else g_string_append(tip," (every project)");
    g_string_append_printf(tip,"\n%s",exact);
    if (*strfield(reading,"resets_at")) g_string_append_printf(tip,"\nResets %s",strfield(reading,"resets_at"));
    if (*strfield(reading,"note")) g_string_append_printf(tip,"\n%s",strfield(reading,"note"));
    if (*strfield(t,"read_at")) g_string_append_printf(tip,"\nLast read %s",strfield(t,"read_at"));
    if (intfield(t,"stale")) g_string_append(tip,"\nReading may be out of date");

    GtkWidget *b = pack(nav.warnings,gtk_button_new(),FALSE);
    gtk_widget_set_name(b,ed_is(t,"level","bad") ? "nav-bad" : "nav-warn");
    gtk_widget_set_tooltip_text(b,tip->str);
    atk_object_set_name(gtk_widget_get_accessible(b),tip->str);
    GtkWidget *line = gtk_box_new(GTK_ORIENTATION_HORIZONTAL,6);
    gtk_container_add(GTK_CONTAINER(b),line);
    pack(line,gtk_image_new_from_icon_name("dialog-warning-symbolic",GTK_ICON_SIZE_MENU),FALSE);
    GtkWidget *caption = pack(line,gtk_label_new(what),TRUE);
    gtk_label_set_xalign(GTK_LABEL(caption),0);
    gtk_label_set_ellipsize(GTK_LABEL(caption),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(caption),12);
    GtkWidget *amount = pack(line,gtk_label_new(value),FALSE);
    gtk_widget_set_name(amount,"nav-meter");
    gtk_label_set_ellipsize(GTK_LABEL(amount),PANGO_ELLIPSIZE_END);
    gtk_label_set_max_width_chars(GTK_LABEL(amount),15);
    g_object_set_data(G_OBJECT(b),"caption",caption);
    g_object_set_data(G_OBJECT(b),"count",amount);
    if (project) {
        char *route = g_strconcat("project/",strfield(t,"project"),NULL);
        g_object_set_data_full(G_OBJECT(b),"route",route,g_free);
        g_signal_connect(b,"clicked",G_CALLBACK(nav_route),NULL);
    } else g_signal_connect(b,"clicked",G_CALLBACK(nav_tracker_open),GINT_TO_POINTER(intfield(t,"id")));
}
static void nav_warnings(void) {
    g_autoptr(GList) old = gtk_container_get_children(GTK_CONTAINER(nav.warnings));
    for (GList *p=old;p;p=p->next) gtk_widget_destroy(p->data);
    gboolean any = FALSE;
    for (int level=0;level<2;level++) {
        for (size_t i=0;i<ed_count(nav.trackers);i++) {
            json_object *t = ed_at(nav.trackers,i);
            if (!ed_is(t,"level",level ? "warn" : "bad")) continue;
            const char *slug = strfield(t,"project");
            json_object *project = *slug ? nav_find(slug) : NULL;
            if (*slug && (!project || *strfield(project,"archived_at") || !nav_in_group(slug))) continue;
            nav_warning(t,project);
            any = TRUE;
        }
    }
    if (any) gtk_widget_show_all(nav.warnings);
    else gtk_widget_hide(nav.warnings);
}
