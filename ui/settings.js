/* ---------- Settings ---------- */

// The whole workbench's settings (#settings/<category>/<page>). Each page has a stable address.
// - board: kept in the workbench's database (settings.ts), the same in every browser and for the CLI and agents.
//   Read with setting(key), changed with saveSetting(key, value); only the board owner can change them.
// - browser: kept in this browser (localStorage), so a phone and a laptop can differ. pref(key, default), setPref.
// Tabs marked `local` require owner access on localhost or a paired cloud device.
// q: the current settings search; while it has words, the page shows every tab's matching rows instead of one tab.
const settings = { tab: "", page: "", projects: null, folders: [], health: null, checking: false, checkedAt: 0, error: "", q: "", loadedAll: false, agentsBusy: new Set() };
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
		const changed = !sameAnswer(values, state.settings);
		state.settingDefs = defs;
		state.settings = values;
		if (changed) { runSettingsHooks(); renderSettings(); }
	} catch {}
}
async function saveSetting(key, value) {
	if (key === "agents.codex-mode" && value === "danger-full-access" && !(await confirmFullAccess("all future Codex runs on this board"))) {
		setRedraw();
		renderSettings();
		return;
	}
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
	const shell = $("#settings-view .set-panel");
	if (shell) shell._html = null;
}
function setPref(key, value) {
	if (value === undefined || value === null) { try { localStorage.removeItem(`wb.pref.${key}`); } catch {} }
	else localSet(`pref.${key}`, JSON.stringify(value));
	runSettingsHooks(key);
	renderSettings();
}

// Option rows. `bind` is { setting: key } or { pref: key, def }; it names what the control saves, labels the row
// "This board" or "This browser", and offers "Reset" when the value isn't the default.
const SCOPE = {
	board: ["This board", "Applies to everyone on the board, including agents and the command line"],
	browser: app ? ["This app", "Applies only to this app"] : ["This browser", "Saved in this browser only, so your phone and laptop can differ"],
};
const bindAttr = (b) => (b.setting ? `data-setting="${esc(b.setting)}"` : `data-pref="${esc(b.pref)}"`);
const bindValue = (b) => (b.setting ? setting(b.setting) : pref(b.pref, b.def));
const bindDefault = (b) => (b.setting ? state.settingDefs[b.setting]?.default : b.def);
function optRow({ label, hint = "", bind, control, off = false, id = "" }) {
	const scope = bind?.setting ? "board" : "browser";
	const changed = bind && JSON.stringify(bindValue(bind)) !== JSON.stringify(bindDefault(bind)) && bindDefault(bind) !== undefined;
	const reset = changed ? `<button type="button" class="reset-btn" data-reset="${bind.setting ? `setting:${esc(bind.setting)}` : `pref:${esc(bind.pref)}`}" title="Back to the default">Reset</button>` : "";
	return `<div class="so${off ? " off" : ""}"${id ? ` id="${esc(id)}"` : ""}><div class="so-main"><div class="so-label">${label}${bind ? `<span class="scope ${scope}" title="${SCOPE[scope][1]}">${SCOPE[scope][0]}</span>` : ""}${reset}</div>${hint ? `<small>${hint}</small>` : ""}</div><div class="so-ctl">${control}</div></div>`;
}
const optGroup = (title, rows, note = "") => `<section class="so-group"><h3>${title}</h3>${note ? `<p class="hint">${note}</p>` : ""}<div class="so-list">${rows.join("")}</div></section>`;
// A standalone page gets its heading from the directory. Search uses the same content.
const optionList = (rows, { note = "", meta = "" } = {}) =>
	`${note || meta ? `<div class="set-note">${note ? `<p>${note}</p>` : ""}${meta ? `<small>${meta}</small>` : ""}</div>` : ""}<div class="so-list">${rows.join("")}</div>`;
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
	look: '<path d="M8 1.75a6.25 6.25 0 1 0 0 12.5c1.65 0 2.1-1.1 1.4-2.2-.8-1.25.05-2.3 1.35-2.3h1.1c1.45 0 2.4-.9 2.4-2.5 0-3.1-2.85-5.5-6.25-5.5Z"/><path stroke-linecap="round" stroke-width="2" d="M5 6.4v.01M8 4.9v.01M11 6.4v.01M5 9.6v.01"/>',
	projects: '<path d="M2 4.25a1 1 0 0 1 1-1h3.2l1.5 1.5H13a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>',
	notify: '<path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11zM6.5 13.5a1.5 1.5 0 0 0 3 0"/>',
	data: '<ellipse cx="8" cy="3.75" rx="5.25" ry="2"/><path d="M2.75 3.75v8.5c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2v-8.5M2.75 8c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2"/>',
	about: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4M8 4.9v.05"/>',
};
// A tab renders one HTML string or a map of separate pages. The directory, sidebar,
// search results and routes all use the same page IDs and access rules.
// local: only for the owner (this computer, or the cloud board). A tab whose code is in a later file (settings-*.js,
// setup.js, updates.js, dispatch.js) is called through an arrow: that file hasn't run yet when this list is made.
const SET_TABS = [
	{ key: "projects", label: "Projects", local: true, scope: "board", says: () => CLOUD ? "Set the sidebar order and choose a folder on each computer." : "Change project folders, update agent rules or reorder the sidebar.", action: () => `<button type="button" class="primary" data-act="add">+ Add project</button>`, render: projectsTab, load: loadSettingsProjects, poll: loadSettingsProjects },
	{ key: "you", label: "Profile and workday", local: true, scope: "board", render: () => setYouRender(), load: () => setYouLoad(), poll: () => setYouPoll() },
	{ key: "agents", label: "Agents", local: true, scope: "board",
		pages: [["start", "Starting agents"], ["model", "Model, effort and access"], ["limits", "Run limits"], ["autopilot", "Autopilot"], ["requests", "Requests and deadlines"], ["owners", "Default assignments"], ["command", "Launch command"]],
		render: () => setAgentsRender(), load: () => setAgentsLoad(), poll: () => setAgentsPoll() },
	{ key: "data", label: "Data", local: true, scope: "board",
		pages: [["backups", "Backups"], ["export", "Export"], ["database", "Database"], ["retention", "Retention"]],
		render: () => setDataRender(), load: () => setDataLoad(), poll: () => setDataPoll() },
	{ key: "privacy", label: "Privacy and access", local: true, scope: "board",
		pages: [["vault", "Vault"], ["sharing", "Report sharing", () => !CLOUD], ["sources", "Data sources"], ["access", "Board access"], ["join", "Join a shared board", () => !CLOUD]],
		render: () => setPrivacyRender(), load: () => setPrivacyLoad(), poll: () => setPrivacyPoll() },
	{ key: "look", label: "Appearance", scope: "device",
		pages: [["display", "Theme and display"], ["startup", "Startup"], ["keys", "Keyboard shortcuts", () => !narrow()]],
		render: () => setLookRender(), load: () => setLookLoad() },
	{ key: "notify", label: "Notifications", scope: "device",
		pages: [["delivery", "Delivery"], ["activity", "Activity alerts"], ["quiet", "Quiet hours"]],
		render: () => setNotifyRender(), load: () => setNotifyLoad(), poll: () => setNotifyPoll() },
	{ key: "about", label: "About", local: true, scope: "mixed",
		pages: [["updates", "Updates"], ["setup", "Setup guide", () => !CLOUD], ["health", "Health", () => !CLOUD]],
		render: aboutRender, load: aboutLoad, poll: aboutPoll },
];
// A member's device has no tab it can't use: no wall saying so either.
const setTabsHere = () => SET_TABS.filter((t) => !t.local || (OWNER && !MEMBER));
// Keep existing bookmarks, including the former top-level About pages.
const TAB_ALIAS = { "agents/permissions": "agents/model", start: "about/setup", health: "about/health", "about/you": "you", appearance: "look", updates: "about/updates" };
const currentTab = () => setTabsHere().find((t) => t.key === settings.tab);
const tabPages = (t) => (t.pages ?? [["", t.label]]).filter(([, , available]) => !available || available());
function settingsTarget(path = "") {
	const [key, page] = (Object.hasOwn(TAB_ALIAS, path) ? TAB_ALIAS[path] : path).split("/");
	const t = setTabsHere().find((entry) => entry.key === key);
	if (!t) return { tab: "", page: "" };
	const pages = tabPages(t);
	return { tab: key, page: (pages.find(([id]) => id === page) || pages[0])[0] };
}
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

async function openSettings(tab, { from, fromHash }) {
	if (from !== "settings") { settings.back = fromHash; settings.expanded = ""; }
	const el = $("#settings-view");
	if (setTyping(el)) document.activeElement.blur();
	Object.assign(settings, settingsTarget(tab), { q: "", error: "" });
	const box = el.querySelector(".set-find input");
	if (box) box.value = "";
	renderSettings();
	const t = currentTab();
	await Promise.all([loadSettings(), t?.load?.()]);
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
	const where = !p.path ? "" : !p.folder.exists ? "folder is gone" : !p.folder.git ? "not a git repository" : "";
	const n = p.usage.reports;
	const meta = p.archived_at ? `Archived ${ago(p.archived_at)}` : [p.open ? `${p.open} open` : "", n ? `${n} report${n === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
	const order = p.archived_at ? "" : `<div class="ord">
		<button type="button" class="icon-btn" data-act="up" title="Move up" aria-label="Move ${esc(p.name)} up"${i ? "" : " disabled"}>${svg16('<path d="m4.5 10 3.5-3.5 3.5 3.5"/>')}</button>
		<button type="button" class="icon-btn" data-act="down" title="Move down" aria-label="Move ${esc(p.name)} down"${i < list.length - 1 ? "" : " disabled"}>${svg16('<path d="m4.5 6 3.5 3.5 3.5-3.5"/>')}</button></div>`;
	return `<div class="set-row set-project${p.archived_at ? " archived" : ""}" data-slug="${esc(p.slug)}">${logo(p)}
		<div class="main"><div class="nm"><b>${esc(p.name)}</b><code>${esc(p.slug)}</code></div><small title="${esc(p.path)}">${esc(p.path || "No folder")}${where ? `<span class="warn">${where}</span>` : ""}</small>${agentLine(p)}</div>
		<span class="meta">${esc(meta)}</span>
		<div class="tools">${p.archived_at ? `<button type="button" class="ghost sm" data-act="unarchive">Unarchive</button>` : agentButton(p)}
			<button type="button" class="icon-btn" data-act="edit" title="Edit" aria-label="Edit ${esc(p.name)}">${icon("edit")}</button></div>${order}</div>`;
}

/* Whether a project's agents have the workbench rules (wb integrate), and the prompt that sets them up. */
const AGENT_STATE = {
	current: ["ok", "Agent rules up to date"],
	outdated: ["warn", "Agent rules out of date"],
	manual: ["warn", "Agent rules written by hand"],
	none: ["off", "Agent rules missing"],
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
	return `<button type="button" class="ghost sm" data-act="agents" title="Start an agent that puts the latest workbench rules into this project's agent file and commits it on a branch"${settings.agentsBusy.has(p.slug) ? " disabled" : ""}>${label}</button>`;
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
	const groups = projectGroups(active).filter((g) => g.projects.length).map((g) =>
		`<section class="so-group"><h3>${esc(g.name || "Active projects")} <span class="set-count">${g.projects.length}</span></h3>
			<div class="so-list">${g.projects.map(projectRow).join("")}</div></section>`);
	return (!ps ? `<div class="set-empty">Loading…</div>` : groups.join("") || `<div class="set-empty">No active projects. Add a project to get started.</div>`)
		+ (archived.length ? optFold("Archived", archived.map(projectRow), { key: "set-archived", meta: archived.length }) : "");
}

const healthProblems = () => (settings.health ? settings.health.checks.filter((c) => c.status === "warn" || c.status === "bad").length : 0);
function healthPage() {
	const h = settings.health, problems = healthProblems();
	const status = settings.checking ? "Checking…" : h ? (problems ? `${problems} need${problems === 1 ? "s" : ""} a look` : "All good") : "";
	const body = h ? h.checks.map(checkRow).join("") + healthCards(h) : `<div class="set-empty">${settings.checking ? "Checking the tools the board uses…" : ""}</div>`;
	return `<div class="set-fold-bar"><b>${esc(status)}</b><button type="button" class="ghost sm" data-act="check"${settings.checking ? " disabled" : ""}>Check again</button>${settings.checkedAt ? `<small>Checked at ${clockOf(settings.checkedAt)}</small>` : ""}</div>${body}`;
}
function aboutRender() {
	return {
		updates: setUpdRender(),
		setup: CLOUD ? "" : setStartRender(),
		health: CLOUD ? "" : healthPage(),
	};
}
async function aboutLoad() {
	const computer = OWNER && !CLOUD;
	await Promise.allSettled([
		computer ? setupLoad() : null,
		computer ? loadSettingsProjects() : null, // Health can link directly to the project editor.
		OWNER ? setUpdLoad() : null,
		computer && Date.now() - settings.checkedAt > 30e3 ? checkHealth() : null,
	]);
	renderSettings();
}
async function aboutPoll() {
	const computer = OWNER && !CLOUD;
	await Promise.allSettled([computer ? setupLoad() : null, OWNER ? setUpdPoll() : null]);
}

const setQ = () => settings.q.trim().toLowerCase();
// A shared loading or error message can stand in for any page until its data arrives.
function tabBody(t) {
	try { return t.render(); }
	catch (e) { console.error(e); return `<p class="error">Couldn’t load ${esc(t.label)}. ${esc(e.message)}</p>`; }
}
// What counts as one setting: hidden or shown whole. Everything else is a container, shown when something in it matches.
const SET_UNIT = ".so, .so-wide, .set-row, .set-card, .set-empty, .set-qr";
const SET_HEAD = ":scope > h2, :scope > h3, :scope > h4, :scope > summary";
const hasQ = (el, q) => el.textContent.toLowerCase().includes(q);
// Hides what doesn't hold q; returns whether el stays. A heading that matches keeps its whole section, and a fold with
// a match in it opens.
function setSieve(el, q) {
	if (!hasQ(el, q)) { el.classList.add("sf-out"); return false; }
	if (el.matches(SET_UNIT) || !el.children.length) return true;
	if (el.tagName === "DETAILS") {
		// Expanding a search hit must leave the saved fold state alone.
		el.removeAttribute("data-key");
		el.open = true;
	}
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
		// A matching page title keeps all the controls on that page.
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
	$("#settings-view .set-body").scrollTop = 0;
	if (q.trim()) setFindLoad();
	renderSettings();
}

/* The directory and the sidebar share a list of destinations. The
 * single-page workspace tools keep their original URLs and loading hooks. */
TAB_IC.workspace = '<rect x="2" y="2" width="12" height="12" rx="2"/><path d="M2 6h12M6 6v8"/>';
TAB_IC.privacy = '<path d="m8 1.5 5.5 2v4c0 3-2.5 5.5-5.5 7-3-1.5-5.5-4-5.5-7v-4z"/><path d="m5.5 7.5 1.8 1.8 3.2-3.2"/>';
const SET_ARROW = svg16('<path d="m6 3.5 4.5 4.5L6 12.5"/>');
const SET_GRID = svg16('<rect x="2" y="2" width="4.5" height="4.5" rx=".8"/><rect x="9.5" y="2" width="4.5" height="4.5" rx=".8"/><rect x="2" y="9.5" width="4.5" height="4.5" rx=".8"/><rect x="9.5" y="9.5" width="4.5" height="4.5" rx=".8"/>');
const SET_COLUMNS = [["workspace", "look", "notify"], ["agents", "about"], ["data", "privacy"]];
function settingsGroups() {
	const groups = new Map();
	for (const tab of setTabsHere()) {
		const key = tab.pages ? tab.key : "workspace";
		if (!groups.has(key)) groups.set(key, { key, label: key === "workspace" ? "Workspace" : tab.label, links: [] });
		for (const [page, label] of tabPages(tab)) {
			const href = `#settings/${tab.key}${page ? "/" + page : ""}`;
			groups.get(key).links.push({ tab, page, label, href });
		}
	}
	return groups;
}
const settingsIcon = (group) => `<span class="set-emblem" data-icon="${group.key}">${svg16(TAB_IC[group.key] || SLIDERS)}</span>`;
function settingsLinks(group, active) {
	return group.links.map((item) => {
		const warn = item.page === "health" && healthProblems();
		return `<a href="${item.href}"${item === active ? ' aria-current="page"' : ""}>${esc(item.label)}${warn ? `<span class="tab-n" title="Checks that need attention">${warn}</span>` : ""}${SET_ARROW}</a>`;
	}).join("");
}
function settingsDirectory(groups) {
	// On narrow screens the headings expand in place. A paired phone with only
	// device settings has enough room to show its entire directory immediately.
	const compact = narrow() && groups.size > 3;
	const cards = (keys) => keys.map(k => groups.get(k)).filter(Boolean).map(group => {
		const title = settingsIcon(group) + esc(group.label);
		const open = settings.expanded === group.key;
		return `<section class="set-category">
			<h2>${compact ? `<button type="button" aria-expanded="${open}" aria-controls="set-list-${group.key}" data-category="${group.key}">${title}${SET_ARROW}</button>` : title}</h2>
			<div class="set-links" id="set-list-${group.key}"${compact && !open ? " hidden" : ""}>${settingsLinks(group)}</div>
		</section>`;
	}).join("");
	const columns = groups.size <= 3 ? [...groups.keys()].map(k => [k]) : SET_COLUMNS;
	return `<nav class="set-directory" aria-label="All settings">${columns.map(keys => `<div class="set-stack">${cards(keys)}</div>`).join("")}</nav>`;
}
function settingsSidebar(groups, group, item) {
	const rest = [...groups.values()].filter(g => g !== group);
	return `<h2>${settingsIcon(group)}${esc(group.label)}</h2>
		<div class="set-links">${settingsLinks(group, item)}</div>
		<h3>Other settings</h3>
		${rest.map(g => `<a href="${g.links[0].href}">${svg16(TAB_IC[g.key] || SLIDERS)}${esc(g.label)}${SET_ARROW}</a>`).join("")}`;
}
function settingsResults(groups) {
	const parts = [];
	for (const group of groups.values()) {
		const rendered = new Map();
		for (const item of group.links) {
			const { tab, page, label, href } = item;
			if (!rendered.has(tab)) rendered.set(tab, tabBody(tab));
			const html = rendered.get(tab);
			const body = typeof html === "string" ? (page ? "" : html) : html[page] ?? "";
			parts.push(`<section class="set-hit" data-scope="${tab.scope}">
				<h3 class="set-hit-h"><a href="${href}">${settingsIcon(group)}${esc(group.label)}${SET_ARROW}${esc(label)}</a>${tab.action?.() ?? ""}</h3>
				<div class="set-hit-body">${body}</div></section>`);
		}
	}
	return `<div class="set-head"><h2>Search results</h2></div>${parts.join("")}<p class="set-hit-none" role="status" hidden>No settings match “${esc(settings.q.trim())}”.</p>`;
}
function settingsPage(item) {
	const { tab, page, label } = item;
	const html = tabBody(tab);
	const body = typeof html === "string" ? html : html[page] ?? '<div class="set-empty">Loading…</div>';
	const says = typeof tab.says === "function" ? tab.says() : tab.says;
	const scope = tab.scope === "device" ? "browser" : tab.scope;
	const context = SCOPE[scope] && !says && page !== "keys" ? `<small title="${SCOPE[scope][1]}">${SCOPE[scope][0]}</small>` : "";
	return `<div class="set-head"><div><h2 tabindex="-1">${esc(label)}</h2>${says ? `<p>${esc(says)}</p>` : ""}</div>${tab.action?.() ?? context}</div>${body}`;
}

// Search and navigation stay mounted through edits and background refreshes.
function settingsShell(el) {
	const magnifier = svg16('<circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3 3"/>');
	el.innerHTML = `<div class="set-bar"><div class="set-bar-inner">
		<button class="set-back" type="button" data-act="board" aria-label="Back to board" title="Back to board">${svg16('<path d="M13.5 8h-11m5-5-5 5 5 5"/>')}<span>Board</span></button>
		<h1></h1>
		<label class="set-find">${magnifier}<input id="set-search" type="search" placeholder="Search settings" aria-label="Search settings" autocomplete="off"><kbd>/</kbd></label>
	</div></div>
	<div class="set-layout">
		<nav class="set-side" aria-label="Settings sections"></nav>
		<div class="set-body"><div class="set-panel"></div></div>
	</div>`;
	const box = el.querySelector(".set-find input");
	box.oninput = () => setFind(box.value);
	box.onkeydown = (e) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			if (box.value) { box.value = ""; setFind(""); }
			else box.blur();
		}
		if (e.key === "Enter" && setQ()) {
			e.preventDefault();
			el.querySelector(".set-hit:not([hidden]) a")?.click();
		}
	};
}
function renderSettings() {
	const el = $("#settings-view");
	if (el.hidden) return;
	if (!el.querySelector(".set-side")) settingsShell(el);
	const shell = el.querySelector(".set-body"), panel = shell.querySelector(".set-panel");
	if (setTyping(shell)) { settings.held = true; return; }
	settings.held = false;
	const groups = settingsGroups(), q = setQ();
	const t = currentTab();
	const group = t && groups.get(t.pages ? t.key : "workspace");
	const item = group?.links.find(link => link.tab === t && link.page === settings.page);
	const view = q ? "search" : item ? "detail" : "index";
	const key = view === "detail" ? item.href : view;
	const changedPage = settings.shownTab !== key;
	settings.shownTab = key;
	el.dataset.view = view;
	paint(el.querySelector(".set-bar h1"), view === "index" ? "Settings" :
		`<a href="#settings">${SET_GRID}All settings</a>${SET_ARROW}<span>${q ? "Search" : esc(group.label)}</span>`);
	const side = el.querySelector(".set-side");
	if (view === "detail") {
		settings.expanded = group.key;
		const focused = side.contains(document.activeElement) && document.activeElement.hash;
		paint(side, settingsSidebar(groups, group, item));
		if (focused && !side.contains(document.activeElement)) side.querySelector('[aria-current]')?.focus({ preventScroll: true });
		if (changedPage) side.scrollTop = 0;
		panel.dataset.scope = t.scope;
	} else {
		paint(side, "");
		delete panel.dataset.scope;
	}
	const body = q ? settingsResults(groups) : item ? settingsPage(item) : settingsDirectory(groups);
	const content = `${settings.error ? `<p class="error">${esc(settings.error)}</p>` : ""}${body}`;
	if (changedPage) shell.scrollTop = 0;
	if (panel._html === content) return;
	const a = document.activeElement;
	const binding = !changedPage && panel.contains(a) && a.matches("[data-setting], [data-pref]") &&
		(a.dataset.setting ? `[data-setting="${CSS.escape(a.dataset.setting)}"]` : `[data-pref="${CSS.escape(a.dataset.pref)}"]`);
	const top = shell.scrollTop;
	paint(panel, content);
	if (!changedPage) shell.scrollTop = top;
	if (q) setSift();
	if (changedPage && view === "detail" && !side.contains(document.activeElement)) {
		panel.querySelector(".set-head h2")?.focus({ preventScroll: true });
	}
	if (changedPage && view === "index") {
		const previous = panel.querySelector('[aria-expanded="true"]');
		previous?.focus({ preventScroll: true });
		previous?.closest(".set-category").scrollIntoView({ block: "nearest" });
	}
	if (binding) panel.querySelector(binding + (a.type === "radio" ? ":checked" : ""))?.focus({ preventScroll: true });
}
function setTyping(shell) { const a = document.activeElement; return !!a && shell.contains(a) && rdTyping(a) && !a.matches("select"); }
$("#settings-view").addEventListener("focusout", () => setTimeout(() => { if (settings.held) renderSettings(); }));
$("#settings-view").addEventListener("click", (e) => {
	const btn = e.target.closest("[data-category]");
	if (btn) {
		const key = btn.dataset.category;
		settings.expanded = settings.expanded === key ? "" : key;
		renderSettings();
		const current = $("#settings-view").querySelector(`[data-category="${key}"]`);
		current?.focus({ preventScroll: true });
		current?.closest(".set-category").scrollIntoView({ block: "nearest" });
	}
	// A search result can point to the section already in the address.
	const link = e.target.closest('a[href^="#settings"]');
	if (settings.q && link?.hash === location.hash && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); go(link.hash); }
});
matchMedia("(max-width: 760px)").addEventListener("change", () => {
	if (!inSettings()) return;
	Object.assign(settings, settingsTarget(location.hash.slice("#settings/".length)));
	renderSettings();
});
