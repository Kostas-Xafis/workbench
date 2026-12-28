// One image per short-lived process. The route keeps the original when a
// decoder is missing, a format is unsupported, or resizing saves no space.
#include "image.h"
#include <dlfcn.h>
#include <gdk-pixbuf/gdk-pixbuf.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>

#define INPUT_LIMIT (20u * 1024 * 1024)
#define MAX_PIXELS (80u * 1000 * 1000)

typedef struct {
    int width, height;
    gboolean valid;
} Target;

static void prepare(GdkPixbufLoader *loader, int width, int height, gpointer data) {
    Target *target = data;
    target->valid = width > 0 && height > 0 && (guint64)width * height <= MAX_PIXELS;
    gdk_pixbuf_loader_set_size(loader, target->valid ? target->width : 1, target->valid ? target->height : 1);
}

static GdkPixbuf *decode(void *webp, GByteArray *data, int w, int h) {
    const guchar *p = data->data;
    if (data->len < 12) return NULL;
    if (!memcmp(p, "RIFF", 4) && !memcmp(p+8, "WEBP", 4)) {
        int (*info)(const guchar*, size_t, int*, int*) = dlsym(webp,"WebPGetInfo");
        guchar *(*decode_into)(const guchar*, size_t, guchar*, size_t, int) = dlsym(webp,"WebPDecodeRGBAInto");
        int width, height;
        if (!info || !decode_into || !info(p, data->len, &width, &height) || width < 1 || height < 1 ||
            (guint64)width * height > MAX_PIXELS) return NULL;
        g_autoptr(GdkPixbuf) raw = gdk_pixbuf_new(GDK_COLORSPACE_RGB, TRUE, 8, width, height);
        if (!raw || !decode_into(p, data->len, gdk_pixbuf_get_pixels(raw), gdk_pixbuf_get_byte_length(raw),
                                gdk_pixbuf_get_rowstride(raw))) return NULL;
        return gdk_pixbuf_scale_simple(raw, w, h, GDK_INTERP_BILINEAR);
    }

    // Only the two raster formats that can be resized by the board. A GIF
    // stays animated in the original file. Never invoke an SVG loader here.
    const char *type = !memcmp(p, "\x89PNG\r\n\x1a\n", 8) ? "png" :
                       !memcmp(p, "\xff\xd8\xff", 3) ? "jpeg" : NULL;
    if (!type) return NULL;
    g_autoptr(GdkPixbufLoader) loader = gdk_pixbuf_loader_new_with_type(type, NULL);
    if (!loader) return NULL;
    Target target = {w,h,FALSE};
    g_signal_connect(loader, "size-prepared", G_CALLBACK(prepare), &target);
    gboolean ok = gdk_pixbuf_loader_write(loader, p, data->len, NULL);
    if (!gdk_pixbuf_loader_close(loader, NULL) || !ok || !target.valid) return NULL;
    GdkPixbuf *raw = gdk_pixbuf_loader_get_pixbuf(loader);
    if (!raw) return NULL;
    if (gdk_pixbuf_get_width(raw) == w && gdk_pixbuf_get_height(raw) == h) return g_object_ref(raw);
    return gdk_pixbuf_scale_simple(raw, w, h, GDK_INTERP_BILINEAR);
}

static int convert(void *webp, int width, int height, int quality) {
    size_t (*encode)(const guchar*, int, int, int, float, guchar**) = dlsym(webp, "WebPEncodeRGBA");
    void (*release)(void*) = dlsym(webp, "WebPFree");
    if (!encode || !release) return 1;
    g_autoptr(GByteArray) bytes = g_byte_array_new();
    guchar chunk[65536];
    size_t n;
    while ((n = fread(chunk, 1, sizeof chunk, stdin))) {
        if (bytes->len + n > INPUT_LIMIT) return 1;
        g_byte_array_append(bytes, chunk, n);
    }
    if (ferror(stdin)) return 1;
    g_autoptr(GdkPixbuf) decoded = decode(webp, bytes, width, height);
    if (!decoded) return 1;
    g_autoptr(GdkPixbuf) rgba = gdk_pixbuf_get_has_alpha(decoded) ? g_object_ref(decoded) :
                              gdk_pixbuf_add_alpha(decoded, FALSE, 0, 0, 0);
    if (!rgba) return 1;
    guchar *out = NULL;
    n = encode(gdk_pixbuf_get_pixels(rgba), width, height, gdk_pixbuf_get_rowstride(rgba), quality, &out);
    gboolean ok = n && fwrite(out, 1, n, stdout) == n && !fflush(stdout);
    release(out);
    return ok ? 0 : 1;
}

int http_image(int width, int height, int quality) {
    if (width < 1 || width > 2000 || height < 1 || height > 2000 || quality < 1 || quality > 100)
        return 2;
    const struct rlimit memory = {768u << 20, 768u << 20};
    const struct rlimit cpu = {10, 10};
    setrlimit(RLIMIT_AS, &memory);
    setrlimit(RLIMIT_CPU, &cpu);
    void *webp = dlopen("libwebp.so.7", RTLD_NOW|RTLD_LOCAL);
    if (!webp) return 1;
    int status = convert(webp, width, height, quality);
    dlclose(webp);
    return status;
}
