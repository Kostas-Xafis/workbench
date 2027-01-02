// Exercise discovery and the address gate without contacting any provider.
#include "icon_discovery.h"

int main(void) {
    const char *blocked[]={"http://127.0.0.1/","http://[::1]/","http://[::ffff:127.0.0.1]/",
        "https://192.168.10.1/","https://10.12.0.3/","http://169.254.169.254/",
        "http://[fc00::1]/","https://[2002:7f00:1::1]/","https://100.64.1.1/",
        "https://LOCALHOST./","http://demo.local/","file:///tmp/no","https://person@example.invalid/",NULL};
    for (int i=0;blocked[i];i++) {
        g_autoptr(GUri) url=g_uri_parse(blocked[i],G_URI_FLAGS_ENCODED,NULL);
        g_assert_nonnull(url);
        g_assert_null(destination(url));
    }
    g_autoptr(GPtrArray) set=g_ptr_array_new_with_free_func(discard);
    discover_icons(set,"<link rel='mask-icon' href='masked'>"
        "<link rel=icon href='/small.png' sizes='16x16 32x32'>"
        "<LINK REL='apple-touch-icon' HREF='../large.png?a=1&amp;b=2'>"
        "<link rel=\"shortcut icon\" href=\"data:image/png;base64,iVBORw0KGgo=\" sizes='256x256'>",
        "https://example.invalid/x/y/");
    g_assert_cmpuint(set->len,==,3);
    Candidate *best=g_ptr_array_index(set,0),*next=g_ptr_array_index(set,1);
    g_assert_cmpstr(next->url,==,"https://example.invalid/x/large.png?a=1&b=2");
    g_autoptr(GBytes) png=image(best->url);
    g_assert_nonnull(png);
    g_assert_cmpstr(sniff(png),==,"image/png");
    g_autoptr(GBytes) invalid=image("data:image/png,%3Cscript%3E");
    g_assert_null(sniff(invalid));
    g_print("Verified bookmark icon discovery, type checks and private address refusal.\n");
    return 0;
}
