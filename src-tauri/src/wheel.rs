//! Mouse-wheel scrolling as far per notch as in a browser.
//!
//! WebKitGTK scrolls a fixed 78 px of screen per wheel notch, whatever the page zoom: at 150% that is 52 px of page,
//! half of what a browser moves (Firefox scrolls three lines of text, which grow with the zoom; Zen, which doubles
//! Firefox's step, about 100 px of page). So each notch from a mouse wheel is scaled to [`PAGE_PX_PER_NOTCH`] px of
//! page at the current zoom, before WebKit sees the event. Touchpads and trackpoints are left alone (the page
//! follows the fingers 1:1), and so is Ctrl + wheel, which zooms.
//!
//! The event is changed in place in the widget's `scroll-event` handler, which runs before WebKit's own, so WebKit
//! still scrolls it the usual way: with its smooth-scroll animation.

use tauri::{Runtime, WebviewWindow};

/// What one notch should scroll, in CSS px of the page.
const PAGE_PX_PER_NOTCH: f64 = 100.0;
/// What WebKitGTK scrolls for one notch at zoom 1 (measured: 78–79 px with WebKitGTK 2.52, at any text scale).
const WEBKIT_PX_PER_NOTCH: f64 = 78.0;

/// How much to scale a notch at page zoom `zoom`. Never slower than WebKit's own step, never more than 4×.
fn factor(zoom: f64) -> f64 {
    let zoom = if zoom.is_finite() && zoom > 0.0 { zoom } else { 1.0 };
    (PAGE_PX_PER_NOTCH / WEBKIT_PX_PER_NOTCH * zoom).clamp(1.0, 4.0)
}

#[cfg(target_os = "linux")]
pub fn attach<R: Runtime>(window: &WebviewWindow<R>) {
    use gtk::gdk;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::*;
    use webkit2gtk::WebViewExt;

    let r = window.with_webview(|pw| {
        let wv = pw.inner();
        if let Some(settings) = WebViewExt::settings(&wv) {
            crate::scrolling::apply(&settings);
        }
        wv.connect_scroll_event(|wv, ev| {
            let from_wheel = ev.source_device().is_some_and(|d| d.source() == gdk::InputSource::Mouse);
            // A plain notch GDK made up next to the smooth one it also sends (Wayland) is left as WebKit takes it:
            // turned into a smooth one here, WebKit would scroll it as well, twice per notch.
            if !from_wheel || ev.is_pointer_emulated() || ev.state().contains(gdk::ModifierType::CONTROL_MASK) {
                return gtk::glib::Propagation::Proceed;
            }
            let k = factor(wv.zoom_level());
            // SAFETY: the handler gets the event GTK is dispatching to this widget; it stays alive for the whole
            // emission, and only its plain-number fields change. WebKit's handler, which runs next, reads them.
            unsafe {
                let raw: *mut gdk::ffi::GdkEvent = ToGlibPtr::<*const gdk::ffi::GdkEvent>::to_glib_none(&**ev).0 as *mut _;
                let s = &mut (*raw).scroll;
                // A plain notch (no smooth deltas) becomes a smooth one of the same direction, scaled.
                let (dx, dy) = match s.direction {
                    gdk::ffi::GDK_SCROLL_SMOOTH => (s.delta_x, s.delta_y),
                    gdk::ffi::GDK_SCROLL_UP => (0.0, -1.0),
                    gdk::ffi::GDK_SCROLL_DOWN => (0.0, 1.0),
                    gdk::ffi::GDK_SCROLL_LEFT => (-1.0, 0.0),
                    gdk::ffi::GDK_SCROLL_RIGHT => (1.0, 0.0),
                    _ => return gtk::glib::Propagation::Proceed,
                };
                s.direction = gdk::ffi::GDK_SCROLL_SMOOTH;
                s.delta_x = dx * k;
                s.delta_y = dy * k;
            }
            gtk::glib::Propagation::Proceed
        });
    });
    if let Err(e) = r {
        eprintln!("workbench-app: couldn't set up wheel scrolling: {e}");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn attach<R: Runtime>(_window: &WebviewWindow<R>) {}

#[cfg(test)]
mod tests {
    use super::factor;

    #[test]
    fn scales_with_the_zoom() {
        assert!((factor(1.0) - 100.0 / 78.0).abs() < 1e-9);
        assert!((factor(1.5) - 150.0 / 78.0).abs() < 1e-9);
        assert_eq!(factor(0.5), 1.0);
        assert_eq!(factor(10.0), 4.0);
        assert_eq!(factor(f64::NAN), 100.0 / 78.0);
    }
}
