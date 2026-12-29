/* ---------- Reports: the report view (#report/<id>, #report/<id>/v<n>) ---------- */

const frame = $("#r-frame");

// Zoom: the page is sandboxed without allow-same-origin, so its document can't be reached to set CSS zoom. Instead the
// frame is made 1/z as large in both directions and scaled by z from its top left inside a clipping stage, which
// leaves it filling the stage exactly, with its own scrollbars. The level belongs to the report open now: nothing is saved.
const ZOOMS = [50, 67, 80, 90, 100, 110, 125, 150, 175, 200];
let reportZoom = 100;
const stage = document.createElement("div");
stage.id = "r-stage";
frame.before(stage);
stage.append(frame);
const zoomBox = document.createElement("div");
zoomBox.className = "r-zoom";
zoomBox.setAttribute("role", "group");
zoomBox.setAttribute("aria-label", "Zoom");
zoomBox.innerHTML = `<button type="button" class="ghost sm" id="r-zoom-out" title="Smaller" aria-label="Smaller">\u2212</button>`
	+ `<button type="button" class="ghost sm" id="r-zoom-reset" title="Back to 100%" aria-label="Back to 100%"></button>`
	+ `<button type="button" class="ghost sm" id="r-zoom-in" title="Larger" aria-label="Larger">+</button>`;
$("#r-reload").before(zoomBox);
function setReportZoom(z) {
	reportZoom = z;
	stage.style.setProperty("--rz", z / 100);
	$("#r-zoom-reset").textContent = `${z}%`;
	$("#r-zoom-out").disabled = z <= ZOOMS[0];
	$("#r-zoom-in").disabled = z >= ZOOMS.at(-1);
}
const stepReportZoom = (d) => setReportZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(reportZoom) + d))]);
$("#r-zoom-out").onclick = () => stepReportZoom(-1);
$("#r-zoom-in").onclick = () => stepReportZoom(1);
$("#r-zoom-reset").onclick = () => setReportZoom(100);
setReportZoom(100);
// Plain keys only: Ctrl/Cmd with + and - stay the browser's (and the app's) own zoom.
document.addEventListener("keydown", (e) => {
	if (router.view?.name !== "report" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
	if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable || document.querySelector("dialog[open]")) return;
	if (e.key === "+" || e.key === "=") stepReportZoom(1);
	else if (e.key === "-") stepReportZoom(-1);
	else if (e.key === "0") setReportZoom(100);
	else return;
	e.preventDefault();
});
hooks.shortcuts.push([[["+"], ["\u2212"]], "In a report: larger or smaller (not saved)"]);
hooks.shortcuts.push([[["0"]], "In a report: back to 100%"]);
// ← Back goes to the place the report was opened from (a project's Pages, the search), else where the board opens.
let reportFrom = "";
defineView({
	name: "report",
	el: "#report-view",
	match: (h) => { const m = h.match(/^#report\/(\d+)(?:\/v(\d+))?$/); return m ? { id: Number(m[1]), v: m[2] ? Number(m[2]) : null } : null; },
	show(p, { from, fromHash }) {
		if (from !== "report") reportFrom = from && from !== "welcome" ? fromHash : "";
		return showReport(p.id, p.v);
	},
	hide() {
		setReportZoom(100);
		state.report = null;
		frame.removeAttribute("src");
		delete frame.dataset.src;
	},
	title: () => state.report?.title ?? "Report",
	nav: () => (state.report ? `project:${state.report.project}` : null),
});

async function showReport(id, v) {
	let r;
	try { r = await api(`/api/reports/${id}`); } catch { return go("", { replace: true }); }
	if (router.view?.name !== "report") return; // left while it loaded
	if (state.report?.id !== r.id) setReportZoom(100); // another report starts at 100%; another version of this one keeps its level
	state.report = r;
	state.reportV = v;
	const shown = v ?? r.version;
	$("#r-title").textContent = r.title;
	$("#r-sub").textContent = `${projectName(r.project)} · updated ${ago(r.updated_at)}`;
	setOptions($("#r-version"), r.versions.map((x) => ({ value: x.n, label: `v${x.n} · ${ago(x.at)}${x.author ? ` · ${x.author}` : ""}${x.n === r.version ? " (latest)" : ""}` })));
	$("#r-version").value = shown;
	$("#r-version").hidden = r.versions.length < 2;
	$("#r-newer").hidden = true;
	const hash = `#report/${id}${v ? `/v${v}` : ""}`;
	$("#r-newtab").href = `/?solo${hash}`;
	$("#r-home").href = `/${hash}`;
	const src = withFrameTheme(`/r/${id}${v ? `?v=${v}` : ""}`);
	if (frame.dataset.src !== src) { frame.dataset.src = src; frame.src = src; }
	frame.dataset.version = shown;
	retitle();
	redraw();
	refreshShares();
}

// A newer version is offered, not loaded, so whatever is open in the page isn't thrown away.
function checkNewerReport() {
	if (!state.report || state.reportV) return;
	const r = state.reports.find((x) => x.id === state.report.id);
	if (!r || r.version <= Number(frame.dataset.version)) return;
	$("#r-newer").textContent = `v${r.version} available · View`;
	$("#r-newer").hidden = false;
}
$("#r-newer").onclick = () => { delete frame.dataset.src; showReport(state.report.id, null); };
$("#r-reload").onclick = () => { frame.src = frame.dataset.src; };
$("#r-back").onclick = () => go(reportFrom);
$("#r-version").onchange = (e) => {
	const n = Number(e.target.value);
	go(`#report/${state.report.id}${n === state.report.version ? "" : `/v${n}`}`);
};

// The page runs sandboxed (origin "null") and asks the board through postMessage. Read-only by design:
// nothing here changes the board, except opening an item in the reader for Kostas to act on, and the page's
// own saved state (stateGet/Set/Clear), which is always that of the report shown in the frame.
const bridge = {
	items(f = {}) {
		const p = new URLSearchParams();
		const project = f.project === "*" ? "" : f.project ?? state.report.project;
		if (project) p.set("project", project);
		const status = f.status === "open" ? OPEN : f.status;
		if (status) p.set("status", [].concat(status).join(","));
		for (const k of ["kind", "owner", "q"]) if (f[k]) p.set(k, f[k]);
		return api(`/api/items?${p}`);
	},
	item: (ref) => api(`/api/items/${encodeURIComponent(ref)}`),
	async git(project) {
		const [r] = await api(`/api/git?project=${encodeURIComponent(project ?? state.report.project)}`);
		return r ?? null;
	},
	async links(project = state.report.project) {
		const links = await api("/api/links");
		return project === "*" ? links : links.filter((l) => !l.project || l.project === project);
	},
	projects: () => api("/api/projects"),
	reports: (project = state.report.project) => api(`/api/reports${project === "*" ? "" : `?project=${encodeURIComponent(project)}`}`),
	// This project's status trackers and the global ones ("*": every tracker).
	trackers: (project = state.report.project) => api(`/api/trackers${project === "*" ? "" : `?project=${encodeURIComponent(project)}`}`),
	async open(ref) { await openItemById(ref); return true; },
	stateGet: () => api(`/api/reports/${state.report.id}/state`),
	async stateSet(json) {
		if (typeof json !== "string") throw new Error("wb.state.set takes an object");
		await api(`/api/reports/${state.report.id}/state`, { method: "PUT", body: json });
		return true;
	},
	async stateClear() { await api(`/api/reports/${state.report.id}/state`, { method: "DELETE" }); return true; },
	// A data source of the report's project, called by the server with the source's headers (see sources.ts).
	// Always answers a value: { ok, status, json | text } or { ok: false, status: 0, error }.
	async fetch(name, path, opts) {
		const res = await fetch(`/api/reports/${state.report.id}/fetch`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, path, opts }),
		});
		return res.json().catch(() => ({ ok: false, status: 0, error: `the board answered ${res.status}` }));
	},
};
// Calls made as the report in the frame: only for the one the board loaded there, whatever the page claims.
const STATE_METHODS = ["stateGet", "stateSet", "stateClear", "fetch"];
window.addEventListener("message", async (e) => {
	const m = e.data;
	if (e.source === frame.contentWindow && e.origin === "null" && m?.wb === 1 && m.event === "zoom") return appZoom(m.step);
	if (e.source !== frame.contentWindow || e.origin !== "null" || !m || m.wb !== 1 || !Object.hasOwn(bridge, m.method)) return;
	// State only for the report the frame was pointed at: the page names itself, and must be the one loaded.
	if (STATE_METHODS.includes(m.method) && !(state.report && m.report === state.report.id
		&& new URL(frame.dataset.src ?? "", location.href).pathname === `/r/${state.report.id}`)) {
		return e.source.postMessage({ wb: 1, id: m.id, error: m.method === "fetch" ? "not the report the board loaded" : "not this report's state" }, "*");
	}
	try { e.source.postMessage({ wb: 1, id: m.id, result: await bridge[m.method](...(m.args || [])) }, "*"); }
	catch (err) { e.source.postMessage({ wb: 1, id: m.id, error: err.message }, "*"); }
});
