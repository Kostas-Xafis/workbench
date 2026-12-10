//! Keeps WebKitGTK's GPU renderer on without letting its leaked GPU fences freeze the window.
//!
//! WebKitGTK's DMA-BUF renderer (the GPU path: compositing, scrolling on its own thread, GPU drawing) leaks a GPU
//! fence (an `anon_inode:sync_file` descriptor) on many of the frames it paints, at least with NVIDIA's driver
//! (580) on Wayland: about 4 a minute while the window is in use (WebKitGTK 2.52.6, driver 580.196, Dec 2026).
//! With the old limit of 1024 open files, the web process ran out after about a day: the driver could no longer
//! make a fence (the kernel logged "Attempt to wait on invalid sync FD: -24", EMFILE) and busy-waited on the
//! missing one forever, and the window froze with a core at 100%.
//!
//! Turning the renderer off (`WEBKIT_DISABLE_DMABUF_RENDERER=1`, from 23 Nov to 10 Dec 2026) stopped the leak but
//! made the window sluggish: every frame, scrolling included, was then painted on the CPU on the page's main thread.
//! So the renderer stays on, and instead:
//! - [`prepare`] raises the soft limit on open files to the hard limit (524288 on Ubuntu), which the web process
//!   inherits: weeks of leaking instead of a day.
//! - [`guard`] counts the web process's fences every minute. Past [`QUIET`], it restarts the web process (WebKit
//!   starts a fresh one and the page reloads) at a moment the window isn't in use: hidden, minimized or out of
//!   focus for a full minute. Past [`MUST`] of its limit, it restarts it anyway.
//!
//! `WEBKIT_DISABLE_DMABUF_RENDERER=1 workbench-app` still turns the renderer off, for a test or a machine where it
//! misbehaves; the guard then finds no fences and does nothing.

use tauri::{AppHandle, Runtime};

/// Fences that make a restart worth it the next time the window isn't in use (about a day of use at 4 a minute).
const QUIET: usize = 4096;
/// The share of the web process's open-files limit past which it is restarted even while in use.
const MUST: f64 = 0.75;

/// Raises the soft limit on open files to the hard limit. First in `run()`, before WebKit or any other thread
/// starts: the limit is inherited by the web and network processes that WebKit starts later.
#[cfg(target_os = "linux")]
pub fn prepare() {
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
