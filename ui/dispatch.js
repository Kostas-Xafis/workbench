/* ---------- Answer & send: agents the board starts (dispatch.ts) ---------- */
// Run on an agent's to-do, and "resume the agent" with an answer or an objection (ui/answer.js, { send: true }): the
// board starts Claude Code headless in the project's folder on that item. A project's page has Run on its rows
// (project.js), Agents shows what runs (agents.js); the reader shows its output live, Stop, and afterwards how it
// went, what it cost and how to continue the session.
// Settings → Agents turns it on and holds the limits.
// The calls below don't touch the page, so any view can use them: canSend(item),
// sendWhy(item), sendItem(id), stopAgent(runId).
// What the reader (ui/reader.js) asks of this file, its whole contract:
//   runPanel(item) → HTML: the run box for the item ("" for none): its runs, what the agent did, the controls.
//   wireRunPanel(el, item): `el` holds runPanel's HTML; its clicks and, while a run is live, what it does every 2 s,
//     drawn into `el` (with el._html kept in step) until `el` leaves the page or is wired again.
//   runLive(item) → boolean: a run is going, so the reader puts the box near the top.
//   canResume(item) → boolean: the "resume the agent" tick shows next to Answer and Object (a fresh agent).
//   canContinue(item) → boolean, continueAgent(item, text) → item: the reply box's "send to the agent" tick, and
//     sending a note that way (the agent carries on in its session). The conversation is that one box.
// It calls readerRefresh(itemId) when a run starts, ends or is stopped, and readerTellAgent(itemId) for the panel's
// "Tell the agent…" (the reader turns the tick on and puts you in its reply box).

const runs = { info: null, byItem: new Map(), timer: 0, fast: 0, test: null, testing: false, panel: null };
const RUN_ASKS = ["decision", "review", "notice"];
const runSummary = (info) => [info?.active ?? [], info?.runs?.[0] ?? null, info?.starts ?? null];

async function runsLoad() {
	try {
		const info = await api("/api/runs");
		const changed = info !== runs.info && !sameAnswer(runSummary(info), runSummary(runs.info));
		runs.info = info;
		// The newest run per item: the ones still going first.
		runs.byItem = new Map();
		for (const r of [...info.active, ...info.runs]) if (!runs.byItem.has(r.item_id)) runs.byItem.set(r.item_id, r);
		if (changed) {
			redraw();
			if (settings.tab === "agents" && !$("#settings-view").hidden) renderSettings();
		}
		permStripRender();
	} catch {}
	runsWatch();
}
// While an agent runs, look every 3 s (the board's own poll is every 10 s and pauses while a dialog is open).
function runsWatch() {
	clearTimeout(runs.fast);
	if (!runs.info?.running) return;
	runs.fast = setTimeout(() => { if (document.visibilityState === "visible") runsLoad(); else runsWatch(); }, 3000);
}
hooks.start.push(runsLoad);
hooks.refresh.push(runsLoad);

/* The calls. */
const runActive = (id) => { const r = runs.byItem.get(Number(id)); return r && !r.ended_at ? r : null; };
/** How an item would be sent: "run" (an agent's to-do), "answer" (an ask of yours, answered first), or "". */
function sendKind(i) {
	if (!i || i.needs_review || i.waiting_on || i.assigned || !OPEN.includes(i.status)) return "";
	if (i.owner === "kostas") return RUN_ASKS.includes(i.kind) ? "answer" : "";
	return i.status === "todo" && i.kind !== "idea" ? "run" : "";
}
/** Run with an agent applies (dispatch.ts takes): one of yours an agent can work, or an idea, which becomes a task
 * on the way. A check or a setup step is yours alone, and an ask is answered. */
const TAKE_KINDS = ["task", "bug", "idea"];
const takesItem = (i) => (i.owner === "kostas" ? TAKE_KINDS.includes(i.kind) : i.kind === "idea");
/** Why it can't be sent now, in words; '' when it can. */
function sendWhy(i) {
	const info = runs.info;
	if (!info) return "Loading…";
	if (!info.on) return "The board doesn't start agents: turn it on in Settings → Agents.";
	if (!info.allowed) return info.why || "Agents start only from this computer.";
	if (!sendKind(i)) return i.owner === "agent" && i.status === "doing" ? "It's being worked on already." : "Only an agent's to-do, or a decision, review or notice you answer.";
	if (!info.folders.includes(i.project)) return CLOUD ? "No computer that's online has its project's folder (Settings → Projects)." : "Its project has no folder on this computer (Settings → Projects).";
	if (runActive(i.id)) return "An agent is on it already.";
	if (info.limited) return info.why;
	return "";
}
/** Sending is on and allowed from here, the item can be sent, and no limit is hit. */
const canSend = (i) => !sendWhy(i);
/**
 * POST /api/runs, asking which computer when the board asks (the cloud board: the starter has more than one of their
 * own computers with the project, and didn't press it on one of them). Cancelled: the error stands.
 */
async function startOnComputer(body) {
	try {
		return await api("/api/runs", { method: "POST", body: JSON.stringify(body) });
	} catch (e) {
		const list = e.data?.computers;
		if (!Array.isArray(list) || !list.length || body.computer) throw e;
		const computer = await pickIn("Which of your computers runs it?", list.map((c) => ({ value: c.device, label: c.name })));
		if (!computer) throw new Error("Not started: no computer picked.");
		return api("/api/runs", { method: "POST", body: JSON.stringify({ ...body, computer }) });
	}
}
async function runAfter(id, body) {
	touched(id);
	const res = await startOnComputer({ item: Number(id), ...body });
	await Promise.all([loadItems(), loadProjects(), runsLoad()]);
	refreshReport();
	return res;
}
/** Starts an agent on an agent's to-do. Returns { run, item }. (Answering and starting: act.answer and act.object
 * with { send: true }, ui/answer.js.) */
const sendItem = (id) => runAfter(id, {});
/** Stops a run: the agent and everything it started. */
async function stopAgent(runId) {
	const r = await api(`/api/runs/${runId}/stop`, { method: "POST", body: "{}" });
	toast(r.ended_at ? (r.status === "stopped" ? "Stopped" : "The run already ended") : "Stop requested. Waiting for the computer to confirm.");
	await runsLoad();
	return r;
}

/** Move to Claude Desktop: stops the run here (as Stop), marked moved, then opens its session in Claude Desktop on this
 * device (the claude:// link imports it). Returns the run. */
async function moveAgent(runId) {
	const r = await api(`/api/runs/${runId}/move`, { method: "POST", body: "{}" });
	if (r.desktop) {
		const a = document.createElement("a");
		a.href = r.desktop;
		a.click();
	}
	await runsLoad();
	return r;
}

/* Words and bits shared by the reader and Settings. */
const RUN_WORD = { running: "running", done: "done", failed: "failed", stopped: "stopped" };
const stoppingRun = (r) => r?.status === "stopped" && !r.ended_at;
const runWord = (r) => stoppingRun(r) ? "stop requested" : r.moved ? "moved to Desktop" : r.incomplete ? "unfinished" : RUN_WORD[r.status];

/* What runs start with: a model, an effort, a permission mode (dispatch.ts Choices). Settings → Agents has the board's;
   an item can have its own (the reader's choice line), and wb run --model … one run's. */
const CH_MODEL = [["fable", "Fable"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
const CH_EFFORT = [["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "extra high"], ["max", "max"]];
const CH_MODE = [["auto", "Auto"], ["acceptEdits", "Accept edits"], ["plan", "Plan only"], ["dontAsk", "Don't ask"], ["bypassPermissions", "Bypass permissions"]];
const CH_LISTS = { model: CH_MODEL, effort: CH_EFFORT, mode: CH_MODE };
const chWord = (k, v) => (v ? CH_LISTS[k].find(([x]) => x === v)?.[1] ?? v : "");
/** What a run starts with when the item says nothing: Settings' choice, else what the command says ('' for neither). */
const boardChoice = (k) => { const s = runs.info?.starts; return s ? s.board[k] || s.command[k] || "" : ""; };
/** The item's own choice for `k` (a value, '' for Claude Code's default), or null: the board's. */
const ownChoice = (i, k) => (i?.[`agent_${k}`] ?? null);
const itemChoice = (i, k) => ownChoice(i, k) ?? boardChoice(k);
const hasOwnChoice = (i) => ["model", "effort", "mode"].some((k) => ownChoice(i, k) !== null);
/** "Opus · high · Auto". */
const choiceText = (get) => ["model", "effort", "mode"].map((k) => chWord(k, get(k))).filter(Boolean).join(" · ");
// What its tokens come to at Claude API list prices: real money on API credits, plan usage on a subscription.
const runCost = (r) => (r.cost != null ? `$${r.cost.toFixed(2)} at API prices` : "");
const runFolder = (i) => state.allProjects.find((p) => p.slug === i.project)?.path ?? "its folder";

/* ---------- In the reader: the agent's side of the item (the contract is at the top of this file) ---------- */
// The run box: a header (state, how long, what it cost, where it ran, a switcher between the item's runs), what the
// agent said and did (GET /api/runs/:id/events, followed every 2 s while it runs), the item's choice line (what its
// runs start with), and the controls: Stop, Move to Claude Desktop (while it runs), Open in
// Claude Desktop (a claude:// link the page opens itself, so the cloud board's too), Copy the resume command, Tell
// the agent… (which turns on "send to the agent" in the reader's reply box: the conversation is that one box) and
// Run again.

Object.assign(GLYPH, {
	"ev-edit": '<path d="M3 13l.6-2.6L10.4 3.6a1.3 1.3 0 0 1 1.9 0l.1.1a1.3 1.3 0 0 1 0 1.9L5.6 12.4z"/>',
	"ev-run": '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m4.75 6.25 1.75 1.5-1.75 1.5M8 9.5h2.75"/>',
	"ev-read": '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>',
	"ev-search": '<circle cx="7" cy="7" r="3.75"/><path d="m10 10 3 3"/>',
	"ev-wb": '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 6h5M5.5 8.5h3"/>',
	"ev-tool": '<circle cx="8" cy="8" r="2"/>',
});
const RUN_SHOWN = 12;
const RUN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_DSH = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A session the board can carry on: Claude Code's, or DeepSeek Harness's. */
const RUN_SESSION = { test: (s) => RUN_UUID.test(s || "") || RUN_DSH.test(s || "") };
// What the panel knows about the item it shows: its runs (newest first), the one picked, each one's events.
const runView = { item: 0, list: null, sel: 0, ev: new Map(), all: new Set(), busy: false, choice: false };
function rvFor(id) {
	if (runView.item !== id) Object.assign(runView, { item: id, list: null, sel: 0, ev: new Map(), all: new Set(), choice: false });
	return runView;
}
/** The item's runs, newest first: what the panel loaded, else the newest the board knows of. */
function runsOf(item) {
	const v = runView.item === item.id ? runView : null;
	const known = runs.byItem.get(item.id);
	const list = v?.list ? [...v.list] : known ? [known] : [];
	// The board's list may know of a newer one (started elsewhere) before the panel looks again.
	if (known && !list.some((r) => r.id === known.id)) list.unshift(known);
	return list.sort((a, b) => b.id - a.id);
}
const runOf = (item) => {
	if (!item?.id) return null;
	const list = runsOf(item);
	return (runView.item === item.id && list.find((r) => r.id === runView.sel)) || list[0] || null;
};
/** Puts what the server said of a run into the panel's list. */
function rvTake(r) {
	if (!r || runView.item !== r.item_id) return;
	const list = runView.list ?? [];
	const at = list.findIndex((x) => x.id === r.id);
	if (at < 0) list.unshift(r); else list[at] = { ...list[at], ...r };
	runView.list = list;
	// The board's newest-run map follows, so the card and the "live" check agree with the panel.
	const known = runs.byItem.get(r.item_id);
	if (!known || known.id <= r.id) runs.byItem.set(r.item_id, { ...(known?.id === r.id ? known : {}), ...r });
}
/** A run is going on the item. */
const runLive = (item) => !!(item?.id && (runActive(item.id) || runsOf(item).some((r) => !r.ended_at)));
/** The "resume the agent" tick shows: an ask of yours that the board can start an agent on now. */
const canResume = (item) => !!item?.id && sendKind(item) === "answer" && canSend(item);
/** Why the item's agent can't be sent a message now ('' when it can): it continues the newest run's session. */
function continueWhy(item) {
	const info = runs.info;
	if (!item?.id || !info) return "Loading…";
	const r = runsOf(item)[0];
	// While it runs, it gets it at once, or when it ends if it can't take it now (live.ts tellRun).
	if (item.needs_review) return "Wait for a replacement answer.";
	if (item.assigned) return "Arrange a handoff with the current agent first.";
	if (runsOf(item).some(stoppingRun)) return "Wait for the computer to confirm the stop.";
	if (runsOf(item).some((x) => !x.ended_at)) return "";
	if (!r || !RUN_SESSION.test(r.session || "")) return "No agent session on it to continue.";
	if (runLive(item)) return "The agent is still working: wait for it to finish, or stop it.";
	if (!info.on) return "The board doesn't start agents: turn it on in Settings → Agents.";
	if (!info.allowed) return info.why || "Agents start only from this computer.";
	if (!info.folders.includes(item.project)) return "No computer that's online has its project's folder.";
	if (info.continueCommand === "" && (!r.provider || info.kind === r.provider)) return "Set a continue command in Settings → Agents.";
	if (info.limited) return info.why;
	return "";
}
/** The reader's reply box may send to the agent: its last run ended with a session it can carry on. */
const canContinue = (item) => !continueWhy(item);
/** Sends the agent `text`: a new run carries on in its session (POST /api/runs/:id/continue). Returns the item. */
async function continueAgent(item, text) {
	const going = runsOf(item).find((x) => !x.ended_at);
	const r = going ?? runsOf(item)[0];
	if (!r) throw new Error("No agent session on it to continue.");
	touched(item.id);
	// A run that's going gets it on its stdin (and if it has just ended, the board continues it instead).
	const res = await api(`/api/runs/${r.id}/${going ? "tell" : "continue"}`, { method: "POST", body: JSON.stringify({ message: text }) });
	rvFor(item.id);
	rvTake(res.run);
	runView.sel = res.run.id;
	await Promise.all([loadItems(), runsLoad()]);
	if (runs.panel?.item.id === item.id) runPanelPoll(runs.panel);
	toast(res.queued ? "Queued: it goes to the agent when this run ends" : going && !res.continued ? "Sent: the agent gets it while it works" : "Sent: the agent carries on");
	return res.item;
}
/** A run that's going takes messages on its stdin (its command reads them: dispatch.ts, `tell`). */
const runTells = (r) => !r.ended_at && String(r.live || "").split(",").includes("tell");
/** The runs that worked on the item: an explanation didn't (dispatch.ts latestRun). */
const workRuns = (i) => runsOf(i).filter((r) => r.kind !== "explain");
/** Run again: an agent's to-do, or one whose last run failed or was stopped, or that stalled while doing. "take":
 * one of yours (or an idea) that Run with an agent hands over first. */
function restartKind(i) {
	if (!i?.id || i.needs_review || i.waiting_on || i.assigned || !OPEN.includes(i.status) || runLive(i)) return "";
	if (takesItem(i)) return i.owner === "kostas" || i.status === "todo" ? "take" : "";
	if (i.owner !== "agent") return "";
	if (i.status === "todo") return "run";
	const last = workRuns(i)[0];
	// A run moved to Claude Desktop goes on there: nothing to restart.
	const broke = !!last?.ended_at && !last.moved && ["failed", "stopped"].includes(last.status);
	if (i.status === "doing" && (broke || i.stale?.why === "stalled")) return "restart";
	if (i.status === "waiting" && broke && !(i.waits_on?.length ?? i.waiting_on)) return "restart";
	return "";
}
function restartWhy(i) {
	const info = runs.info;
	if (!info) return "Loading…";
	if (!info.on) return "The board doesn't start agents: turn it on in Settings → Agents.";
	if (!info.allowed) return info.why || "Agents start only from this computer.";
	if (!info.folders.includes(i.project)) return CLOUD ? "No computer that's online has its project's folder (Settings → Projects)." : "Its project has no folder on this computer (Settings → Projects).";
	if (info.limited) return info.why;
	return "";
}

/* What it said and did. */
const runWhere = (r) => {
	const c = r.cwd || "";
	const wt = c.match(/\/\.claude\/worktrees\/([^/]+)\/?$/);
	return wt ? wt[1] : c ? c.split("/").filter(Boolean).at(-1) ?? c : "";
};
const evGlyph = (tool = "") =>
	/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) ? "ev-edit" : /^(Bash|PowerShell)$/.test(tool) ? "ev-run" : tool === "Read" ? "ev-read"
		: /^(Grep|Glob|WebSearch|WebFetch)$/.test(tool) ? "ev-search" : tool.startsWith("mcp__wb__") ? "ev-wb" : "ev-tool";
const evTool = (e) => (e.tool?.startsWith("mcp__wb__") ? e.text.replace(/^mcp__wb__/, "wb ") : e.text);
const minsOf = (ms) => { const m = Math.round(ms / 60e3); return m < 1 ? "under a minute" : m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`; };
function evHtml(e) {
	switch (e.kind) {
		case "message": return `<div class="ev ev-msg"><span class="ev-who">${esc(typeof rdName === "function" ? rdName() : "You")}</span>${md(e.text)}</div>`;
		case "start": return `<div class="ev ev-start">${esc(e.text)}</div>`;
		case "text": return `<div class="ev ev-text">${md(e.text)}</div>`;
		case "tool": return `<div class="ev ev-tool" title="${esc(e.text)}">${glyph(evGlyph(e.tool))}<span>${esc(evTool(e))}</span></div>`;
		case "error": return `<div class="ev ev-err">${e.refused ? `<b>refused${e.tool ? ` ${esc(e.tool)}` : ""}</b> ` : e.tool ? `<b>${esc(e.tool)}</b> ` : ""}${esc(e.text)}</div>`;
		case "result": {
			const facts = [e.is_error ? "ended with an error" : "finished", e.turns != null && `${e.turns} turn${e.turns === 1 ? "" : "s"}`, e.duration_ms != null && minsOf(e.duration_ms), e.cost != null && `$${e.cost.toFixed(2)} at API prices`, e.noted && "what it said is in the history"].filter(Boolean).join(" · ");
			return `<div class="ev ev-result${e.is_error ? " bad" : ""}"><div class="ev-facts">${esc(facts)}</div>${e.text ? md(e.text) : ""}</div>`;
		}
		default: return `<div class="ev ev-out">${esc(e.text)}</div>`;
	}
}
function feedHtml(r) {
	const got = runView.ev.get(r.id);
	if (!got) return `<div class="run-feed"><p class="run-muted">Loading what it did…</p></div>`;
	// Older runs (and an old helper's) have no events: their last lines of output.
	if (!got.events.length) return r.tail ? `<pre class="run-tail">${esc(r.tail)}</pre>` : `<div class="run-feed"><p class="run-muted">${r.ended_at ? "It left no output." : "Nothing yet."}</p></div>`;
	const all = runView.all.has(r.id), n = got.events.length;
	const shown = all ? got.events : got.events.slice(-RUN_SHOWN);
	const more = n > shown.length ? `<button type="button" class="rd-link run-all" data-run-all>Show all ${n}</button>` : "";
	// An explanation that finished is a note on the item (dispatch.ts endRun): said once, there.
	const said = (e) => (e.kind === "result" && r.kind === "explain" && r.status === "done" && !e.is_error ? { ...e, text: "", noted: true } : e);
	return `<div class="run-feed${r.ended_at ? "" : " live"}" aria-live="polite">${more}${shown.map((e) => evHtml(said(e))).join("")}</div>`;
}
function headHtml(item, r, list) {
	const live = !r.ended_at;
	const state = live ? `<span class="run-chip running">${stoppingRun(r) ? "stop requested" : r.kind === "explain" ? "explaining" : "running"} · ${esc(took(r.started_at))}</span>`
		: `<span class="run-chip ${r.moved ? "moved" : r.incomplete ? "stopped" : r.status}">${r.status === "done" && !r.incomplete ? "finished" : runWord(r)}</span>`;
	const facts = [!live && took(r.started_at, r.ended_at), runCost(r)].filter(Boolean).join(" · ");
	const where = runWhere(r);
	const pick = list.length > 1 ? `<select class="run-pick" data-run-pick aria-label="The item's runs">${list.map((x) => `<option value="${x.id}"${x.id === r.id ? " selected" : ""}>#${x.id} · ${esc(runWord(x))} · ${esc(ago(x.started_at))}</option>`).join("")}</select>` : "";
	return `<div class="run-top"><h3>Agent</h3>${state}${facts ? `<span class="run-muted">${esc(facts)}</span>` : ""}${where ? `<code class="run-where" title="${esc(r.cwd)}">${esc(where)}</code>` : ""}<span class="spacer"></span>${pick}</div>
		<div class="run-sub">${esc([`#${r.id}`, r.provider === "claude" ? "Claude Code" : r.provider === "dsh" ? "DeepSeek Harness" : "", r.computer, r.kind === "explain" && "an explanation", r.continues && `continues #${r.continues}`, r.started_from ? `${ago(r.started_at)} from ${r.started_from}` : ago(r.started_at), r.uses].filter(Boolean).join(" · "))}</div>`;
}
/* The item's choice line: what its runs start with, in one quiet line that opens three small selects. Changing one
   saves it on the item at once (PUT /api/items/:id/agent): it holds for every run on it from then on. */
function choiceHtml(item) {
	// A member's device: agents are the owner's to start and steer (access.ts), so no picker, no buttons.
	if (MEMBER || !runs.info?.starts || !item?.id) return "";
	// DeepSeek Harness runs with its own model and effort (DSH's settings) and the permission flags in its command.
	if (runs.info.kind === "dsh") return `<div class="run-choice"><span class="run-muted">Agent: DeepSeek Harness · its own model, effort and permissions</span></div>`;
	const own = hasOwnChoice(item);
	const now = choiceText((k) => itemChoice(item, k));
	// Named for what it answers: which agent works this item.
	const text = `Which agent: ${own ? now || "Claude Code's defaults" : `board defaults${now ? ` (${now})` : ""}`}`;
	const open = runView.item === item.id && runView.choice;
	const line = `<button type="button" class="run-choice-btn" data-run-choice aria-expanded="${open}" title="What this item's agent runs start with: the model, the effort and the permission mode">${esc(text)}<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><g stroke-width="1.6"><path d="m5 6.5 3 3 3-3"/></g></svg></button>`;
	if (!open) return `<div class="run-choice">${line}</div>`;
	const sel = (k, label, extra) => {
		const v = ownChoice(item, k);
		// "" in the select: the board's default (null); "-": Claude Code's own (no flag).
		const cur = v === null ? "" : v === "" ? "-" : v;
		const board = chWord(k, boardChoice(k));
		const opts = [["", `${label} · board default${board ? ` (${board})` : ""}`], ...extra, ...CH_LISTS[k].filter(([x]) => x !== "bypassPermissions" || OWNER || cur === x)];
		return `<select data-run-ch="${k}" aria-label="${label}">${opts.map(([x, t]) => `<option value="${esc(x)}"${x === cur ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
	};
	const hint = (itemChoice(item, "mode") === "bypassPermissions" ? "Bypass permissions: the agent may do anything, with no checks. " : "") + "For every run on this item, from the next one on.";
	return `<div class="run-choice open">${line}<span class="run-choice-sels">${sel("model", "Model", [["-", "Claude Code's default"]])}${sel("effort", "Effort", [["-", "Claude Code's default"]])}${sel("mode", "Mode", [])}</span><small class="run-muted">${esc(hint)}</small></div>`;
}
function actsHtml(item, r) {
	if (stoppingRun(r)) return '<div class="run-acts" role="status">Waiting for the computer to confirm the stop. Reconnect it to finish.</div>';
	// A member's device: Run on items they see (the cloud board runs it on their own computer) and Stop on their own
	// runs; steering one stays the owner's (access.ts). A guest's Run shows disabled, with why.
	if (MEMBER) return memberActsHtml(item, r);
	const b = [];
	const live = r && !r.ended_at;
	if (live) b.push(`<button type="button" class="ghost sm danger" data-run-stop="${r.id}">Stop</button>`);
	// While it runs, with its session known: stop it here and carry on in Claude Desktop.
	if (live && RUN_UUID.test(r.session || "")) b.push(`<button type="button" class="ghost sm" data-run-move="${r.id}" title="Stops the agent here and carries on with it in Claude Desktop on this device: the session opens there with everything it did so far">Move to Claude Desktop</button>`);
	const newest = r && runsOf(item)[0]?.id === r.id;
	// Moved to Claude Desktop: it goes on there, so opening it there comes first.
	const desk = r?.desktop ? `<a class="${r.moved && newest ? "primary" : "ghost"} sm btn" href="${esc(r.desktop)}" title="Opens the session in Claude Desktop on this computer (it shows in its sidebar from then on)">Open in Claude Desktop</a>` : "";
	if (desk && r.moved) b.push(desk);
	if (r && newest && !live && RUN_SESSION.test(r.session || "")) {
		const why = continueWhy(item);
		b.push(`<button type="button" class="${why || r.moved ? "ghost" : "primary"} sm" data-run-tell${why ? ` disabled title="${esc(why)}"` : ' title="Write to the agent in the box below: it carries on in the same session"'}>Tell the agent…</button>`);
	} else if (r && live)
		b.push(`<button type="button" class="ghost sm" data-run-tell title="${runTells(r) ? "Write to the agent in the box below: it gets it while it works, or when this run ends if it can't take it now" : "Write to the agent in the box below: it goes to it when this run ends"}">Tell the agent…</button>`);
	if (desk && !r.moved) b.push(desk);
	if (r?.session && RUN_UUID.test(r.session))
		b.push(`<button type="button" class="ghost sm" data-run-copy="${esc(`${r.cwd ? `cd ${shq(r.cwd)} && ` : ""}claude --resume ${r.session}`)}" title="To carry on in a terminal">Copy resume command</button>`);
	else if (r?.session && RUN_DSH.test(r.session))
		b.push(`<button type="button" class="ghost sm" data-run-copy="${esc(`wb continue ${r.id} "…"`)}" title="To carry on from a terminal, on this computer">Copy continue command</button>`);
	const run = runBtn(item, r);
	if (run) b.push(run);
	// Any open item, whoever has it, while no agent runs on it (that one can be told instead).
	if (canExplain(item)) {
		const why = restartWhy(item);
		b.push(`<button type="button" class="ghost sm" data-run-explain${why ? ` disabled title="${esc(why)}"` : ' title="An agent reads the item and what it names, changes nothing, and writes here what it is, where it stands and what it asks of you"'}>Explain this</button>`);
	}
	return b.length ? `<div class="run-acts">${b.join("")}</div>` : "";
}
/** Run (again, or with an agent) when the item can get a fresh agent; disabled with why when it can't now. */
function runBtn(item, r) {
	const again = restartKind(item);
	if (!again) return "";
	const why = restartWhy(item);
	const take = again === "take";
	const what = take ? `It becomes the agent's task, and a fresh agent in ${runFolder(item)} reads it and works it` : `A fresh agent on it in ${runFolder(item)}: it reads the item and works it`;
	return `<button type="button" class="${r ? "ghost" : "primary"} sm" data-run-start${take ? ' data-run-take' : ""}${why ? ` disabled title="${esc(why)}"` : ` title="${esc(what)}"`}>${glyph("play")}${take ? "Run with an agent" : workRuns(item).length ? "Run again" : "Run"}</button>`;
}
/** A member's buttons: Stop on a run of their own, and Run where the board lets them start agents (the cloud board). */
function memberActsHtml(item, r) {
	const b = [];
	if (r && !r.ended_at && r.person === ME) b.push(`<button type="button" class="ghost sm danger" data-run-stop="${r.id}">Stop</button>`);
	const run = runs.info?.on ? runBtn(item, r) : "";
	if (run) b.push(run);
	return b.length ? `<div class="run-acts">${b.join("")}</div>` : "";
}
/** Explain this applies: an open item no agent runs on (dispatch.ts explainRefusal). */
const canExplain = (i) => !!i?.id && OPEN.includes(i.status) && !runLive(i);
const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** A member wrote or changed it (or what it waits on): nothing starts an agent on it by itself, and the owner sees why,
 *  with OK for agents (people.ts, dispatch.ts memberWrote). */
const memberWho = (item) => item?.member_wrote ?? item?.member_touched ?? "";
function memberLine(item) {
	const who = memberWho(item);
	if (!who || !OWNER) return "";
	return `<div class="run-member"><span>${esc(who)} wrote or changed this. Agents wait for you to start it.</span><button type="button" class="ghost sm" data-agents-ok title="What ${esc(who)} wrote may reach an agent: autopilot and unblocked work may start one on it by themselves again">OK for agents</button></div>`;
}
/** The run box for an item, as HTML ("" when there's no run and nothing to start). */
function runPanel(item) {
	if (!item?.id) return "";
	const r = runOf(item);
	if (!r) {
		if (!runs.info?.on || !canExplain(item)) return memberLine(item) ? `<div class="run-box">${memberLine(item)}</div>` : "";
		const why = restartWhy(item), kind = restartKind(item);
		const explains = "Explain this changes nothing: an agent writes here what the item is, where it stands and what it asks of you.";
		const agent = runs.info?.kind === "dsh" ? "DeepSeek Harness" : "Claude Code";
		const hint = kind === "take" ? `Run with an agent makes it the agent's task and starts ${agent} on it in ${runFolder(item)}. ${explains}`
			: kind ? `Run starts ${agent} on it in ${runFolder(item)}, headless: it reads the item, works it, and finishes it or files what it needs from you and waits. ${explains}`
			: explains;
		return `<div class="run-box"><div class="run-top"><h3>Agent</h3></div>${memberLine(item)}${choiceHtml(item)}${actsHtml(item, null)}<p class="run-muted run-hint">${esc(why || hint)}</p></div>`;
	}
	const list = runsOf(item);
	return `<div class="run-box">${memberLine(item)}${headHtml(item, r, list)}
		${r.error ? `<p class="run-err">${esc(r.error)}</p>` : ""}
		${r.refused ? `<p class="run-err">Its permissions refused ${esc(r.refused)}. What a run may do is in Settings → Agents → The command.</p>` : ""}
		${feedHtml(r)}${runQueuedHtml(r)}${runPermsHtml(r)}${choiceHtml(item)}${actsHtml(item, r)}</div>`;
}

/* ---------- Permissions it asks you for while it runs (live.ts) ---------- */
// A tool call its mode would refuse asks you instead (Settings → Agents): in its run box, and at the top of the Inbox.
// Allow, Allow <tool> for this run (the same tool, for the rest of the run), or Deny; nobody answering in 10 minutes is
// a no. POST /api/permissions/:id, from a paired phone too.
const PERM_MIN = 10;
const permTool = (p) => (p.tool.startsWith("mcp__") ? p.tool.replace(/^mcp__/, "").replace("__", " · ") : p.tool);
/** The call as it would run: a command in full, else its one line ("Edit src/app.ts"). */
const permWhat = (p) => (/^(Bash|PowerShell)$/.test(p.tool) && p.detail ? p.detail : p.what.replace(/^[^:]+: /, "")) || p.what;
const permLeft = (p) => {
	const left = PERM_MIN - Math.floor((Date.now() - Date.parse(`${p.asked_at.replace(" ", "T")}Z`)) / 60e3);
	return left <= 1 ? "a minute left" : `${left} min left`;
};
function permHtml(p, inbox = false) {
	const tool = permTool(p);
	const who = inbox ? `<button type="button" class="perm-ref" data-perm-open="${p.item_id}" title="${esc(p.title)}"><code>wb-${esc(p.ref)}</code></button> ` : "The agent ";
	return `<div class="perm" role="group" aria-label="${esc(`${inbox ? `wb-${p.ref}` : "The agent"} asks to run ${tool}`)}">
		<div class="perm-q">${who}wants to run <b>${esc(tool)}</b><span class="run-muted perm-left">${esc(permLeft(p))}</span></div>
		<code class="perm-what" title="${esc(p.detail || p.what)}">${esc(permWhat(p))}</code>
		<div class="perm-acts"><button type="button" class="primary sm" data-perm="${p.id}" data-perm-answer="allow">Allow</button><button type="button" class="ghost sm" data-perm="${p.id}" data-perm-answer="run" title="${esc(`Every ${tool} call it makes from now on, until this run ends`)}">Allow ${esc(tool)} for this run</button><button type="button" class="ghost sm danger" data-perm="${p.id}" data-perm-answer="deny">Deny</button></div></div>`;
}
// Answered from this page, until the board's lists catch up. Kept apart: what api() gives is never changed in place.
const permAnswered = new Set();
/** The run's permissions waiting for you: what its events said last, else the board's list. */
/** Messages waiting for the run to end (live.ts tellRun): they go to the agent then. */
function runQueuedHtml(r) {
	if (r.ended_at || !r.queued) return "";
	let q = [];
	try { q = JSON.parse(r.queued); } catch {}
	return q.length ? `<div class="run-queued"><b>Queued: goes to the agent when this run ends</b>${q.map((m) => `<div class="run-queued-msg">${md(m.text)}</div>`).join("")}</div>` : "";
}
function runPermsHtml(r) {
	if (r.ended_at) return "";
	const got = runView.ev.get(r.id)?.perms;
	const list = (got ?? runs.info?.permissions ?? []).filter((p) => p.run_id === r.id && !p.answer && !permAnswered.has(p.id));
	return list.length ? `<div class="perms">${list.map((p) => permHtml(p)).join("")}</div>` : "";
}
/** The Inbox's strip: every permission waiting, above the tabs. */
const permStrip = document.createElement("div");
permStrip.className = "perms perm-strip";
permStrip.hidden = true;
$("#setup-card")?.after(permStrip);
function permStripRender() {
	const all = runs.info?.permissions ?? [];
	// What the board no longer lists (nor a run's events) is answered there too: forgotten here.
	const listed = (id) => all.some((p) => p.id === id) || [...runView.ev.values()].some((got) => got.perms?.some((p) => p.id === id));
	for (const id of permAnswered) if (!listed(id)) permAnswered.delete(id);
	const list = all.filter((p) => !permAnswered.has(p.id));
	const html = list.map((p) => permHtml(p, true)).join("");
	permStrip.hidden = !list.length;
	if (permStrip._html !== html) { permStrip.innerHTML = html; permStrip._html = html; }
}
document.addEventListener("click", async (e) => {
	const open = e.target.closest("[data-perm-open]");
	if (open) { openItemById(open.dataset.permOpen).catch((err) => toast(err.message)); return; }
	const b = e.target.closest("[data-perm]");
	if (!b) return;
	const answer = b.dataset.permAnswer;
	for (const x of b.closest(".perm")?.querySelectorAll("button") ?? []) x.disabled = true;
	try {
		const { permission: p } = await api(`/api/permissions/${b.dataset.perm}`, { method: "POST", body: JSON.stringify({ answer }) });
		permAnswered.add(Number(b.dataset.perm));
		toast(answer === "deny" ? "Denied: the agent goes on without it" : answer === "run" ? `Allowed: ${permTool(p)} for the rest of this run` : "Allowed: the agent goes on");
	} catch (err) {
		// Not answered: it still waits, so its buttons work again.
		for (const x of b.closest(".perm")?.querySelectorAll("button") ?? []) x.disabled = false;
		toast(err.message);
	}
	permStripRender();
	runPanelDraw();
	runsLoad();
});

/* Drawing it again in place, following what it does while it runs. */
function runPanelDraw() {
	const p = runs.panel;
	if (!p || !p.el.isConnected) return;
	const old = p.el.querySelector(".run-feed, .run-tail");
	const atEnd = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 30;
	const top = old?.scrollTop ?? 0;
	const html = runPanel(p.item);
	// Not while one of the choice line's selects is in use: it would close under the pointer. The next look draws it.
	if (p.el.contains(document.activeElement) && document.activeElement.matches("select")) return;
	if (p.el._html !== html) { p.el.innerHTML = html; p.el._html = html; }
	const feed = p.el.querySelector(".run-feed, .run-tail");
	// It follows the bottom, unless you scrolled up in it.
	if (feed) feed.scrollTop = atEnd ? feed.scrollHeight : top;
}
async function runEventsLoad(id) {
	const got = runView.ev.get(id) ?? { events: [], next: -1 };
	const res = await api(`/api/runs/${id}/events${got.next >= 0 ? `?after=${got.next}` : ""}`);
	const events = got.next >= 0 ? [...got.events, ...res.events.filter((e) => e.n > got.next)] : res.events;
	runView.ev.set(id, { events, next: res.next, perms: res.permissions });
	return res.run;
}
/** Looks again: the picked run's events (and the newest's while it runs), every 2 s while one runs. */
async function runPanelPoll(p) {
	clearTimeout(runs.timer);
	if (runs.panel !== p || !p.el.isConnected) return;
	const wasLive = runLive(p.item);
	try {
		const r = runOf(p.item);
		const ids = new Set([r?.id, ...runsOf(p.item).filter((x) => !x.ended_at).map((x) => x.id)].filter(Boolean));
		for (const id of ids) {
			const was = runsOf(p.item).find((x) => x.id === id);
			if (was?.ended_at && runView.ev.has(id)) continue;
			const run = await runEventsLoad(id);
			// Without events (an old helper), the output's last lines are on the run itself.
			const full = !runView.ev.get(id).events.length ? await api(`/api/runs/${id}`) : run;
			if (runs.panel !== p) return;
			rvTake(full);
		}
		runPanelDraw();
		// It's over: the item has changed too (its history, maybe its status).
		if (wasLive && !runLive(p.item)) {
			await runsLoad();
			runPanelDraw();
			// The box moves below the brief now, and the reply box may send to the agent.
			if (typeof readerRedraw === "function") readerRedraw(p.item.id);
			if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		}
	} catch {}
	if (runs.panel === p && runLive(p.item)) runs.timer = setTimeout(() => runPanelPoll(p), 2000);
}
/** Wires the panel in `el` (which holds runPanel(item)): its buttons, and its output while the run goes on. */
function wireRunPanel(el, item) {
	const p = { el, item };
	runs.panel = p;
	clearTimeout(runs.timer);
	const v = rvFor(item.id);
	el.addEventListener("click", (e) => runPanelClick(e, p));
	el.addEventListener("change", (e) => runChoiceChange(e, p));
	runPanelDraw();
	// The item's runs (with their output), once per item; then what they did.
	// (A copy: api() hands back the very object it cached.)
	(v.list ? Promise.resolve() : api(`/api/runs?item=${item.id}`).then((list) => {
		if (runView.item !== item.id) return;
		runView.list = list.map((x) => ({ ...x }));
		if (typeof readerRedraw === "function") readerRedraw(item.id);
	}))
		.catch(() => {})
		.then(() => runPanelPoll(p));
}
async function runPanelClick(e, p) {
	const q = (s) => e.target.closest(s);
	if (q("[data-run-all]")) { runView.all.add(runOf(p.item)?.id); return runPanelDraw(); }
	if (q("[data-agents-ok]")) {
		try {
			// A copy: the item may be the very object api() keeps.
			p.item = { ...p.item, ...(await api(`/api/items/${p.item.id}/agents-ok`, { method: "POST", body: "{}" })), member_wrote: "" };
			toast("OK for agents");
		} catch (err) { toast(err.message); }
		if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		return runPanelDraw();
	}
	const copy = q("[data-run-copy]");
	if (copy) {
		toast((await copyText(copy.dataset.runCopy)) ? "Copied: paste it in a terminal on the computer it ran on" : `Couldn't copy it: ${copy.dataset.runCopy}`);
		return;
	}
	if (q("[data-run-tell]")) { if (typeof readerTellAgent === "function") readerTellAgent(p.item.id); return; }
	if (q("[data-run-choice]")) { rvFor(p.item.id).choice = !runView.choice; return runPanelDraw(); }
	const move = q("[data-run-move]");
	if (move) {
		move.disabled = true;
		move.textContent = "Moving…";
		try {
			const r = await moveAgent(move.dataset.runMove);
			rvTake(r);
			toast(stoppingRun(r) ? "Waiting for confirmation. Open the session in Claude Desktop once it stops." : r.desktop ? "Opening in Claude Desktop." : "The run stopped without a session to open.");
			if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		} catch (err) { toast(err.message); }
		runPanelDraw();
		return;
	}
	const stop = q("[data-run-stop]");
	const start = q("[data-run-start]") ?? q("[data-run-explain]");
	if (!stop && !start) return;
	try {
		if (stop) {
			stop.disabled = true;
			stop.textContent = "Stopping…";
			rvTake(await stopAgent(stop.dataset.runStop));
		} else {
			start.disabled = true;
			const explain = start.matches("[data-run-explain]"), take = start.matches("[data-run-take]");
			const { run } = await runAfter(p.item.id, explain ? { explain: true } : take ? { take: true } : {});
			rvTake(run);
			runView.sel = run.id;
			toast(explain ? "An agent is reading it: what it says lands here as a note" : take ? "It's the agent's now, and one is on it" : "The agent is on it");
		}
		if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		runPanelDraw();
		runPanelPoll(p);
	} catch (err) { toast(err.message); runPanelDraw(); }
}
/** A select of the choice line changed: saved on the item at once. */
async function runChoiceChange(e, p) {
	const pick = e.target.closest("[data-run-pick]");
	if (pick) {
		runView.sel = Number(pick.value);
		pick.blur();
		runPanelDraw();
		return runPanelPoll(p);
	}
	const sel = e.target.closest("[data-run-ch]");
	if (!sel) return;
	const k = sel.dataset.runCh;
	const value = sel.value === "" ? null : sel.value === "-" ? "" : sel.value;
	sel.blur();
	try {
		const i = await api(`/api/items/${p.item.id}/agent`, { method: "PUT", body: JSON.stringify({ [k]: value }) });
		// A copy, as above; the reader asks for the item again.
		p.item = { ...p.item, ...Object.fromEntries(["agent_model", "agent_effort", "agent_mode"].map((key) => [key, i[key] ?? null])) };
		toast(`This item's agent runs start with ${choiceText((x) => itemChoice(i, x)) || "the agent's defaults"}`);
		loadItems();
		if (typeof readerRefresh === "function") readerRefresh(p.item.id);
	} catch (err) { toast(err.message); }
	runPanelDraw();
}
hooks.readerClosed.push(() => { clearTimeout(runs.timer); runs.panel = null; });

/* ---------- Settings → Agents ---------- */

TAB_IC.agents = '<rect x="2.25" y="3" width="11.5" height="9.5" rx="1.75"/><path d="m5 6.25 2 1.75-2 1.75M8.5 9.75h2.5"/>';

function runRow(r) {
	const howLong = r.ended_at ? `after ${took(r.started_at, r.ended_at)}` : `for ${took(r.started_at)}`;
	return `<div class="so-wide run-row"><div class="run-row-main">
		<button type="button" class="run-link" data-run-item="${r.item_id}"><code>wb-${esc(r.ref)}</code> ${esc(r.title)}</button>
		<small>${esc([`#${r.id}`, ago(r.started_at), r.started_from && `from ${r.started_from}`, howLong, r.uses, runCost(r), r.error, r.refused && `refused ${r.refused}`].filter(Boolean).join(" · "))}</small></div>
		<span class="run-chip ${r.moved ? "moved" : r.status}">${runWord(r)}</span>
		${r.ended_at || stoppingRun(r) ? "" : `<button type="button" class="ghost sm danger" data-run-stop-set="${r.id}">Stop</button>`}</div>`;
}
/** Settings → Agents → Agents start with: the board's model, effort and mode. '' (the setting's default) is "as the
 * command says": its option is named after what the command says, so an untouched board shows what it runs with. */
function startsWithGroup(off) {
	if (runs.info?.kind === "dsh")
		return optGroup("Agents start with", [
			`<div class="so-wide set-empty">DeepSeek Harness runs with the model and effort from its own settings, and the permissions in its command. The board doesn't set them for DSH runs.</div>`,
		]);
	const cmd = runs.info?.starts?.command ?? {};
	const opts = (k, none) => {
		const said = cmd[k];
		const known = CH_LISTS[k].some(([x]) => x === said);
		// The command's own value stands for '' (as the command says), so it isn't offered twice.
		return [[ "", said ? `${chWord(k, said)} (as the command says)` : none ], ...CH_LISTS[k].filter(([x]) => !(known && x === said))];
	};
	const splits = runs.info?.starts?.splits !== false;
	const cant = splits ? "" : " <b>Your command has more than one plain command in it, so the board can't put these in it: set them in the command itself.</b>";
	return optGroup("Agents start with", [
		optRow({ label: "Model", hint: "Fable, Opus, Sonnet or Haiku, as Claude Code names them. An item can have its own, in its agent box.", bind: { setting: "agents.model" }, control: ctlSelect({ setting: "agents.model" }, opts("model", "Claude Code's default"), { label: "Model agents start with" }), off }),
		optRow({ label: "Effort", hint: "How hard it thinks: more is slower and uses more of your plan.", bind: { setting: "agents.effort" }, control: ctlSelect({ setting: "agents.effort" }, opts("effort", "Claude Code's default"), { label: "Effort agents start with" }), off }),
		optRow({
			label: "Mode",
			hint: `What it may do while nobody watches. <b>Auto</b>: edits files and runs commands; Claude Code's own checks refuse what looks risky. <b>Accept edits</b>: edits files; runs only the commands your Claude Code settings allow. <b>Plan only</b>: reads and plans, changes nothing. <b>Don't ask</b>: only what your Claude Code settings allow. <b>Bypass permissions</b>: anything at all, with no checks${CLOUD ? "; the computer that runs it asks you first" : ""}. There's no Manual: nobody is there to answer.${cant}`,
			bind: { setting: "agents.mode" },
			control: ctlSelect({ setting: "agents.mode" }, opts("mode", "As the command says"), { label: "Mode agents start in" }),
			off,
		}),
	], "Every run starts with these, unless its item has its own choice. Claude Desktop opens a moved session in its own default mode, which you set in Claude Desktop's settings.");
}
function runsSettings() {
	const info = runs.info;
	if (!info || !Object.keys(state.settingDefs).length) return `<div class="set-empty">Loading…</div>`;
	const t = runs.test;
	const testOut = runs.testing ? `<small>Checking…</small>`
		: t ? `<small class="${t.ok ? "run-ok" : "run-bad"}">${t.ok ? `Found ${esc(t.path)}: ${esc(t.version)}. Every flag is one it knows.` : esc(t.problem)}${!t.ok && t.version ? ` (${esc(t.version)})` : ""}</small>` : "";
	const spent = info.cap ? `$${info.spent.toFixed(2)} of $${info.cap} so far today` : info.spent ? `$${info.spent.toFixed(2)} so far today` : "";
	const off = !setting("agents.on");
	const dsh = info.kind === "dsh";
	const intro = dsh
		? `The board can start a DeepSeek Harness (<code>dsh</code>) agent on an item: <b>Run</b> on an agent's to-do, <b>Answer &amp; send</b> on a decision (and <b>Object &amp; send</b> on a review or notice). It runs headless in the project's folder, with the DeepSeek account saved in DSH and DSH's own model and limits, and nobody watches it while it works: it reads the item, does it, then finishes it or files what it needs from you and waits. DeepSeek runs don't report a dollar cost, so the day's usage cap counts Claude Code runs only. Permission prompts on the board and messages that reach a running agent at once are Claude Code features: a message to a running DSH run waits for it to end, then continues its session. Off until you turn it on.`
		: `The board can start a Claude Code agent on an item: <b>Run</b> on an agent's to-do, <b>Answer &amp; send</b> on a decision (and <b>Object &amp; send</b> on a review or notice). It runs headless in the project's folder, with your Claude account, so it uses your plan's limits (or API credits) as any session does, and nobody watches it while it works: it reads the item, does it, then finishes it or files what it needs from you and waits. Off until you turn it on.`;
	const cmdKey = dsh ? "agents.dsh-command" : "agents.command";
	const cmdValue = setting(cmdKey);
	const cmdChanged = JSON.stringify(cmdValue) !== JSON.stringify(state.settingDefs[cmdKey]?.default);
	const cmdHint = dsh
		? `Runs with bash in the project's folder, with your shell's PATH, and gets <code>$WB_PROMPT</code> (what the agent is told, below), <code>$WB_ITEM</code> (wb-xxxx), <code>$WB_TITLE</code>, <code>$WB_PROJECT</code> and <code>$WB_SESSION</code>. <code>wb dsh</code> starts <code>dsh --profile headless</code> with your prompt, the board's MCP server and the DeepSeek account saved in DSH; the board records the session DSH reports, so Continue resumes it (the <code>--session-id new</code> in the command only makes that Continue command). Test the command only asks for the program's version and its flags: no agent starts.`
		: `Runs with bash in the project's folder, with your shell's PATH, and gets <code>$WB_PROMPT</code> (what the agent is told, below), <code>$WB_ITEM</code> (wb-xxxx), <code>$WB_TITLE</code>, <code>$WB_PROJECT</code> and <code>$WB_SESSION</code> (a new session id, so you can carry on with <code>claude --resume</code>). Test the command only asks the program its version and its flags: no agent starts.`;
	const cmdUnattended = dsh
		? `<b>What it may do unattended.</b> <code>wb dsh</code> runs <code>dsh --profile headless</code> in DSH's workspace-write sandbox: it may change files under the folder it runs in, and calls that need your approval can't be answered in a run. <code>-w</code>: it works in a git worktree of its own, on a new branch, so your checkout isn't touched. The board grants DSH's sandbox the repository's git folder so it can commit, and (for a merge run) the main checkout too. It has the board's tools as <code>mcp__wb</code>. <code>--permission-mode danger-full-access</code> lifts the sandbox; <code>--approval-policy never</code> makes calls that need approval fail at once instead of waiting.`
		: `<b>What it may do unattended.</b> <code>--permission-mode auto</code>: it edits files and runs commands, and Claude Code's own checks refuse what looks risky, since nobody is there to ask. The board's tools are always allowed (<code>--allowedTools mcp__wb</code>). <code>-w</code>: it works in a git worktree of its own, on a new branch, so your checkout isn't touched; the branch stays until it's merged. To let it do less, use <code>--permission-mode dontAsk</code> in place of <code>auto</code>: then only what your Claude Code settings already allow (<code>permissions.allow</code> in <code>~/.claude/settings.json</code> and the project's <code>.claude/settings.json</code>) runs, and the rest is refused. A run whose tools were refused says so on its card. <code>--max-budget-usd 5</code> caps one run's cost.`;
	const cmdNote = dsh
		? "The default is DeepSeek Harness' headless mode through <code>wb dsh</code>, so the board can show what the agent does as it goes."
		: "The default is Claude Code's print mode with streaming output, so the board can show what the agent does as it goes.";
	const cmdTextarea = `<textarea data-setting="${cmdKey}" data-type="string" rows="3" spellcheck="false" aria-label="The command that starts an agent">${esc(cmdValue)}</textarea>`;
	return `<div class="agents-tab"><p class="set-intro">${intro}</p>
		${optGroup("Starting agents", [
			optRow({ label: "Agent the board starts", hint: "Claude Code, or DeepSeek Harness (<code>wb dsh</code>). Run, Answer &amp; send, Explain this, Merge it, autopilot and Continue all use it.", bind: { setting: "agents.kind" }, control: ctlRadios({ setting: "agents.kind" }, [["claude", "Claude Code"], ["dsh", "DeepSeek Harness"]], { label: "Agent the board starts" }) }),
			optRow({ label: "Let the board start agents", hint: "Off: Run and Answer &amp; send don't show, and nothing starts by itself.", bind: { setting: "agents.on" }, control: ctlToggle({ setting: "agents.on" }, { label: "Let the board start agents" }) }),
			optRow({ label: "From a paired phone too", hint: "On: a paired phone starts, stops and talks to agents as this computer does. Off: a phone can answer, but only this computer starts agents.", bind: { setting: "agents.phone" }, control: ctlToggle({ setting: "agents.phone" }, { label: "A paired phone may start agents" }), off }),
			optRow({ label: "Ask me on the board when an agent needs a permission", hint: `A tool call its mode would refuse asks you instead: in its agent box, at the top of the Inbox, and as a notification, with Allow, Allow for this run and Deny. Nobody answering within ${PERM_MIN} minutes is a no, as it would have been without this, and that run's later asks are a no at once. From the next run on.${dsh ? " <b>Claude Code runs only</b>: a DSH run has no way to ask the board, so its own sandbox refuses what it can't do." : ""}`, bind: { setting: "agents.ask" }, control: ctlToggle({ setting: "agents.ask" }, { label: "Ask me on the board when an agent needs a permission" }), off }),
			optRow({ label: "When an agent's work is unblocked", hint: "Work that waited on your answer, or on another item, can carry on. <b>Tell me</b>: a notification (Notifications → An agent can carry on), and Run on its row in the project's page. <b>Send it</b>: the board starts the agent on it by itself, within the limits below.", bind: { setting: "agents.unblocked" }, control: ctlRadios({ setting: "agents.unblocked" }, [["tell", "Tell me"], ["send", "Send it"]], { label: "When an agent's work is unblocked" }), off }),
		])}
		${startsWithGroup(off)}
		${optGroup("Limits", [
			optRow({ label: "At once, at most", hint: `${info.running} running now.`, bind: { setting: "agents.at-once" }, control: ctlNumber({ setting: "agents.at-once" }, { min: 1, max: 10, unit: "agents", label: "Agents running at once, at most" }), off }),
			optRow({ label: "Per day, at most", hint: `${info.today} started today. A day starts at ${String(setting("day.start")).padStart(2, "0")}:00 (Settings → About → You).`, bind: { setting: "agents.per-day" }, control: ctlNumber({ setting: "agents.per-day" }, { min: 1, max: 200, unit: "agents", label: "Agents started per day, at most" }), off }),
			optRow({ label: "A day's usage, at most", hint: `No new agent once the ones started today come to this much at Claude API list prices, as <a href="/usage">Usage</a> counts their sessions (or what they reported, if more). On a subscription you don't pay it: it's a measure of how much of your plan's limits they take. A run already going isn't stopped. 0: no cap.${dsh ? " <b>DeepSeek Harness runs aren't counted</b>: they report no cost." : ""}${spent ? ` <b>${esc(spent)}</b> at API prices.` : ""}`, bind: { setting: "agents.day-dollars" }, control: ctlNumber({ setting: "agents.day-dollars" }, { min: 0, max: 10000, unit: "dollars", label: "No new agent once today's runs come to this many dollars at API prices (0 for no cap)" }), off }),
			...(typeof autopilotRows === "function" ? autopilotRows(off) : []),
		])}
		${optGroup("The command", [`<div class="so-wide run-cmd">
			${cmdTextarea}
			<div class="row"><button type="button" class="ghost sm" data-run-test${runs.testing ? " disabled" : ""}>Test the command</button>${cmdChanged ? `<button type="button" class="ghost sm" data-reset="setting:${cmdKey}">Back to the default</button>` : ""}${testOut}</div>
			<p class="hint">${cmdHint}</p>
			<p class="hint">${cmdUnattended}</p>
			<details class="fold run-prompt" data-key="run-prompt"${isOpen("run-prompt")}><summary>What the agent is told</summary><pre>${esc(info.prompt)}</pre></details></div>`],
			cmdNote)}
		${optGroup("Recent runs", info.runs.length ? info.runs.map(runRow) : [`<div class="so-wide set-empty">No agent has been started yet.</div>`])}
	</div>`;
}
$("#settings-view").addEventListener("click", async (e) => {
	const test = e.target.closest("[data-run-test]");
	const stop = e.target.closest("[data-run-stop-set]");
	const open = e.target.closest("[data-run-item]");
	if (test) {
		runs.testing = true;
		renderSettings();
		const command = $('#settings-view .run-cmd textarea')?.value;
		try { runs.test = await api("/api/runs/test", { method: "POST", body: JSON.stringify({ command }) }); }
		catch (err) { runs.test = { ok: false, problem: err.message }; }
		runs.testing = false;
		renderSettings();
	} else if (stop) {
		stop.disabled = true;
		try { await stopAgent(stop.dataset.runStopSet); } catch (err) { toast(err.message); }
		renderSettings();
	} else if (open) {
		try { await openItemById(open.dataset.runItem); } catch (err) { toast(err.message); }
	}
});
onSettingsChange((key) => {
	if (key === "agents.kind" || key === "agents.command" || key === "agents.dsh-command") runs.test = null;
	if (!key || key.startsWith("agents.")) runsLoad();
});
/* ---------- end: Answer & send ---------- */
