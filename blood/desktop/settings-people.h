// People, invitations and organizations are fetched only while this panel is open.
#pragma once

static const char *st_person_name(json_object *p) {
    const char *name = strfield(p,"name");
    return ed_is(p,"role","owner") ? st_owner_name(name) : name;
}
static json_object *st_selected(void) {
    int index = gtk_combo_box_get_active(GTK_COMBO_BOX(st.selection));
    return index < 0 ? NULL : ed_at(st.list,index);
}
static void st_reselect(GtkWidget *combo, gpointer unused) {
    g_free(st.focus);
    st.focus = ed_value(combo);
    st_reload();
}
static json_object *st_list(const char *caption, json_object *items, const char *id) {
    st.list = items;
    if (!ed_count(items)) return NULL;
    st.selection = ed_choice(st.body,caption,"",NULL);
    for (size_t i = 0; i < ed_count(items); i++) {
        json_object *item = ed_at(items,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.selection),strfield(item,id),st_person_name(item));
    }
    if (!st.focus || !gtk_combo_box_set_active_id(GTK_COMBO_BOX(st.selection),st.focus))
        gtk_combo_box_set_active(GTK_COMBO_BOX(st.selection),0);
    g_signal_connect(st.selection,"changed",G_CALLBACK(st_reselect),NULL);
    return st_selected();
}
static void st_link(json_object *item, const char *url) {
    if (*strfield(item,"qr")) {
        const char *svg = strfield(item,"qr");
        g_autoptr(GInputStream) stream = g_memory_input_stream_new_from_data(svg,strlen(svg),NULL);
        g_autoptr(GdkPixbuf) pix = gdk_pixbuf_new_from_stream_at_scale(stream,170,170,TRUE,NULL,NULL);
        if (pix) pack(st.body,gtk_image_new_from_pixbuf(pix),FALSE);
    }
    if (url && *url) {
        GtkWidget *entry = ed_entry(st_row(),"",url);
        gtk_editable_set_editable(GTK_EDITABLE(entry),FALSE);
        gtk_widget_set_tooltip_text(entry,"Select and copy this private link only for the intended recipient.");
    }
}
static void st_invite(GtkWidget *btn, gpointer unused) {
    gboolean add = !strcmp(st_key(btn),"new");
    json_object *person = add ? NULL : st_selected();
    json_object *current = st_get(person,"orgs");
    GtkWidget *box, *d = st_child(add ? "Invite someone" : "Choose organizations",add ? "Create invite" : "Save",&box);
    GtkWidget *name = add ? ed_entry(box,"Name","") : NULL;
    GtkWidget *guest = add ? pack(box,gtk_check_button_new_with_label("Guest access · read items and add notes only"),FALSE) : NULL;
    st_label(box,"This person sees only the organizations you select. Personal projects stay private.","reference");
    if (!ed_count(st.orgs)) st_label(box,"Create an organization before giving access to projects.","status");
    g_autoptr(GPtrArray) checks = g_ptr_array_new();
    GtkWidget *choices = gtk_box_new(GTK_ORIENTATION_VERTICAL,4);
    gtk_widget_set_size_request(scroller(box,choices),-1,145);
    for (size_t i = 0; i < ed_count(st.orgs); i++) {
        json_object *org = ed_at(st.orgs,i);
        GtkWidget *c = pack(choices,gtk_check_button_new_with_label(strfield(org,"name")),FALSE);
        for (size_t j = 0; j < ed_count(current); j++)
            if (!g_strcmp0(json_object_get_string(ed_at(current,j)),strfield(org,"slug")))
                gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(c),TRUE);
        g_ptr_array_add(checks,c);
    }
    if (ed_show(d) == GTK_RESPONSE_OK) {
        json_object *body = json_object_new_object(), *slugs = json_object_new_array();
        for (guint i = 0; i < checks->len; i++) {
            if (gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(g_ptr_array_index(checks,i))))
                json_object_array_add(slugs,json_object_new_string(strfield(ed_at(st.orgs,i),"slug")));
        }
        json_object_object_add(body,"orgs",slugs);
        if (add) {
            ed_set(body,"name",gtk_entry_get_text(GTK_ENTRY(name)));
            json_object_object_add(body,"guest",json_object_new_boolean(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(guest))));
            json_object_object_add(body,"invite",json_object_new_boolean(TRUE));
            json_object *data = st_call("POST","/api/people",body);
            if (data) {
                g_free(st.focus);
                st.focus = g_strdup(strfield(data,"added"));
                st_reload();
            }
        } else {
            g_autofree char *path = g_strdup_printf("/api/people/%s/orgs",strfield(person,"id"));
            st_update("PUT",path,body);
        }
    }
    gtk_widget_destroy(d);
}
static void st_person_action(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    json_object *person = st_selected();
    const char *id = strfield(person,"id");
    g_autofree char *path = g_strdup_printf("/api/people/%s",id);
    if (!strcmp(key,"pair")) {
        if (st_get(st.devices,"pairing") && !st_confirm("Replace the current pairing code?","Replace")) return;
        st_update("POST","/api/devices/pairing",st_pair("person",id));
    } else if (!strcmp(key,"cancel")) st_update("DELETE","/api/devices/pairing",NULL);
    else if (!strcmp(key,"invite") || !strcmp(key,"revoke")) {
        g_autofree char *invite = g_strconcat(path,"/invite",NULL);
        st_update(!strcmp(key,"invite") ? "POST" : "DELETE",invite,NULL);
    } else if (!strcmp(key,"name")) {
        g_autofree char *text = st_prompt("Name",st_person_name(person),"Rename");
        if (text && *text) st_update("PATCH",path,st_pair("name",text));
    } else if (!strcmp(key,"remove")) {
        if (st_confirm("Remove this person and revoke access for all their devices?","Remove person"))
            st_update("DELETE",path,NULL);
    } else if (!strcmp(key,"guest")) {
        gboolean guest = !intfield(person,"guest");
        if (!st_confirm(guest ? "Limit access to reading and adding notes?" : "Let this member create and edit work and use their own computers for agents?","Change access")) return;
        json_object *b = json_object_new_object();
        json_object_object_add(b,"guest",json_object_new_boolean(guest));
        st_update("PATCH",path,b);
    } else if (!strcmp(key,"limits")) {
        GtkWidget *box, *d = st_child("Agent limits","Save",&box), *fields[3];
        st_label(box,"Leave a field empty to use the board limit.","reference");
        const char *keys[] = {"atOnce","perDay","cap"}, *names[] = {"At once","Per day","Daily cost ($)"};
        for (int i = 0; i < 3; i++)
            fields[i] = ed_entry(ed_row(box,names[i]),"",strfield(st_get(person,"agents"),keys[i]));
        if (ed_show(d) == GTK_RESPONSE_OK) {
            g_autofree char *limits = g_strconcat(path,"/agents",NULL);
            json_object *b = json_object_new_object();
            for (int i = 0; i < 3; i++) ed_set(b,keys[i],gtk_entry_get_text(GTK_ENTRY(fields[i])));
            st_update("PUT",limits,b);
        }
        gtk_widget_destroy(d);
    }
}
static void st_device_action(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    if (!strcmp(key,"all")) {
        if (st_confirm("Disconnect every other device from the board? They will have to pair again.","Disconnect"))
            st_update("DELETE","/api/devices",NULL);
    } else if (!strcmp(key,"join")) {
        g_autofree char *link = st_prompt("Join a shared board with a pairing link","","Join");
        if (link && *link && st_confirm("Switch this computer and its agents to the shared board? The current local board stays on disk.","Join board") &&
            st_write("POST","/api/sync/join",st_pair("link",link)))
            st_message("Board joined","Quit Workbench Native and reopen it to use the shared board.");
    } else {
        g_autofree char *path = g_strconcat("/api/devices/",key+1,NULL);
        if (*key == '-') {
            if (st_confirm("Disconnect this device? It will have to pair again.","Disconnect")) st_update("DELETE",path,NULL);
            return;
        }
        GtkWidget *box, *d = st_child("Give this device another person’s access?","Move device",&box);
        GtkWidget *pick = ed_choice(box,"New owner","",NULL);
        json_object *people = st_get(st.devices,"people");
        for (size_t i = 0; i < ed_count(people); i++) {
            json_object *p = ed_at(people,i);
            if (!ed_is(p,"id",strfield(st_selected(),"id")))
                gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(pick),strfield(p,"id"),st_person_name(p));
        }
        gtk_combo_box_set_active(GTK_COMBO_BOX(pick),0);
        if (ed_show(d) == GTK_RESPONSE_OK)
            st_update("PATCH",path,st_pair("person",gtk_combo_box_get_active_id(GTK_COMBO_BOX(pick))));
        gtk_widget_destroy(d);
    }
}
static void st_people(void) {
    if (!st.devices) return;
    if (st.owner) st.orgs = st_read("/api/orgs");
    json_object *people = st_get(st.devices,"people"), *pair = st_get(st.devices,"pairing");
    GtkWidget *bar = st_row();
    if (st.owner && st.orgs) st_action(bar,"Invite someone…",G_CALLBACK(st_invite),"new");
    if (!intfield(st.devices,"cloud") && st.owner) st_action(bar,"Join shared board…",G_CALLBACK(st_device_action),"join");
    if (st.owner && ed_count(st_get(st.devices,"devices")))
        st_action(bar,"Disconnect all others…",G_CALLBACK(st_device_action),"all");
    json_object *p = st_list("Person",people,"id");
    if (!p) return;
    gboolean owner = ed_is(p,"role","owner");
    st_hint(owner ? "Board owner · all projects" : intfield(p,"guest") ? "Guest · read and comment" : "Member");
    bar = st_row();
    st_action(bar,"Add a device",G_CALLBACK(st_person_action),"pair");
    if (st.owner) {
        st_action(bar,"Rename…",G_CALLBACK(st_person_action),"name");
        if (!owner) {
            if (st.orgs) st_action(bar,"Organizations…",G_CALLBACK(st_invite),"orgs");
            st_action(bar,"Remove…",G_CALLBACK(st_person_action),"remove");
            bar = st_row();
            st_action(bar,intfield(p,"guest") ? "Make member…" : "Make guest…",G_CALLBACK(st_person_action),"guest");
            if (!intfield(p,"guest")) st_action(bar,"Agent limits…",G_CALLBACK(st_person_action),"limits");
            json_object *invites = st_get(st.devices,"invites"), *inv = NULL;
            for (size_t n = 0; n < ed_count(invites); n++)
                if (ed_is(ed_at(invites,n),"person",strfield(p,"id"))) inv = ed_at(invites,n);
            if (!inv || !intfield(inv,"open")) st_action(bar,"Create invite link",G_CALLBACK(st_person_action),"invite");
            else {
                st_action(bar,"Cancel invite",G_CALLBACK(st_person_action),"revoke");
                st_title("Private invitation");
                st_link(inv,strfield(inv,"url"));
            }
        }
    }
    if (pair) {
        g_autofree char *title = g_strdup_printf("Pairing code for %s · %s",st_owner_name(strfield(pair,"for")),strfield(pair,"code"));
        st_title(title);
        json_object *urls = st_get(pair,"urls");
        st_link(pair,json_object_get_string(ed_at(urls,0)));
        for (size_t i = 1; i < ed_count(urls); i++) st_hint(json_object_get_string(ed_at(urls,i)));
        if (!ed_count(urls)) st_hint("Start network access on the computer running the board before pairing a phone.");
        st_action(st_row(),"Cancel pairing",G_CALLBACK(st_person_action),"cancel");
    }
    json_object *devices = st_get(p,"devices");
    st_title(ed_count(devices) ? "Paired devices" : "No paired devices");
    for (size_t i = 0; i < ed_count(devices); i++) {
        json_object *d = ed_at(devices,i);
        gboolean here = ed_is(d,"id",strfield(st.devices,"me"));
        GtkWidget *row = st_row();
        g_autofree char *label = g_strdup_printf("%s%s · %s",strfield(d,"name"),here ? " (this device)" : "",strfield(d,"last_seen_at"));
        gtk_widget_set_hexpand(st_label(row,label,"caption"),TRUE);
        if (here) continue;
        if (st.owner && ed_count(people) > 1) {
            g_autofree char *id = g_strconcat("+",strfield(d,"id"),NULL);
            st_action(row,"Move…",G_CALLBACK(st_device_action),id);
        }
        g_autofree char *id = g_strconcat("-",strfield(d,"id"),NULL);
        st_action(row,"Disconnect…",G_CALLBACK(st_device_action),id);
    }
}

static void st_org_action(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    if (!strcmp(key,"new")) {
        g_autofree char *name = st_prompt("Organization name","","Create");
        if (name && *name) st_update("POST","/api/orgs",st_pair("name",name));
        return;
    }
    json_object *org = st_selected();
    const char *slug = strfield(org,"slug");
    g_autofree char *path = g_strconcat("/api/orgs/",slug,NULL);
    if (!strcmp(key,"rename")) {
        g_autofree char *name = st_prompt("Organization name",strfield(org,"name"),"Rename");
        if (name && *name) st_update("PATCH",path,st_pair("name",name));
    } else if (!strcmp(key,"remove")) {
        if (st_confirm("Remove this organization? Its projects become personal and members lose access.","Remove"))
            st_update("DELETE",path,NULL);
    } else if (!strcmp(key,"move")) {
        const char *project = gtk_combo_box_get_active_id(GTK_COMBO_BOX(st.project));
        const char *to = gtk_combo_box_get_active_id(GTK_COMBO_BOX(st.extra));
        if (!project || !to || !st_confirm("Changing the organization changes who can access this project. Proceed?","Move project")) return;
        g_autofree char *project_path = g_strconcat("/api/projects/",project,NULL);
        st_update("PATCH",project_path,st_pair("org",to));
    } else {
        int pos = gtk_combo_box_get_active(GTK_COMBO_BOX(st.selection));
        int next = pos + (!strcmp(key,"up") ? -1 : 1);
        int n = (int)ed_count(st.list);
        if (next < 0 || next >= n) return;
        json_object *b = json_object_new_object(), *slugs = json_object_new_array();
        for (int i = 0; i < n; i++)
            json_object_array_add(slugs,json_object_new_string(strfield(ed_at(st.list,i == pos ? next : i == next ? pos : i),"slug")));
        json_object_object_add(b,"slugs",slugs);
        g_free(st.focus); st.focus = g_strdup(slug);
        st_update("PUT","/api/org-order",b);
    }
}
static void st_orgs(void) {
    st.orgs = st_read("/api/orgs");
    if (!st.orgs) return;
    if (st.owner) st_action(st_row(),"New organization…",G_CALLBACK(st_org_action),"new");
    json_object *org = st_list("Organization",st.orgs,"slug");
    if (!org) { st_hint("No organizations yet."); return; }
    if (st.owner) {
        GtkWidget *bar = st_row();
        st_action(bar,"Rename…",G_CALLBACK(st_org_action),"rename");
        st_action(bar,"Move up",G_CALLBACK(st_org_action),"up");
        st_action(bar,"Move down",G_CALLBACK(st_org_action),"down");
        st_action(bar,"Remove…",G_CALLBACK(st_org_action),"remove");
    }
    json_object *projects = st_get(org,"projects");
    st_title("Projects in this organization");
    for (size_t n = 0; n < ed_count(projects); n++) st_hint(json_object_get_string(ed_at(projects,n)));
    if (!ed_count(projects)) st_hint("No projects assigned.");
    if (!st.owner) return;
    json_object *available = st_read("/api/projects");
    if (!ed_count(available)) return;
    st_title("Move a project");
    st.project = ed_choice(st.body,"Project","",NULL);
    for (size_t n = 0; n < ed_count(available); n++) {
        json_object *p = ed_at(available,n);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.project),strfield(p,"slug"),strfield(p,"name"));
    }
    gtk_combo_box_set_active(GTK_COMBO_BOX(st.project),0);
    st.extra = ed_choice(st.body,"Destination","",(const char *[]){"","Personal",NULL});
    for (size_t i = 0; i < ed_count(st.orgs); i++) {
        json_object *o = ed_at(st.orgs,i);
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.extra),strfield(o,"slug"),strfield(o,"name"));
    }
    gtk_combo_box_set_active_id(GTK_COMBO_BOX(st.extra),strfield(org,"slug"));
    st_action(st_row(),"Move project…",G_CALLBACK(st_org_action),"move");
}
