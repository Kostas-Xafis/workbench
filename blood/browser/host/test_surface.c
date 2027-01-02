// Feed descriptors to the real receiver without a browser or a display.
#include "surface.c"

static void send_frame(int tx, int generation, int serial, gboolean sealed, int copies) {
    int fd = memfd_create("frame-test", MFD_ALLOW_SEALING | MFD_CLOEXEC);
    g_assert_cmpint(fd, >=, 0);
    guint8 pixel[4] = {35, 101, 202, 255};
    g_assert_cmpint(write(fd, pixel, sizeof pixel), ==, sizeof pixel);
    if (sealed) g_assert_cmpint(fcntl(fd, F_ADD_SEALS,
        F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL), ==, 0);
    uint64_t tag[2] = {generation, serial};
    struct iovec vec = {.iov_base=tag, .iov_len=sizeof tag};
    union { struct cmsghdr align; char data[CMSG_SPACE(3 * sizeof(int))]; } control = {0};
    struct msghdr msg = {.msg_iov=&vec, .msg_iovlen=1, .msg_control=control.data,
                         .msg_controllen=CMSG_SPACE(copies * sizeof(int))};
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(copies * sizeof(int));
    for (int i = 0; i < copies; i++) memcpy(CMSG_DATA(c) + i * sizeof fd, &fd, sizeof fd);
    g_assert_cmpint(sendmsg(tx, &msg, 0), ==, sizeof tag);
    close(fd);
}

int main(void) {
    g_autofree char *dir = g_dir_make_tmp("wb-surface-test-XXXXXX", NULL);
    g_assert_nonnull(dir);
    g_unsetenv("WB_BROWSER_FRAMEBUFFER");
    g_assert_null(surface_open(dir));
    g_setenv("WB_BROWSER_FRAMEBUFFER", "1", TRUE);
    g_autofree char *path = surface_open(dir);
    g_assert_nonnull(path);
    Json *ev = json_tokener_parse("{\"width\":1,\"height\":1,\"sessionId\":1}");
    surface_offer(ev);
    g_assert_cmpint(number(ev, "wbSurfaceV1"), ==, 1);
    g_assert_true(json_object_get_boolean(jget(ev, "wbReuseV1")));
    g_assert_cmpint(number(ev, "maxFramesInFlight"), ==, 1);

    struct sockaddr_un address = {.sun_family=AF_UNIX};
    g_strlcpy(address.sun_path, path, sizeof address.sun_path);
    int tx = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    g_assert_cmpint(connect(tx, (struct sockaddr *)&address, sizeof address), ==, 0);
    gboolean stale = FALSE;
    g_assert_null(surface_read(ev,&stale)); // nonblocking when no buffer arrived
    send_frame(tx, 1, 1, TRUE, 2);
    g_assert_null(surface_read(ev,&stale));
    send_frame(tx, 1, 1, TRUE, 3);
    g_assert_null(surface_read(ev,&stale)); // truncated descriptor list
    send_frame(tx, 1, 2, TRUE, 1);
    g_assert_null(surface_read(ev,&stale)); // wrong sequence
    send_frame(tx, 1, 1, FALSE, 1);
    g_assert_null(surface_read(ev,&stale)); // unsealed descriptor
    surface_offer(ev);
    json_object_object_add(ev,"width",json_object_new_int(2));
    send_frame(tx, 2, 1, TRUE, 1);
    g_assert_null(surface_read(ev,&stale)); // descriptor too short
    json_object_object_add(ev,"width",json_object_new_int64(G_MAXINT64));
    json_object_object_add(ev,"sessionId",json_object_new_int(2));
    send_frame(tx, 2, 2, TRUE, 1);
    g_assert_null(surface_read(ev,&stale));
    json_object_object_add(ev,"width",json_object_new_int(1));
    json_object_object_add(ev,"sessionId",json_object_new_int(3));
    send_frame(tx, 2, 3, TRUE, 1);
    g_autoptr(GdkPixbuf) pixels = surface_read(ev,&stale);
    g_assert_nonnull(pixels);
    g_assert_false(stale);
    cairo_surface_t *target = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, 2, 2);
    cairo_t *cr = cairo_create(target);
    g_assert_false(surface_draw(NULL, cr, NULL));
    g_assert_true(surface_set(pixels));
    g_assert_true(surface_draw(NULL, cr, NULL));
    cairo_surface_flush(target);
    guint32 *drawn = (guint32 *)cairo_image_surface_get_data(target);
    g_assert_cmphex(drawn[0], ==, 0xff2365ca);
    g_autoptr(GdkPixbuf) resized = gdk_pixbuf_new(GDK_COLORSPACE_RGB, TRUE, 8, 2, 2);
    gdk_pixbuf_fill(resized, 0xff0000ff);
    g_assert_true(surface_set(resized));
    // The producer can reuse the transfer slot immediately after ACK.
    gdk_pixbuf_fill(resized, 0x00ff00ff);
    g_assert_true(surface_draw(NULL, cr, NULL));
    cairo_surface_flush(target);
    g_assert_cmphex(drawn[3], ==, 0xffff0000);
    surface_set(pixels);
    surface_set(resized);
    g_assert_true(surface_draw(NULL, cr, NULL));
    cairo_surface_flush(target);
    g_assert_cmphex(drawn[0], ==, 0xff00ff00);
    surface_set(NULL);
    g_assert_false(surface_draw(NULL, cr, NULL));
    cairo_destroy(cr);
    cairo_surface_destroy(target);
    send_frame(tx, 2, 3, TRUE, 1);
    g_assert_null(surface_read(ev,&stale)); // replay
    Json *options = json_object_new_object();
    surface_offer(options);
    send_frame(tx, 2, 3, TRUE, 1);
    g_assert_null(surface_read(ev,&stale));
    g_assert_true(stale); // event left in the queue when capture stopped
    surface_close();
    close(tx);
    json_object_put(ev);
    json_object_put(options);
    g_assert_cmpint(gdk_pixbuf_read_pixels(pixels)[2], ==, 202);
    unlink(path);
    rmdir(dir);
    g_print("Verified surface capability, immutable storage, bounds, stale generations and GTK lifetime.\n");
    return 0;
}
