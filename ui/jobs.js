/* ---------- Jobs: long local work on each computer, a place of its own (#jobs) ---------- */

// From GET /api/jobs (a job is run with `wb job run`): one block per computer with what runs on it and, folded, what
// finished today. It opens from the foot of the nav, beside Settings and Usage, whose row counts what runs; the page's
// poll asks every time, so the count stays right on any page. An older board has no such route: then the page says so.
// Runs on GitHub (the answer's `github`: CI and builds per project) are one more block after the computers, drawn the
// same way.
const jobs = { data: null, open: new Set(), running: -1, ref: "" };
const jbSec = document.createElement("section");
jbSec.className = "jb";
jbSec.setAttribute("aria-label", "Jobs");
jbSec.hidden = true;
jbSec.innerHTML = `<h2>Jobs <i></i><span class="jb-filter"></span></h2><div class="jb-devs"></div><div class="jb-gh" hidden></div><div class="jb-limits"></div><p class="jb-none" hidden></p>`;
const jobsEl = $("#jobs-view");
jobsEl.append(jbSec);
const jobsOn = () => !jobsEl.hidden;

const JB_FROM = { given: "the agent's estimate", progress: "from its progress", history: "from how long it took before" };
const JB_COMPUTER = '<rect x="2" y="2.75" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 10.75v2.75"/>';
// What the page shows: devices with jobs, the empty ones left out. With the nav's switch on a group (orgs.js), only
// its projects' jobs (one of no project shows under All only).
function jbForItem(groups, ref) {
	if (!ref) return groups;
	const linked = (j) => j.item?.ref === ref;
	return groups.map((d) => ({ ...d, running: d.running.filter(linked), recent: d.recent.filter(linked) })).filter((d) => d.running.length || d.recent.length);
}
function jbView(ref = "") {
	const all = jobs.data?.devices ?? [];
	const devs = scopeNow() ? all.map((d) => ({ ...d, running: d.running.filter((j) => inGroup(j.project)), recent: d.recent.filter((j) => inGroup(j.project)) })) : all;
	return jbForItem(devs.filter((d) => d.running.length || d.recent.length), ref);
}
// GitHub's projects, the ones with nothing to show left out.
function jbGhView(ref = "") {
	return jbForItem((jobs.data?.github?.projects ?? []).filter((g) => inGroup(g.project) && (g.running.length || g.recent.length)), ref);
}
// A job's item link also works in reverse, including a failed CI run.
hooks.readerProps.push({ order: 115, html: (item, reader) => {
	if (reader.compose || !item.ref) return "";
	const groups = [...jbView(item.ref), ...jbGhView(item.ref)];
	const running = groups.flatMap((g) => g.running), recent = groups.flatMap((g) => g.recent);
	if (!running.length && !recent.length) return "";
	const failed = recent.filter((j) => j.status === "failed").length;
	const label = [running.length && `${running.length} running`, failed && `${failed} failed`, recent.length > failed && `${recent.length - failed} finished`].filter(Boolean).join(" · ");
	return readerProp("Jobs", `<a href="#jobs/item/${encodeURIComponent(item.ref)}">${esc(label)}</a>`);
} });
onScope(() => { if (jobs.data) { jobsRender(); navCount("jobs", jobs.running || "", "running"); } });
const jobsRunning = () => jbView().reduce((n, d) => n + d.running.length, 0) + jbGhView().reduce((n, g) => n + g.running.length, 0);

async function jobsLoad() {
	try {
		jobs.data = await api("/api/jobs");
	} catch {
		// No route (an older board): nothing to show, and no error on the page. While the board can't be reached
		// (kept.js), what it said last.
		if (!keep.lost) jobs.data = null;
	}
	const before = jobs.running;
	jobsRender();
	navCount("jobs", jobs.running || "", "running");
	if (jobs.running !== before && agOn()) agRender();
}
hooks.refresh.push(jobsLoad);
hooks.start.push(jobsLoad);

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

// The thin bar with its percent, and the quiet line under it; both only when there is something to say.
function jbProgress(progress, note) {
	const pct = progress == null ? null : Math.max(0, Math.min(100, Math.round(progress * 100)));
	return `${pct == null ? "" : `<div class="jb-prog"><div class="jb-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="transform:scaleX(${pct / 100})"></span></div><span class="jb-pct">${pct}%</span></div>`}
		${note ? `<div class="jb-note" title="${esc(note)}">${esc(note)}</div>` : ""}`;
}
function jbAdvance(before, after) {
	advanceBar($(".jb-bar span", before), $(".jb-bar span", after));
	const old = $(".jb-pct", before), next = $(".jb-pct", after);
	if (old && next && old.textContent !== next.textContent) {
		const dir = parseInt(next.textContent, 10) > parseInt(old.textContent, 10) ? 1 : -1;
		playMotion(next, [{ transform: `translateY(${dir * 8}px)`, opacity: .15 }, { transform: "none", opacity: 1 }], 200, 45);
	}
}
function jbRunning(j) {
	const quiet = j.lost ? chip(`no word for ${Math.max(1, Math.round(j.quiet / 60))} min`, "stuck") : "";
	return `<div class="jb-row${j.lost ? " is-lost" : ""}" title="${esc(j.command)}">
		<div class="jb-main"><div class="jb-title">${esc(j.title)}</div>${quiet}</div>
		${jbBits(j.project ? esc(projectName(j.project)) : "", jbRef(j.item), `<span class="jb-live">running ${esc(took(j.started_at))}</span>`, jbEta(j))}
		${jbProgress(j.progress, j.note)}</div>`;
}
function jbRecent(j) {
	const mark = j.status === "failed" ? chip(j.exit_code != null ? `failed · exit ${j.exit_code}` : "failed", "failed") : j.status === "stopped" ? chip("stopped") : "";
	return `<div class="jb-fin is-${esc(j.status)}" title="${esc(j.command)}"><span class="jb-ft">${esc(j.title)}</span>${jbRef(j.item)}
		<span class="jb-fm">${j.project ? `${esc(projectName(j.project))} · ` : ""}${esc(took(j.started_at, j.ended_at))}${j.ended_at ? ` · ${esc(ago(j.ended_at))}` : ""}</span>${mark}</div>`;
}

const JB_BRANCH = '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="6" r="1.5"/><path d="M4.5 5v6M11.5 7.5c0 2.5-3 2-7 3.5"/>';
// "Release · Release 0.7.0": the workflow, then the run's title unless it only repeats it.
const jbRunName = (r) => (r.title && r.title !== r.workflow ? `${r.workflow} · ${r.title}` : r.workflow || r.title);
const jbLink = (r, cls, inner) => `<a class="${cls}" href="${esc(r.url)}" target="_blank" rel="noreferrer">${inner}</a>`;
const jbBranch = (b) => (b ? `<span class="ag-branch" title="${esc(b)}">${esc(b)}</span>` : "");

function jbGhRunning(r) {
	const live = r.status === "running"
		? `<span class="jb-live">running ${esc(took(r.started_at))}</span>`
		: `<span class="jb-queued">queued ${esc(took(r.started_at))}</span>`;
	return `<div class="jb-row${r.status === "running" ? "" : " is-queued"}" title="${esc(r.url)}">
		<div class="jb-main">${jbLink(r, "jb-title", esc(jbRunName(r)))}</div>
		${jbBits(jbBranch(r.branch), jbRef(r.item), live, r.status === "running" ? jbEta(r) : "")}
		${r.status === "running" ? jbProgress(r.progress, r.step) : ""}</div>`;
}
function jbGhFin(r) {
	const mark = r.status === "failed" ? chip("failed", "failed") : r.status === "cancelled" || r.status === "skipped" ? chip(r.status) : "";
	const facts = [jbBranch(r.branch), esc(took(r.started_at, r.ended_at)), r.ended_at ? esc(ago(r.ended_at)) : ""].filter(Boolean).join(" · ");
	return `<div class="jb-fin is-${esc(r.status)}">${jbLink(r, "jb-ft", esc(jbRunName(r)))}${jbRef(r.item)}<span class="jb-fm">${facts}</span>${mark}</div>`;
}
// A failed run must not hide in the fold: each workflow's newest finished run, when it failed.
const jbGhFailed = (recent) => {
	const seen = new Set(), out = [];
	for (const r of recent) {
		if (seen.has(r.workflow)) continue;
		seen.add(r.workflow);
		if (r.status === "failed") out.push(r);
	}
	return out;
};

// A card's count: "3 running", in the running colour, or a quiet "idle".
function jbCount(el, n) {
	el.textContent = n ? `${n} running` : "idle";
	el.classList.toggle("is-on", !!n);
}

// A "Finished today" fold, its open state kept in jobs.open under `key` (the poll must not close it).
function jbFold(el, key, list, fn) {
	const det = el.querySelector("details");
	det.dataset.fold = key;
	det.hidden = !list.length;
	det.open = !!jobs.ref || jobs.open.has(key);
	el.querySelector("summary").textContent = `Finished today · ${list.length}`;
	keyedList(el.querySelector(".jb-fins"), list, (j) => j.id, fn);
}

function jbGhRender() {
	const el = jbSec.querySelector(".jb-gh"), gh = jbGhView(jobs.ref);
	el.hidden = !gh.length;
	jbSec.querySelector(".jb-limits").innerHTML = (jobs.data.github?.limits ?? []).map((l) => `<p>${esc(l)}</p>`).join("");
	if (!gh.length) { keyedList(el, [], () => "", () => ""); return; }
	const run = gh.reduce((n, g) => n + g.running.length, 0);
	if (!el.firstChild) el.innerHTML = `<div class="jb-dev"><h3><svg class="gl" viewBox="0 0 16 16" aria-hidden="true">${JB_BRANCH}</svg><span class="jb-name">GitHub</span><small></small></h3><div class="jb-gps"></div></div>`;
	jbCount(el.querySelector("small"), run);
	const list = el.querySelector(".jb-gps");
	keyedList(list, gh, (g) => g.project, (g) => `<div class="jb-gp"><div class="jb-ph"></div><div class="jb-run"></div><div class="jb-pin"></div><details class="jb-done"><summary></summary><div class="jb-fins"></div></details></div>`);
	for (const g of gh) {
		const p = list.querySelector(`.jb-gp[data-key="${CSS.escape(g.project)}"]`);
		if (!p) continue;
		const proj = state.projects?.find((x) => x.slug === g.project);
		paint(p.querySelector(".jb-ph"), `${proj ? `<span class="jb-logo">${logo(proj)}</span>` : ""}${jbLink(g, "jb-pn", esc(projectName(g.project)))}<small>${g.running.length ? `${g.running.length} running` : "idle"}</small>`);
		keyedList(p.querySelector(".jb-run"), g.running, (r) => r.id, jbGhRunning, jbAdvance);
		keyedList(p.querySelector(".jb-pin"), jbGhFailed(g.recent), (r) => r.id, jbGhFin);
		jbFold(p, `gh:${g.project}`, g.recent, jbGhFin);
	}
}

function jobsRender() {
	// Every view needs the count. Only Jobs needs the rows, refreshed even on a 304 so the times tick.
	jobs.running = jobsRunning();
	if (!jobsOn()) return;
	jbSec.hidden = false;
	const none = jbSec.querySelector(".jb-none");
	paint(jbSec.querySelector(".jb-filter"), jobs.ref ? `for wb-${esc(jobs.ref)} · <a href="#jobs">All jobs</a>` : "");
	if (!jobs.data) {
		none.hidden = false;
		paint(none, "This board doesn't list jobs yet: update it, and they show here.");
		return;
	}
	const devs = jbView(jobs.ref), gh = jbGhView(jobs.ref);
	jbSec.querySelector("h2 i").textContent = [...devs,...gh].reduce((n, d) => n + d.running.length, 0) || "";
	none.hidden = !!(devs.length || gh.length);
	const empty = `No jobs. Long local work shows here when an agent runs it with <code>wb job run "what it is" -- &lt;command&gt;</code>.${jobs.data.github ? " Runs on GitHub show by themselves." : ""}`;
	paint(none, devs.length || gh.length ? "" : jobs.ref ? "No current or recent jobs in this group for this item." : empty);
	// A block's own HTML is fixed (only its name), so the poll leaves an open "Finished today" and the focus alone;
	// what changes is painted into its parts.
	const list = jbSec.querySelector(".jb-devs");
	keyedList(list, devs, (d) => d.device, (d) => `<div class="jb-dev" data-dev="${esc(d.device)}"><h3><svg class="gl" viewBox="0 0 16 16" aria-hidden="true">${JB_COMPUTER}</svg><span class="jb-name"></span><small></small></h3><div class="jb-run"></div><details class="jb-done"><summary></summary><div class="jb-fins"></div></details></div>`);
	for (const d of devs) {
		const el = [...list.children].find((c) => c.dataset.key === d.device);
		if (!el) continue;
		el.querySelector(".jb-name").textContent = d.device;
		jbCount(el.querySelector("small"), d.running.length);
		keyedList(el.querySelector(".jb-run"), d.running, (j) => j.id, jbRunning, jbAdvance);
		jbFold(el, `dev:${d.device}`, d.recent, jbRecent);
	}
	jbGhRender();
}
// The block's own open state, kept here because the poll must not close it.
jbSec.addEventListener("toggle", (e) => {
	const key = e.target.dataset?.fold;
	if (key === undefined || jobs.ref) return;
	if (e.target.open) jobs.open.add(key);
	else jobs.open.delete(key);
}, true);
jbSec.addEventListener("click", (e) => {
	const a = e.target.closest("a[data-item]");
	if (!a) return;
	e.preventDefault();
	openItemById(Number(a.dataset.item)).catch((err) => toast(err.message));
});

defineView({
	name: "jobs",
	el: jobsEl,
	match: (h) => { const m = h.match(/^#jobs(?:\/item\/([a-z0-9]+))?$/i); return m ? { ref: m[1]?.toLowerCase() || "" } : null; },
	show({ ref }, { from }) {
		jobs.ref = ref;
		jobsRender();
		jobsLoad();
		if (from !== "jobs") cascade(jbSec, ".jb-run .jb-title", 15, 0);
	},
	title: "Jobs",
	nav: "jobs",
});
