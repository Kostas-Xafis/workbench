//! WebKitGTK 2.52 can leave a one-pixel gap between tiles of an overflow
//! scroller during wheel animation. Keep smooth scrolling and GPU composition,
//! but let the main thread scroll those elements on the affected series.

use dlopen2::wrapper::{Container, WrapperApi};
use std::ffi::{c_char, c_void, CStr};
use webkit2gtk::{ffi, glib::prelude::ObjectType, Settings};

// webkit2gtk-rs 2.0 lacks the WebKitFeature API (since 2.42). Resolve it
// from the already linked WebKit so older systems can still start the app.
#[derive(WrapperApi)]
struct Features {
    webkit_settings_get_all_features: unsafe extern "C" fn() -> *mut c_void,
    webkit_feature_list_get_length: unsafe extern "C" fn(list: *mut c_void) -> usize,
    webkit_feature_list_get: unsafe extern "C" fn(list: *mut c_void, index: usize) -> *mut c_void,
    webkit_feature_list_unref: unsafe extern "C" fn(list: *mut c_void),
    webkit_feature_get_identifier: unsafe extern "C" fn(feature: *mut c_void) -> *const c_char,
    webkit_settings_set_feature_enabled: unsafe extern "C" fn(
        settings: *mut ffi::WebKitSettings,
        feature: *mut c_void,
        enabled: i32,
    ),
    webkit_settings_get_feature_enabled:
        unsafe extern "C" fn(settings: *mut ffi::WebKitSettings, feature: *mut c_void) -> i32,
}

fn affected() -> bool {
    // SAFETY: These library version queries have no preconditions.
    unsafe { ffi::webkit_get_major_version() == 2 && ffi::webkit_get_minor_version() == 52 }
}

pub fn apply(settings: &Settings) {
    if affected() && !disable_async_overflow(settings) {
        eprintln!("WebKit scrolling workaround unavailable");
    }
}

fn disable_async_overflow(settings: &Settings) -> bool {
    // SAFETY: The declarations match WebKitFeature.h and WebKitSettings.h.
    // The GTK thread holds settings throughout. Features and their identifiers
    // are borrowed from the owned list, released once after the loop.
    unsafe {
        let Ok(api) = Container::<Features>::load_self() else {
            return false;
        };
        let list = api.webkit_settings_get_all_features();
        let disabled = (0..api.webkit_feature_list_get_length(list)).any(|index| {
            let feature = api.webkit_feature_list_get(list, index);
            if CStr::from_ptr(api.webkit_feature_get_identifier(feature))
                != c"AsyncOverflowScrolling"
            {
                return false;
            }
            api.webkit_settings_set_feature_enabled(settings.as_ptr(), feature, 0);
            api.webkit_settings_get_feature_enabled(settings.as_ptr(), feature) == 0
        });
        api.webkit_feature_list_unref(list);
        disabled
    }
}

#[test]
fn prevents_scroll_seams_without_disabling_smooth_scrolling_or_gpu_composition() {
    if gtk::init().is_err() {
        eprintln!("no display: the WebKit scroll check was skipped");
        return;
    }
    use webkit2gtk::SettingsExt;
    if !affected() {
        return;
    }
    let settings = Settings::new();
    settings.set_enable_smooth_scrolling(true);
    let gpu = settings.hardware_acceleration_policy();
    assert!(disable_async_overflow(&settings));
    assert!(settings.enables_smooth_scrolling());
    assert_eq!(settings.hardware_acceleration_policy(), gpu);
}
