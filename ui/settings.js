/* ---------- Settings ---------- */

// The whole workbench's settings (#settings/<tab>). Two kinds of setting, and each row says which:
// - board: kept in the workbench's database (settings.ts), the same in every browser and for the CLI and agents.
//   Read with setting(key), changed with saveSetting(key, value); they change only from this computer.
// - browser: kept in this browser (localStorage), so a phone and a laptop can differ. pref(key, default), setPref.
// Tabs marked `local` need the board on this computer (localhost); the others work from the phone too.
// q: what the search box at the top holds; while it has words, the page shows every tab's matching rows instead of one tab.
const settings = { tab: "projects", projects: null, folders: [], health: null, checking: false, checkedAt: 0, error: "", q: "", loadedAll: false, agentsBusy: new Set() };
state.settings = {};
state.settingDefs = {};
const inSettings = () => location.hash === "#settings" || location.hash.startsWith("#settings/");
const setting = (key) => state.settings[key] ?? state.settingDefs[key]?.default;
// pref(key, def) is in core.js: `state` needs it while it's built.
// Code that depends on a setting registers here; it runs with the key that changed, or undefined after a load.
const settingsHooks = [];
const onSettingsChange = (fn) => settingsHooks.push(fn);
function runSettingsHooks(key) {
	for (const fn of settingsHooks) try { fn(key); } catch (e) { console.error(e); }
}
async function loadSettings() {
	try {
		const [values, defs] = await Promise.all([api("/api/settings"), Object.keys(state.settingDefs).length ? state.settingDefs : api("/api/settings/defs")]);
		const changed = JSON.stringify(values) !== JSON.stringify(state.settings);
		state.settingDefs = defs;
		state.settings = values;
		if (changed) { runSettingsHooks(); renderSettings(); }
	} catch {}
}
async function saveSetting(key, value) {
	const before = state.settings;
	state.settings = { ...before, [key]: value ?? state.settingDefs[key]?.default };
	try {
		state.settings = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ [key]: value }) });
		toast(value === null ? "Back to the default" : "Saved");
	} catch (e) {
		state.settings = before;
		toast(e.message);
		// The page's HTML is the same as before the edit, so force a redraw: the field shows the saved value again.
		setRedraw();
	}
	runSettingsHooks(key);
	renderSettings();
}
// The next renderSettings() draws even when its HTML is the same (a field must show the saved value again).
function setRedraw() {
	const shell = $("#settings-view .set-body");
	if (shell) shell._html = null;
}
function setPref(key, value) {
	if (value === undefined || value === null) { try { localStorage.removeItem(`wb.pref.${key}`); } catch {} }
	else localSet(`pref.${key}`, JSON.stringify(value));
	runSettingsHooks(key);
	renderSettings();
}

// Option rows. `bind` is { setting: key } or { pref: key, def }; it names what the control saves, labels the row
// "This board" or "This browser", and offers "Default" when the value isn't the default.
const SCOPE = {
	board: ["This board", "Saved in the workbench: the same in every browser, and for the CLI and agents"],
	browser: app ? ["This app", "Saved in this app only, apart from your browsers and your phone"] : ["This browser", "Saved in this browser only, so your phone and laptop can differ"],
};
const bindAttr = (b) => (b.setting ? `data-setting="${esc(b.setting)}"` : `data-pref="${esc(b.pref)}"`);
const bindValue = (b) => (b.setting ? setting(b.setting) : pref(b.pref, b.def));
const bindDefault = (b) => (b.setting ? state.settingDefs[b.setting]?.default : b.def);
function optRow({ label, hint = "", bind, control, off = false, id = "" }) {
	const scope = bind?.setting ? "board" : "browser";
	const changed = bind && JSON.stringify(bindValue(bind)) !== JSON.stringify(bindDefault(bind)) && bindDefault(bind) !== undefined;
	const reset = changed ? `<button type="button" class="reset-btn" data-reset="${bind.setting ? `setting:${esc(bind.setting)}` : `pref:${esc(bind.pref)}`}" title="Back to the default">Default</button>` : "";
	return `<div class="so${off ? " off" : ""}"${id ? ` id="${esc(id)}"` : ""}><div class="so-main"><div class="so-label">${label}${bind ? `<span class="scope ${scope}" title="${SCOPE[scope][1]}">${SCOPE[scope][0]}</span>` : ""}${reset}</div>${hint ? `<small>${hint}</small>` : ""}</div><div class="so-ctl">${control}</div></div>`;
}
const optGroup = (title, rows, note = "") => `<section class="so-group"><h3>${title}</h3>${note ? `<p class="hint">${note}</p>` : ""}<div class="so-list">${rows.join("")}</div></section>`;
// The same, folded away until opened: for sections that are rarely needed. `meta` is a short status beside the title.
const optFold = (title, rows, { note = "", key, meta = "", open = false } = {}) =>
	`<details class="so-fold fold" data-key="${esc(key)}"${open ? " open" : isOpen(key)}><summary><span>${title}</span>${meta ? `<small>${meta}</small>` : ""}</summary>${note ? `<p class="hint">${note}</p>` : ""}<div class="so-list">${rows.join("")}</div></details>`;
// Controls. The page saves them on change (see the listener below); `label` is for screen readers when the row's
// own label isn't next to the control.
function ctlToggle(b, { label = "", disabled = false } = {}) {
	return `<label class="switch"><input type="checkbox" role="switch" ${bindAttr(b)} data-type="bool"${bindValue(b) ? " checked" : ""}${disabled ? " disabled" : ""}${label ? ` aria-label="${esc(label)}"` : ""}><span></span></label>`;
}
function ctlSelect(b, options, { label = "" } = {}) {
	const v = bindValue(b);
	const type = typeof options[0]?.[0] === "number" ? "number" : "string";
	return `<select ${bindAttr(b)} data-type="${type}"${label ? ` aria-label="${esc(label)}"` : ""}>${options.map(([value, text]) => `<option value="${esc(value)}"${value === v ? " selected" : ""}>${esc(text)}</option>`).join("")}</select>`;
}
function ctlRadios(b, options, { label = "" } = {}) {
	const v = bindValue(b);
	const type = typeof options[0]?.[0] === "number" ? "number" : "string";
	const name = `r-${b.setting ?? b.pref}`;
	return `<div class="radios" role="radiogroup"${label ? ` aria-label="${esc(label)}"` : ""}>${options.map(([value, text]) =>
		`<label><input type="radio" name="${esc(name)}" value="${esc(value)}" ${bindAttr(b)} data-type="${type}"${value === v ? " checked" : ""}>${esc(text)}</label>`).join("")}</div>`;
}
function ctlNumber(b, { min, max, step = 1, unit = "", label = "" } = {}) {
	return `<input type="number" ${bindAttr(b)} data-type="number" value="${esc(bindValue(b))}"${min != null ? ` min="${min}"` : ""}${max != null ? ` max="${max}"` : ""} step="${step}"${label ? ` aria-label="${esc(label)}"` : ""}>${unit ? `<span class="so-unit">${esc(unit)}</span>` : ""}`;
}
function ctlText(b, { placeholder = "", maxlength = 80, label = "" } = {}) {
	return `<input type="text" ${bindAttr(b)} data-type="string" value="${esc(bindValue(b))}" placeholder="${esc(placeholder)}" maxlength="${maxlength}"${label ? ` aria-label="${esc(label)}"` : ""}>`;
}
function ctlTime(b, { label = "" } = {}) {
	return `<input type="time" ${bindAttr(b)} data-type="string" value="${esc(bindValue(b))}"${label ? ` aria-label="${esc(label)}"` : ""}>`;
}
function readControl(el) {
	const t = el.dataset.type;
	if (t === "bool") return el.checked;
	if (t === "number") return el.value === "" ? null : Number(el.value);
	if (t === "json") return JSON.parse(el.value);
	return el.value;
}
// Board settings change only from this computer (or a device paired with the cloud board); elsewhere their controls are shown but locked.
const canChangeBoard = () => OWNER;

const TAB_IC = {
	projects: '<path d="M2 4.25a1 1 0 0 1 1-1h3.2l1.5 1.5H13a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>',
	notify: '<path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11zM6.5 13.5a1.5 1.5 0 0 0 3 0"/>',
	data: '<ellipse cx="8" cy="3.75" rx="5.25" ry="2"/><path d="M2.75 3.75v8.5c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2v-8.5M2.75 8c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2"/>',
	about: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4M8 4.9v.05"/>',
};
// In order. render() returns the tab's HTML; load() runs when the tab opens; poll() runs every 10 s while it's open.
// local: only for the owner (this computer, or the cloud board). A tab whose code is in a later file (settings-*.js,
// setup.js, updates.js, dispatch.js) is called through an arrow: that file hasn't run yet when this list is made.
const SET_TABS = [
	{ key: "projects", label: "Projects", local: true, scope: "board", says: () => CLOUD ? "For everyone on the board. A project's folder is each computer's own: the field for that computer." : "The board's: wb and agents see the same.", render: projectsTab, load: loadSettingsProjects, poll: loadSettingsProjects },
	{ key: "agents", label: "Agents", local: true, scope: "board", says: () => `How and when agents start, and the limits for yours.${CLOUD ? " A member's own limits are on them, in People." : ""}`, render: () => setAgentsRender(), load: () => setAgentsLoad(), poll: () => setAgentsPoll() },
	{ key: "notify", label: "Notifications", local: false, scope: "device", says: () => "Only this device: each phone, browser and app chooses its own.", render: () => setNotifyRender(), load: () => setNotifyLoad(), poll: () => setNotifyPoll() },
	{ key: "data", label: "Data", local: true, scope: "board", says: () => `The board's data: backups, export, the vault, data sources.${CLOUD ? "" : " Shared board is about this computer."}`, render: () => setDataTabRender(), load: () => setDataTabLoad(), poll: () => setDataTabPoll() },
	{ key: "about", label: "About", local: false, scope: "mixed", says: () => `${OWNER ? "Your name is the board's. " : ""}The look is this device's own${app ? "; updates are this app's" : ""}.`, render: () => aboutRender(), load: () => aboutLoad(), poll: () => aboutPoll() },
];
// A member's device has no tab it can't use: no wall saying so either.
const setTabs = () => SET_TABS.filter((t, i) => SET_TABS.findIndex((x) => x.key === t.key) === i && !(MEMBER && t.local));
// Tabs that were folded into others: an old address (#settings/health) opens the tab that holds it now.
const TAB_ALIAS = { start: "about", health: "about", you: "about", look: "about", updates: "about", privacy: "data" };
const currentTab = () => setTabs().find((t) => t.key === settings.tab) ?? setTabs()[0];
const localOnlyCard = (what) => `<div class="vault-card" style="margin-top:0"><div class="vault-ic">${svg16(SLIDERS)}</div><h2>${esc(what)} opens on this computer</h2>
	<p>It changes the board for every device, so it opens only where the board runs, at <a href="http://localhost:${esc(location.port)}/#settings/${esc(settings.tab)}">localhost</a>. Notifications and About work here.</p></div>`;
const projDlg = $("#proj-dlg");
const projForm = $("#proj-form");
let currentProj = null;
const ST_LABEL = { ok: "OK", warn: "Needs a look", bad: "Broken", off: "Not set up" };
// The width goes on a <g>, not the <svg>: WebKitGTK zooms an outer <svg>'s stroke-width (see .gl in the styles).
const svg16 = (d, w = 1.5) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor"><g stroke-width="${w}">${d}</g></svg>`;
const SLIDERS = '<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>';
const cmdRow = (cmd, multi = false) => `<div class="row">${multi ? `<pre class="cmd">${esc(cmd)}</pre>` : `<code class="cmd">${esc(cmd)}</code>`}<button type="button" class="ghost sm" data-copy="${esc(cmd)}">Copy</button></div>`;
const fmtBytes = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const slugify = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
function runningFor(ms) {
	const m = Math.round((Date.now() - ms) / 60e3);
	return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
}

async function openSettings(tab) {
	const known = setTabs().find((t) => t.key === (TAB_ALIAS[tab] ?? tab));
	// On the phone, start on a tab that works there.
	settings.tab = known ? known.key : OWNER ? "projects" : "notify";
	if (tab !== undefined && tab !== settings.tab) history.replaceState(null, "", `#settings/${settings.tab}`);
	settings.error = "";
	renderSettings();
	const t = currentTab();
	if (t.local && !OWNER) return;
	await Promise.all([loadSettings(), OWNER ? loadSettingsProjects() : null, t.load?.()]);
	renderSettings();
}
async function loadSettingsProjects() {
	if (!OWNER) return;
	try {
		settings.projects = await api("/api/settings/projects");
		settings.error = "";
	} catch (e) { settings.error = e.message; }
	renderSettings();
}
async function checkHealth() {
	settings.checking = true;
	renderSettings();
	try {
		settings.health = await api("/api/settings/health");
		settings.checkedAt = Date.now();
		settings.error = "";
	} catch (e) { settings.error = e.message; }
	settings.checking = false;
	renderSettings();
}

function projectRow(p, i, list) {
	const where = !p.path ? "no folder" : !p.folder.exists ? "folder is gone" : !p.folder.git ? "not a git repository" : "";
	const n = p.usage.reports;
	const meta = p.archived_at ? `archived ${ago(p.archived_at)}` : [p.open ? `${p.open} open` : "nothing open", n ? `${n} report${n === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
	const order = p.archived_at ? "<span></span>" : `<div class="ord">
		<button type="button" class="icon-btn" data-act="up" title="Move up" aria-label="Move ${esc(p.name)} up"${i ? "" : " disabled"}>${svg16('<path d="m4.5 10 3.5-3.5 3.5 3.5"/>')}</button>
		<button type="button" class="icon-btn" data-act="down" title="Move down" aria-label="Move ${esc(p.name)} down"${i < list.length - 1 ? "" : " disabled"}>${svg16('<path d="m4.5 6 3.5 3.5 3.5-3.5"/>')}</button></div>`;
	return `<div class="set-row${p.archived_at ? " archived" : ""}" data-slug="${esc(p.slug)}">${order}${logo(p)}
		<div class="main"><div class="nm"><b>${esc(p.name)}</b><code>${esc(p.slug)}</code></div><small title="${esc(p.path)}">${esc(p.path || "No folder")}${where ? `<span class="warn">${where}</span>` : ""}</small>${agentLine(p)}</div>
		<span class="meta">${esc(meta)}</span>
		<div class="tools">${p.archived_at ? `<button type="button" class="ghost sm" data-act="unarchive">Unarchive</button>` : agentButton(p)}
			<button type="button" class="icon-btn" data-act="edit" title="Edit" aria-label="Edit ${esc(p.name)}">${icon("edit")}</button></div></div>`;
}

/* Whether a project's agents have the workbench rules (wb integrate), and the prompt that sets them up. */
const AGENT_STATE = {
	current: ["ok", "Agent rules up to date"],
	outdated: ["warn", "Agent rules out of date"],
	manual: ["warn", "Agent rules written by hand"],
	none: ["off", "No agent rules yet"],
};
function agentLine(p) {
	const a = p.agents;
	if (p.archived_at || !a || !p.folder?.exists) return "";
	const [st, label] = AGENT_STATE[a.state];
	const where = a.state === "none" ? "" : ` in ${a.file}${a.version ? ` (v${a.version})` : ""}`;
	return `<small class="ag" title="${esc(label + where)}"><span class="sdot ${st}"></span><span>${esc(label + where)}</span></small>`;
}
function agentButton(p) {
	const a = p.agents;
	if (!a || a.state === "current" || !p.folder?.exists) return "";
	const label = a.state === "none" ? "Set up agents" : "Update agents";
	return `<button type="button" class="ghost sm" data-act="agents" title="Start an agent (Sonnet, low effort) that puts the latest workbench rules into this project's agent file and commits it on a branch"${settings.agentsBusy.has(p.slug) ? " disabled" : ""}>${label}</button>`;
}
// "Update agents": the board files the project's agent task and starts a run on it (POST /api/projects/:slug/agents).
// When no agent can start (agents off, a limit), the prompt is copied instead, as the button did before, and the
// task stays on the board for Run later.
async function startAgentsUpdate(p) {
	settings.agentsBusy.add(p.slug);
	renderSettings();
	let started = null, why = "";
	try { started = await api(`/api/projects/${encodeURIComponent(p.slug)}/agents`, { method: "POST", body: "{}" }); }
	catch (e) { why = e.message; }
	settings.agentsBusy.delete(p.slug);
	renderSettings();
	if (started) return toast(`Agent started on wb-${started.item.ref}: it updates ${p.name}'s rules and commits them on a branch`);
	try { await navigator.clipboard.writeText(p.agents.prompt); } catch {}
	toast(`No agent started: ${why} The prompt is copied instead: paste it in a session in ${p.name}.`);
}

function checkRow(c) {
	const trackers = c.status !== "ok" ? (c.trackers ?? []) : [];
	const projects = c.projects ?? [];
	const fix = c.fix.map((f) => `<span>${esc(f.text)}</span>${f.cmd ? cmdRow(f.cmd) : ""}`).join("") +
		(trackers.length ? `<div class="row">${trackers.map((id) => `<button type="button" class="ghost sm" data-tracker="${id}">Open ${esc(state.trackers.find((t) => t.id === id)?.title ?? "tracker")}</button>`).join("")}</div>` : "") +
		(projects.length ? `<div class="row">${projects.map((s) => `<button type="button" class="ghost sm" data-act="edit" data-slug="${esc(s)}">Edit ${esc(projectName(s))}</button>`).join("")}</div>` : "");
	return `<div class="set-row chk"><span class="sdot ${c.status}"></span>
		<div class="main"><b>${esc(c.title)}</b><small>${esc(c.use)}</small><p>${esc(c.detail)}</p>${fix ? `<div class="fix">${fix}</div>` : ""}</div>
		<span class="st ${c.status}">${ST_LABEL[c.status]}</span></div>`;
}

function healthCards(h) {
	const a = h.agents, ph = h.phone, su = h.startup, b = h.board;
	const card = (status, title, body) => `<div class="set-card"><h4>${status ? `<span class="sdot ${status}"></span>` : ""}${title}</h4>${body}</div>`;
	const agents = card(a.configured ? "ok" : "off", "Agents (MCP)",
		`<p>${a.configured ? `Claude Code has the workbench's MCP server (<code>${esc(a.configured)}</code>).` : "Claude Code doesn't have the workbench's MCP server yet."} With it, agents work the board with tools instead of the <code>wb</code> command.</p>
		<span class="muted">Started by Claude Code, works without the board running:</span>${cmdRow(a.stdio)}
		<span class="muted">Or through this board while it runs:</span>${cmdRow(a.http)}
		${a.wb ? "" : `<p class="caution">wb isn't on your PATH, so the first one can't start. The README shows how to put it there.</p>`}`);
	const ig = h.integrate;
	const n = ig ? ig.counts.current + ig.counts.outdated + ig.counts.manual + ig.counts.none : 0;
	const behind = ig ? ig.behind.length : 0;
	const integrate = ig ? card(behind ? "warn" : "ok", "Help your agents use the Workbench",
		`<p>In the Projects tab, <b>Update agents</b> starts an agent on a project that needs it. Or paste this into a session in a project yourself. The agent runs <code>wb integrate</code>, which puts the project on the board, writes the board's rules into its AGENTS.md or CLAUDE.md, and sets up Claude Code, asking you first where it matters. Running it again brings the rules up to date.</p>
		${cmdRow(ig.prompt)}
		<p class="hint">${behind ? `${behind} of ${n} projects ${behind === 1 ? "needs" : "need"} it: ${esc(ig.behind.join(", "))}. In the Projects tab, each one has a button that starts an agent on it.` : `All ${n} projects have the latest rules (v${ig.version}).`}</p>`) : "";
	const restart = su.underSystemd
		? `<span class="muted">Add <code>--lan</code> to the end of the <code>ExecStart</code> line in <code>${esc(su.unitPath)}</code>, then:</span>${cmdRow("systemctl --user daemon-reload && systemctl --user restart workbench")}`
		: `<span class="muted">Stop this board, then start it with:</span>${cmdRow("wb serve --lan")}`;
	// Phones pair in People (settings-phones.js); the button here takes you there with a code showing.
	const paired = h.devices ?? 0;
	const phone = card(ph.lan ? "ok" : "off", "Phone", ph.lan
		? `<p>On: phones you pair open and change the board; anything else on your network gets only the pairing page. ${paired ? `${paired} phone${paired === 1 ? "" : "s"} paired.` : "No phone paired yet."}</p>
			<div style="display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0">${ph.urls.map((u) => `<code>${esc(u.url)}</code>`).join("") || `<span class="muted">No network address found.</span>`}</div>
			<div class="row"><button type="button" class="primary sm" data-phones="pair">Pair a phone</button></div>
			<p class="hint">Over plain http, without encryption: only on a network you trust. The vault, data sources and Settings stay on this computer.</p>`
		: `<p>Off: the board answers this computer only. To open it from your phone, it has to listen on the network; phones then pair once with a code from Settings → People. It's plain http, so do that only on a network you trust.</p>${h.app ? `<p>In the Workbench app, switch it on in the tray menu: <b>Phone access (on my network)</b>.</p>` : restart}`);
	let startup;
	if (h.app) startup = card("", "Start on login", "<p>The Workbench app handles this itself. Switch it in the app's tray menu: <b>Start on login</b>.</p>");
	else if (!su.supported) startup = card("off", "Start on login", "<p>Set up here only on Linux with systemd. Elsewhere, start the board from your login items (the README has the command).</p>");
	else if (su.installed && su.enabled === "enabled" && su.active === "active")
		startup = card("ok", "Start on login", `<p>Runs as a user service: it starts when you log in and comes back if it stops.${su.underSystemd ? "" : " This board was started separately, on its own."}</p>
			<span class="muted">After updating the workbench, restart it:</span>${cmdRow("systemctl --user restart workbench")}`);
	else if (su.installed)
		startup = card("warn", "Start on login", `<p>The service file is there (<code>${esc(su.unitPath)}</code>) but it's ${su.enabled !== "enabled" ? "not enabled" : `not running (${esc(su.active || "unknown")})`}.</p>${cmdRow("systemctl --user enable --now workbench")}`);
	else
		startup = card("off", "Start on login", `<p>Not set up: the board runs only while you keep it open. As a user service it starts when you log in and comes back if it stops.</p>
			<span class="muted">Stop the board you started by hand first (they'd share a port), then:</span>${cmdRow(su.install, true)}`);
	const about = card("", "This board", `${h.app ? "<p>Runs inside the Workbench app.</p>" : ""}<dl>
		<dt>Address</dt><dd>localhost:${b.port}</dd>
		<dt>Running for</dt><dd>${runningFor(b.startedAt)}</dd>
		<dt>Bun</dt><dd>${esc(b.bun)}</dd>
		<dt>Database</dt><dd>${esc(b.db)} · ${fmtBytes(b.dbBytes)}</dd>
		<dt>Backups</dt><dd>${esc(b.backups)}</dd></dl>`);
	return `<div class="set-grid">${integrate}${agents}${phone}${startup}${about}</div>`;
}

function projectsTab() {
	const ps = settings.projects;
	const active = ps ? ps.filter((p) => !p.archived_at) : [];
	const archived = ps ? ps.filter((p) => p.archived_at) : [];
	return `<section class="set-sec" aria-labelledby="set-projects-h">
		<div class="set-sec-head"><h3 id="set-projects-h">Projects</h3><small>Their order down the left edge, names and folders. Archive one when it's finished.</small>
			<span class="spacer"></span><button type="button" class="primary sm" data-act="add">+ Add project</button></div>
		${!ps ? `<div class="set-empty">Loading…</div>` : projectGroups(active).filter((g) => g.projects.length).map((g) => (g.key ? `<div class="set-grp-h">${esc(g.name)}</div>` : "") + g.projects.map(projectRow).join("")).join("") || `<div class="set-empty">No projects yet. Add the folder of one you work on.</div>`}
		${archived.length ? `<details class="set-archived fold" data-key="set-archived"${isOpen("set-archived")}><summary>Archived (${archived.length})</summary>${archived.map(projectRow).join("")}</details>` : ""}
	</section>`;
}

const healthProblems = () => (settings.health ? settings.health.checks.filter((c) => c.status === "warn" || c.status === "bad").length : 0);
function healthFold() {
	const h = settings.health, problems = healthProblems();
	const status = settings.checking ? "Checking…" : h ? (problems ? `${problems} need${problems === 1 ? "s" : ""} a look` : "All good") : "";
	const body = h ? h.checks.map(checkRow).join("") + healthCards(h) : `<div class="set-empty">${settings.checking ? "Checking the tools the board uses…" : ""}</div>`;
	return `<details class="so-fold fold" data-key="set-about-health"${isOpen("set-about-health")}><summary><span>Health</span><small${problems ? ' class="warn-text"' : ""}>${esc(status)}</small></summary>
		<div class="set-fold-bar"><button type="button" class="ghost sm" data-act="check"${settings.checking ? " disabled" : ""}>Check again</button>${settings.checkedAt ? `<small>checked at ${clockOf(settings.checkedAt)}</small>` : ""}</div>${body}</details>`;
}

// Updates (updates.js draws its own groups and an intro that only restates the title: left out here).
function setUpdFold() {
	const o = typeof updOffer === "function" ? updOffer() : null;
	const body = setUpdRender().replace(/<p class="set-intro">[\s\S]*?<\/p>/, "");
	return `<details class="so-fold fold" data-key="set-about-updates"${isOpen("set-about-updates")}><summary><span>Updates</span>${o ? `<small>${esc(o.version)} is available</small>` : ""}</summary>${body}</details>`;
}

// About: you and your day, the look, then the setup guide, updates and health, folded. On a phone: the look only.
function aboutRender() {
	const computer = OWNER && !CLOUD;
	return [
		OWNER ? setYouRender() : "",
		setLookRender(),
		computer ? setStartRender() : "",
		OWNER ? setUpdFold() : "",
		computer ? healthFold() : "",
		OWNER || MEMBER ? "" : `<p class="hint">Your name, updates and health open on the computer the board runs on.</p>`,
	].join("");
}
async function aboutLoad() {
	const computer = OWNER && !CLOUD;
	await Promise.allSettled([
		OWNER ? setYouLoad() : null,
		setLookLoad(),
		computer ? setupLoad() : null,
		OWNER ? setUpdLoad() : null,
		computer && Date.now() - settings.checkedAt > 30e3 ? checkHealth() : null,
	]);
	renderSettings();
}
async function aboutPoll() {
	const computer = OWNER && !CLOUD;
	await Promise.allSettled([OWNER ? setYouPoll() : null, computer ? setupLoad() : null, OWNER ? setUpdPoll() : null]);
}

/* ---------- Searching the settings ---------- */
// The box sits in the page's head, outside what each redraw paints, so typing keeps its focus. While it has words,
// the panel holds every tab this device can open, each under its name, and setSift() hides what doesn't match.
const setTabsHere = () => setTabs().filter((t) => !(t.local && !OWNER));
const setQ = () => settings.q.trim().toLowerCase();
// What a tab changes, above it: the whole board, only this device, or some of each.
const SCOPE_WORD = { board: "The whole board", device: "This device only", mixed: "Board and device" };
const SCOPE_IC = {
	board: '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6 2.5v11M10 2.5v11"/>',
	device: '<rect x="4.5" y="1.75" width="7" height="12.5" rx="1.5"/><path d="M7.25 12h1.5"/>',
	mixed: '<rect x="1.75" y="3" width="8" height="9" rx="1.25"/><rect x="10.5" y="5.5" width="4" height="7.5" rx="1"/>',
};
function scopeLine(t) {
	if (!t.scope) return "";
	const says = typeof t.says === "function" ? t.says() : t.says ?? "";
	return `<p class="set-scope ${t.scope}">${svg16(SCOPE_IC[t.scope], 1.4)}<b>${SCOPE_WORD[t.scope]}</b>${says ? `<span>${esc(says)}</span>` : ""}</p>`;
}
function tabBody(t) {
	try { return t.local && !OWNER ? localOnlyCard(t.label) : scopeLine(t) + t.render(); }
	catch (e) { console.error(e); return `<p class="error">This tab couldn't be drawn: ${esc(e.message)}</p>`; }
}
// What counts as one setting: hidden or shown whole. Everything else is a container, shown when something in it matches.
const SET_UNIT = ".so, .so-wide, .set-row, .set-card, .set-empty, .set-qr";
const SET_HEAD = ":scope > h2, :scope > h3, :scope > h4, :scope > summary, :scope > .set-sec-head";
const hasQ = (el, q) => el.textContent.toLowerCase().includes(q);
// Hides what doesn't hold q; returns whether el stays. A heading that matches keeps its whole section, and a fold with
// a match in it opens.
function setSieve(el, q) {
	if (!hasQ(el, q)) { el.classList.add("sf-out"); return false; }
	if (el.matches(SET_UNIT) || !el.children.length) return true;
	if (el.tagName === "DETAILS") el.open = true;
	const head = el.querySelector(SET_HEAD);
	if (head && hasQ(head, q)) return true;
	for (const c of el.children) if (c !== head) setSieve(c, q);
	return true;
}
function setSift() {
	const q = setQ(), panel = $("#settings-view .set-panel");
	if (!q || !panel) return;
	let n = 0;
	for (const sec of panel.querySelectorAll(".set-hit")) {
		const body = sec.querySelector(".set-hit-body");
		// The tab's own name matches: all of it.
		const keep = hasQ(sec.querySelector(".set-hit-h"), q) || setSieve(body, q);
		sec.hidden = !keep;
		if (keep) n++;
	}
	panel.querySelector(".set-hit-none").hidden = n > 0;
}
// Opening a search loads every tab once, so what each one shows is there to find.
async function setFindLoad() {
	if (settings.loadedAll) return;
	settings.loadedAll = true;
	await Promise.allSettled(setTabsHere().map((t) => t.load?.()));
	renderSettings();
}
function setFind(q) {
	settings.q = q;
	if (q.trim()) setFindLoad();
	renderSettings();
}

function renderSettings() {
	const el = $("#settings-view");
	if (el.hidden) return;
	const t = currentTab(), q = setQ();
	// The head, with the search box, is made once; each redraw paints the rest.
	if (!el.querySelector(":scope > .set-wrap > .set-body")) {
		el._html = null;
		el.innerHTML = `<div class="set-wrap">
		<div class="vault-head"><button type="button" class="ghost sm" data-act="board">← Inbox</button><div><h2>Settings</h2><small>Each tab says what it changes: the whole board, or only this device</small></div>
			<label class="set-find"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><g stroke-width="1.6"><circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3 3"/></g></svg>
			<input type="search" placeholder="Search settings" aria-label="Search settings" autocomplete="off"></label></div>
		<div class="set-body"></div></div>`;
		const box = el.querySelector(".set-find input");
		box.value = settings.q;
		box.addEventListener("input", () => setFind(box.value));
		box.addEventListener("keydown", (e) => { if (e.key === "Escape" && box.value) { e.stopPropagation(); box.value = ""; setFind(""); } });
	}
	const nav = setTabs().map((x) => {
		const n = x.key === "about" ? healthProblems() : 0;
		return `<a href="#settings/${x.key}"${!q && x.key === t.key ? ' aria-current="page"' : ""}${x.scope ? ` title="${esc(SCOPE_WORD[x.scope])}"` : ""}>${svg16(TAB_IC[x.key] ?? "", 1.4)}<span>${esc(x.label)}</span>${x.scope === "device" ? `<small class="tab-scope">this device</small>` : ""}${n ? `<span class="tab-n" title="${n} need a look">${n}</span>` : ""}</a>`;
	}).join("");
	const body = q
		? setTabsHere().map((x) => `<section class="set-hit" data-tab="${x.key}"><h3 class="set-hit-h"><a href="#settings/${x.key}">${svg16(TAB_IC[x.key] ?? "", 1.4)}${esc(x.label)}</a></h3><div class="set-hit-body">${tabBody(x)}</div></section>`).join("")
			+ `<p class="set-hit-none" hidden>No settings match “${esc(settings.q.trim())}”.</p>`
		: tabBody(t);
	// On a phone the tabs scroll sideways: a redraw keeps where they were, and a newly opened tab comes into view.
	const shell = el.querySelector(".set-body");
	// Not while you type in one of its fields: what you typed would go (it's saved only when you leave the field). It
	// draws when you leave it (setHeld, below).
	if (setTyping(shell)) { settings.held = true; return; }
	settings.held = false;
	const scrolled = shell.querySelector(".set-tabs")?.scrollLeft ?? 0;
	// The words are part of what's drawn: the same HTML with other words must be sifted again.
	paint(shell, `<div class="set-layout"${q ? ` data-q="${esc(q)}"` : ""}><nav class="set-tabs" aria-label="Settings sections">${nav}</nav>
		<div class="set-panel">${settings.error ? `<p class="error">${esc(settings.error)}</p>` : ""}${body}</div></div>`);
	setSift();
	const tabs = shell.querySelector(".set-tabs");
	if (tabs) tabs.scrollLeft = scrolled;
	if (!q && settings.shownTab !== t.key) {
		settings.shownTab = t.key;
		tabs?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}
}
// A field of the panel is being typed in (a select isn't: it saves as it's picked, and what it changes shows at once).
function setTyping(shell) { const a = document.activeElement; return !!a && shell.contains(a) && rdTyping(a) && !a.matches("select"); }
// Leaving it: the redraw it held back.
$("#settings-view").addEventListener("focusout", () => setTimeout(() => { if (settings.held) renderSettings(); }));
// Picking a tab (in the side list or a result's heading) leaves the search.
$("#settings-view").addEventListener("click", (e) => {
	if (!settings.q || !e.target.closest('.set-tabs a, .set-hit-h a')) return;
	settings.q = "";
	const box = $("#settings-view .set-find input");
	if (box) box.value = "";
});
