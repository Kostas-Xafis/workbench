// Details and actions use the board's run IDs and authorization checks.
#pragma once
static void activity_fetch(const char *kind,int id) {
    g_autofree char *tag = g_strdup_printf("activity:%s:%d",kind,id);
    g_autofree char *path = g_strdup_printf(!strcmp(kind,"diff") ?
        "/api/items/%d/diff" : "/api/runs/%d/events",id);
    request_api(tag,"GET",path,NULL);
}
static void activity_text(GtkWidget *box,const char *text,int height) {
    GtkWidget *view = ed_text(box,text,height);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(view),FALSE);
    gtk_text_view_set_cursor_visible(GTK_TEXT_VIEW(view),FALSE);
}
static void activity_fields(GString *text,json_object *row,const char **keys) {
    for (int i = 0; keys[i]; i+=2) {
        const char *value = strfield(row,keys[i]);
        if (*value) g_string_append_printf(text,"%s    %s\n",keys[i+1],value);
    }
}
static void activity_show(json_object *row,int view) {
    if (!row) { feedback("Choose a row first."); return; }
    json_object *item = view == CATCHUP ? row : FIELD(row,"item");
    int id = intfield(item,"id"), run = intfield(FIELD(row,"run"),"id");
    gboolean permission = view == PERMISSIONS;
    if (permission) id = intfield(row,"item_id");
    const char *name = strfield((permission || view == JOBS) ? row : item,"title");
    GtkWidget *box, *d = ed_dialog(views[view].name,id ? "Open item" : NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(d),690,455);
    ed_line(box,name,"brand");
    GString *text = g_string_new("");
    if (permission) {
        activity_fields(text,row,(const char*[]){"project","Project","tool","Tool","what","Requested",
            "asked_at","Requested at","detail","Details",NULL});
        gtk_dialog_add_button(GTK_DIALOG(d),"Deny",10);
        gtk_dialog_add_button(GTK_DIALOG(d),"Allow once…",11);
        gtk_dialog_add_button(GTK_DIALOG(d),"Allow this run…",12);
    } else {
        activity_fields(text,row,(const char*[]){"project","Project","workflow","Workflow","branch","Branch",
            "base","Base","status","Status","ahead","Commits ahead","why","Reason","unknown","Branch state",
            "started_at","Started","ended_at","Ended","done_at","Completed","alive_at","Last seen","eta_at","ETA",
            "progress","Progress","step","Step","exit_code","Exit code","outcome","Outcome","note","Note",
            "command","Command","cwd","Folder","last","Latest output",NULL});
        activity_fields(text,FIELD(row,"event"),(const char*[]){"text","Latest event",NULL});
        activity_fields(text,FIELD(row,"land"),(const char*[]){"why","Merge",NULL});
        activity_fields(text,FIELD(row,"again"),(const char*[]){"why","Retry",NULL});
        json_object *also = FIELD(row,"also");
        for (size_t n = 0; n < ed_count(also); n++)
            g_string_append_printf(text,"Also on this branch    %s\n",strfield(ed_at(also,n),"title"));
        if (id && *strfield(row,"branch")) gtk_dialog_add_button(GTK_DIALOG(d),"Review changes",1);
        if (run) gtk_dialog_add_button(GTK_DIALOG(d),"Activity",2);
        if (view == AGENTS && intfield(FIELD(row,"land"),"allowed"))
            gtk_dialog_add_button(GTK_DIALOG(d),"Merge…",3);
        if (view == AGENTS && intfield(FIELD(row,"again"),"allowed"))
            gtk_dialog_add_button(GTK_DIALOG(d),"Retry…",4);
        if (view == JOBS && g_str_has_prefix(strfield(row,"url"),"https://github.com/"))
            gtk_dialog_add_button(GTK_DIALOG(d),"Open on GitHub",5);
    }
    activity_text(box,text->str,225);
    g_string_free(text,TRUE);
    int response = ed_show(d);
    gtk_widget_destroy(d);
    if (response == GTK_RESPONSE_OK && id) reveal_item(id);
    if (response == 1) activity_fetch("diff",id);
    if (response == 2) activity_fetch("events",run);
    if (response == 3 || response == 4) {
        gboolean land = response == 3 || ed_is(FIELD(row,"again"),"kind","land");
        g_autofree char *confirm = land ? g_strdup_printf("Start an agent to merge %s for “%s”?",strfield(row,"branch"),name)
            : g_strdup_printf("Start another agent run for “%s”?",name);
        if (!ed_confirm(window,confirm,"Start agent")) return;
        if (land) ed_send(id,"/land",NULL,NULL);
        else {
            json_object *body = json_object_new_object();
            json_object_object_add(body,"item",json_object_new_int(id));
            request_api("saved","POST","/api/runs",body);
        }
    }
    if (response == 5) gtk_show_uri_on_window(GTK_WINDOW(window),strfield(row,"url"),GDK_CURRENT_TIME,NULL);
    if (response >= 10 && response <= 12) {
        if (response != 10 && !ed_confirm(window,response == 11 ? "Allow this specific request?" :
                "Allow this tool for all remaining requests in this run?","Allow")) return;
        json_object *body = json_object_new_object();
        ed_set(body,"answer",response == 10 ? "deny" : response == 11 ? "allow" : "run");
        g_autofree char *path = g_strdup_printf("/api/permissions/%d",intfield(row,"id"));
        request_api("saved","POST",path,body);
    }
}
static void activity_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (!ok) { feedback(error); return; }
    gboolean diff = g_str_has_prefix(tag,"activity:diff:");
    int id = atoi(strrchr(tag,':')+1);
    GtkWidget *box, *d = ed_dialog(diff ? "Branch comparison" : "Agent activity",NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(d),800,575);
    GString *text = g_string_new("");
    if (diff) {
        g_autofree char *name = g_strdup_printf("%s → %s",strfield(data,"branch"),strfield(data,"base"));
        ed_line(box,name,"brand");
        json_object *files = FIELD(data,"files"), *commits = FIELD(data,"commits");
        g_string_append_printf(text,"%zu files   +%d   −%d\n\n",ed_count(files),intfield(data,"added"),intfield(data,"removed"));
        for (size_t i = 0; i < ed_count(commits); ++i) {
            json_object *c = ed_at(commits,i);
            g_string_append_printf(text,"%s   %s\n",strfield(c,"short"),strfield(c,"subject"));
        }
        g_string_append(text,"\n");
        for (size_t i = 0; i < ed_count(files); ++i) {
            json_object *f = ed_at(files,i);
            if (!FIELD(f,"added")) g_string_append_printf(text,"Binary    %s\n",strfield(f,"path"));
            else g_string_append_printf(text,"+%d   −%d    %s\n",intfield(f,"added"),intfield(f,"removed"),strfield(f,"path"));
        }
    } else {
        json_object *events = FIELD(data,"events");
        ed_line(box,strfield(FIELD(data,"run"),"status"),"status");
        for (size_t i = 0; i < ed_count(events); ++i) {
            json_object *e = ed_at(events,i);
            g_string_append_printf(text,"%s · %s %s\n%s\n\n",strfield(e,"at"),strfield(e,"kind"),strfield(e,"tool"),strfield(e,"text"));
        }
        gtk_dialog_add_button(GTK_DIALOG(d),"Permissions",2);
    }
    activity_text(box,text->len ? text->str : "No activity yet.",350);
    g_string_free(text,TRUE);
    gtk_dialog_add_button(GTK_DIALOG(d),"Reload",1);
    int action = ed_show(d);
    gtk_widget_destroy(d);
    if (action == 1) activity_fetch(diff ? "diff" : "events",id);
    if (action == 2) panel_load(PERMISSIONS);
}
