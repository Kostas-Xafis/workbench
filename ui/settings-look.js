/* ---------- Settings → Appearance ---------- */
const MAC = /Mac|iPhone|iPad/.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);
const MOD = MAC ? "⌘" : "Ctrl";
const osDark = matchMedia("(prefers-color-scheme: dark)");
const lookTheme = () => { const t = pref("look.theme", "system"); return t === "light" || t === "dark" ? t : "system"; };
const PALETTES = [["classic", "Classic"], ["tide", "Tide"], ["dune", "Dune"], ["iris", "Iris"]];
function lookPalette() {
	const value = pref("look.palette", "classic");
	return PALETTES.some(([p]) => p === value) ? value : "classic";
}
// A miniature Workbench. Keep its palette on the SVG so the selection ring and name use the page's colors.
function palettePicker() {
	const current = lookPalette();
	return `<div class="lk-palettes" role="radiogroup" aria-label="Theme">${PALETTES.map(([key, name]) =>
		`<label><input type="radio" name="r-look.palette" value="${key}" data-pref="look.palette" data-type="string"${current === key ? " checked" : ""}>
		<span class="lk-tile"><svg class="lk-preview" data-palette="${key}" viewBox="0 0 148 80" aria-hidden="true">
			<rect width="148" height="80" fill="var(--bg)"/>
			<rect width="39" height="80" fill="var(--sunk)"/>
			<rect x="6" y="8" width="9" height="9" rx="3" fill="var(--accent)"/>
			<path d="M20 12.5h11M49 12.5h26" stroke="var(--ink)" stroke-width="4" stroke-linecap="round"/>
			<rect x="4" y="23" width="31" height="11" rx="3" fill="var(--card)"/>
			<path d="M9 28.5h17" stroke="var(--accent)" stroke-width="3" stroke-linecap="round"/>
			<path d="M9 41h21M9 51h14M9 61h17" stroke="var(--muted)" stroke-opacity=".5" stroke-width="3" stroke-linecap="round"/>
			<rect x="116" y="7" width="24" height="11" rx="4" fill="var(--accent)"/>
			<rect x="47" y="24" width="93" height="49" rx="5" fill="var(--card)"/>
			<rect x="47" y="24" width="93" height="17" rx="5" fill="var(--accent-bg)"/>
			<circle cx="56" cy="32.5" r="3" fill="var(--accent)"/>
			<path d="M65 32.5h44" stroke="var(--accent)" stroke-width="3" stroke-linecap="round"/>
			<path d="M56 48.5h.1M56 64h.1" stroke="var(--muted)" stroke-width="6" stroke-linecap="round"/>
			<path d="M65 48.5h61M65 64h33" stroke="var(--muted)" stroke-opacity=".55" stroke-width="3" stroke-linecap="round"/>
		</svg></span>
		<span class="lk-name">${glyph("check")}${name}</span></label>`).join("")}</div>`;
}
// A report in the frame gets the theme on its address (so its first paint is right) and by message when it changes.
// Send the seven sandboxed report colors in src/reports.ts order. The built-in theme needs no override.
function reportColors() {
	if (!document.documentElement.dataset.palette) return "";
	const css = getComputedStyle(document.documentElement);
	return ["bg", "card", "ink", "muted", "line", "hover", "accent"].map((k) => css.getPropertyValue("--" + k).trim().slice(1)).join(".");
}
function withFrameTheme(src, colors = reportColors()) {
	const u = new URL(src, location.href), t = lookTheme();
	if (t === "system") u.searchParams.delete("wbtheme"); else u.searchParams.set("wbtheme", t);
	if (colors) u.searchParams.set("wbcolors", colors); else u.searchParams.delete("wbcolors");
	// In the app, the report passes its zoom keys up to the board (a browser zooms frames by itself).
	if (app) u.searchParams.set("wbapp", "1");
	return u.pathname + u.search;
}
function applyLook() {
	const t = lookTheme(), root = document.documentElement;
	if (t === "system") delete root.dataset.theme; else root.dataset.theme = t;
	root.dataset.tone = root.dataset.theme || (osDark.matches ? "dark" : "light");
	const palette = lookPalette();
	if (palette === "classic") delete root.dataset.palette; else root.dataset.palette = palette;
	const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
	for (const tag of document.querySelectorAll('meta[name="theme-color"]')) tag.content = bg;
	root.classList.toggle("no-keys", pref("look.keys", false) !== true);
	if (frame.dataset.src) {
		const colors = reportColors();
		frame.dataset.src = withFrameTheme(frame.dataset.src, colors);
		frame.contentWindow?.postMessage({ wb: 1, event: "theme", colors, theme: t === "system" ? "" : t }, "*");
	}
}
// The board's real shortcuts (see the keydown listeners), as [keys, what]; keys are joined with "+".
const SHORTCUTS = () => [
	[[[MOD, "K"]], "Search, from anywhere"],
	[[["/"]], "Search, when you're not typing"],
	[[["↑"], ["↓"]], "Move through search results"],
	[[["Enter"]], "Open the search result you're on"],
	[[["Esc"]], "Close the search results, then clear the search"],
	[[["Esc"]], "Close a dialog, or the item you're reading"],
	[[["J"], ["K"]], "In an item: the next or previous one in the list you opened it from"],
	[[["1"], ["9"]], "In an item: answer with that choice (tick it, when several can be picked)"],
	[[["E"]], "In an item: edit its details (" + MOD + " Enter saves)"],
	[[["Enter"]], "In an item's reply box: answer, object or add the note (Shift Enter for a new line)"],
	[[["M"], ["X"], ["D"], ["G"]], "In an item: done, drop, later, give back"],
	[[[MOD, "Enter"]], "In a tracker: record the reading"],
	...(app ? [[[[MOD, "+"], [MOD, "−"]], "Zoom in or out (or hold " + MOD + " and scroll)"], [[[MOD, "0"]], "Back to 100%"]] : []),
	...hooks.shortcuts,
];
const kbdKeys = (alts) => alts.map((combo) => combo.map((k) => `<kbd>${esc(k)}</kbd>`).join(`<span class="lk-plus">+</span>`)).join(`<span class="lk-or">or</span>`);
function setLookRender() {
	const theme = optRow({
		id: "lk-theme", label: "Theme", bind: { pref: "look.palette", def: "classic" }, control: palettePicker(),
	});
	const mode = optRow({
		label: "Color mode",
		hint: `System follows your device (currently ${osDark.matches ? "dark" : "light"}).`,
		bind: { pref: "look.theme", def: "system" },
		control: ctlRadios({ pref: "look.theme", def: "system" }, [["system", "System"], ["light", "Light"], ["dark", "Dark"]], { label: "Color mode" }),
	});
	// Zoom is the app's own (a browser has its own zoom), kept in the app's settings rather than this page's.
	const pct = zoomLevel === null ? "…" : `${Math.round(zoomLevel * 100)}%`;
	const zoom = app?.core ? optRow({
		label: `Zoom<span class="scope browser" title="Kept by this app, for its window">This app</span>${zoomLevel !== null && Math.abs(zoomLevel - 1) > 1e-3 ? `<button type="button" class="reset-btn" data-zoom="0" title="Back to 100%">Reset</button>` : ""}`,
		hint: `Also ${MOD} + and ${MOD} − (or ${MOD} and scroll), and ${MOD} 0 for 100%.`,
		control: `<div class="zoom-ctl" role="group" aria-label="Zoom">
			<button type="button" class="icon-btn" data-zoom="-1" title="Smaller" aria-label="Zoom out"${zoomLevel !== null && zoomLevel <= 0.5 ? " disabled" : ""}>${svg16('<path d="M4 8h8"/>')}</button>
			<output class="zoom-pct" aria-live="polite">${pct}</output>
			<button type="button" class="icon-btn" data-zoom="1" title="Bigger" aria-label="Zoom in"${zoomLevel !== null && zoomLevel >= 2 ? " disabled" : ""}>${svg16('<path d="M4 8h8M8 4v8"/>')}</button></div>`,
	}) : "";
	// The keys beside buttons and in hint lines (base.css hides them under html.no-keys). A phone never shows them.
	const hints = narrow() ? "" : optRow({
		label: "Show key hints",
		hint: "Show shortcuts beside actions. They still work when hidden.",
		bind: { pref: "look.keys", def: false },
		control: ctlToggle({ pref: "look.keys", def: false }, { label: "Show key hints" }),
	});
	const keys = `<div class="so-wide"><dl class="lk-keys">${SHORTCUTS().map(([k, what]) => `<dt>${kbdKeys(k)}</dt><dd>${esc(what)}</dd>`).join("")}</dl></div>`;
	return optGroup("Display", [theme, mode, hints, zoom].filter(Boolean)) + optGroup("Startup", [keptRow()]) + (narrow() ? "" : optFold("Keyboard shortcuts", [keys], { key: "set-about-keys" }));
}
async function setLookLoad() {
	if (app?.core) zoomLevel = await app.core.invoke("zoom_level").catch(() => zoomLevel);
}
async function setLookPoll() {}
$("#settings-view").addEventListener("click", (e) => {
	const z = e.target.closest("[data-zoom]");
	if (z) appZoom(Number(z.dataset.zoom));
});
onSettingsChange((key) => {
	if (key === undefined || key.startsWith("look.")) applyLook();
});
// Another tab of this browser changed a setting: follow it here.
addEventListener("storage", (e) => {
	if (e.key === "wb.notify") { notify.on = e.newValue === "on"; notify.items = notify.reports = notify.trackers = null; renderNotify(); }
	if (!e.key?.startsWith("wb.pref.") && e.key !== "wb.notify") return;
	applyLook();
	redraw();
	renderNotify();
	renderSettings();
});
osDark.addEventListener("change", () => { applyLook(); renderSettings(); });
$(".search-wrap kbd").textContent = `${MOD} K`;
applyLook();
/* ---------- end: the look ---------- */
