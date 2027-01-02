// Transport for the opt-in Workbench extension to Blood Browser. There is
// one private datagram socket per window. Metadata arrives on the CDP pipe
// only after the matching sealed RGBA descriptor has entered this queue.
#define _GNU_SOURCE
#include "surface.h"
#include <fcntl.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static int channel = -1;
static guint32 generation;
static guint64 previous;
static GdkPixbuf *slot;
static dev_t device;
static ino_t inode;
static cairo_surface_t *canvas;

// Take the private display copy before ACK. The renderer can then write the
// next frame while GTK is presenting this one, even across a resize.
gboolean surface_set(GdkPixbuf *pixels) {
    if (!pixels) {
        g_clear_object(&slot);
        g_clear_pointer(&canvas, cairo_surface_destroy);
        return TRUE;
    }
    int w = gdk_pixbuf_get_width(pixels), h = gdk_pixbuf_get_height(pixels);
    if (!canvas || cairo_image_surface_get_width(canvas) != w || cairo_image_surface_get_height(canvas) != h) {
        g_clear_pointer(&canvas, cairo_surface_destroy);
        canvas = cairo_image_surface_create(CAIRO_FORMAT_RGB24, w, h);
        if (cairo_surface_status(canvas) != CAIRO_STATUS_SUCCESS) {
            g_clear_pointer(&canvas, cairo_surface_destroy);
            return FALSE;
        }
    }
    // Both surfaces have tightly packed 32-bit pixels. The board is opaque.
    cairo_surface_flush(canvas);
    const guint32 *src = (const guint32 *)gdk_pixbuf_read_pixels(pixels);
    guint32 *dst = (guint32 *)cairo_image_surface_get_data(canvas);
    for (int i = 0; i < w * h; i++) {
        guint32 p = GUINT32_FROM_LE(src[i]);
        dst[i] = ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
    }
    cairo_surface_mark_dirty(canvas);
    return TRUE;
}

gboolean surface_draw(GtkWidget *area, cairo_t *cr, gpointer unused) {
    if (!canvas) return FALSE;
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_surface(cr, canvas, 0, 0);
    cairo_paint(cr);
    return TRUE;
}

void surface_close(void) {
    surface_set(NULL);
    if (channel >= 0) close(channel);
    channel = -1;
}

char *surface_open(const char *root) {
    if (g_strcmp0(g_getenv("WB_BROWSER_FRAMEBUFFER"), "1")) return NULL;
    g_autofree char *path = g_build_filename(root, "surface.sock", NULL);
    struct sockaddr_un address = {.sun_family=AF_UNIX};
    if (g_strlcpy(address.sun_path, path, sizeof address.sun_path) >= sizeof address.sun_path)
        return NULL;
    channel = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (channel < 0 || bind(channel, (struct sockaddr *)&address, sizeof address)) {
        surface_close();
        return NULL;
    }
    return g_steal_pointer(&path);
}

void surface_offer(Json *options) {
    if (channel < 0) return;
    generation = generation >= G_MAXINT32 ? 1 : generation + 1;
    previous = 0;
    // Unmodified 0.1.14 ignores the extension and sends ordinary PNG frames.
    json_object_object_add(options, "wbSurfaceV1", json_object_new_int(generation));
    json_object_object_add(options, "wbReuseV1", json_object_new_boolean(TRUE));
    json_object_object_add(options, "maxFramesInFlight", json_object_new_int(1));
}

static void release(guchar *base, gpointer length) {
    munmap(base, GPOINTER_TO_SIZE(length));
}

static GdkPixbuf *map_frame(int fd, gint64 width, gint64 height) {
    if (width < 1 || height < 1 || width > 16384 || height > 16384 ||
        width * height > 16 * 1024 * 1024) return NULL;
    gsize size = width * height * 4;
    int seals = fcntl(fd, F_GET_SEALS);
    const int required = F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL;
    struct stat st;
    if (seals < 0 || (seals & required) != required || !(seals & (F_SEAL_WRITE | F_SEAL_FUTURE_WRITE)) ||
        fstat(fd, &st) ||
        !S_ISREG(st.st_mode) || st.st_size != (off_t)size) return NULL;
    if (slot && st.st_dev == device && st.st_ino == inode &&
        gdk_pixbuf_get_width(slot) == width && gdk_pixbuf_get_height(slot) == height)
        return g_object_ref(slot);
    void *base = mmap(NULL, size, PROT_READ, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) return NULL;
    g_clear_object(&slot);
    device = st.st_dev;
    inode = st.st_ino;
    slot = gdk_pixbuf_new_from_data(base, GDK_COLORSPACE_RGB, TRUE, 8, width, height, width * 4,
                                    release, GSIZE_TO_POINTER(size));
    return g_object_ref(slot);
}

static gint64 number(Json *event, const char *name) {
    Json *n = jget(event, name);
    return json_object_is_type(n, json_type_int) ? json_object_get_int64(n) : 0;
}

GdkPixbuf *surface_read(Json *event, gboolean *stale) {
    *stale = FALSE;
    if (channel < 0) return NULL;
    uint64_t tag[2];
    struct iovec vec = {.iov_base=tag, .iov_len=sizeof tag};
    union { struct cmsghdr align; char data[CMSG_SPACE(sizeof(int))]; } control = {0};
    struct msghdr msg = {.msg_iov=&vec, .msg_iovlen=1, .msg_control=control.data, .msg_controllen=sizeof control.data};
    ssize_t got = recvmsg(channel, &msg, MSG_CMSG_CLOEXEC | MSG_DONTWAIT);
    if (got < 0) return NULL;
    // Padding can accommodate a second descriptor. Close every one even for
    // malformed or truncated messages. Never follow a path supplied by a page.
    int fd = -1, count = 0;
    for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
        if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) continue;
        for (size_t i = 0; i + sizeof(int) <= c->cmsg_len - CMSG_LEN(0); i += sizeof(int)) {
            int received;
            memcpy(&received, CMSG_DATA(c) + i, sizeof received);
            if (++count == 1) fd = received;
            else close(received);
        }
    }
    GdkPixbuf *image = NULL;
    gint64 epoch = number(event, "wbSurfaceV1"), serial = number(event, "sessionId");
    if (got == sizeof tag && !(msg.msg_flags & (MSG_CTRUNC | MSG_TRUNC)) && count == 1 &&
        epoch > 0 && serial > 0 && tag[0] == (guint64)epoch && tag[1] == (guint64)serial) {
        if (tag[0] < generation) *stale = TRUE;
        else if (tag[0] == generation && tag[1] > previous) {
            previous = tag[1];
            image = map_frame(fd, number(event,"width"), number(event,"height"));
        }
    }
    if (fd >= 0) close(fd);
    return image;
}
