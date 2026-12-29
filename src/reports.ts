import type { Report } from "./db";

/**
 * Runs first in every report page. The page is sandboxed (no same-origin access to the board),
 * so `window.wb` asks the board that frames it, which answers read-only questions only.
 */
const CLIENT = `(() => {
	// The theme picked on the board (Settings → Appearance): ?wbtheme= on the frame's address, so the first paint is
	// right, then "theme" messages. The --wb-* colours follow it, and so do the page's own prefers-color-scheme
	// rules: where the pick differs from the system, their media queries are flipped.
	let theme = "";
	const os = matchMedia("(prefers-color-scheme: dark)");
	const orig = new WeakMap();
	const flip = (t) => t.replace(/prefers-color-scheme: *(dark|light)/g, (_, s) => "prefers-color-scheme: " + (s === "dark" ? "light" : "dark"));
	const fix = (obj, get, set) => {
		if (!orig.has(obj)) orig.set(obj, get());
		const was = orig.get(obj);
		if (!was.includes("prefers-color-scheme")) return;
		const want = theme && (theme === "dark") !== os.matches ? flip(was) : was;
		if (get() !== want) set(want);
	};
	const walk = (rules) => {
		for (const r of rules) {
			if (r instanceof CSSMediaRule) fix(r, () => r.media.mediaText, (t) => { r.media.mediaText = t; });
			if (r.cssRules) walk(r.cssRules);
		}
	};
	const applyTheme = () => {
		const root = document.documentElement;
		if (theme) root.dataset.wbTheme = theme; else delete root.dataset.wbTheme;
		for (const s of document.styleSheets) { try { walk(s.cssRules); } catch {} }
		for (const el of document.querySelectorAll("link[media], style[media], source[media]")) fix(el, () => el.media, (t) => { el.media = t; });
	};
	// A custom palette follows the same path as the mode. Allow only the seven hex colors from
	// settings-look.js, and put them before the report's styles so it can still override the defaults.
	const palette = document.getElementById("wb-colors");
	const tokens = ["bg", "card", "ink", "muted", "line", "hover", "accent"];
	const setTheme = (t, colors) => {
		theme = t === "light" || t === "dark" ? t : "";
		const values = typeof colors === "string" ? colors.split(".") : [];
		palette.textContent = values.length === tokens.length && values.every((v) => /^[0-9a-f]{6}$/i.test(v))
			? ":root[data-wb-palette]{" + tokens.map((k, i) => "--wb-" + k + ":#" + values[i]).join(";") + "}" : "";
		document.documentElement.toggleAttribute("data-wb-palette", !!palette.textContent);
		applyTheme();
	};
	const query = new URLSearchParams(location.search);
	setTheme(query.get("wbtheme"), query.get("wbcolors"));
	addEventListener("DOMContentLoaded", applyTheme);
	addEventListener("load", applyTheme);
	os.addEventListener("change", applyTheme);
	// In the desktop app (the board adds wbapp=1), zoom keys and Ctrl + scroll go up to the board, which zooms the
	// whole window; a browser zooms by itself, so nothing is caught there.
	if (parent !== window && query.get("wbapp") === "1") {
		const zoom = (step) => parent.postMessage({ wb: 1, event: "zoom", step }, "*");
		addEventListener("keydown", (e) => {
			if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
			const step = e.key === "+" || e.key === "=" || e.code === "NumpadAdd" ? 1
				: e.key === "-" || e.key === "_" || e.code === "NumpadSubtract" ? -1
				: e.key === "0" || e.code === "Numpad0" || e.code === "Digit0" ? 0 : null;
			if (step === null) return;
			e.preventDefault();
			zoom(step);
		}, true);
		let wheel = 0, wheelAt = 0;
		addEventListener("wheel", (e) => {
			if (!e.ctrlKey) return;
			e.preventDefault();
			if (Date.now() - wheelAt > 400) wheel = 0;
			wheelAt = Date.now();
			wheel += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
			if (Math.abs(wheel) < 50) return;
			zoom(wheel < 0 ? 1 : -1);
			wheel = 0;
		}, { passive: false, capture: true });
	}
	const pending = new Map();
	const refresh = new Set();
	let n = 0;
	addEventListener("message", (e) => {
		const m = e.data;
		if (e.source !== parent || !m || m.wb !== 1) return;
		if (m.event === "refresh") return refresh.forEach((f) => { try { f(); } catch (err) { console.error(err); } });
		if (m.event === "theme") return setTheme(m.theme, m.colors);
		const p = pending.get(m.id);
		if (!p) return;
		pending.delete(m.id);
		m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
	});
	const call = (method, ...args) => new Promise((resolve, reject) => {
		if (parent === window) return reject(new Error("open this report from the workbench to read the board"));
		const id = ++n;
		pending.set(id, { resolve, reject });
		parent.postMessage({ wb: 1, id, method, args, report: window.wb.report.id }, "*");
	});
	window.wb = {
		report: __REPORT__,
		/** Items of this report's project. filter: { status: "open" | [..], kind, owner, q, project: slug | "*" } */
		items: (filter) => call("items", filter),
		/** One item with its notes, by wb-xxxx. */
		item: (ref) => call("item", ref),
		/** Git state of this project (or another, by slug). */
		git: (project) => call("git", project),
		links: (project) => call("links", project),
		projects: () => call("projects"),
		reports: (project) => call("reports", project),
		/** Status trackers of this project and the global ones ("*": all), with their readings and levels. */
		trackers: (project) => call("trackers", project),
		/** Opens the item's dialog on the board. */
		open: (ref) => call("open", ref),
		/** This report's saved state (kept by project + name, across versions). Outside the board: get → null, set → false. */
		state: {
			get: () => parent === window ? Promise.resolve(null) : call("stateGet"),
			/** Replaces the saved state with obj (an object or array, as JSON, ≤ 256 KB). Resolves true. */
			set: (obj) => parent === window ? Promise.resolve(false) : call("stateSet", JSON.stringify(obj)),
			clear: () => parent === window ? Promise.resolve(false) : call("stateClear"),
		},
		/**
		 * Calls this project's data source \`name\` (wb sources) through the board, which adds its secret headers.
		 * path is joined onto the source's base URL. opts: { method: "GET" | "POST" | …, body, query }.
		 * Resolves { ok, status, type, json | text } (location on a redirect), or { ok: false, status: 0, error }.
		 */
		fetch: (name, path = "", opts = {}) => (parent === window
			? Promise.resolve({ ok: false, status: 0, error: "open this report from the workbench to use its data sources" })
			: call("fetch", name, path, opts)).catch((e) => ({ ok: false, status: 0, error: e.message })),
		/** Called whenever the board refreshes (every 10 s while visible). */
		onRefresh: (f) => { refresh.add(f); return () => refresh.delete(f); },
	};
})();`;

// The board's palette, so a report can match it with var(--wb-…) and still choose its own look.
// Dark follows the system, unless the board that frames the page picked a theme (data-wb-theme, see CLIENT).
const DARK = `--wb-bg: #151514; --wb-card: #1f1f1d; --wb-ink: #ecebe8; --wb-muted: #a29e96;
	--wb-line: #33322f; --wb-hover: #2a2a27; --wb-accent: #8c9eff; --wb-good: #5fcf86; --wb-warn: #f0b45a; --wb-bad: #ff7b7b;`;
const THEME = `:root { --wb-bg: #f6f5f2; --wb-card: #ffffff; --wb-ink: #1d1c1a; --wb-muted: #6f6b64; --wb-line: #e3e0da;
	--wb-hover: #efede8; --wb-accent: #3d5afe; --wb-good: #15803d; --wb-warn: #b45309; --wb-bad: #dc2626;
	--wb-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --wb-mono: ui-monospace, SFMono-Regular, Menlo, monospace; }
@media (prefers-color-scheme: dark) { :root:not([data-wb-theme="light"]) { ${DARK} } }
:root[data-wb-theme="dark"] { ${DARK} }`;

/** No same-origin access, even when the page is opened directly. */
export const REPORT_CSP =
	"sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";

export function withBridge(html: string, report: Pick<Report, "id" | "project" | "name" | "title">, version: number) {
	const meta = JSON.stringify({ ...report, version }).replace(/</g, "\\u003c");
	const head = `<style>${THEME}</style><style id="wb-colors"></style><script>${CLIENT.replace("__REPORT__", () => meta)}</script>`;
	const at = html.match(/<head\b[^>]*>/i);
	if (at) return html.slice(0, at.index! + at[0].length) + head + html.slice(at.index! + at[0].length);
	const doctype = html.match(/^\s*<!doctype[^>]*>/i);
	return doctype ? doctype[0] + head + html.slice(doctype[0].length) : head + html;
}
