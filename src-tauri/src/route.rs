//! A native launch can select a view on this board. Never accept a destination URL,
//! change origin, or send a fragment to the fallback page or a cloud login ticket.

use std::sync::{LazyLock, Mutex};
use tauri::{webview::PageLoadEvent, AppHandle, Manager, Runtime, Url, WebviewWindow};

static ROUTES: LazyLock<regex::Regex> = LazyLock::new(|| {
    // Shared with scripts/native-open.ts. Validate here too: D-Bus is callable directly.
    let patterns = include_str!("routes.txt").lines().collect::<Vec<_>>().join("|");
    regex::Regex::new(&format!("^#(?:{patterns})$")).expect("invalid board route allowlist")
});

fn launch_route(args: &[String]) -> Option<String> {
    match args {
        [_, flag, hash] if flag == "--native-route" && ROUTES.is_match(hash) => Some(hash.clone()),
        _ => None,
    }
}

#[derive(Default)]
pub(crate) struct Pending(Mutex<Option<String>>);

impl Pending {
    pub fn from_args() -> Self {
        Self(Mutex::new(launch_route(&std::env::args().collect::<Vec<_>>())))
    }
}

/// A later request replaces a pending one even while the supervisor is still starting.
pub(crate) fn relaunch<R: Runtime>(app: &AppHandle<R>, args: &[String]) {
    if let Some(hash) = launch_route(args) {
        *app.state::<Pending>().0.lock().unwrap() = Some(hash);
        if let Some(window) = app.get_webview_window(crate::MAIN) {
            if let Ok(url) = window.url() {
                deliver(&window, &url);
            }
        }
    }
}

pub(crate) fn page_load<R: Runtime>(window: WebviewWindow<R>, page: tauri::webview::PageLoadPayload<'_>) {
    if page.event() == PageLoadEvent::Finished {
        deliver(&window, page.url());
    }
}

fn on_board(page: &Url, board: &Url) -> bool {
    matches!(page.scheme(), "http" | "https") && page.origin() == board.origin() && page.path() == "/"
}

fn deliver<R: Runtime>(window: &WebviewWindow<R>, page: &Url) {
    let pending = window.state::<Pending>();
    let mut slot = pending.0.lock().unwrap();
    let Some(hash) = slot.as_ref() else { return };
    let board = crate::server::board_url(window.app_handle());
    if !on_board(page, &board) {
        return;
    }
    // Recheck the page when WebKit executes the request. Changing just the hash
    // uses the board's normal router, preserving drafts and the Back stack.
    let origin = serde_json::to_string(&board.origin().ascii_serialization()).unwrap();
    let route = serde_json::to_string(hash).unwrap();
    let script = format!("if (location.origin === {origin} && location.pathname === '/') location.hash = {route}");
    match window.eval(script) {
        Ok(()) => *slot = None,
        Err(e) => eprintln!("workbench-app: couldn't select the requested view: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_known_route_is_forwarded() {
        let args = |hash: &str| ["app", "--native-route", hash].map(String::from);
        assert_eq!(launch_route(&args("#vault")).as_deref(), Some("#vault"));
        for bad in [
            "https://example.org",
            "#item/../",
            "#settings/unknown",
            "#jobs\n",
            "#agents\"",
        ] {
            assert_eq!(launch_route(&args(bad)), None);
        }
        let mut extra = args("#jobs").to_vec();
        extra.push("--other".into());
        assert_eq!(launch_route(&extra), None);
    }

    #[test]
    fn wait_for_the_board_after_login_or_retry() {
        let board: Url = "https://board.test/".parse().unwrap();
        for url in [
            "tauri://localhost/index.html",
            "https://board.test/login?ticket=abc",
            "https://elsewhere.test/",
            "http://board.test/",
            "https://board.test:8000/",
        ] {
            assert!(!on_board(&url.parse().unwrap(), &board));
        }
        assert!(on_board(&board, &board));
        assert!(on_board(&board.join("#inbox").unwrap(), &board));
    }
}
