#pragma once
static void st_share(GtkWidget *button, gpointer unused) {
    const char *action = st_key(button);
    if (!strcmp(action,"all")) {
        if (st_confirm("Stop every public report link now?","Stop all"))
            st_update("POST","/api/shares/stop-all",NULL);
        return;
    }
    gboolean extend = *action == '+';
    g_autofree char *path = g_strdup_printf("/api/reports/%d/share%s",atoi(action+1),extend ? "/extend" : "");
    if (st_confirm(extend ? "Extend access for anyone with the report link?" : "Stop this public link now?",extend ? "Extend" : "Stop"))
        st_update(extend ? "POST" : "DELETE",path,NULL);
}
static void st_privacy(void) {
    json_object *info = st_read("/api/settings/privacy");
    if (!info) return;
    st_title("Board access");
    st_hint(intfield(board_data,"cloud") ? "Shared board · access requires a paired device." :
        intfield(info,"lan") ? "Network access enabled · devices must pair first." : "Local access on this computer.");
    st_title("Vault & report link defaults");
    st_controls();
    button(st_row(),"Open vault",G_CALLBACK(vault_open));
    st_title("Project data sources");
    json_object *sources = st_get(info,"sources");
    if (!ed_count(sources)) st_hint("No project data sources.");
    for (size_t n = 0; n < ed_count(sources); n++) {
        json_object *s = ed_at(sources,n);
        g_autofree char *text = g_strdup_printf("%s · %s · %s\n%s",strfield(s,"project"),strfield(s,"name"),
            intfield(s,"write") ? "Read and write" : "Read only",strfield(s,"base_url"));
        st_hint(text);
    }
    if (intfield(board_data,"cloud")) return;
    st_title("Public report links");
    json_object *links = st_read("/api/shares");
    if (!ed_count(links)) st_hint("No active links.");
    for (size_t i = 0; i < ed_count(links); i++) {
        json_object *l = ed_at(links,i);
        g_autofree char *key = g_strdup_printf("+%d",intfield(l,"report"));
        GtkWidget *row = st_row();
        gtk_widget_set_hexpand(st_label(row,strfield(l,"title"),"caption"),TRUE);
        st_action(row,"Extend…",G_CALLBACK(st_share),key);
        key[0] = '-';
        st_action(row,"Stop…",G_CALLBACK(st_share),key);
        st_hint(strfield(l,"url"));
    }
    if (ed_count(links)) st_action(st_row(),"Stop all links…",G_CALLBACK(st_share),"all");
}
static void st_download(const char *api, const char *name) {
    GtkWidget *d = gtk_file_chooser_dialog_new("Save private board data",GTK_WINDOW(st.dialog),
        GTK_FILE_CHOOSER_ACTION_SAVE,"Cancel",GTK_RESPONSE_CANCEL,"Save",GTK_RESPONSE_OK,NULL);
    gtk_file_chooser_set_current_name(GTK_FILE_CHOOSER(d),name);
    gtk_file_chooser_set_local_only(GTK_FILE_CHOOSER(d),TRUE);
    g_autofree char *file = ed_show(d) == GTK_RESPONSE_OK ? gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(d)) : NULL;
    gtk_widget_destroy(d);
    if (!file) return;
    if (g_file_test(file,G_FILE_TEST_EXISTS)) { st_status("Choose a new file to avoid overwriting data."); return; }
    st_call("download",api,st_pair("destination",file));
}
static void st_data_action(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    if (!strcmp(key,"export")) st_download("/api/data/export","workbench-export.jsonl");
    else if (!strcmp(key,"backup")) st_update("POST","/api/data/backups",NULL);
    else if (!strcmp(key,"compact")) {
        if (st_confirm("Reclaim unused database space? Writes may pause briefly.","Compact"))
            st_update("POST","/api/data/compact",NULL);
    } else if (!strcmp(key,"tidy")) {
        json_object *preview = st_read("/api/data/tidy");
        if (!preview) return;
        g_autofree char *msg = st_removals(st_get(preview,"counts"));
        if (st_confirm(msg,"Clean up now")) st_update("POST","/api/data/tidy",NULL);
    } else {
        const char *name = gtk_combo_box_get_active_id(GTK_COMBO_BOX(st.extra));
        if (!name) return;
        g_autofree char *escaped = g_uri_escape_string(name,NULL,FALSE);
        gboolean instructions = !strcmp(key,"restore");
        g_autofree char *path = g_strconcat("/api/data/backups/",escaped,instructions ? "/restore" : "",NULL);
        if (!instructions) st_download(path,name);
        else {
            json_object *info = st_read(path);
            if (info) st_message("Restore commands · review before running",strfield(info,"all"));
        }
    }
}
static void st_data(void) {
    json_object *info = st_read("/api/data");
    if (!info) return;
    json_object *db = st_get(info,"db"), *backups = st_get(info,"backups"), *list = st_get(backups,"list");
    g_autofree char *size = g_format_size(json_object_get_int64(st_get(db,"bytes")));
    g_autofree char *summary = g_strdup_printf("%s · %d items · %d notes · %d images · %d report versions",size,
        intfield(st_get(db,"items"),"n"),intfield(st_get(db,"notes"),"n"),intfield(st_get(db,"images"),"n"),
        intfield(st_get(db,"reportVersions"),"n"));
    st_title(summary);
    if (!intfield(board_data,"cloud")) st_hint(strfield(db,"path"));
    st_hint("Exports and backups contain private board data. Store them in a protected location.");
    GtkWidget *row = st_row();
    st_action(row,"Export data…",G_CALLBACK(st_data_action),"export");
    if (!intfield(board_data,"cloud")) {
        st_action(row,"Back up now",G_CALLBACK(st_data_action),"backup");
        st_action(row,"Compact…",G_CALLBACK(st_data_action),"compact");
        if (ed_count(list)) {
            st_title("Saved backups");
            st_hint(strfield(backups,"dir"));
            st.extra = ed_choice(st.body,"Backup","",NULL);
            for (size_t i = 0; i < ed_count(list); i++) {
                json_object *backup = ed_at(list,i);
                const char *name = strfield(backup,"name");
                g_autofree char *bytes = g_format_size(json_object_get_int64(st_get(backup,"bytes")));
                g_autofree char *label = g_strdup_printf("%s · %s",name,bytes);
                gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.extra),name,label);
            }
            gtk_combo_box_set_active(GTK_COMBO_BOX(st.extra),0);
            row = st_row();
            st_action(row,"Download…",G_CALLBACK(st_data_action),"download");
            st_action(row,"Restore instructions…",G_CALLBACK(st_data_action),"restore");
        }
    } else st_hint("Cloud backups use the hosting account’s point-in-time recovery.");
    st_title("Retention");
    st_hint("Zero keeps all report versions or all closed items. Cleanup uses the saved limits.");
    st_controls();
    g_autofree char *summary2 = st_removals(st_get(info,"tidy"));
    st_hint(summary2);
    st_action(st_row(),"Clean up now…",G_CALLBACK(st_data_action),"tidy");
}

static void st_project_dialog(void) {
    projects_open("projects");
    st_reload();
}
static void st_project_action(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    json_object *p = g_object_get_data(G_OBJECT(button),"project");
    if (!p) p = st_selected();
    const char *slug = strfield(p,"slug");
    if (!strcmp(key,"update")) {
        if (!st_confirm("Create an agent task and start a run to update this project’s rules?","Start agent")) return;
        g_autofree char *path = g_strdup_printf("/api/projects/%s/agents",slug);
        st_update("POST",path,NULL);
    } else if (!strcmp(key,"rules")) {
        st_message("Instructions for your agent",strfield(st_get(p,"agents"),"prompt"));
    } else if (!strcmp(key,"remove")) {
        g_autofree char *msg = g_strdup_printf("Permanently remove the empty project %s? Its folder stays on disk.",strfield(p,"name"));
        if (!st_confirm(msg,"Remove project")) return;
        g_autofree char *path = g_strdup_printf("/api/projects/%s",slug);
        st_update("DELETE",path,NULL);
    } else if (!strcmp(key,"archive")) {
        gboolean archive = !*strfield(p,"archived_at");
        if (archive && !st_confirm("Archive this project and hide it from the sidebar?","Archive")) return;
        g_autofree char *path = g_strdup_printf("/api/projects/%s",slug);
        json_object *body = json_object_new_object();
        json_object_object_add(body,"archived",json_object_new_boolean(archive));
        st_update("PATCH",path,body);
    } else if (!strcmp(key,"name")) {
        g_autofree char *name = st_prompt("Project name",strfield(p,"name"),"Rename");
        if (name && *name && strcmp(name,strfield(p,"name"))) {
            g_autofree char *path = g_strdup_printf("/api/projects/%s",slug);
            st_update("PATCH",path,st_pair("name",name));
        }
    } else {
        json_object *device = ed_at(st_get(p,"folders"),atoi(key));
        g_autofree char *folder = st_prompt("Folder on this computer · leave empty to reset",strfield(device,"path"),"Save");
        if (folder) {
            g_autofree char *path = g_strdup_printf("/api/projects/%s/folder",slug);
            json_object *b = st_pair("device",strfield(device,"device"));
            ed_set(b,"path",folder);
            st_update("PUT",path,b);
        }
    }
}
static void sv_projects(json_object *projects);
static void st_add_folder(GtkWidget *button, gpointer unused) {
    int selected = gtk_combo_box_get_active(GTK_COMBO_BOX(st.extra));
    json_object *f = ed_at(g_object_get_data(G_OBJECT(button),"folders"),selected);
    if (!f) return;
    json_object *body = st_pair("slug",strfield(f,"slug"));
    ed_set(body,"name",strfield(f,"name"));
    ed_set(body,"path",strfield(f,"path"));
    st_update("POST","/api/projects",body);
}
static void st_projects(gboolean rules) {
    button(st_row(),"Manage projects…",G_CALLBACK(st_project_dialog));
    json_object *projects = st_read("/api/settings/projects");
    if (!projects) return;
    gboolean inline_list = st.embedded && st.page == ST_PROJECTS;
    if (inline_list) sv_projects(projects);
    json_object *p = inline_list ? NULL : st_list("Project",projects,"slug");
    if (p) {
        st_hint(strfield(p,"path"));
        json_object *agent = st_get(p,"agents"), *folders = st_get(p,"folders");
        if (agent) {
            g_autofree char *caption = g_strdup_printf("Project rules · %s",strfield(agent,"state"));
            st_title(caption);
            GtkWidget *row = st_row();
            st_action(row,"Copy instructions…",G_CALLBACK(st_project_action),"rules");
            st_action(row,"Update with agent…",G_CALLBACK(st_project_action),"update");
        }
        if (!rules) {
            for (size_t i = 0; i < ed_count(folders); i++) {
                json_object *f = ed_at(folders,i);
                GtkWidget *row = st_row();
                g_autofree char *who = g_strdup_printf("%s · %s",strfield(f,"name"),strfield(f,"path"));
                gtk_widget_set_hexpand(st_label(row,who,"caption"),TRUE);
                g_autofree char *key = g_strdup_printf("%zu",i);
                st_action(row,"Set folder…",G_CALLBACK(st_project_action),key);
            }
            if (*strfield(p,"archived_at")) st_action(st_row(),"Remove empty project…",G_CALLBACK(st_project_action),"remove");
        }
    }
    if (rules) return;
    json_object *folders = st_read("/api/settings/folders");
    if (!ed_count(folders)) return;
    st_title("Repositories available to add");
    st.extra = ed_choice(st.body,"Folder","",NULL);
    for (size_t i = 0; i < ed_count(folders); i++) {
        json_object *f = ed_at(folders,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.extra),strfield(f,"slug"),strfield(f,"path"));
    }
    gtk_combo_box_set_active(GTK_COMBO_BOX(st.extra),0);
    GtkWidget *b = st_action(st_row(),"Add as a project",G_CALLBACK(st_add_folder),"");
    g_object_set_data(G_OBJECT(b),"folders",folders);
}
static void st_health(void) {
    if (intfield(board_data,"cloud")) {
        st_hint("Health checks run on a local board. This board is hosted in the cloud.");
        return;
    }
    json_object *health = st_read("/api/settings/health");
    if (!health) return;
    json_object *host = st_get(health,"board"), *checks = st_get(health,"checks");
    g_autofree char *title = g_strdup_printf("Bun %s · port %d",strfield(host,"bun"),intfield(host,"port"));
    st_title(title);
    st_hint(strfield(host,"db"));
    for (size_t n = 0; n < ed_count(checks); n++) {
        json_object *check = ed_at(checks,n), *fixes = st_get(check,"fix");
        g_autofree char *heading = g_strdup_printf("%s · %s",strfield(check,"title"),strfield(check,"status"));
        st_title(heading);
        st_hint(strfield(check,"detail"));
        for (size_t j = 0; j < ed_count(fixes); j++) {
            json_object *fix = ed_at(fixes,j);
            st_hint(strfield(fix,"text"));
            if (*strfield(fix,"cmd")) st_hint(strfield(fix,"cmd"));
        }
    }
}
static void st_check_version(void) {
    if (st_write("POST","/api/update/check",NULL)) st_reload();
}
static void st_about(void) {
    json_object *data = st_read("/api/update");
    if (!data) return;
    json_object *latest = st_get(data,"latest");
    g_autofree char *summary = g_strdup_printf("Board server %s · %s",strfield(data,"version"),strfield(data,"how"));
    st_title(summary);
    if (latest) {
        g_autofree char *version = g_strdup_printf("Latest release · %s",strfield(latest,"version"));
        st_hint(version);
    }
    if (*strfield(data,"error")) st_hint(strfield(data,"error"));
    if (!intfield(board_data,"cloud")) {
        st_controls();
        button(st_row(),"Check board release",G_CALLBACK(st_check_version));
    } else st_hint("This board is updated through its cloud deployment.");
    button(st_row(),"Desktop settings…",G_CALLBACK(desktop_options));
}
