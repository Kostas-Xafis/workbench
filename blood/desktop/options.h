// Startup and updates belong to this installation, independent of board settings.
#pragma once
static struct {
    GtkWidget *dialog, *status, *login, *source, *check, *install, *phone, *network;
    gboolean lan;
    guint serial;
    char *version;
} desktop;

static void desktop_send(const char *action) {
    json_object *msg = json_object_new_object();
    ed_set(msg,"action",action);
    ed_set(msg,"source",gtk_entry_get_text(GTK_ENTRY(desktop.source)));
    if (desktop.version) ed_set(msg,"version",desktop.version);
    if (!strcmp(action,"login")) json_object_object_add(msg,"login",
        json_object_new_boolean(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(desktop.login))));
    if (!strcmp(action,"lan")) json_object_object_add(msg,"lan",json_object_new_boolean(!desktop.lan));
    g_autofree char *tag = g_strdup_printf("desktop:%u", ++desktop.serial);
    gtk_widget_set_sensitive(desktop.dialog,FALSE);
    gtk_label_set_text(GTK_LABEL(desktop.status), !strcmp(action,"install") ? "Checking and installing files…" :
        !strcmp(action,"lan") ? "Restarting the local board…" : "Checking…");
    send_request("desktop",tag,msg);
}
static void desktop_reply(const char *tag,gboolean ok,json_object *data,const char *error) {
    if (!desktop.dialog || g_ascii_strtoull(tag+8,NULL,10) != desktop.serial) return;
    gtk_widget_set_sensitive(desktop.dialog,TRUE);
    if (!ok) { gtk_label_set_text(GTK_LABEL(desktop.status),error); return; }
    gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(desktop.login),intfield(data,"login"));
    desktop.lan = intfield(data,"lan");
    gboolean can_lan = intfield(data,"canLan");
    gtk_widget_set_sensitive(desktop.phone,can_lan);
    gtk_button_set_label(GTK_BUTTON(desktop.phone),desktop.lan ? "Turn off…" : "Turn on…");
    gtk_label_set_text(GTK_LABEL(desktop.network),!can_lan ?
        "Manage network access on the server hosting this board. Only a local board started by Workbench Native can be changed here." :
        desktop.lan ? "On · Pair a phone in Settings → People & devices → Add a device." :
        "Off · Only this computer can reach the local board.");
    gboolean signed_build = intfield(data,"signed");
    if (!*gtk_entry_get_text(GTK_ENTRY(desktop.source))) gtk_entry_set_text(GTK_ENTRY(desktop.source),strfield(data,"feed"));
    gtk_widget_set_sensitive(desktop.source,signed_build);
    gtk_widget_set_sensitive(desktop.check,signed_build);
    g_clear_pointer(&desktop.version,g_free);
    const char *version = strfield(data,"version");
    const char *available = strfield(data,"available");
    g_autofree char *message = NULL;
    if (*strfield(data,"installed"))
        message = g_strdup_printf("Installed %s. Quit and reopen Workbench Native from the applications menu.",strfield(data,"installed"));
    else if (*available) {
        desktop.version = g_strdup(available);
        message = g_strdup_printf("Version %s is available. The publisher signature is valid.",available);
    } else message = g_strdup_printf("Version %s · %s",version,signed_build ?
        "Check a release directory from the publisher." : "Development build. Rebuild from source to update.");
    gtk_widget_set_sensitive(desktop.install,desktop.version != NULL);
    gtk_label_set_text(GTK_LABEL(desktop.status),message);
}
static void desktop_phone(GtkWidget *button, gpointer unused) {
    if (!gtk_widget_is_sensitive(button)) return;
    if (ed_confirm(desktop.dialog,desktop.lan ?
        "Turn off phone access? The board will restart. Phones and other network devices will lose access until you turn it back on." :
        "Allow phone access? The board will restart, interrupting connected devices. Anyone on the local network can reach the board’s pairing page. Devices must pair to read your data. Only enable this on a trusted network.",
        desktop.lan ? "Turn off" : "Allow phone access"))
        desktop_send("lan");
}
static void desktop_options(void) {
    if (desktop.dialog) { gtk_window_present(GTK_WINDOW(desktop.dialog)); return; }
    GtkWidget *box;
    desktop.dialog = ed_dialog("Workbench Native",NULL,&box);
    ed_line(box,"Desktop & updates","brand");
    desktop.login = pack(box,gtk_check_button_new_with_label("Start Workbench Native when I log in"),FALSE);
    ed_line(box,"The window menu also controls notifications, zoom and close to tray.","project");
    GtkWidget *row = group(box,"row",GTK_ORIENTATION_HORIZONTAL,8,FALSE);
    gtk_widget_set_hexpand(ed_line(row,"Phone access on the local network","status"),TRUE);
    desktop.phone = pack(row,gtk_button_new_with_label("Turn on…"),FALSE);
    gtk_widget_set_sensitive(desktop.phone,FALSE);
    g_signal_connect(desktop.phone,"clicked",G_CALLBACK(desktop_phone),NULL);
    desktop.network = ed_line(box,"Checking network access…","project");
    ed_line(box,"Signed releases","status");
    desktop.source = ed_entry(box,"HTTPS release directory or absolute folder path","");
    desktop.status = ed_line(box,"","project");
    gtk_dialog_add_button(GTK_DIALOG(desktop.dialog),"Apply login setting",1);
    desktop.check = gtk_dialog_add_button(GTK_DIALOG(desktop.dialog),"Check for updates",2);
    desktop.install = gtk_dialog_add_button(GTK_DIALOG(desktop.dialog),"Install…",3);
    gtk_widget_set_sensitive(desktop.install,FALSE);
    desktop_send("info");
    for (;;) {
        int response = ed_show(desktop.dialog);
        if (response == 1) desktop_send("login");
        else if (response == 2) desktop_send("check");
        else if (response == 3 && desktop.version) {
            if (ed_confirm(desktop.dialog,"Install this signed release and switch the Workbench Native shortcut?","Install"))
                desktop_send("install");
        } else break;
    }
    gtk_widget_destroy(desktop.dialog);
    desktop.dialog = NULL;
    g_clear_pointer(&desktop.version,g_free);
}
