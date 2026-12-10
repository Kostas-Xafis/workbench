/* ---------- Jobs: long local work on each computer, a section of the Agents place ---------- */

// From GET /api/jobs (a job is run with `wb job run`): one block per computer with what runs on it and, folded, what
// finished today. It sits between the lanes and the Finished log, loads with the Agents place (agLoad asks, agRender
// draws) and follows its project filter. An older board has no such route: then the section stays hidden.
const jobs = { data: null, open: new Set(), running: -1 };
const jbSec = document.createElement("section");
jbSec.className = "jb";
jbSec.setAttribute("aria-label", "Jobs");
jbSec.hidden = true;
jbSec.innerHTML = `<h2>Jobs <i></i></h2><div class="jb-devs"></div><p class="jb-none" hidden></p>`;
agEl.querySelector(".ag-log").before(jbSec);

const JB_FROM = { given: "the agent's estimate", progress: "from its progress", history: "from how long it took before" };
const JB_COMPUTER = '<rect x="2" y="2.75" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 10.75v2.75"/>';
const jbIn = (j) => !ag.project || j.project === ag.project;
// What the page shows: devices with their jobs kept to the picked project, the empty ones left out.
function jbView() {
	const devs = (jobs.data?.devices ?? []).map((d) => ({ device: d.device, running: d.running.filter(jbIn), recent: d.recent.filter(jbIn) }));
	return devs.filter((d) => d.running.length || d.recent.length);
}
const jobsRunning = () => jbView().reduce((n, d) => n + d.running.length, 0);

async function jobsLoad() {
	if (!agOn()) return;
	try {
		jobs.data = await api("/api/jobs");
	} catch {
		// No route (an older board) or no answer: nothing to show, and no error on the page.
		jobs.data = null;
	}
	// Drawn on every poll even when the answer is the same: "12 min left" ticks with the clock.
	const before = jobs.running;
	jobsRender();
	if (jobs.running !== before) agRender();
}

// When it should end, from the clock at drawing time.
function jbEta(j) {
	if (!j.eta_at) return "";
	const ms = parseTime(j.eta_at) - Date.now(), min = Math.round(Math.abs(ms) / 60e3);
	const text = ms >= 0
		? (min < 1 ? "less than a minute left" : `about ${min < 90 ? `${min} min` : `${(min / 60).toFixed(1)} h`} left`)
		: (min < 1 ? "should be ending now" : `should have ended ${min < 90 ? `${min} min` : `${(min / 60).toFixed(1)} h`} ago`);
	const how = JB_FROM[j.eta_from];
	return `<span class="jb-eta${ms < 0 ? " is-late" : ""}" title="${esc(`${when(j.eta_at)}${how ? `, ${how}` : ""}`)}">${esc(text)}</span>`;
}
const jbRef = (i) => (i ? `<a class="ag-ref jb-ref" href="#item/wb-${esc(i.ref)}" data-item="${i.id}" title="${esc(i.title)}">wb-${esc(i.ref)}</a>` : "");
const jbBits = (...bits) => `<div class="ag-meta"><div class="ag-bits">${bits.filter(Boolean).map((b) => `<span class="ag-bit">${b}</span>`).join("")}</div></div>`;

function jbRunning(j) {
	const pct = j.progress == null ? null : Math.max(0, Math.min(100, Math.round(j.progress * 100)));
	const quiet = j.lost ? chip(`no word for ${Math.max(1, Math.round(j.quiet / 60))} min`, "stuck") : "";
	return `<div class="jb-row${j.lost ? " is-lost" : ""}" title="${esc(j.command)}">
		<div class="jb-main"><div class="jb-title">${esc(j.title)}</div>${quiet}</div>
		${jbBits(j.project ? esc(projectName(j.project)) : "", jbRef(j.item), `<span class="jb-live"><span class="ag-dot" aria-hidden="true"></span>running ${esc(took(j.started_at))}</span>`, jbEta(j))}
		${pct == null ? "" : `<div class="jb-prog"><div class="jb-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div><span class="jb-pct">${pct}%</span></div>`}
		${j.note ? `<div class="jb-note" title="${esc(j.note)}">${esc(j.note)}</div>` : ""}</div>`;
}
function jbRecent(j) {
	const mark = j.status === "failed" ? chip(j.exit_code != null ? `failed · exit ${j.exit_code}` : "failed", "failed") : j.status === "stopped" ? chip("stopped") : "";
	return `<div class="jb-fin" title="${esc(j.command)}"><span class="jb-ft">${esc(j.title)}</span>
		<span class="jb-fm">${j.project ? `${esc(projectName(j.project))} · ` : ""}${esc(took(j.started_at, j.ended_at))}${j.ended_at ? ` · ${esc(ago(j.ended_at))}` : ""}</span>${mark}</div>`;
}

function jobsRender() {
	if (!jobs.data) { jbSec.hidden = true; jobs.running = 0; return; }
	jbSec.hidden = false;
	const devs = jbView(), running = devs.reduce((n, d) => n + d.running.length, 0);
	jobs.running = running;
	jbSec.querySelector("h2 i").textContent = running || "";
	const none = jbSec.querySelector(".jb-none");
	none.hidden = !!devs.length;
	const other = jobs.data.devices.length && ag.project;
	paint(none, devs.length ? "" : other ? "No jobs for this project." : `No jobs. Long local work shows here when an agent runs it with <code>wb job run "what it is" -- &lt;command&gt;</code>.`);
	// A block's own HTML is fixed (only its name), so the poll leaves an open "Finished today" and the focus alone;
	// what changes is painted into its parts.
	const list = jbSec.querySelector(".jb-devs");
	keyedList(list, devs, (d) => d.device, (d) => `<div class="jb-dev" data-dev="${esc(d.device)}"><h3><svg class="gl" viewBox="0 0 16 16" aria-hidden="true">${JB_COMPUTER}</svg><span class="jb-name"></span><small></small></h3><div class="jb-run"></div><details class="jb-done"><summary></summary><div class="jb-fins"></div></details></div>`);
	for (const d of devs) {
		const el = [...list.children].find((c) => c.dataset.key === d.device);
		if (!el) continue;
		el.querySelector(".jb-name").textContent = d.device;
		el.querySelector("small").textContent = d.running.length ? `${d.running.length} running` : "idle";
		keyedList(el.querySelector(".jb-run"), d.running, (j) => j.id, jbRunning);
		const det = el.querySelector("details");
		det.hidden = !d.recent.length;
		det.open = jobs.open.has(d.device);
		el.querySelector("summary").textContent = `Finished today · ${d.recent.length}`;
		keyedList(el.querySelector(".jb-fins"), d.recent, (j) => j.id, jbRecent);
	}
}
// The block's own open state, kept here because the poll must not close it.
jbSec.addEventListener("toggle", (e) => {
	const dev = e.target.closest?.(".jb-dev")?.dataset.dev;
	if (dev === undefined) return;
	if (e.target.open) jobs.open.add(dev);
	else jobs.open.delete(dev);
}, true);
jbSec.addEventListener("click", (e) => {
	const a = e.target.closest("a[data-item]");
	if (!a) return;
	e.preventDefault();
	openItemById(Number(a.dataset.item)).catch((err) => toast(err.message));
});
