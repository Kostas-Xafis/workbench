// GDK event conversion for Input.dispatchMouseEvent and Input.dispatchKeyEvent.
#include "desktop.h"
#include "transfers.h"
#include <math.h>

static GdkEvent *move_press;

void input_cancel_move(void) { g_clear_pointer(&move_press, gdk_event_free); }

void input_begin_move(void) {
    g_autoptr(GdkEvent) press = g_steal_pointer(&move_press);
    if (!press) return;
    GdkDevice *device = gdk_event_get_device(press);
    GdkWindow *frame = gtk_widget_get_window(host_window);
    GdkModifierType buttons = 0;
    gdk_window_get_device_position(frame, device, NULL, NULL, &buttons);
    if (buttons & GDK_BUTTON1_MASK)
        gdk_window_begin_move_drag_for_device(frame, device, 1,
            (gint)press->button.x_root, (gint)press->button.y_root, press->button.time);
}

static int modifiers(GdkModifierType state) {
    return ((state & GDK_MOD1_MASK) ? 1 : 0) |
           ((state & GDK_CONTROL_MASK) ? 2 : 0) |
           ((state & GDK_META_MASK) ? 4 : 0) |
           ((state & GDK_SHIFT_MASK) ? 8 : 0);
}

// Each notch runs its own short curve. Restarting one ease-out on every
// notch made a steady wheel speed up and slow down several times a second.
typedef struct {
    gint64 start;
    double distance, sent;
} Notch;

static struct {
    guint tick, count;
    gint64 context;
    double x, y;
    Notch steps[16];
} wheel;

static void stop_wheel(GtkWidget *area) {
    if (wheel.tick) gtk_widget_remove_tick_callback(area, wheel.tick);
    wheel.tick = 0;
}

static void wheel_focus(GtkWindow *window, GParamSpec *spec, GtkWidget *area) {
    if (!gtk_window_is_active(window)) stop_wheel(area);
}

static double wheel_advance(gint64 now) {
    double delta = 0;
    guint active = 0;
    for (guint i = 0; i < wheel.count; i++) {
        Notch step = wheel.steps[i];
        double t = CLAMP((now - step.start) / 135000., 0., 1.);
        double next = step.distance * (t * t * (3 - 2 * t));
        if (fabs(next) > fabs(step.sent)) {
            delta += next - step.sent;
            step.sent = next;
        }
        if (t < 1.) wheel.steps[active++] = step;
    }
    wheel.count = active;
    return delta;
}

static gboolean wheel_tick(GtkWidget *area, GdkFrameClock *clock, gpointer unused) {
    if (wheel.context != host_context() || !gtk_widget_get_mapped(area)) wheel.count = 0;
    double delta = wheel_advance(gdk_frame_clock_get_frame_time(clock));
    if (delta) {
        Json *args = json_object_new_object();
        json_object_object_add(args, "type", json_object_new_string("mouseWheel"));
        json_object_object_add(args, "x", json_object_new_double(wheel.x));
        json_object_object_add(args, "y", json_object_new_double(wheel.y));
        json_object_object_add(args, "deltaX", json_object_new_double(0));
        json_object_object_add(args, "deltaY", json_object_new_double(delta));
        host_send("Input.dispatchMouseEvent", args);
    }
    if (wheel.count) return G_SOURCE_CONTINUE;
    wheel.tick = 0;
    return G_SOURCE_REMOVE;
}

static double wheel_step(GtkWidget *area, double x, double y, double distance) {
    gint64 now = g_get_monotonic_time();
    if (wheel.tick && wheel.context == host_context() && wheel.steps[0].distance * distance > 0 &&
        wheel.x == x && wheel.y == y) {
        if (wheel.count == G_N_ELEMENTS(wheel.steps)) wheel.steps[wheel.count - 1].distance += distance;
        else wheel.steps[wheel.count++] = (Notch){.start=now, .distance=distance};
        return 0;
    }
    wheel.context = host_context();
    wheel.x = x;
    wheel.y = y;
    // Give the first notch one frame of lead for immediate feedback.
    wheel.count = 1;
    wheel.steps[0] = (Notch){.start=now - 16667, .distance=distance};
    if (!wheel.tick) wheel.tick = gtk_widget_add_tick_callback(area, wheel_tick, NULL, NULL);
    return wheel_advance(now);
}

static gboolean mouse(GtkWidget *area, GdkEvent *event, gpointer data) {
    GdkModifierType state;
    double x, y;
    if (!host_context() || !gdk_event_get_coords(event, &x, &y) ||
        !gdk_event_get_state(event, &state)) return FALSE;
    if (event->type == GDK_BUTTON_PRESS) stop_wheel(area);
    if (event->type == GDK_2BUTTON_PRESS && event->button.button == 1) {
        Json *point = json_object_new_object();
        json_object_object_add(point, "x", json_object_new_double(x / host_level));
        json_object_object_add(point, "y", json_object_new_double(y / host_level));
        host_emit("window-double-click", point);
        return TRUE;
    }
    int buttons = ((state & GDK_BUTTON1_MASK) ? 1 : 0) |
                  ((state & GDK_BUTTON2_MASK) ? 4 : 0) |
                  ((state & GDK_BUTTON3_MASK) ? 2 : 0);
    Json *args = json_object_new_object();
    const char *type;
    switch (event->type) {
    case GDK_SCROLL: {
        double dx = 0, dy = 0;
        gboolean smooth = gdk_event_get_scroll_deltas(event, &dx, &dy);
        if (!smooth) {
            switch (event->scroll.direction) {
            case GDK_SCROLL_UP: dy = -1; break;
            case GDK_SCROLL_DOWN: dy = 1; break;
            case GDK_SCROLL_LEFT: dx = -1; break;
            case GDK_SCROLL_RIGHT: dx = 1; break;
            default: json_object_put(args); return FALSE;
            }
        }
        // Wayland also reports physical wheels as smooth axis events.
        // Leave touchpad momentum, fine steps and Ctrl+wheel zoom alone.
        GdkDevice *source = gdk_event_get_source_device(event);
        gboolean notch = !smooth || (source && gdk_device_get_source(source) == GDK_SOURCE_MOUSE &&
                                      (dy >= 1 || dy <= -1));
        gboolean animate = FALSE;
        if (notch && !buttons && !modifiers(state) && dx == 0 && dy != 0)
            g_object_get(gtk_widget_get_settings(area), "gtk-enable-animations", &animate, NULL);
        dy *= 80;
        if (animate) {
            dy = wheel_step(area, x / host_level, y / host_level, dy);
            if (!dy) { json_object_put(args); return TRUE; }
        } else stop_wheel(area);
        type = "mouseWheel";
        json_object_object_add(args, "deltaX", json_object_new_double(dx * 80));
        json_object_object_add(args, "deltaY", json_object_new_double(dy));
        break;
    }
    case GDK_MOTION_NOTIFY:
        type = "mouseMoved";
        break;
    case GDK_BUTTON_PRESS:
    case GDK_BUTTON_RELEASE: {
        const char *names[] = {"left", "middle", "right"};
        const int flags[] = {1, 4, 2};
        int index = (int)event->button.button - 1;
        if (index < 0 || index >= 3) { json_object_put(args); return FALSE; }
        if (index == 0) {
            input_cancel_move();
            if (event->type == GDK_BUTTON_PRESS) move_press = gdk_event_copy(event);
        }
        if (event->type == GDK_BUTTON_PRESS) {
            type = "mousePressed";
            buttons |= flags[index];
        } else {
            transfer_gesture();
            type = "mouseReleased";
            buttons &= ~flags[index];
        }
        json_object_object_add(args, "button", json_object_new_string(names[index]));
        json_object_object_add(args, "clickCount", json_object_new_int(1));
        break;
    }
    default:
        json_object_put(args);
        return FALSE;
    }
    json_object_object_add(args, "x", json_object_new_double(x / host_level));
    json_object_object_add(args, "y", json_object_new_double(y / host_level));
    json_object_object_add(args, "type", json_object_new_string(type));
    json_object_object_add(args, "modifiers", json_object_new_int(modifiers(state)));
    json_object_object_add(args, "buttons", json_object_new_int(buttons));
    host_send("Input.dispatchMouseEvent", args);
    return TRUE;
}

static const struct { guint symbol; const char *key; int vk; } special[] = {
    {GDK_KEY_Return, "Enter", 13}, {GDK_KEY_KP_Enter, "Enter", 13},
    {GDK_KEY_Escape, "Escape", 27}, {GDK_KEY_BackSpace, "Backspace", 8},
    {GDK_KEY_Delete, "Delete", 46}, {GDK_KEY_Tab, "Tab", 9}, {GDK_KEY_ISO_Left_Tab, "Tab", 9},
    {GDK_KEY_Left, "ArrowLeft", 37}, {GDK_KEY_Right, "ArrowRight", 39},
    {GDK_KEY_Up, "ArrowUp", 38}, {GDK_KEY_Down, "ArrowDown", 40},
    {GDK_KEY_Home, "Home", 36}, {GDK_KEY_End, "End", 35},
    {GDK_KEY_Page_Up, "PageUp", 33}, {GDK_KEY_Page_Down, "PageDown", 34},
};

static gboolean composing;

static void commit(GtkIMContext *im, const char *text, gpointer data) {
    composing = FALSE;
    if (host_context()) host_insert(text);
}

static gboolean keyboard(GtkWidget *window, GdkEventKey *event, gpointer data) {
    gboolean down = event->type == GDK_KEY_PRESS;
    gboolean ctrl = (event->state & GDK_CONTROL_MASK) != 0;
    guint sym = event->keyval;
    if (ctrl && sym == GDK_KEY_q) {
        if (down) host_quit();
        return TRUE;
    }
    if (!host_context()) return FALSE;
    if (down) transfer_gesture();
    // Only feed compose sequences to GTK. The page handles normal shortcuts,
    // including zoom steps on Ctrl +/-/0 and wheel accumulation on touchpads.
    const char *name = gdk_keyval_name(sym);
    if (down && (sym == GDK_KEY_Multi_key || (name && g_str_has_prefix(name, "dead_"))))
        composing = TRUE;
    if (composing) {
        if (gtk_im_context_filter_keypress(data, event)) return TRUE;
        if (down) {
            gtk_im_context_reset(data);
            composing = FALSE;
        }
    }
    if (ctrl && (sym == GDK_KEY_r || sym == GDK_KEY_v)) {
        if (down && sym == GDK_KEY_r) host_send("Page.reload", json_object_new_object());
        else if (down) transfer_paste();
        return TRUE;
    }

    gunichar ch = gdk_keyval_to_unicode(sym);
    char glyph[8] = {0}, ascii_code[8] = {0};
    g_unichar_to_utf8(ch, glyph);
    const char *key = NULL, *code = NULL;
    int vk = 0;
    for (guint i = 0; i < G_N_ELEMENTS(special); ++i) {
        if (special[i].symbol == sym) {
            code = key = special[i].key;
            vk = special[i].vk;
            break;
        }
    }
    if (!key) {
        if (!g_unichar_isprint(ch)) return FALSE;
        key = glyph;
        code = ch == ' ' ? "Space" : glyph;
        if (ch < 128) {
            vk = g_ascii_toupper((char)ch);
            if (g_ascii_isalnum(ch)) {
                g_snprintf(ascii_code, sizeof ascii_code, "%s%c", g_ascii_isdigit(ch) ? "Digit" : "Key", vk);
                code = ascii_code;
            }
        }
    }
    const char *text = down && !ctrl && (g_unichar_isprint(ch) || vk == 13) ? glyph : "";
    Json *args = json_object_new_object();
    json_object_object_add(args, "type", json_object_new_string(down ? "keyDown" : "keyUp"));
    json_object_object_add(args, "key", json_object_new_string(key));
    json_object_object_add(args, "code", json_object_new_string(code));
    json_object_object_add(args, "text", json_object_new_string(text));
    json_object_object_add(args, "windowsVirtualKeyCode", json_object_new_int(vk));
    json_object_object_add(args, "modifiers", json_object_new_int(modifiers(event->state)));
    host_send("Input.dispatchKeyEvent", args);
    return TRUE;
}

void input_init(GtkWidget *area) {
    gtk_widget_add_events(area, GDK_POINTER_MOTION_MASK | GDK_SMOOTH_SCROLL_MASK | GDK_SCROLL_MASK |
                                GDK_BUTTON_PRESS_MASK | GDK_BUTTON_RELEASE_MASK);
    g_signal_connect(area, "button-press-event", G_CALLBACK(mouse), NULL);
    g_signal_connect(area, "button-release-event", G_CALLBACK(mouse), NULL);
    g_signal_connect(area, "motion-notify-event", G_CALLBACK(mouse), NULL);
    g_signal_connect(area, "scroll-event", G_CALLBACK(mouse), NULL);
    g_signal_connect(area, "unmap", G_CALLBACK(stop_wheel), NULL);
    g_signal_connect(host_window, "notify::is-active", G_CALLBACK(wheel_focus), area);
    GtkIMContext *im = gtk_im_context_simple_new();
    g_object_set_data_full(G_OBJECT(host_window), "workbench-im", im, g_object_unref);
    g_signal_connect(im, "commit", G_CALLBACK(commit), NULL);
    g_signal_connect(host_window, "key-press-event", G_CALLBACK(keyboard), im);
    g_signal_connect(host_window, "key-release-event", G_CALLBACK(keyboard), im);
}
