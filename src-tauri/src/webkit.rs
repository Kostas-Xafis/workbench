//! Keep GPU compositing and prevent leaked GPU fences from freezing the window.
//!
//! With WebKitGTK 2.52.6 and NVIDIA 580, Skia GPU painting leaves behind GPU fences
//! (`anon_inode:sync_file` descriptors) on both Wayland and X11, especially when switching views.
//! With the old limit of 1024 open files, the web process ran out after about a day: the driver could no longer
//! make a fence (the kernel logged "Attempt to wait on invalid sync FD: -24", EMFILE) and busy-waited on the
//! missing one forever, and the window froze with a core at 100%.
//!
//! Turning off DMA-BUF altogether stopped the leak but made scrolling sluggish.
//!
//! - [`prepare`] switches only Skia painting to the CPU on the affected combination. WebKit still
//!   composites on the GPU. Keep both safeguards for other drivers, explicit settings and future releases.
//! - [`prepare`] raises the soft limit on open files to the hard limit, which the web process inherits.
//! - [`guard`] counts the web process's fences every minute. Past [`QUIET`], it restarts the web process (WebKit
//!   starts a fresh one and the page reloads) at a moment the window isn't in use: hidden, minimized or out of
//!   focus for a full minute. Past [`MUST`] of its limit, it restarts it anyway.
//!
//! `WEBKIT_SKIA_ENABLE_CPU_RENDERING=0 workbench-app` opts back into GPU painting.

use tauri::{AppHandle, Runtime};

/// Fences that make a restart worth it the next time the window isn't in use (about a day of use at 4 a minute).
const QUIET: usize = 4096;
/// The share of the web process's open-files limit past which it is restarted even while in use.
const MUST: f64 = 0.75;

#[cfg(target_os = "linux")]
pub(super) fn version() -> (u32, u32) {
    use webkit2gtk::ffi;
    // SAFETY: These library version queries have no preconditions.
    unsafe { (ffi::webkit_get_major_version(), ffi::webkit_get_minor_version()) }
}

#[cfg(target_os = "linux")]
const CPU_PAINTING: &str = "WEBKIT_SKIA_ENABLE_CPU_RENDERING";

/// Only remove a variable we set ourselves when launching the server or an external browser.
pub(super) static APP_ONLY_SETTING: std::sync::OnceLock<&str> = std::sync::OnceLock::new();

#[cfg(target_os = "linux")]
fn needs_cpu_painting(webkit: (u32, u32), nvidia: &std::path::Path, is_set: impl Fn(&str) -> bool) -> bool {
    use std::fs;

    // Even an explicit "0" is a choice. Leave custom renderer configurations alone.
    let overrides = [
        CPU_PAINTING,
        "WEBKIT_SKIA_CPU_PAINTING_THREADS",
        "WEBKIT_SKIA_GPU_PAINTING_THREADS",
        "WEBKIT_DISABLE_DMABUF_RENDERER",
        "WEBKIT_FORCE_DMABUF_RENDERER",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "WEBKIT_FORCE_COMPOSITING_MODE",
        "DRI_PRIME",
    ];
    if webkit != (2, 52) || overrides.into_iter().any(is_set) {
        return false;
    }
    let Ok(driver) = fs::read_to_string(nvidia.join("module/version")) else { return false };
    let Some(release) = driver.trim().strip_prefix("580.") else { return false };
    if !release.split('.').all(|part| part.parse::<u32>().is_ok()) {
        return false;
    }
    // A loaded NVIDIA module alone would also match laptops running on integrated graphics.
    // Only opt in if a PCI device bound to this driver is the boot display adapter.
    let Ok(devices) = fs::read_dir(nvidia) else { return false };
    devices.flatten().any(|dev| {
        fs::read_to_string(dev.path().join("boot_vga")).is_ok_and(|v| v.trim() == "1")
    })
}

/// First in `run()`, before GTK or any threads start. WebKit's children inherit both settings.
#[cfg(target_os = "linux")]
pub fn prepare() {
    let nvidia = std::path::Path::new("/sys/bus/pci/drivers/nvidia");
    if needs_cpu_painting(version(), nvidia, |key| std::env::var_os(key).is_some()) {
        std::env::set_var(CPU_PAINTING, "1");
        let _ = APP_ONLY_SETTING.set(CPU_PAINTING);
    }

    let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: getrlimit/setrlimit only read and write the struct passed to them.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) != 0 || lim.rlim_cur >= lim.rlim_max {
            return;
        }
        let was = lim.rlim_cur;
        lim.rlim_cur = lim.rlim_max;
        if libc::setrlimit(libc::RLIMIT_NOFILE, &lim) != 0 {
            eprintln!("workbench-app: couldn't raise the open-files limit from {was}");
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn prepare() {}

/// Starts the fence guard for the main window (see the module's notes).
#[cfg(target_os = "linux")]
pub fn guard<R: Runtime>(app: &AppHandle<R>) {
    use tauri::Manager;
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("wb-fence-guard".into()).spawn(move || {
        let mut idle_ticks = 0u32;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            let Some(window) = app.get_webview_window(crate::MAIN) else { continue };
            let in_use = window.is_visible().unwrap_or(true)
                && !window.is_minimized().unwrap_or(false)
                && window.is_focused().unwrap_or(true);
            idle_ticks = if in_use { 0 } else { idle_ticks + 1 };
            let Some((fences, limit)) = web_process_fences() else { continue };
            let must = (limit as f64 * MUST) as usize;
            if fences >= must || (fences >= QUIET && idle_ticks >= 2) {
                eprintln!("workbench-app: restarting WebKit's web process ({fences} GPU fences open, limit {limit})");
                restart(&window);
                idle_ticks = 0;
            }
        }
    });
    if let Err(e) = spawned {
        eprintln!("workbench-app: couldn't start the fence guard: {e}");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn guard<R: Runtime>(_app: &AppHandle<R>) {}

/// Ends the window's web process and loads the page again in a fresh one, which starts with no fences.
#[cfg(target_os = "linux")]
fn restart<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    use webkit2gtk::WebViewExt;
    let _ = window.with_webview(|pw| {
        let wv = pw.inner();
        wv.terminate_web_process();
        wv.reload();
    });
}

/// The most fences any of this app's web processes holds, and that process's soft limit on open files.
#[cfg(target_os = "linux")]
fn web_process_fences() -> Option<(usize, usize)> {
    let me = std::process::id().to_string();
    let mut most: Option<(usize, usize)> = None;
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str().filter(|p| p.bytes().all(|b| b.is_ascii_digit())) else { continue };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
        if !is_web_process_of(&stat, &me) {
            continue;
        }
        let fences = count_fences(pid);
        let limit = std::fs::read_to_string(format!("/proc/{pid}/limits"))
            .ok()
            .and_then(|l| soft_open_files(&l))
            .unwrap_or(1024);
        if most.is_none_or(|(f, _)| fences > f) {
            most = Some((fences, limit));
        }
    }
    most
}

/// Whether a `/proc/<pid>/stat` line is a WebKit web process whose parent is `parent`.
fn is_web_process_of(stat: &str, parent: &str) -> bool {
    let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else { return false };
    // The kernel cuts the name to 15 bytes: "WebKitWebProces".
    let name = &stat[open + 1..close];
    let ppid = stat[close + 1..].split_whitespace().nth(1);
    name.starts_with("WebKitWebProces") && ppid == Some(parent)
}

#[cfg(target_os = "linux")]
fn count_fences(pid: &str) -> usize {
    let Ok(dir) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { return 0 };
    dir.flatten()
        .filter(|fd| std::fs::read_link(fd.path()).is_ok_and(|t| t.as_os_str().as_encoded_bytes().ends_with(b"sync_file")))
        .count()
}

/// The soft "Max open files" from `/proc/<pid>/limits`.
fn soft_open_files(limits: &str) -> Option<usize> {
    let line = limits.lines().find(|l| l.starts_with("Max open files"))?;
    line["Max open files".len()..].split_whitespace().next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn limits_cpu_painting_to_the_affected_stack_without_overrides() {
        use std::fs;

        let driver = std::env::temp_dir().join(format!("wb-nvidia-{}", std::process::id()));
        fs::create_dir(&driver).unwrap();
        let enabled = || needs_cpu_painting((2, 52), &driver, |_| false);
        assert!(!enabled());
        fs::create_dir(driver.join("module")).unwrap();
        let version = driver.join("module/version");
        fs::write(&version, "580.196.07\n").unwrap();
        let device = driver.join("0000:01:00.0");
        fs::create_dir(&device).unwrap();
        fs::write(device.join("boot_vga"), "0\n").unwrap();
        assert!(!enabled()); // Secondary GPU.
        fs::write(device.join("boot_vga"), "1\n").unwrap();
        assert!(enabled());
        for webkit in [(2, 50), (2, 54), (3, 52)] {
            assert!(!needs_cpu_painting(webkit, &driver, |_| false));
        }
        for key in [CPU_PAINTING, "WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_SKIA_GPU_PAINTING_THREADS", "DRI_PRIME"] {
            assert!(!needs_cpu_painting((2, 52), &driver, |k| k == key));
        }
        for other in ["575.57.08", "590.44.01", "5800.1", "580.unknown"] {
            fs::write(&version, other).unwrap();
            assert!(!enabled());
        }
        fs::remove_dir_all(driver).unwrap();
    }

    #[test]
    fn finds_the_web_process_of_this_app() {
        let stat = "823443 (WebKitWebProces) S 822783 822783 2460 0 -1 4194560 1 0";
        assert!(is_web_process_of(stat, "822783"));
        assert!(!is_web_process_of(stat, "1"));
        assert!(!is_web_process_of("5 (bun) S 822783 1 1", "822783"));
        // A name with a space and a parenthesis still parses: the name ends at the last ')'.
        assert!(!is_web_process_of("5 (a) b) S 822783 1", "822783"));
    }

    #[test]
    fn reads_the_soft_limit() {
        let limits = "Limit                     Soft Limit           Hard Limit           Units     \n\
                      Max processes             254315               254315               processes \n\
                      Max open files            524288               524288               files     \n";
        assert_eq!(soft_open_files(limits), Some(524288));
        assert_eq!(soft_open_files("nothing"), None);
    }
}
