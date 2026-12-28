// Synthetic producer and read-only consumer for one opaque Blood Browser frame.
// The producer models the location of the engine change. No browser memory is accessed.
#define _GNU_SOURCE
#include <fcntl.h>
#include <gdk-pixbuf/gdk-pixbuf.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

enum { WIDTH = 1280, HEIGHT = 800, STRIDE = WIDTH * 4, SIZE = HEIGHT * STRIDE,
       SLOTS = 2, COUNT = 100, WARM = 5 };

static GdkPixbuf *decode(const char *encoded) {
    gsize n;
    g_autofree guchar *data = g_base64_decode(encoded, &n);
    g_autoptr(GdkPixbufLoader) loader = gdk_pixbuf_loader_new_with_type("png", NULL);
    g_assert_nonnull(loader);
    g_assert_true(gdk_pixbuf_loader_write(loader, data, n, NULL));
    g_assert_true(gdk_pixbuf_loader_close(loader, NULL));
    GdkPixbuf *pix = gdk_pixbuf_loader_get_pixbuf(loader);
    g_assert_cmpint(gdk_pixbuf_get_width(pix), ==, WIDTH);
    g_assert_cmpint(gdk_pixbuf_get_height(pix), ==, HEIGHT);
    return g_object_ref(pix);
}

static void producer(int channel, int fd, const guchar *pixels) {
    guchar *buffer = mmap(NULL, SLOTS * SIZE, PROT_WRITE, MAP_SHARED, fd, 0);
    if (buffer == MAP_FAILED) _exit(1);
    close(fd);
    for (unsigned seq = 0; seq < COUNT + WARM; seq++) {
        unsigned ack;
        memcpy(buffer + SIZE * (seq % SLOTS), pixels, SIZE);
        if (write(channel, &seq, sizeof(seq)) != sizeof(seq) ||
            read(channel, &ack, sizeof(ack)) != sizeof(ack) || ack != seq) _exit(2);
    }
    _exit(0);
}

static double handoff(const guchar *pixels) {
    int fd = memfd_create("frame-lab", MFD_ALLOW_SEALING | MFD_CLOEXEC);
    g_assert_cmpint(fd, >=, 0);
    g_assert_true(ftruncate(fd, SIZE * SLOTS) == 0);
    g_assert_true(fcntl(fd, F_ADD_SEALS, F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) == 0);
    int pair[2];
    g_assert_true(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, pair) == 0);
    pid_t pid = fork();
    g_assert_cmpint(pid, >=, 0);
    if (!pid) {
        close(pair[0]);
        producer(pair[1], fd, pixels);
    }
    close(pair[1]);
    const guchar *buffer = mmap(NULL, SIZE * SLOTS, PROT_READ, MAP_SHARED, fd, 0);
    g_assert_true(buffer != MAP_FAILED);
    close(fd);
    gint64 start = 0;
    for (unsigned i = 0; i < COUNT + WARM; i++) {
        unsigned seq;
        g_assert_true(read(pair[0], &seq, sizeof(seq)) == sizeof(seq) && seq == i);
        const guchar *p = buffer + SIZE * (seq % SLOTS);
        GdkPixbuf *pix = gdk_pixbuf_new_from_data(p, GDK_COLORSPACE_RGB, TRUE, 8,
                                                  WIDTH, HEIGHT, STRIDE, NULL, NULL);
        g_assert_nonnull(pix);
        if (i < WARM) g_assert_cmpmem(gdk_pixbuf_read_pixels(pix), SIZE, pixels, SIZE);
        g_object_unref(pix);
        if (i == WARM - 1) start = g_get_monotonic_time();
        g_assert_true(write(pair[0], &seq, sizeof(seq)) == sizeof(seq));
    }
    gint64 elapsed = g_get_monotonic_time() - start;
    close(pair[0]);
    munmap((void *)buffer, SIZE * SLOTS);
    int status;
    g_assert_true(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
    return (double)elapsed / COUNT;
}

int main(void) {
    g_autofree char *data = NULL;
    g_assert_true(g_file_get_contents("/dev/stdin", &data, NULL, NULL));
    g_autoptr(GdkPixbuf) pix = decode(data);
    g_autoptr(GdkPixbuf) rgba = gdk_pixbuf_add_alpha(pix, FALSE, 0, 0, 0);
    g_assert_cmpint(gdk_pixbuf_get_rowstride(rgba), ==, STRIDE);
    const guchar *p = gdk_pixbuf_read_pixels(rgba);
    for (unsigned i = 3; i < SIZE; i += 4) g_assert_cmpuint(p[i], ==, 255);
    double shared = handoff(p);
    for (int i = 0; i < WARM; i++) g_object_unref(decode(data));
    gint64 start = g_get_monotonic_time();
    for (int i = 0; i < COUNT; i++) g_object_unref(decode(data));
    double png = (double)(g_get_monotonic_time() - start) / COUNT;
    printf("%d frames, mean wall time in us. Base64 + GdkPixbuf PNG decode %.1f, "
           "simulated RGBA copy + IPC + GdkPixbuf wrap %.1f. No rendering or presentation.\n",
           COUNT, png, shared);
}
