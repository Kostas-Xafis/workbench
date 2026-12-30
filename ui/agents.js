/* ---------- Agents: what every project's agents are doing, what waits to be merged, what's stuck, what finished ---------- */

// A view at #agents (#agents/<slug> for one project), from GET /api/agents (agents.ts; docs/agents.md, "The Agents
// place"). It asks for every project and filters here, so the nav's count stays the whole board's whichever project
// shows. While it shows it asks every 5 s; hidden, with the board's own poll (for the nav's count). Each lane is a
// keyedList, so a card that didn't change isn't drawn again. Waiting to be merged has one card per branch, with every
// item on it. Waiting cards open the actual blocker. "Finished" runs from your last visit here (kept per
// browser: a new visit starts after an hour away), 24 hours the first time.
const AG_POLL = 5000, AG_GAP = 3600e3, AG_MAX = 7 * 86400e3;
const ag = { data: null, project: "", since: 0, timer: 0, busy: new Set(), loading: null, all: new Set(), unfolded: new Set() };
// A lane shows this many cards until "Show all".
const AG_SHOWN = 6;
// A card lists this many of the other items on its branch until "and N more".
const AG_ALSO = 3;
// Stuck, worst first: what broke, then what went quiet.
const AG_STUCK_ORDER = ["failed", "land-failed", "incomplete", "stopped", "land-stopped", "no-sign-of-life", "waiting"];
const agEl = document.createElement("section");
agEl.id = "agents-view";
agEl.setAttribute("aria-label", "Agents");
agEl.hidden = true;
agEl.innerHTML = `<div class="ag-wrap">
	<header class="ag-head"><span class="ag-counts" aria-live="polite"></span><select class="k-pick ag-filters" aria-label="Project" hidden></select></header>
	<div class="ag-error" role="status" hidden></div>
	<div class="ag-lanes">
		<section class="ag-lane" data-lane="running" aria-label="Activity"><h2><span class="ag-dot idle" aria-hidden="true"></span>Activity <i></i></h2>
			<div class="ag-list" role="listbox" aria-label="Running now"></div>
			<div data-lane="recent" hidden><div class="ag-list" role="listbox" aria-label="Recent activity"></div></div>
			<div data-lane="quiet" hidden><div class="ag-list" role="listbox" aria-label="Quiet assignments"></div></div></section>
		<section class="ag-lane" data-lane="attention" aria-label="Needs attention"><h2>Needs attention <i></i></h2>
			<div data-lane="waits" hidden><div class="ag-list" role="listbox" aria-label="Waiting for you"></div></div>
			<div data-lane="stuck"><div class="ag-list" role="listbox" aria-label="Recovery"></div></div>
			<div data-lane="blocked" hidden><div class="ag-list" role="listbox" aria-label="Blocked work"></div></div></section>
		<section class="ag-lane" data-lane="ready" aria-label="Delivery"><h2>Delivery <i></i><span class="ag-h-act"></span></h2>
			<div class="ag-git" hidden></div>
			<details class="ag-limits" hidden><summary></summary><div></div></details>
			<div class="ag-list" role="listbox" aria-label="Waiting to be merged"></div>
			<div class="ag-lost" hidden><h3>Delivery unconfirmed <i></i></h3><p class="ag-lost-why">Workbench couldn’t find the branch. Check whether the changes were merged.</p><div class="ag-list" role="listbox" aria-label="Delivery unconfirmed"></div></div></section>
	</div>
	<section class="ag-log" aria-label="Finished"><h2><span>Finished</span> <i></i></h2><div class="ag-list" role="listbox" aria-label="Finished"></div></section>
</div>`;
$("#content").append(agEl);
const agOn = () => !agEl.hidden;
const agLane = (name) => agEl.querySelector(`[data-lane="${name}"] .ag-list`);

/* ---------- Since when: your last visit ---------- */
function agSince() {
	const now = Date.now(), last = Number(localGet("agents.last")) || 0;
	let since = Number(localGet("agents.since")) || 0;
	if (!since || now - last > AG_GAP) since = last || now - 86400e3;
	// From a visit: "since <when>"; the first time, the last day.
	ag.fromVisit = !!last;
	localSet("agents.since", String(since));
	localSet("agents.last", String(now));
	return Math.max(since, Math.floor((now - AG_MAX) / 3600e3) * 3600e3);
}
// The stamp asked with, the same from poll to poll: this visit's, else the kept one (no visit counted), else the last
// day rounded down to the hour, fixed for this page.
function agStamp() {
	return ag.since || (ag.base ??= Number(localGet("agents.since")) || Math.floor((Date.now() - 86400e3) / 3600e3) * 3600e3);
}

/* ---------- Loading ---------- */
async function agLoad() {
	if (ag.loading) return ag.loading;
	const since = agStamp();
	ag.at = Date.now();
	ag.loading = (async () => {
		try {
			const data = await api(`/api/agents?project=*&since=${encodeURIComponent(new Date(since).toISOString())}`);
			ag.lastSuccess = Date.now();
			agEl.querySelector(".ag-error").hidden = true;
			// Relative times still need to advance when a poll returns 304.
			if (data === ag.data && (!agOn() || ag.renderMinute === Math.floor(Date.now() / 60000))) return agNavCount();
			ag.data = data;
			agNavCount();
			if (agOn()) agRender();
		} catch (e) {
			const error = agEl.querySelector(".ag-error");
			error.hidden = false;
			const last = ag.lastSuccess ? `Last updated ${when(ag.lastSuccess)}. ` : "";
			paint(error, `<span>Couldn’t refresh Agents. ${esc(last)}${esc(e.message)}</span><button class="ghost sm" data-act="refresh">Retry</button>`);
			if (!ag.data) for (const el of agEl.querySelectorAll(".ag-list")) el.replaceChildren();
		} finally {
			ag.loading = null;
		}
	})();
	return ag.loading;
}
function agWatch() {
	clearTimeout(ag.timer);
	if (!agOn()) return;
	ag.timer = setTimeout(async () => {
		if (document.visibilityState === "visible") await agLoad();
		agWatch();
	}, AG_POLL);
}
hooks.start.push(() => { if (!agOn()) agLoad(); });
// Off the view, once a minute: the nav's count. While it shows, its own timer asks (agWatch).
const AG_BACKGROUND = 60e3;
hooks.refresh.push(() => { if (!agOn() && Date.now() - (ag.at ?? 0) >= AG_BACKGROUND) agLoad(); });
hooks.readerClosed.push(() => { if (agOn()) agLoad(); });

// Running in the nav; stuck, quietly, when nothing runs. Narrowed to the nav's switch (orgs.js) when it's on a group.
function agNavCount() {
	const d = ag.data;
	if (!d) return;
	const n = (list) => (list ?? []).filter((x) => inGroup(x.item.project)).length;
	const running = n(d.running.filter((x) => x.run && !x.run.ended_at)), stuck = n(d.stuck);
	if (running) navCount("agents", running, "running");
	else navCount("agents", stuck ? stuck : "", stuck ? "stuck" : undefined);
}
onScope(() => { agNavCount(); if (agOn()) agRender(); });

/* ---------- Drawing ---------- */
// The project picked here, else every project the nav's switch shows (orgs.js).
const agIn = (x) => (ag.project ? x.item.project === ag.project : inGroup(x.item.project));
function agView() {
	const d = ag.data;
	const pick = (list) => (list ?? []).filter(agIn);
	const stuck = pick(d?.stuck).sort((a, b) => AG_STUCK_ORDER.indexOf(a.reason) - AG_STUCK_ORDER.indexOf(b.reason));
	const active = pick(d?.running);
	const live = (x) => x.run && !x.run.ended_at;
	return { running: active.filter(live), recent: active.filter((x) => !live(x)), quiet: pick(d?.quiet), blocked: pick(d?.blocked),
		ready: pick(d?.ready), lost: pick(d?.lost), stuck, waits: pick(d?.waits_on_you), finished: pick(d?.finished) };
}
// Branches that merge into the main branch without conflicts, and may get a merge run now.
const agClean = (v = agView()) => v.ready.filter((x) => x.diff?.clean === true && x.land.allowed);
// The order J and K follow in the reader: the lanes left to right (as many as they show), then Finished.
// Fewer on a phone, where the lanes stack.
const agShown = (lane, list) => (ag.all.has(lane) ? list : list.slice(0, matchMedia("(max-width: 760px)").matches ? 3 : AG_SHOWN));
const agOrder = () => {
	const v = agView();
	const cards = ["running", "recent", "quiet", "waits", "stuck", "blocked", "ready", "lost"].flatMap((k) => agShown(k, v[k]));
	return [...new Set([...cards, ...v.finished].flatMap((x) => [x.item.id, ...(x.also ?? []).map((i) => i.id)]))];
};

const agRef = (i) => `<span class="ag-ref">wb-${esc(i.ref)}</span>`;
// Each bit carries the dot before it, so a line that wraps starts with a bit, not a dot (agents.css clips it).
const agMeta = (...bits) => `<div class="ag-meta"><div class="ag-bits">${bits.filter(Boolean).map((b) => `<span class="ag-bit">${b}</span>`).join("")}</div></div>`;
const agBranch = (b) => (b ? `<span class="ag-branch" title="${esc(b)}">${esc(b)}</span>` : "");
// A member's device steers no agent (the board refuses it: access.ts): no button for it. They start one (run, on the
// cloud board, on their own computer) and stop their own (agRunningCard).
const AG_STEERS = ["land", "ask", "again", "landclean"];
const agBtn = (act, id, label, { primary = false, why = "", title = "" } = {}) => MEMBER && AG_STEERS.includes(act) ? "" :
	`<button type="button" class="${primary ? "primary" : "ghost"} sm" data-act="${act}" data-id="${id}"${why ? ` disabled title="${esc(why)}"` : title ? ` title="${esc(title)}"` : ""}>${esc(label)}</button>`;
const agCard = (x, cls, body) => `<div class="ag-card ${cls}" role="option" tabindex="0" aria-selected="false" data-id="${x.item.id}" data-ref="${esc(x.item.ref)}">${body}</div>`;
// A member wrote or changed it: nothing starts an agent on it by itself until the owner says OK (in the item).
const agTitle = (i) => `<div class="ag-title">${esc(i.title)}</div>${i.member_touched && OWNER ? `<div class="ag-member">${esc(i.member_touched)} edited this item. Only you can start an agent on it.</div>` : ""}`;

function agOrigin(x) {
	const i = x.item, r = x.run;
	const provider = ({ claude: "Claude Code", codex: "Codex", dsh: "DeepSeek" })[i.session_provider || r?.provider];
	const device = i.session_device || r?.computer;
	return agMeta(esc(provider || (r ? "Board run" : "External session")), device && esc(device), r?.uses && esc(r.uses));
}
function agUpdateCard(x) {
	const i = x.item, b = x.blocker;
	const type = x.reason === "quiet" ? "quiet" : x.reason === "waits-on-you" ? "waits" : x.reason === "blocked" ? "blocked" : "recent";
	const state = { quiet: "Quiet", waits: b?.kind === "check" ? "Waiting for your check" : "Waiting for you", blocked: "Blocked", recent: "Recent activity" }[type];
	const last = x.since || i.alive_at || i.updated_at;
	const text = b?.title || x.note || (type === "quiet" ? "Activity unconfirmed" : x.why);
	const label = i.needs_review ? "Review withdrawn answer" : b ? "Open " + (b.kind || "blocker") : "View last update";
	return agCard(x, `is-${type}`, `<div class="ag-status">${state} · Last update ${esc(ago(last))}</div>
		${agTitle(i)}${agMeta(esc(projectName(i.project)), agBranch(i.branch))}${agOrigin(x)}
		${text ? `<div class="ag-update">${esc(text)}</div>` : ""}
		<div class="ag-acts">${agBtn("open", b?.id || i.id, label, { primary: type === "quiet" })}</div>`);
}
function agRunningCard(x) {
	const i = x.item, r = x.run;
	const ev = x.event;
	const said = ev ? (ev.kind === "tool" ? (ev.tool?.startsWith("mcp__wb__") ? ev.text.replace(/^mcp__wb__/, "wb ") : ev.text) : ev.text) : x.note;
	const live = r && !r.ended_at;
	const desk = r?.desktop || i.desktop;
	const acts = [
		live && (!MEMBER || r.person === ME) ? agBtn("stop", r.id, r.status === "stopped" || ag.busy.has(`stop:${r.id}`) ? "Stopping…" : "Stop", { why: r.status === "stopped" ? "Waiting for the computer to confirm." : "" }) : "",
		desk ? `<a class="ghost sm btn" href="${esc(desk)}" data-act="desktop" title="Opens the session in Claude Desktop">Open in Claude Desktop</a>` : "",
		agBtn("open", i.id, i.needs_review ? "Review withdrawn answer" : "Open"),
	].join("");
	return agCard(x, "is-running", `<div class="ag-status">${r?.status === "stopped" ? "Stop requested" : "Running"} · Last update ${esc(ago(ev?.at || i.alive_at || x.started_at))}</div>${agTitle(i)}${agOrigin(x)}
		${agMeta(esc(projectName(i.project)), agRef(i), agBranch(x.branch), `<span class="ag-live" title="${live ? "Started by Workbench" : "This agent contacted Workbench in the last few minutes"}"><span class="ag-dot" aria-hidden="true"></span>${esc(took(x.started_at))}</span>`, r?.kind === "land" ? "merging" : r?.kind === "explain" ? "explaining" : "")}
		${said ? `<div class="ag-said${ev?.kind === "tool" ? " is-tool" : ""}" title="${esc(said)}">${esc(said)}</div>` : ""}
		<div class="ag-acts">${acts}</div>`);
}
function agPr(pr) {
	if (!pr) return "";
	const st = pr.state === "MERGED" ? "done" : pr.checks === "failing" ? "failed" : pr.state === "OPEN" ? "" : "";
	const words = `PR #${pr.number} ${pr.state === "OPEN" ? (pr.draft ? "draft" : pr.checks === "failing" ? "checks failing" : pr.checks === "pending" ? "checks running" : pr.checks === "passing" ? "checks passed" : "open") : pr.state.toLowerCase()}`;
	return pr.url ? `<a class="ag-pr" href="${esc(pr.url)}" target="_blank" rel="noreferrer" data-act="link">${chip(words, st)}</a>` : chip(words, st);
}
const agNum = (n) => Number(n).toLocaleString("en-GB");
// What the branch changes, in one quiet line: files, lines, the last commit.
function agDiffLine(d) {
	if (!d) return "";
	const lines = `<span class="ag-plus">+${agNum(d.added)}</span> <span class="ag-minus">−${agNum(d.removed)}</span>`;
	const text = `${d.files} file${d.files === 1 ? "" : "s"} ${lines}${d.last ? ` · ${esc(d.last)}` : ""}`;
	return `<div class="ag-diff" title="${esc(`${d.files} files changed, ${d.added} lines added, ${d.removed} removed${d.last ? `. Last commit: ${d.last}` : ""}`)}">${text}</div>`;
}
// How an item that's still open reads; one an agent is on says that instead.
const AG_STILL = { todo: "still queued", doing: "still marked as in progress", waiting: "still on hold" };
const agStill = (i) => (i.alive ? chip("agent active", "running") : i.status === "done" ? "" : chip(AG_STILL[i.status] ?? i.status, "stuck"));
const agBranchKey = (x) => `${x.item.project}:${x.branch}`;
// The other items on a card's branch, a line each that opens the item: the open ones first, since the branch waits for them.
function agAlso(x) {
	const list = [...(x.also ?? [])].sort((a, b) => Number(!!agStill(b)) - Number(!!agStill(a)));
	if (!list.length) return "";
	const shown = list.length > AG_ALSO && !ag.unfolded.has(agBranchKey(x)) ? list.slice(0, AG_ALSO) : list;
	const more = list.length - shown.length;
	return `<div class="ag-also">${shown.map((i) => `<button type="button" class="ag-also-i" data-act="open" data-id="${i.id}" title="${esc(i.title)}"><span>${esc(i.title)}</span>${agStill(i)}</button>`).join("")}${more ? `<button type="button" class="ag-more" data-act="also" data-id="${x.item.id}">and ${more} more</button>` : ""}</div>`;
}
// What Mark finished closes on a card: its open items whose work is on the branch, with nobody on them (agents.ts: `open`).
const agLeft = (x) => [...(x.open ? [{ ...x.item, open: x.open }] : []), ...(x.also ?? []).filter((i) => i.open)];
// A branch: every item on it, what it changes, and one Merge it. With work still marked open, Mark finished comes first:
// closed, the card is an ordinary one, or gone when the work is in the main branch already.
function agReadyCard(x) {
	const i = x.item, left = agLeft(x), main = x.base || "main";
	const merging = ag.busy.has(`land:${i.id}`), saving = ag.busy.has(`finish:${i.id}`);
	const landed = left.every((l) => l.open.state === "in-main");
	const n = `${x.ahead} commit${x.ahead === 1 ? "" : "s"}`;
	// A branch git can't find on this computer is "not known", never merged (agents.ts: unknown).
	const what = x.open ? (x.open.state === "in-main" ? `in ${main} already` : `${n} not merged`) : x.unknown || (x.ahead == null ? "not merged" : `${n} ahead`);
	const conflicts = x.diff?.clean === false ? chip(`conflicts with ${main}`, "failed") : "";
	const held = !x.open && x.also.some((o) => agStill(o));
	const acts = [
		left.length ? agBtn("finish", i.id, saving ? "Saving…" : `Mark ${left.length > 1 ? `${left.length} ` : ""}${landed ? "done" : "finished"}`, {
			primary: true, why: saving ? "Saving…" : "",
			title: landed ? `Close ${left.length > 1 ? "these items" : "this item"}. The changes are already in the main branch.` : `Mark ${left.length > 1 ? "these items" : "this item"} as finished. You can merge ${x.branch} later.`,
		}) : "",
		x.open ? "" : agBtn("land", i.id, merging ? "Starting…" : "Merge it", { primary: !left.length, why: merging ? "Starting…" : x.land.why, title: `An agent merges ${x.branch} into ${x.base || "the main branch"} by the project's own rules` }),
		agBtn("open", i.id, x.open ? "Open" : "See the note"),
	].join("");
	return agCard(x, `is-ready${x.open ? " is-open" : ""}`, `${agTitle(i)}${agAlso(x)}
		${agMeta(esc(projectName(i.project)), agBranch(x.branch), esc(what), x.open ? agStill(i) : "", conflicts, agPr(x.pr))}
		${x.open?.state === "in-main" ? `<div class="ag-diff" title="${esc(x.open.found)}">${esc(x.open.found)}</div>` : agDiffLine(x.diff)}
		${x.outcome && !x.diff && !x.open ? `<div class="ag-said" title="${esc(x.outcome)}">${esc(x.outcome)}</div>` : ""}
		${held ? `<div class="ag-held">${esc(x.land.why)}</div>` : ""}
		<div class="ag-acts">${acts}</div>`);
}
// The branch is missing and delivery remains unverified.
function agLostCard(x) {
	const i = x.item;
	const busy = ag.busy.has(`ask:${i.id}`) || ag.busy.has(`drop:${i.id}`);
	const it = x.also.length ? "these items" : "this item";
	return agCard(x, "is-lost", `${agTitle(i)}${agAlso(x)}
		${agMeta(esc(projectName(i.project)), agRef(i), agBranch(x.branch))}
		<div class="ag-acts">${agBtn("ask", i.id, ag.busy.has(`ask:${i.id}`) ? "Asking…" : "Ask the agent", { why: busy ? "…" : "", title: `Return ${it} to the agent’s queue and ask where the changes are.` })}${agBtn("drop", i.id, x.also.length ? `Drop ${x.also.length + 1}` : "Drop", { why: busy ? "…" : "" })}${agBtn("open", i.id, "Open")}</div>`);
}
const AG_FAILED = new Set(["failed", "land-failed"]);
function agStuckCard(x) {
	const i = x.item, st = AG_FAILED.has(x.reason) ? "failed" : "stuck";
	const busy = ag.busy.has(`again:${i.id}`);
	const label = x.again.kind === "land" ? "Merge it again" : "Run again";
	const act = x.again.allowed
		? agBtn(x.again.kind === "land" ? "land" : "run", i.id, busy ? "Starting…" : label, { why: busy ? "Starting…" : "" })
		: x.again.why ? `<span class="ag-why-not" title="${esc(x.again.why)}">${esc(x.again.why)}</span>` : "";
	return agCard(x, `is-${st}`, `<div class="ag-status">Needs recovery · ${esc(ago(x.since))}</div>${agTitle(i)}${agOrigin(x)}${agAlso(x)}
		${agMeta(esc(projectName(i.project)), agRef(i), `<span class="ag-why st-${st}">${esc(x.why)}</span>`)}
		<div class="ag-acts">${i.needs_review ? "" : act}${agBtn("open", i.id, i.needs_review ? "Review withdrawn answer" : "Open")}</div>`);
}
function agLogRow(x) {
	const i = x.item;
	const merged = x.merged === true ? chip("merged", "done") : x.merged === false ? chip("not merged") : x.branch ? chip("unverified") : "";
	return `<div class="ag-logrow${x.pics?.length ? " has-pics" : ""}" role="option" tabindex="0" aria-selected="false" data-id="${i.id}" data-ref="${esc(i.ref)}">
		<span class="ag-when" title="${esc(when(x.done_at))}">${esc(when(x.done_at))}</span><span class="ag-proj">${esc(projectName(i.project))}</span>
		<span class="ag-what"><span class="ag-t">${esc(i.title)}</span>${x.outcome ? `<span class="ag-note" title="${esc(x.outcome)}">${esc(x.outcome)}</span>` : ""}
		${i.revision || i.merge_target ? `<span class="ag-note">${esc([i.revision?.slice(0, 12), i.merge_target && "Target " + i.merge_target].filter(Boolean).join(" · "))}</span>` : ""}
		${i.verification ? `<span class="ag-note">Checks · ${esc(i.verification)}</span>` : ""}
		${i.remaining ? `<span class="ag-note">Remaining · ${esc(i.remaining)}</span>` : ""}</span>${picThumb(x.pics)}<span class="ag-m">${merged}</span></div>`;
}

function agFilters() {
	const d = ag.data;
	const slugs = new Set(["running", "quiet", "blocked", "ready", "lost", "stuck", "waits_on_you", "finished"].flatMap((k) => (d?.[k] ?? []).map((x) => x.item.project)));
	const list = state.projects.filter((p) => (slugs.has(p.slug) && inGroup(p.slug)) || p.slug === ag.project);
	if (!list.length) return "";
	const one = (slug, label) => `<option value="${esc(slug)}"${ag.project === slug ? " selected" : ""}>${esc(label)}</option>`;
	return [one("", "All projects"), ...list.map((p) => one(p.slug, p.name))].join("");
}

function agRender() {
	const d = ag.data;
	if (!d) return;
	ag.renderMinute = Math.floor(Date.now() / 60000);
	const v = agView();
	const jobs = typeof jobsRunning === "function" ? jobsRunning() : 0;
	const since = new Date(ag.since || Date.now() - 86400e3);
	const sinceWords = ag.fromVisit && Date.now() - since.getTime() < 86400e3 - 60e3 ? `since ${when(since)}` : "in the last day";
	const activity = [...v.running, ...v.recent, ...v.quiet];
	const attention = [...v.waits, ...v.stuck, ...v.blocked];
	const summary = [`${v.running.length} running`, v.recent.length && `${v.recent.length} recently active`, v.quiet.length && `${v.quiet.length} quiet`,
		attention.length && `${attention.length} need${attention.length === 1 ? "s" : ""} attention`, v.ready.length && `${v.ready.length} awaiting merge`, `${v.finished.length} finished ${sinceWords}`];
	paint(agEl.querySelector(".ag-counts"), esc(summary.filter(Boolean).join(" · ")) + (jobs ? ` · <a href="#jobs">${jobs} job${jobs === 1 ? "" : "s"}</a>` : ""));
	const pick = agEl.querySelector(".ag-filters");
	paint(pick, agFilters());
	pick.hidden = !pick.options.length;
	const lim = agEl.querySelector(".ag-limits");
	const warnings = d.limits.filter((message) => {
		const project = state.projects.find((p) => message.startsWith(p.slug + ": "));
		return !project || (ag.project ? project.slug === ag.project : inGroup(project.slug));
	});
	lim.hidden = !warnings.length;
	if (lim.hidden) lim.open = false;
	lim.querySelector("summary").textContent = `Merge status incomplete · ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`;
	paint(lim.querySelector("div"), warnings.map((l) => `<p>${esc(l)}</p>`).join(""));
	// Only the heading signals the change from idle to running.
	agEl.querySelector('[data-lane="running"] h2 .ag-dot').classList.toggle("idle", !v.running.length);
	for (const [lane, list] of Object.entries({ running: activity, ready: [...v.ready, ...v.lost], attention })) {
		const h = agEl.querySelector(`[data-lane="${lane}"] h2 i`);
		h.textContent = list.length || "";
	}
	agEl.querySelector(".ag-log h2 i").textContent = v.finished.length || "";
	const checked = agEl.querySelector(".ag-git");
	checked.hidden = !d.git_checked_at && !d.git_stale;
	checked.textContent = d.git_stale ? "Git status is out of date" : d.git_checked_at ? `Git checked · ${ago(d.git_checked_at)}` : "";
	// Land the clean ones: a merge run each (the limits apply; agAct says how many started).
	const clean = agClean(v);
	paint(agEl.querySelector('[data-lane="ready"] .ag-h-act'), clean.length
		&& !MEMBER ? `<button type="button" class="ghost sm" data-act="landclean"${ag.busy.has("landclean") ? " disabled" : ""} title="Start a merge for each branch that has no conflicts with the main branch">${ag.busy.has("landclean") ? "Starting…" : `Merge ${clean.length} branch${clean.length === 1 ? "" : "es"}`}</button>` : "");
	const lostBox = agEl.querySelector(".ag-lost");
	lostBox.hidden = !v.lost.length;
	lostBox.querySelector("h3 i").textContent = v.lost.length || "";
	paint(agEl.querySelector(".ag-log h2 span"), esc(`Finished ${sinceWords}`));
	const empty = {
		running: ["No active assignments", ""],
		ready: ["No branches waiting to merge", ""],
		stuck: ["No work needs attention", ""],
	};
	const draw = (el, list, card, [title, text], lane) => {
		if (!list.length) return keyedList(el, [{ empty: true }], () => "empty", () => emptyState(title, text));
		const shown = lane ? agShown(lane, list) : list;
		const more = shown.length < list.length ? [{ more: list.length - shown.length }] : [];
		keyedList(el, [...shown, ...more], (x) => (x.more ? "more" : `${x.item.id}`), (x) =>
			x.more ? `<button type="button" class="ag-more" data-act="more" data-lane="${lane}">Show ${x.more} more</button>` : card(x));
	};
	for (const lane of ["recent", "quiet", "waits", "blocked"]) {
		const el = agLane(lane);
		el.parentElement.hidden = !v[lane].length;
		if (v[lane].length) draw(el, v[lane], agUpdateCard, [], lane);
	}
	for (const [lane, card, hasContent] of [["running", agRunningCard, activity.length], ["ready", agReadyCard, v.lost.length || warnings.length || d.git_stale], ["stuck", agStuckCard, attention.length]]) {
		const el = agLane(lane);
		el.hidden = !!hasContent && !v[lane].length;
		if (!el.hidden) draw(el, v[lane], card, empty[lane], lane);
	}
	if (v.lost.length) draw(lostBox.querySelector(".ag-list"), v.lost, agLostCard, ["", ""], "lost");
	draw(agEl.querySelector(".ag-log .ag-list"), v.finished, agLogRow, [`Nothing finished ${sinceWords}`, ""]);
}

/* ---------- Acting ---------- */
async function agAct(key, call, ok) {
	ag.busy.add(key);
	agRender();
	try {
		await call();
		if (ok) toast(ok);
	} catch (e) {
		toast(e.message);
	} finally {
		ag.busy.delete(key);
		await Promise.all([agLoad(), typeof runsLoad === "function" ? runsLoad() : null]);
		agRender();
	}
}
agEl.addEventListener("click", async (e) => {
	const b = e.target.closest("[data-act]");
	if (b) {
		const act = b.dataset.act, id = Number(b.dataset.id);
		if (act === "desktop" || act === "link") return; // the link opens by itself
		e.stopPropagation();
		if (act === "refresh") return agLoad();
		if (act === "open") return agOpen(id);
		if (act === "also") {
			const x = ["ready", "lost", "stuck"].flatMap((k) => ag.data?.[k] ?? []).find((c) => c.also?.length && c.item.id === id);
			if (x) ag.unfolded.add(agBranchKey(x));
			return agRender();
		}
		if (act === "more") { ag.all.add(b.dataset.lane); return agRender(); }
		if (act === "stop") {
			if (!(await confirmIn(b, { text: "Stop this agent and all the processes it started?", yes: "Stop", danger: true }))) return;
			return agAct(`stop:${id}`, () => stopAgent(id));
		}
		if (act === "land") {
			const again = !!b.closest(".is-failed, .is-stuck");
			return agAct(again ? `again:${id}` : `land:${id}`, () => api(`/api/items/${id}/land`, { method: "POST", body: "{}" }), "An agent is merging it");
		}
		if (act === "run") return agAct(`again:${id}`, () => sendItem(id), "The agent is on it");
		if (act === "landclean") return agLandClean(b);
		if (act === "ask") return agAsk(id);
		if (act === "drop") return agDrop(b, id);
		if (act === "finish") return agFinish(b, id);
		return;
	}
	const card = e.target.closest("[data-id][role=option]");
	if (card && !e.target.closest("a")) agOpen(Number(card.dataset.id));
});
agEl.addEventListener("change", (e) => {
	const pick = e.target.closest("select.ag-filters");
	if (pick) go(pick.value ? `#agents/${encodeURIComponent(pick.value)}` : "#agents");
});
agEl.addEventListener("keydown", (e) => {
	const card = e.target.closest?.("[role=option][data-id]");
	if (!card || e.target !== card) return;
	if (e.key === "Enter" || e.key === " ") { e.preventDefault(); agOpen(Number(card.dataset.id)); }
});
const agOpen = (id) => openItemById(id, { list: agOrder }).catch((err) => toast(err.message));

// Lost: Ask the agent (a note, and back on its to-do: the board's own note and status writes), or Drop, for every item
// that was on the branch. Outside the click handler, whose `act` is the button's.
function agAsk(id) {
	const x = ag.data?.lost?.find((l) => l.item.id === id);
	if (!x) return;
	const items = [x.item, ...x.also];
	const text = (i) => `This computer cannot find ${x.branch} or confirm delivery of wb-${i.ref} into ${x.base || "the main branch"}. Check the repository and report the revision or pull request before repeating any work.`;
	return agAct(`ask:${id}`, async () => {
		for (const i of items) { await act.note(i.id, text(i)); await act.update(i.id, { status: "todo" }); }
	}, items.length > 1 ? `Returned ${items.length} items to the agent’s queue` : "Returned this item to the agent’s queue");
}
// Mark finished: the card's open items are done. The branch still to merge, the card stays with Merge it; in the main
// branch already, it leaves.
async function agFinish(b, id) {
	const x = ag.data?.ready?.find((r) => r.item.id === id);
	const left = x ? agLeft(x) : [];
	if (!left.length) return;
	if (left.length > 1 && !(await confirmIn(b, { text: `Mark these ${left.length} items finished?\n\n${left.map((i) => `• ${i.title}`).join("\n")}`, yes: "Mark finished" }))) return;
	const text = (o) => (o.state === "in-main" ? `Marked as done. The changes are in ${x.base || "the main branch"} (${o.found}).` : `Marked as finished. The changes on ${x.branch} are ready for review before merging.`);
	return agAct(`finish:${id}`, async () => {
		for (const i of left) { await act.note(i.id, text(i.open)); await act.done(i.id); }
	}, left.every((i) => i.open.state === "in-main") ? "Done" : "Marked as finished. The branch still needs to be merged.");
}
async function agDrop(b, id) {
	const x = ag.data?.lost?.find((l) => l.item.id === id);
	if (!x) return;
	const items = [x.item, ...x.also];
	const text = items.length > 1 ? `Drop these ${items.length} items? Workbench couldn’t verify that the changes were merged.\n\n${items.map((i) => `• ${i.title}`).join("\n")}` : "Drop this item? Workbench couldn’t verify that the changes were merged.";
	if (!(await confirmIn(b, { text, yes: items.length > 1 ? `Drop ${items.length}` : "Drop", danger: true }))) return;
	return agAct(`drop:${id}`, async () => { for (const i of items) await act.drop(i.id); }, "Dropped");
}

// Land N clean: one merge run per branch that merges cleanly, the existing Merge it (POST /api/items/:id/land), one
// after another; a limit (at once, per day, the cost cap) stops it, and the rest wait for a free slot.
async function agLandClean(b) {
	const list = agClean();
	if (!list.length) return;
	const names = list.map((x) => `• ${x.item.title}${x.also.length ? ` and ${x.also.length} more` : ""} (${x.branch})`).join("\n");
	const ok = await confirmIn(b, { text: `Start a merge run for ${list.length === 1 ? "this branch" : `these ${list.length} branches`}? Agents will follow each project’s merge rules and run its checks.\n\n${names}`, yes: `Merge ${list.length} branch${list.length === 1 ? "" : "es"}` });
	if (!ok) return;
	let started = 0, stop = "";
	await agAct("landclean", async () => {
		for (const x of list) {
			try {
				await api(`/api/items/${x.item.id}/land`, { method: "POST", body: "{}" });
				started++;
			} catch (e) {
				// A limit: the rest wait. Anything else is this one's own reason: the next one goes on.
				if (/Settings → Agents|doesn't start agents/.test(e.message)) { stop = e.message; break; }
				stop ||= e.message;
			}
		}
	});
	const rest = list.length - started;
	toast(!rest ? `${started} merge run${started === 1 ? "" : "s"} started` : `${started} of ${list.length} merge runs started. ${rest === 1 ? "One waits" : `${rest} wait`} for a free slot: ${stop}`);
}

// The reader of an item waiting to be merged: everything its branch changes (GET /api/items/:id/diff), asked once per change.
const agDiffs = new Map();
hooks.readerDoc.push({
	slot: "action",
	html(i, r) {
		if (!i.id || r.compose || !["done", ...OPEN].includes(i.status) || !i.branch || i.owner !== "agent") return "";
		// Only for what waits to be merged: opened straight from a link, the Agents place's answer comes first.
		if (!ag.data) { agLoad().then(() => ag.data && r.render()); return ""; }
		const card = ag.data.ready?.find((x) => x.item.id === i.id || x.also.some((a) => a.id === i.id));
		if (!card) return "";
		// This item's own: open work nobody is on, whichever item the card is headed by.
		const open = agLeft(card).find((l) => l.id === i.id)?.open;
		// In the main branch already, the item just not closed: said in a line, with nothing left to show of the branch.
		if (open?.state === "in-main")
			return `<div class="ag-files"><span class="rd-label">In ${esc(card.base || "the main branch")} already</span><p class="rd-muted">${esc(open.found)}. The item is ${esc(AG_STILL[i.status] ?? i.status)}. Select Done to close it.</p></div>`;
		const key = `${i.id}:${i.branch}:${i.updated_at}`;
		const d = agDiffs.get(key);
		if (d === undefined) {
			agDiffs.set(key, null);
			api(`/api/items/${i.id}/diff`).then((data) => { agDiffs.set(key, data); r.render(); }).catch((e) => { agDiffs.set(key, { error: e.message }); r.render(); });
		}
		const head = `<span class="rd-label">Waiting to be merged · changes on <code>${esc(i.branch)}</code></span>${open ? `<p class="rd-muted">The item is ${esc(AG_STILL[i.status] ?? i.status)}. No agent is working on it. If the work is complete, select Done. You can merge the branch later.</p>` : ""}`;
		if (!d) return `<div class="ag-files">${head}<p class="rd-muted">Loading…</p></div>`;
		if (d.error) return `<div class="ag-files">${head}<p class="rd-muted">${esc(d.error)}</p></div>`;
		const n = (v) => (v == null ? "bin" : agNum(v));
		const rows = d.files.map((f) => `<li><span class="ag-f-path" title="${esc(f.path)}">${esc(f.path)}</span><span class="ag-plus">+${n(f.added)}</span><span class="ag-minus">−${n(f.removed)}</span></li>`).join("");
		const sum = `${d.commits.length} commit${d.commits.length === 1 ? "" : "s"} ahead of ${esc(d.base)} · ${d.files.length} file${d.files.length === 1 ? "" : "s"} · <span class="ag-plus">+${agNum(d.added)}</span> <span class="ag-minus">−${agNum(d.removed)}</span>`;
		return `<div class="ag-files">${head}<p class="rd-muted">${sum}</p>${rows ? `<ul class="ag-f-list">${rows}</ul>` : ""}</div>`;
	},
});

/* ---------- The view ---------- */
defineView({
	name: "agents",
	el: agEl,
	match: (h) => {
		const m = h.match(/^#agents(?:\/([^/]+))?$/);
		return m ? { project: m[1] ? decodeURIComponent(m[1]) : "" } : null;
	},
	title: (p) => (p?.project ? `Agents · ${projectName(p.project)}` : "Agents"),
	nav: "agents",
	entry: { label: "Agents", order: 20, icon: '<rect x="2.25" y="3" width="11.5" height="9.5" rx="1.75"/><path d="m5 6.25 2 1.75-2 1.75M8.5 9.75h2.5"/>' },
	show(params, { from }) {
		ag.project = params.project || "";
		// A new visit (not a project picked in the view): Finished starts from the last one.
		if (from !== "agents" || !ag.since) ag.since = agSince();
		if (ag.data) agRender();
		// The first answer can take a few seconds (git and pull requests are read once, then kept).
		else for (const el of agEl.querySelectorAll(".ag-list")) if (!el.children.length) el.innerHTML = `<p class="ag-loading">Loading…</p>`;
		agLoad();
		agWatch();
		if (from !== "agents") cascade(agEl, ".ag-card .ag-title", 15, 0);
	},
	hide() {
		clearTimeout(ag.timer);
		localSet("agents.last", String(Date.now()));
	},
});
