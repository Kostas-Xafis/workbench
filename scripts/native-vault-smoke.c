// Drive the actual GTK pages under Xvfb without depending on screen coordinates.
#include "../blood/desktop/gtk.c"

static int step;
static const char *initial = "fixture-password", *replacement = "new-fixture-pass";
static gboolean exercise(gpointer unused) {
    if (!vlt.dialog || vlt.ticket) return TRUE;
    const char *title = gtk_window_get_title(GTK_WINDOW(vlt.dialog));
    GtkEntry *field[4] = {0};
    int n = 0, response = GTK_RESPONSE_OK;
    g_autoptr(GList) children = gtk_container_get_children(GTK_CONTAINER(vlt.box));
    for (GList *p = children; p; p = p->next) {
        if (GTK_IS_ENTRY(p->data)) {
            g_assert_cmpint(n,<,G_N_ELEMENTS(field));
            field[n++] = GTK_ENTRY(p->data);
        }
    }
    switch (step++) {
        case 0:
            g_assert_cmpstr(title,==,"Set up the vault");
            gtk_entry_set_text(field[0],initial);
            gtk_entry_set_text(field[1],initial);
            break;
        case 1:
            g_assert_cmpstr(title,==,"Secrets");
            response = V_ADD;
            break;
        case 2:
            gtk_entry_set_text(field[0],"Flights");
            gtk_entry_set_text(field[1],"local-only-value");
            gtk_entry_set_text(field[2],"Example");
            break;
        case 3:
            g_assert_cmpint(ed_count(vlt.rows),==,1);
            response = V_SHOW;
            break;
        case 4: gtk_entry_set_text(field[0],"wrong"); break;
        case 5:
            g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(vlt.message)),==,"Wrong vault password.");
            gtk_entry_set_text(field[0],initial);
            break;
        case 6:
            g_assert_cmpstr(title,==,"Secret value");
            response = V_DISMISS;
            break;
        case 7: response = V_DUPLICATE; break;
        case 8: gtk_entry_set_text(field[0],initial); break;
        case 9:
            g_assert_cmpstr(gtk_entry_get_text(field[0]),==,"Flights_COPY");
            g_assert_cmpstr(gtk_entry_get_text(field[1]),==,"local-only-value");
            break;
        case 10:
            g_assert_cmpint(ed_count(vlt.rows),==,2);
            response = V_ACCESS;
            break;
        case 11: {
            g_assert_cmpstr(title,==,"Agent requests");
            GtkWidget *scroll = g_list_last(children)->data;
            g_autofree char *text = ed_value(gtk_bin_get_child(GTK_BIN(scroll)));
            g_assert_nonnull(strstr(text,"Read the secret names"));
            g_assert_nonnull(strstr(text,"Received in conversation   ·   Flights"));
            g_assert_nonnull(strstr(text,"Requested 1 secret   ·   Denied"));
            g_assert_null(strstr(text,"local-only-value"));
            response = V_DISMISS;
            break;
        }
        case 12: response = V_EXPORT; break;
        case 13: gtk_entry_set_text(field[0],initial); break;
        case 14:
            g_assert_cmpstr(title,==,"Export as .env");
            response = V_DISMISS;
            break;
        case 15: response = V_REKEY; break;
        case 16:
            gtk_entry_set_text(field[0],initial);
            gtk_entry_set_text(field[1],replacement);
            gtk_entry_set_text(field[2],replacement);
            break;
        case 17:
            g_assert_cmpstr(title,==,"Secrets");
            response = GTK_RESPONSE_CANCEL;
            break;
        case 18: gtk_entry_set_text(field[0],initial); break;
        case 19:
            g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(vlt.message)),==,"Wrong vault password.");
            gtk_entry_set_text(field[0],replacement);
            break;
        case 20: case 21: response = V_DELETE; break;
        case 22:
            g_assert_cmpint(ed_count(vlt.rows),==,1);
            response = GTK_RESPONSE_CANCEL;
            break;
        default: g_assert_not_reached();
    }
    gtk_dialog_response(GTK_DIALOG(vlt.dialog),response);
    return TRUE;
}
int main(void) {
    g_assert_cmpint(desk_start(1),==,1);
    // Production mounts the root window in Blood. This harness drives only the vault.
    desk_frame(gtk_window_new(GTK_WINDOW_TOPLEVEL),NULL);
    notice = gtk_label_new("");
    filters[2] = gtk_combo_box_text_new();
    gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(filters[2]),"All projects");
    gtk_combo_box_set_active(GTK_COMBO_BOX(filters[2]),0);
    gtk_container_add(GTK_CONTAINER(window),notice);
    start_session();
    board_data = json_tokener_parse("{\"projects\":[{\"slug\":\"demo\",\"name\":\"Demo\"}]}");
    g_timeout_add(75,exercise,NULL);
    vault_open();
    g_assert_cmpint(step,==,18);
    g_assert_null(vlt.rows);
    g_assert_cmpstr(vlt.active.auth,==,"");
    vault_open();
    g_assert_cmpint(step,==,23);
    return 0;
}
