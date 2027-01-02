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

void surface_close(void) {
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
    json_object_object_add(options, "maxFramesInFlight", json_object_new_int(1));
}

typedef struct {
    void *base;
    gsize length;
} Mapping;

static void release(gpointer data) {
    Mapping *m = data;
    munmap(m->base, m->length);
    g_free(m);
}

static GdkPixbuf *map_frame(int fd, gint64 width, gint64 height) {
    if (width < 1 || height < 1 || width > 16384 || height > 16384 ||
        width * height > 16 * 1024 * 1024) return NULL;
    gsize size = width * height * 4;
    int seals = fcntl(fd, F_GET_SEALS);
    const int required = F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL;
    struct stat st;
    if (seals < 0 || (seals & required) != required || fstat(fd, &st) ||
        !S_ISREG(st.st_mode) || st.st_size != (off_t)size) return NULL;
    void *base = mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (base == MAP_FAILED) return NULL;
    // GTK may retain the frame past ACK, resize or even browser shutdown.
    Mapping *m = g_new(Mapping, 1);
    *m = (Mapping){base, size};
    g_autoptr(GBytes) pixels = g_bytes_new_with_free_func(base, size, release, m);
    return gdk_pixbuf_new_from_bytes(pixels, GDK_COLORSPACE_RGB, TRUE, 8, width, height, width * 4);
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
