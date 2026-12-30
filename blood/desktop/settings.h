// The board remains authoritative for permission checks, defaults and validation.
// Each section owns its responses until its widgets have been destroyed.
#pragma once

static struct {
    GtkWidget *dialog, *section, *body, *status, *save;
    GtkWidget *selection, *extra, *project;
    GPtrArray *responses;
    GHashTable *fields;
    json_object *values, *defs, *devices, *orgs, *list;
    GMainLoop *wait;
    json_object *result;
    char *tag, *error, *focus;
    int page, step;
    gboolean ok, quit, owner, dirty, embedded;
} st;
static guint st_serial;
static void settings_view_reload(void);
static void settings_view_enter(const char *section);
static void settings_open(const char *section);
static void desktop_options(void);
static gboolean native_notifying(void);
static gboolean native_notify_set(gboolean);
static void projects_open(const char *view);
static void vault_open(void);

enum { ST_YOU, ST_AGENTS, ST_OWNERS, ST_PROJECTS, ST_PEOPLE, ST_ORGS, ST_PRIVACY,
       ST_DATA, ST_HEALTH, ST_DESKTOP, ST_ABOUT, ST_SETUP };
enum { ST_RELOAD = 100, ST_SWITCH, ST_SAVE };
static const struct { const char *id, *title; } st_pages[] = {
    {"you","Your board"}, {"agents","Agents"}, {"defaults","Assignments & deadlines"},
    {"projects","Projects & folders"}, {"people","People & devices"}, {"orgs","Organizations"},
    {"privacy","Privacy & sharing"}, {"data","Data & backups"}, {"health","Health checks"},
    {"notify","Desktop & notifications"}, {"about","About the board"}, {"welcome","Setup guide"}
};
static json_object *st_get(json_object *obj, const char *key) {
    return json_object_object_get(obj,key);
}
// Retain the owner's API identifier, but never use it as their display name.
static const char *st_owner_name(const char *name) {
    return !g_ascii_strcasecmp(name,"kostas") ? "Konstantinos" : name;
}
static void st_status(const char *text) {
    if (st.quit) return;
    gtk_label_set_text(GTK_LABEL(st.status),text);
    gtk_widget_set_tooltip_text(st.status,text);
}
static void st_release(gpointer obj) { json_object_put(obj); }

static gboolean st_welcome_idle(gpointer unused) {
    if (!st.dialog && !gtk_grab_get_current() && event != CLOSE) settings_open("welcome");
    return G_SOURCE_REMOVE;
}
static void settings_first_board(void) {
    static gboolean checked;
    if (checked) return;
    checked = TRUE;
    if (!intfield(board_data,"cloud") && (!ed_count(st_get(board_data,"projects")) || ed_count(st_get(board_data,"items")) < 10))
        request_api("settings:first","GET","/api/setup",NULL);
}
static void settings_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!strcmp(tag,"settings:first")) {
        json_object *state = st_get(data,"state");
        if (ok && state && !*strfield(state,"seen") && !intfield(state,"dismissed") && !intfield(state,"finished"))
            g_idle_add(st_welcome_idle,NULL);
        return;
    }
    if (!st.wait || g_strcmp0(tag,st.tag)) return;
    st.ok = ok;
    st.result = json_object_get(data);
    if (!ok) st.error = g_strdup(*error ? error : "The board could not complete this request.");
    g_main_loop_quit(st.wait);
}
static void st_exit(GtkWidget *unused, gpointer data) {
    st.quit = TRUE;
    if (st.wait) g_main_loop_quit(st.wait);
}
static gboolean st_deleting(GtkWidget *w, GdkEvent *ev, gpointer data) {
    return st.wait != NULL;
}
// Triggered only by the UI. Leave GTK's channel active while awaiting validation.
// Never wait inside the channel's reply callback.
static json_object *st_call(const char *method, const char *path, json_object *body) {
    if (st.quit || st.wait) { json_object_put(body); return NULL; }
    st.tag = g_strdup_printf("settings:%u", ++st_serial);
    st.wait = g_main_loop_new(NULL,FALSE);
    st.result = NULL;
    st.ok = FALSE;
    gboolean reading = !strcmp(method,"GET"), download = !strcmp(method,"download");
    st_status(reading ? "Loading…" : download ? "Downloading…" : "Saving…");
    gtk_widget_set_sensitive(st.dialog,FALSE);
    if (download) {
        ed_set(body,"path",path);
        send_request("download",st.tag,body);
    } else request_api(st.tag,method,path,body);
    g_main_loop_run(st.wait);
    g_clear_pointer(&st.wait,g_main_loop_unref);
    g_clear_pointer(&st.tag,g_free);
    if (!st.quit) gtk_widget_set_sensitive(st.dialog,TRUE);
    st_status(st.error ? st.error : reading ? "" : download ? "Download saved." : "Saved.");
    g_clear_pointer(&st.error,g_free);
    if (st.result) g_ptr_array_add(st.responses,st.result);
    return st.ok ? st.result : NULL;
}
static json_object *st_read(const char *path) { return st_call("GET",path,NULL); }
static gboolean st_write(const char *method, const char *path, json_object *body) {
    st_call(method,path,body ? body : json_object_new_object());
    return st.ok;
}
static void st_reload(void) {
    if (st.embedded) settings_view_reload();
    else gtk_dialog_response(GTK_DIALOG(st.dialog),ST_RELOAD);
}
static void st_update(const char *method, const char *path, json_object *body) {
    if (st_write(method,path,body)) st_reload();
}
static json_object *st_pair(const char *key, const char *value) {
    json_object *b = json_object_new_object();
    ed_set(b,key,value);
    return b;
}
static GtkWidget *st_row(void) { return group(st.body,"row",GTK_ORIENTATION_HORIZONTAL,8,FALSE); }
static GtkWidget *st_label(GtkWidget *box, const char *text, const char *name) {
    GtkWidget *w = ed_line(box,text,name);
    gtk_label_set_max_width_chars(GTK_LABEL(w),78);
    return w;
}
static void st_hint(const char *text) {
    GtkWidget *l = st_label(st.body,text,"reference");
    gtk_label_set_selectable(GTK_LABEL(l),TRUE);
}
static void st_title(const char *text) {
    GtkWidget *l = st_label(st.body,text,"status");
    gtk_widget_set_margin_top(l,8);
}
static GtkWidget *st_action(GtkWidget *box, const char *name, GCallback cb, const char *action) {
    GtkWidget *btn = pack(box,gtk_button_new_with_label(name),FALSE);
    g_object_set_data_full(G_OBJECT(btn),"key",g_strdup(action),g_free);
    g_signal_connect(btn,"clicked",cb,NULL);
    return btn;
}
static const char *st_key(GtkWidget *button) { return g_object_get_data(G_OBJECT(button),"key"); }
static gboolean st_confirm(const char *message, const char *yes) {
    return ed_confirm(st.dialog,message,yes);
}
static GtkWidget *st_child(const char *title, const char *ok, GtkWidget **box) {
    GtkWidget *d = ed_dialog(title,ok,box);
    gtk_window_set_transient_for(GTK_WINDOW(d),GTK_WINDOW(st.dialog));
    return d;
}
static char *st_prompt(const char *title, const char *initial, const char *ok) {
    GtkWidget *box, *d = st_child(title,ok,&box);
    GtkWidget *field = ed_entry(box,title,initial);
    gtk_entry_set_activates_default(GTK_ENTRY(field),TRUE);
    char *text = ed_show(d) == GTK_RESPONSE_OK ? ed_value(field) : NULL;
    gtk_widget_destroy(d);
    return text ? g_strstrip(text) : NULL;
}
static void st_message(const char *title, const char *text) {
    GtkWidget *box, *d = st_child(title,NULL,&box);
    GtkWidget *v = ed_text(box,text,230);
    gtk_text_view_set_editable(GTK_TEXT_VIEW(v),FALSE);
    ed_show(d);
    gtk_widget_destroy(d);
}
static void st_select(GtkWidget *w, gpointer unused) {
    if (st.wait) return;
    gtk_dialog_response(GTK_DIALOG(st.dialog),ST_SWITCH);
}
static void st_dirty(GtkWidget *w, gpointer unused) {
    st.dirty = TRUE;
    if (st.embedded) st_status("Unsaved changes");
    gtk_style_context_add_class(gtk_widget_get_style_context(st.save),"suggested-action");
    gtk_widget_set_sensitive(st.save,TRUE);
}
static int st_group(const char *key) {
    if (!strcmp(key,"org") || !strcmp(key,"setup")) return -1;
    if (g_str_has_prefix(key,"agents.") || !strcmp(key,"vault.agents")) return ST_AGENTS;
    if (g_str_has_prefix(key,"owner.") || g_str_has_prefix(key,"asks.")) return ST_OWNERS;
    if (g_str_has_prefix(key,"backups.") || g_str_has_prefix(key,"keep.")) return ST_DATA;
    if (g_str_has_prefix(key,"vault.") || g_str_has_prefix(key,"share.")) return ST_PRIVACY;
    if (g_str_has_prefix(key,"updates.")) return ST_ABOUT;
    return ST_YOU;
}
static const char *st_options(const char *key) {
    if (g_str_has_prefix(key,"owner.")) return "kostas|agent";
    if (g_str_has_prefix(key,"share.")) return "1|2|4|8|12|24";
    if (!strcmp(key,"agents.kind")) return "codex|claude|dsh";
    if (!strcmp(key,"agents.codex-model")) return "|gpt-6.3-astra|gpt-6.2-sol|gpt-6-luna";
    if (!strcmp(key,"agents.mode")) return "|auto|acceptEdits|plan|dontAsk|bypassPermissions";
    if (!strcmp(key,"agents.model")) return "|fable|opus|sonnet|haiku";
    if (!strcmp(key,"agents.codex-effort") || !strcmp(key,"agents.effort")) return "|low|medium|high|xhigh|max";
    if (!strcmp(key,"agents.unblocked")) return "tell|send";
    if (!strcmp(key,"agents.autopilot-trackers")) return "bad|warn|off";
    return NULL;
}
static void st_default(GtkWidget *button, gpointer unused) {
    const char *key = st_key(button);
    GtkWidget *w = g_hash_table_lookup(st.fields,key);
    json_object *def = st_get(st.defs,key);
    const char *value = strfield(def,"default");
    if (GTK_IS_COMBO_BOX(w)) gtk_combo_box_set_active_id(GTK_COMBO_BOX(w),value);
    else if (GTK_IS_TOGGLE_BUTTON(w)) gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(w),intfield(def,"default"));
    else gtk_entry_set_text(GTK_ENTRY(w),value);
}
static void st_test_agent(GtkWidget *button, gpointer unused) {
    GtkWidget *field = g_hash_table_lookup(st.fields,st_key(button));
    const char *command = gtk_entry_get_text(GTK_ENTRY(field));
    g_autofree char *question = g_strdup_printf("Check the executable’s version and help on the computer running the board?\n\n%s",command);
    if (!*command || !st_confirm(question,"Check command")) return;
    json_object *result = st_call("POST","/api/runs/test",st_pair("command",command));
    if (!result) return;
    g_autofree char *text = g_strdup_printf("%s\n%s\n%s",strfield(result,"path"),strfield(result,"version"),strfield(result,"problem"));
    st_message(intfield(result,"ok") ? "Command found" : "Command problem",text);
}
static void st_controls(void) {
    if (!st.owner || !st.defs || !st.values) return;
    GtkWidget *list = NULL;
    json_object_object_foreach(st.defs,key,def) {
        if (st_group(key) != st.page || !st_get(st.values,key)) continue;
        const char *value = strfield(st.values,key), *choices = st_options(key);
        if (!strcmp(key,"name")) value = st_owner_name(value);
        if (st.embedded && !list) list = group(st.body,"sv-options",GTK_ORIENTATION_VERTICAL,0,FALSE);
        GtkWidget *row = list ? group(list,"sv-option",GTK_ORIENTATION_HORIZONTAL,12,FALSE) : st_row(), *w;
        GtkWidget *caption = st_label(row,strfield(def,"about"),"caption");
        gtk_widget_set_size_request(caption,st.embedded ? 146 : 258,-1);
        gtk_label_set_max_width_chars(GTK_LABEL(caption),st.embedded ? 36 : 28);
        if (st.embedded) gtk_widget_set_hexpand(caption,TRUE);
        if (choices) {
            w = pack(row,gtk_combo_box_text_new(),TRUE);
            g_auto(GStrv) opts = g_strsplit(choices,"|",-1);
            for (char **s = opts; *s; s++) {
                const char *title = !**s ? "From command" : !strcmp(*s,"kostas") ? "Board owner" :
                    !strcmp(*s,"agent") ? "Agent" : *s;
                gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(w),*s,title);
            }
            if (!gtk_combo_box_set_active_id(GTK_COMBO_BOX(w),value)) {
                gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(w),value,value);
                gtk_combo_box_set_active_id(GTK_COMBO_BOX(w),value);
            }
            g_signal_connect(w,"changed",G_CALLBACK(st_dirty),NULL);
        } else if (json_object_is_type(st_get(def,"default"),json_type_boolean)) {
            w = pack(row,gtk_check_button_new_with_label("Enabled"),TRUE);
            gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(w),intfield(st.values,key));
            g_signal_connect(w,"toggled",G_CALLBACK(st_dirty),NULL);
        } else {
            w = ed_entry(row,"",value);
            g_signal_connect(w,"changed",G_CALLBACK(st_dirty),NULL);
        }
        if (st.embedded) {
            gtk_widget_set_valign(w,GTK_ALIGN_CENTER);
            gtk_widget_set_tooltip_text(w,strfield(def,"about"));
            atk_object_set_name(gtk_widget_get_accessible(w),strfield(def,"about"));
            if (GTK_IS_ENTRY(w)) gtk_entry_set_width_chars(GTK_ENTRY(w),12);
        }
        g_hash_table_insert(st.fields,key,w);
        if (strcmp(key,"name")) gtk_widget_set_name(st_action(row,"Reset",G_CALLBACK(st_default),key),"sv-reset");
        if (!strcmp(key,"agents.command") || !strcmp(key,"agents.codex-command") || !strcmp(key,"agents.dsh-command"))
            st_action(row,"Test…",G_CALLBACK(st_test_agent),key);
    }
}
static char *st_removals(json_object *counts) {
    return g_strdup_printf("This would remove %d backups, %d report versions, %d readings, %d closed items and %d notes.",
        intfield(counts,"backups"),intfield(counts,"reportVersions"),intfield(counts,"trackerReadings"),
        intfield(counts,"items"),intfield(counts,"notes"));
}
static gboolean st_save_fields(void) {
    json_object *patch = json_object_new_object();
    GHashTableIter iter;
    gpointer k,v;
    g_hash_table_iter_init(&iter,st.fields);
    while (g_hash_table_iter_next(&iter,&k,&v)) {
        const char *key = k;
        json_object *value;
        if (GTK_IS_TOGGLE_BUTTON(v))
            value = json_object_new_boolean(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(v)));
        else {
            g_autofree char *text = ed_value(v);
            if (!strcmp(key,"name") && !strcmp(text,st_owner_name(strfield(st.values,key)))) continue;
            if (json_object_is_type(st_get(st.values,key),json_type_int)) {
                gint64 n;
                if (!g_ascii_string_to_signed(text,10,0,G_MAXINT,&n,NULL)) {
                    g_autofree char *err = g_strdup_printf("%s needs a whole number.",strfield(st_get(st.defs,key),"about"));
                    st_status(err);
                    json_object_put(patch);
                    gtk_widget_grab_focus(v);
                    return FALSE;
                }
                value = json_object_new_int64(n);
            } else value = json_object_new_string(text);
        }
        if (json_object_equal(value,st_get(st.values,key))) json_object_put(value);
        else json_object_object_add(patch,key,value);
    }
    if (!json_object_object_length(patch)) { json_object_put(patch); return TRUE; }
    if (st.page == ST_DATA) {
        GString *path = g_string_new("/api/data/tidy?");
        json_object_object_foreach(patch,key,value) {
            g_string_append_printf(path,"%s=%d&",key,json_object_get_int(value));
        }
        json_object *preview = st_read(path->str);
        g_string_free(path,TRUE);
        g_autofree char *msg = st_removals(st_get(preview,"counts"));
        if (!preview || !st_confirm(msg,"Save retention policy")) { json_object_put(patch); return FALSE; }
    }
    if (st.page == ST_AGENTS && !st_confirm("Apply these board-wide settings to future runs? Changed commands on a cloud board still need approval on the computer.","Apply settings")) {
        json_object_put(patch);
        return FALSE;
    }
    return st_write("PATCH","/api/settings",patch);
}

#include "settings-people.h"
#include "settings-board.h"

static const char *st_steps[] = {"name","projects","agents","rules","notify","board"};
static const char *st_step_names[] = {"Your name","Add projects","Connect agents","Project rules","Notifications","Your board"};

static void st_setup_name_changed(GtkEntry *field, gpointer unused) {
    st.dirty = strcmp(gtk_entry_get_text(field),st_owner_name(strfield(st.values,"name"))) != 0;
    st_status(st.dirty ? "Continue to save your name." : "");
}
static void st_step(GtkWidget *button, gpointer unused) {
    const char *action = st_key(button);
    int step = st.step;
    if (st.dirty && !strcmp(action,"skipped") && !st_confirm("Skip without saving your name?","Skip")) return;
    if (!strcmp(action,"back")) { st.step--; st_reload(); return; }
    json_object *state = st_get(st.values,"setup"), *steps = st_get(state,"steps");
    json_object *next = json_object_new_object();
    for (size_t n = 0; n < G_N_ELEMENTS(st_steps); n++)
        if (*strfield(steps,st_steps[n])) ed_set(next,st_steps[n],strfield(steps,st_steps[n]));
    ed_set(next,st_steps[step],action);
    json_object *body = json_object_new_object(), *setup = json_object_new_object();
    json_object_object_add(body,"setup",setup);
    json_object_object_add(setup,"steps",next);
    g_autoptr(GDateTime) now = g_date_time_new_now_utc();
    g_autofree char *stamp = g_date_time_format(now,"%FT%T");
    ed_set(setup,"seen",*strfield(state,"seen") ? strfield(state,"seen") : stamp);
    gboolean last = step == G_N_ELEMENTS(st_steps)-1;
    json_object_object_add(setup,"finished",json_object_new_boolean(last || intfield(state,"finished")));
    json_object_object_add(setup,"dismissed",json_object_new_boolean(intfield(state,"dismissed")));
    if (!step && !strcmp(action,"done")) {
        g_autofree char *name = ed_value(st.extra);
        if (!*g_strstrip(name)) {
            st_status("Enter a name to continue, or skip this step.");
            json_object_put(body);
            return;
        }
        ed_set(body,"name",name);
    }
    if (st_write("PATCH","/api/settings",body)) {
        st.dirty = FALSE;
        if (last && st.embedded) { st.step = -1; settings_view_enter("projects"); }
        else if (last) gtk_dialog_response(GTK_DIALOG(st.dialog),GTK_RESPONSE_CLOSE);
        else { st.step++; st_reload(); }
    }
}
static void st_notifications_changed(GtkToggleButton *toggle, gpointer unused) {
    gboolean wanted = gtk_toggle_button_get_active(toggle);
    gboolean active = native_notify_set(wanted);
    if (active == wanted) return;
    g_signal_handlers_block_by_func(toggle,st_notifications_changed,NULL);
    gtk_toggle_button_set_active(toggle,active);
    g_signal_handlers_unblock_by_func(toggle,st_notifications_changed,NULL);
    st_status("A desktop session bus is needed for notifications.");
}
static void st_desktop_controls(void) {
    GtkWidget *toggle = pack(st.body,gtk_check_button_new_with_label("Notify me when work arrives in my inbox"),FALSE);
    gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(toggle),native_notifying());
    g_signal_connect(toggle,"toggled",G_CALLBACK(st_notifications_changed),NULL);
    st_hint("Notifications show a count and keep item titles private. Use the window menu to change zoom or close to the tray.");
    button(st_row(),"Startup & updates…",G_CALLBACK(desktop_options));
}
static void st_guide(void) {
    if (!st.values || !st.owner) return;
    if (st.step < 0) {
        st.step = 0;
        json_object *state = st_get(st.values,"setup");
        if (!intfield(state,"finished")) {
            json_object *steps = st_get(state,"steps");
            while (st.step < 5 && *strfield(steps,st_steps[st.step])) st.step++;
        }
    }
    g_autofree char *title = g_strdup_printf("Step %d of 6 · %s",st.step+1,st_step_names[st.step]);
    st_title(title);
    switch (st.step) {
        case 0:
            st_hint("Welcome to Workbench. Set the name people see on your board.");
            st.extra = ed_entry(ed_row(st.body,"Your name"),"Name",st_owner_name(strfield(st.values,"name")));
            g_signal_connect(st.extra,"changed",G_CALLBACK(st_setup_name_changed),NULL);
            break;
        case 1:
            st_hint("Choose the project folders you want on your board. You can add or archive projects at any time.");
            st_projects(FALSE);
            break;
        case 2: {
            st_hint("Connect your agent to the board using the Workbench MCP server. Run this command in a terminal, then restart your agent.");
            json_object *info = intfield(board_data,"cloud") ? NULL : st_read("/api/setup");
            json_object *mcp = st_get(info,"mcp"), *contacts = st_get(mcp,"contacts");
            st_hint(mcp ? strfield(mcp,"stdio") : "claude mcp add -s user wb -- wb mcp");
            if (mcp) st_hint(strfield(mcp,"http"));
            if (st_get(mcp,"configured")) st_hint(strfield(st_get(mcp,"configured"),"how"));
            if (ed_count(contacts)) {
                g_autofree char *text = g_strdup_printf("Last contact · %s UTC",strfield(ed_at(contacts,0),"at"));
                st_hint(text);
            }
            st_hint("Configure run limits and commands in Settings → Agents.");
            break;
        }
        case 3:
            st_hint("Give each project the Workbench instructions so agents keep tasks, decisions and checks on the board.");
            st_projects(TRUE);
            break;
        case 4:
            st_hint("Choose whether this computer should notify you about new work or start Workbench when you sign in.");
            st_desktop_controls();
            break;
        case 5:
            st_hint("Use Ctrl I for your inbox. Ctrl N creates work for you or an agent. The sidebar opens projects, reports, tools and settings. Resume this guide from Settings at any time.");
            break;
    }
    GtkWidget *nav = st_row();
    if (st.step) st_action(nav,"Back",G_CALLBACK(st_step),"back");
    if (st.step < 5) st_action(nav,"Skip",G_CALLBACK(st_step),"skipped");
    GtkWidget *next = st_action(nav,st.step == 5 ? "Finish" : st.step == 0 ? "Save and continue" : "Continue",G_CALLBACK(st_step),"done");
    gtk_style_context_add_class(gtk_widget_get_style_context(next),"suggested-action");
}
static void st_draw(void) {
    st_status("");
    gtk_container_foreach(GTK_CONTAINER(st.body),(GtkCallback)gtk_widget_destroy,NULL);
    g_hash_table_remove_all(st.fields);
    g_ptr_array_set_size(st.responses,0);
    st.list = st.values = st.defs = st.devices = st.orgs = NULL;
    st.selection = st.extra = st.project = NULL;
    st.dirty = FALSE;
    gtk_style_context_remove_class(gtk_widget_get_style_context(st.save),"suggested-action");
    gtk_widget_set_sensitive(st.save,FALSE);
    gboolean controls = st.page == ST_YOU || st.page == ST_OWNERS || st.page == ST_AGENTS ||
        st.page == ST_PRIVACY || st.page == ST_DATA || st.page == ST_ABOUT;
    if (st.page != ST_DESKTOP) {
        st.devices = st_read("/api/devices");
        if (!st.devices) return;
        st.owner = intfield(st_get(st.devices,"you"),"owner");
        if (!st.owner && st.page != ST_PEOPLE && st.page != ST_ORGS && st.page != ST_ABOUT) {
            st_hint("The board owner manages these settings. People & devices lists your own devices.");
            return;
        }
    }
    if (controls || st.page == ST_SETUP) {
        st.values = st_read("/api/settings");
        if (!st.values) return;
        if (controls) {
            st.defs = st_read("/api/settings/defs");
            if (!st.defs) return;
        }
    }
    switch (st.page) {
        case ST_YOU:
            st_title("Board owner");
            st_hint("Changes apply to this board on every device. The work day starts at the selected hour, from 0 to 23.");
            st_controls();
            break;
        case ST_OWNERS:
            st_hint("Choose who receives each kind of new item and how many open requests agents can send you.");
            st_controls();
            break;
        case ST_AGENTS:
            st_hint("Changes affect future runs. Test checks a command’s version and help. Leave the schedule blank to allow starts at any hour.");
            st_controls();
            break;
        case ST_DATA: st_data(); break;
        case ST_PEOPLE: st_people(); break;
        case ST_ORGS: st_orgs(); break;
        case ST_PRIVACY: st_privacy(); break;
        case ST_PROJECTS: st_projects(FALSE); break;
        case ST_HEALTH: st_health(); break;
        case ST_DESKTOP:
            st_hint("Desktop preferences apply only to this computer.");
            st_desktop_controls();
            break;
        case ST_ABOUT: st_about(); break;
        case ST_SETUP: st_guide(); break;
    }
}
static void settings_open(const char *section) {
    if (st.embedded) { settings_view_enter(section); return; }
    if (st.dialog) { gtk_window_present(GTK_WINDOW(st.dialog)); return; }
    st.responses = g_ptr_array_new_with_free_func(st_release);
    st.fields = g_hash_table_new(g_str_hash,g_str_equal);
    st.step = -1;
    GtkWidget *box;
    st.dialog = ed_dialog("Workbench settings",NULL,&box);
    gtk_window_set_default_size(GTK_WINDOW(st.dialog),800,630);
    gulong quitting = g_signal_connect(window,"destroy",G_CALLBACK(st_exit),NULL);
    g_signal_connect(st.dialog,"delete-event",G_CALLBACK(st_deleting),NULL);
    GtkWidget *bar = group(box,"nav",GTK_ORIENTATION_HORIZONTAL,14,FALSE);
    st_label(bar,"Settings","brand");
    st.section = pack(bar,gtk_combo_box_text_new(),TRUE);
    for (size_t i = 0; i < G_N_ELEMENTS(st_pages); i++)
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(st.section),st_pages[i].id,st_pages[i].title);
    if (!section || !gtk_combo_box_set_active_id(GTK_COMBO_BOX(st.section),section))
        gtk_combo_box_set_active(GTK_COMBO_BOX(st.section),0);
    st.page = gtk_combo_box_get_active(GTK_COMBO_BOX(st.section));
    g_signal_connect(st.section,"changed",G_CALLBACK(st_select),NULL);
    button(bar,"Reload",G_CALLBACK(st_reload));
    st.body = gtk_box_new(GTK_ORIENTATION_VERTICAL,12);
    gtk_container_set_border_width(GTK_CONTAINER(st.body),10);
    GtkWidget *scroll = scroller(box,st.body);
    st.status = st_label(box,"","status");
    gtk_label_set_lines(GTK_LABEL(st.status),3);
    gtk_label_set_ellipsize(GTK_LABEL(st.status),PANGO_ELLIPSIZE_END);
    st.save = gtk_dialog_add_button(GTK_DIALOG(st.dialog),"Save changes",ST_SAVE);
    gtk_widget_show_all(st.dialog);
    gboolean reload = TRUE;
    while (!st.quit) {
        if (reload) {
            st_draw();
            gtk_adjustment_set_value(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(scroll)),0);
        }
        if (st.quit) break;
        gtk_widget_show_all(st.dialog);
        gtk_widget_set_visible(st.save,g_hash_table_size(st.fields) != 0);
        int response = gtk_dialog_run(GTK_DIALOG(st.dialog));
        if (st.quit) break;
        reload = FALSE;
        if (response == ST_SAVE) {
            reload = st_save_fields();
            continue;
        }
        if (st.dirty && !st_confirm("Discard unsaved changes in this section?","Discard")) {
            g_signal_handlers_block_by_func(st.section,st_select,NULL);
            gtk_combo_box_set_active(GTK_COMBO_BOX(st.section),st.page);
            g_signal_handlers_unblock_by_func(st.section,st_select,NULL);
            continue;
        }
        if (response == ST_SWITCH) {
            st.page = gtk_combo_box_get_active(GTK_COMBO_BOX(st.section));
            g_clear_pointer(&st.focus,g_free);
        } else if (response != ST_RELOAD) break;
        reload = TRUE;
    }
    if (!st.quit) g_signal_handler_disconnect(window,quitting);
    gtk_widget_destroy(st.dialog);
    g_hash_table_unref(st.fields);
    g_ptr_array_unref(st.responses);
    g_free(st.focus);
    memset(&st,0,sizeof st);
}
#include "settings-view.h"
