// The renderer is disposable. Only the authenticated parent supplies report data.
#pragma once
static void reports_open(int id) {
    json_object *msg = json_object_new_object();
    json_object_object_add(msg,"id",json_object_new_int(id));
    feedback("Opening report…");
    send_request("report","reports:open",msg);
}
static void reports_reply(const char *tag, gboolean ok, json_object *data, const char *error) {
    if (!ok) { feedback(error); return; }
    feedback("");
    if (!strcmp(tag,"reports:item") && intfield(data,"id") > 0) {
        reveal_item(intfield(data,"id"));
        gtk_window_present(GTK_WINDOW(window));
    }
}
