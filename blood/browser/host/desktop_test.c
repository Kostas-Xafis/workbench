// Run only inside the disposable X display, HOME and bus created by check.sh.
#include "desktop.h"

static guint notice_calls;
static GVariant *notify_stub(GDBusConnection *bus, const char *destination, const char *path,
                            const char *interface, const char *method, GVariant *args,
                            const GVariantType *reply_type, GDBusCallFlags flags, int timeout,
                            GCancellable *cancel, GError **error) {
    guint replaces;
    const char *body;
    g_assert_cmpstr(method, ==, "Notify");
    g_variant_get_child(args, 1, "u", &replaces);
    g_variant_get_child(args, 4, "&s", &body);
    g_assert_cmpuint(replaces, ==, notice_calls ? 27 : 0);
    g_assert_cmpstr(body, ==, "A &amp; &lt;B&gt;");
    g_variant_unref(args);
    return g_variant_ref_sink(g_variant_new("(u)", notice_calls++ ? 38 : 27));
}

#define g_dbus_connection_call_sync notify_stub
#include "desktop.c"
#undef g_dbus_connection_call_sync
#include "input.c"

GtkWidget *host_window;
const char *host_exe, *host_dir, *host_profile;
Json *host_info;
double host_level;
static Json *answer, *event, *input;
static double scrolled;
static const char *name;
static int emitted, gestures;
static gboolean rejected, lan_enabled;

void host_emit(const char *kind, Json *value) {
    json_object_put(event);
    event = value;
    name = kind;
    emitted++;
}
void host_reply(Reply r, Json *value) { answer = value; }
void host_reject(Reply r, const char *reason) { rejected = TRUE; }
void host_zoom(double value) { host_level = value; }
void host_lan(gboolean value) { lan_enabled = value; }
void host_quit(void) { g_assert_not_reached(); }
gint64 host_context(void) { return 1; }
void host_insert(const char *text) { g_assert_not_reached(); }
void transfer_paste(void) { g_assert_not_reached(); }
void transfer_gesture(void) { gestures++; }
void host_send(const char *method, Json *value) {
    if (!strcmp(jstr(value, "type"), "mouseWheel"))
        scrolled += json_object_get_double(jget(value, "deltaY"));
    json_object_put(input);
    input = value;
}
gboolean host_write(const char *path, const char *data) {
    return g_file_set_contents(path, data, -1, NULL);
}

static Json *command(const char *key, const char *text) {
    Json *args = json_tokener_parse(text);
    g_assert_nonnull(args);
    rejected = FALSE;
    json_object_put(answer);
    answer = NULL;
    desk_command(key, args, (Reply){0});
    json_object_put(args);
    return answer;
}

static char *read_entry(gboolean start) {
    g_autofree char *path = entry_path(start);
    char *text = NULL;
    g_assert_true(g_file_get_contents(path, &text, NULL, NULL));
    return text;
}

static void launchers(void) {
    g_autofree char *menu = entry_path(FALSE);
    g_autofree char *start = entry_path(TRUE);
    g_assert_cmpint(desk_launcher(TRUE), ==, 0);
    g_autofree char *original = read_entry(FALSE);
    g_assert_nonnull(strstr(original, "browser with %% and \\\\$"));
    g_assert_null(strstr(original, "--hidden"));
    g_assert_cmpint(entry_state(start), ==, 0);
    g_assert_true(json_object_get_boolean(jget(command("autostart", "{\"on\":true}"), "enabled")));
    g_autofree char *login_text = read_entry(TRUE);
    g_assert_nonnull(strstr(login_text, "--live --hidden"));
    g_assert_true(desk_upgrade("/new/workbench-browser"));
    g_autofree char *next = read_entry(FALSE), *next_login = read_entry(TRUE);
    g_assert_nonnull(strstr(next, "/new/workbench-browser"));
    g_assert_nonnull(strstr(next_login, "/new/workbench-browser"));
    g_assert_false(json_object_get_boolean(jget(command("autostart", "{\"on\":false}"), "enabled")));
    g_assert_false(rejected);
    g_assert_cmpint(entry_state(start), ==, 0);
    g_assert_cmpint(symlink(menu, start), ==, 0);
    g_assert_false(desk_upgrade("/wrong/workbench-browser"));
    g_autofree char *unchanged = read_entry(FALSE);
    g_assert_cmpstr(unchanged, ==, next);
    g_assert_cmpint(g_unlink(start), ==, 0);
    g_assert_true(host_write(menu, "Another application"));
    g_assert_false(change_entry(FALSE, FALSE));
    g_autofree char *unrelated = read_entry(FALSE);
    g_assert_cmpstr(unrelated, ==, "Another application");
}

static void click(guint id) {
    g_autoptr(GVariant) data = g_variant_ref_sink(g_variant_new("(us)", id, "default"));
    notification_signal(bus, NOTIFY, NOTIFY_PATH, NOTIFY, "ActionInvoked", data, NULL);
}

static void notifications(void) {
    command("notify", "{\"title\":\"Ask\",\"tag\":\"same\",\"body\":\"A & <B>\",\"target\":1}");
    command("notify", "{\"title\":\"Ask\",\"tag\":\"same\",\"body\":\"A & <B>\",\"target\":2}");
    g_assert_cmpint(json_object_get_int(answer), ==, 38);
    int before = emitted;
    click(27);
    click(38);
    click(38);
    g_assert_cmpint(emitted, ==, before + 1);
    g_assert_cmpstr(name, ==, "notification-clicked");
    g_assert_cmpint(json_object_get_int(jget(event, "target")), ==, 2);
    g_autofree char *large = g_strdup_printf("{\"title\":\"Ask\",\"target\":\"%04100d\"}", 1);
    command("notify", large);
    g_assert_true(rejected);
}

static void geometry_and_input(GtkWidget *area) {
    input_init(area);
    command("zoom", "{\"step\":true}");
    g_assert_true(rejected);
    command("zoom", "{\"step\":-1}");
    g_assert_cmpfloat(host_level, ==, .9);
    desk_adjust(0);
    g_assert_cmpfloat(host_level, ==, 1.);
    for (int i = 0; i < 10; i++) desk_adjust(1);
    g_assert_cmpfloat(host_level, ==, 2.);
    gtk_widget_realize(host_window);
    GtkAllocation size = {.width=880, .height=610};
    remember_size(area, &size, NULL);
    save();
    g_clear_pointer(&settings, g_free);
    restore();
    int w, h;
    gtk_window_get_default_size(GTK_WINDOW(host_window), &w, &h);
    g_assert_cmpint(w, ==, 880);
    g_assert_cmpint(h, ==, 610);

    GdkEvent ev = {.button={.type=GDK_BUTTON_RELEASE, .button=1, .x=100, .y=200}};
    g_assert_true(mouse(area, &ev, NULL));
    g_assert_cmpint(gestures, ==, 1);
    g_assert_cmpstr(jstr(input, "type"), ==, "mouseReleased");
    g_assert_cmpfloat(json_object_get_double(jget(input, "x")), ==, 50.);
    GdkEventKey press = {.type=GDK_KEY_PRESS, .keyval=GDK_KEY_Greek_alpha};
    g_assert_true(keyboard(host_window, &press, NULL));
    g_assert_cmpstr(jstr(input, "text"), ==, "α");
    press.keyval = GDK_KEY_plus;
    press.state = GDK_CONTROL_MASK;
    g_assert_true(keyboard(host_window, &press, NULL));
    g_assert_cmpstr(jstr(input, "key"), ==, "+");
    g_assert_cmpstr(jstr(input, "text"), ==, "");
    g_assert_cmpint(json_object_get_int(jget(input, "modifiers")), ==, 2);
}

static void register_item(GDBusConnection *conn, const char *sender, const char *path,
                          const char *iface, const char *method, GVariant *params,
                          GDBusMethodInvocation *reply, gpointer data) {
    g_dbus_method_invocation_return_value(reply, NULL);
}

static void wait_for(gboolean (*done)(void)) {
    gint64 end = g_get_monotonic_time() + 4 * G_TIME_SPAN_SECOND;
    while (!done() && g_get_monotonic_time() < end) {
        while (g_main_context_iteration(NULL, FALSE)) {}
        g_usleep(10000);
    }
    g_assert_true(done());
}

static gboolean visible(void) { return gtk_widget_get_visible(host_window); }

static gboolean wheel_finished(void) { return !wheel.tick; }

static void continuous_scroll(void) {
    // At a steady wheel speed a new notch must not restart the curve of
    // the preceding one. Sample overlapping steps at display refresh times.
    double total = 0;
    for (int i = 0; i < 40; i++) {
        gint64 now = i * 16667;
        if (i < 30 && i % 3 == 0)
            wheel.steps[wheel.count++] = (Notch){.start=now, .distance=80};
        double delta = wheel_advance(now);
        if (i >= 9 && i < 30) {
            g_assert_cmpfloat(delta, >, 22.);
            g_assert_cmpfloat(delta, <, 31.);
        }
        total += delta;
    }
    g_assert_cmpuint(wheel.count, ==, 0);
    g_assert_cmpfloat_with_epsilon(total, 800., .001);
}

static void scrolling(GtkWidget *area) {
    gtk_widget_show_all(host_window);
    // Drain focus changes from the preceding tray hide/show test.
    gdk_display_sync(gtk_widget_get_display(area));
    while (g_main_context_iteration(NULL, FALSE)) {}
    GtkSettings *settings = gtk_widget_get_settings(area);
    g_object_set(settings, "gtk-enable-animations", TRUE, NULL);
    g_autoptr(GdkEvent) ev = gdk_event_new(GDK_SCROLL);
    ev->scroll.direction = GDK_SCROLL_DOWN;
    ev->scroll.x = 100;
    ev->scroll.y = 200;
    g_assert_true(mouse(area, ev, NULL));
    g_assert_cmpfloat(scrolled, >, 0);
    g_assert_cmpfloat(scrolled, <, 80);
    g_assert_true(mouse(area, ev, NULL));
    wait_for(wheel_finished);
    g_assert_cmpfloat_with_epsilon(scrolled, 160, .001);
    g_assert_cmpfloat(json_object_get_double(jget(input, "y")), ==, 100.);

    ev->scroll.direction = GDK_SCROLL_SMOOTH;
    ev->scroll.delta_y = -.125;
    g_assert_true(mouse(area, ev, NULL));
    g_assert_true(wheel_finished());
    g_assert_cmpfloat(json_object_get_double(jget(input, "deltaY")), ==, -10.);
    ev->scroll.direction = GDK_SCROLL_UP;
    ev->scroll.state = GDK_CONTROL_MASK;
    g_assert_true(mouse(area, ev, NULL));
    g_assert_true(wheel_finished());
    g_assert_cmpfloat(json_object_get_double(jget(input, "deltaY")), ==, -80.);
    ev->scroll.state = 0;
    g_object_set(settings, "gtk-enable-animations", FALSE, NULL);
    g_assert_true(mouse(area, ev, NULL));
    g_assert_true(wheel_finished());
    g_assert_cmpfloat(json_object_get_double(jget(input, "deltaY")), ==, -80.);
}

int main(int argc, char **argv) {
    g_assert_cmpstr(g_getenv("WB_BROWSER_TEST_DISPLAY"), ==, "1");
    g_assert_cmpstr(g_get_user_runtime_dir(), ==, g_get_home_dir());
    gtk_init(&argc, &argv);
    g_autofree char *tmp = g_build_filename(g_get_home_dir(), "profile", NULL);
    host_profile = tmp;
    if (argc == 2) return desk_existing(FALSE) ? 0 : 1;
    g_autofree char *menu = entry_path(FALSE), *start = entry_path(TRUE);
    g_assert_cmpint(entry_state(menu), ==, 0);
    g_assert_cmpint(entry_state(start), ==, 0);
    g_assert_cmpint(g_mkdir(tmp, 0700), ==, 0);
    host_exe = "/tmp/browser with % and $";
    host_dir = "ui/icons";
    host_window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    GtkWidget *area = gtk_event_box_new();
    gtk_container_add(GTK_CONTAINER(host_window), area);
    host_info = json_object_new_object();
    g_assert_false(desk_existing(FALSE));

    const char *watcher = "org.kde.StatusNotifierWatcher";
    g_autoptr(GDBusConnection) conn = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    g_autoptr(GDBusNodeInfo) node = g_dbus_node_info_new_for_xml(
        "<node><interface name='org.kde.StatusNotifierWatcher'>"
        "<method name='RegisterStatusNotifierItem'><arg type='s' direction='in'/></method></interface></node>", NULL);
    static const GDBusInterfaceVTable panel = {.method_call = register_item};
    guint object = g_dbus_connection_register_object(conn, "/StatusNotifierWatcher", node->interfaces[0],
                                                     &panel, NULL, NULL, NULL);
    guint owner = g_bus_own_name_on_connection(conn, watcher, 0, NULL, NULL, NULL, NULL);
    desk_init(TRUE);
    if (tray) {
        wait_for(connected);
        g_assert_false(visible());
        desk_count(14);
        g_assert_cmpstr(gtk_menu_item_get_label(GTK_MENU_ITEM(needs)), ==, "Needs you: 14");
        g_autofree char *image = g_build_filename(badges, "9+.png", NULL);
        g_assert_true(g_file_test(image, G_FILE_TEST_IS_REGULAR));
        desk_count(-1);
        json_object_object_add(host_info, "server", json_object_new_string("owned"));
        desk_lan(FALSE);
        g_assert_true(gtk_widget_get_visible(lan));
        gtk_menu_item_activate(GTK_MENU_ITEM(lan));
        g_assert_true(lan_enabled);
        json_object_object_add(host_info, "server", json_object_new_string("attached"));
        desk_lan(FALSE);
        g_assert_false(gtk_widget_get_visible(lan));
    }
    g_autoptr(GSubprocess) second = g_subprocess_new(G_SUBPROCESS_FLAGS_NONE, NULL, argv[0], "again", NULL);
    wait_for(visible);
    g_assert_true(g_subprocess_wait_check(second, NULL, NULL));
    if (tray) {
        desk_update("1.2");
        gtk_menu_item_activate(GTK_MENU_ITEM(update));
        g_assert_cmpstr(name, ==, "update-open");
        g_assert_true(close_window(host_window, NULL, NULL));
        g_assert_false(visible());
    }
    geometry_and_input(area);
    continuous_scroll();
    scrolling(area);
    notifications();
    launchers();
    desk_close();
    host_profile = NULL;
    command("autostart", "{\"on\":true}");
    g_assert_true(rejected);
    g_bus_unown_name(owner);
    g_dbus_connection_unregister_object(conn, object);
    gtk_widget_destroy(host_window);
    json_object_put(answer);
    json_object_put(host_info);
    json_object_put(event);
    json_object_put(input);
    g_print("Native session, notification, launcher, input and window checks passed.\n");
    return 0;
}
