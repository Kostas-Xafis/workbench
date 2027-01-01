/* ---------- Answer & send: agents the board starts (dispatch.ts) ---------- */
// Run on an agent's to-do, and "resume the agent" with an answer or an objection (ui/answer.js, { send: true }): the
// board starts Claude Code headless in the project's folder on that item. A project's page has Run on its rows
// (project.js), Agents shows what runs (agents.js); the reader shows its output live, Stop, and afterwards how it
// went, what it cost and how to continue the session.
// Settings → Agents turns it on and holds the limits.
// The calls below don't touch the page, so any view can use them: canSend(item),
// sendWhy(item), sendItem(id), stopAgent(runId).
// What the reader (ui/reader.js) asks of this file, its whole contract:
//   runPanel(item) → a stable mount for this item, or "" for none.
//   wireRunPanel(el, item) updates its data, binding handlers once and polling live runs every 2 s.
//   runLive(item) → boolean: a run is going, so the reader puts the box near the top.
//   canResume(item) → boolean: the "resume the agent" tick shows next to Answer and Object (a fresh agent).
//   canContinue(item) → boolean, continueAgent(item, text, target) → item: the reply box's "send to the agent" tick, and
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
	if (!i || i.assigned || !OPEN.includes(i.status)) return "";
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
	if (!info.on) return "To start an agent, turn on “Let the board start agents” in Settings → Agents.";
	if (!info.allowed) return info.why || "Start the agent on the computer running Workbench.";
	if (!sendKind(i)) return i.owner === "agent" && i.status === "doing" ? "Work has already started on this item." : "You can start an agent on a queued task or on a decision, review or notice assigned to you.";
	if (!info.folders.includes(i.project)) return CLOUD ? "No online computer has this project folder. Check Settings → Projects." : "Choose a folder for this project in Settings → Projects.";
	if (runActive(i.id)) return "An agent is already working on this item.";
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
		const computer = await pickIn("Which computer should run the agent?", list.map((c) => ({ value: c.device, label: c.name })));
		if (!computer) throw new Error("Choose a computer to start the agent.");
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
const CODEX_MODELS = [["gpt-6.3-astra", "GPT-6.3-Astra"], ["gpt-6.2-sol", "GPT-6.2-Sol"], ["gpt-6-luna", "GPT-6-Luna"]];
const isCodex = () => runs.info?.kind === "codex";
const CH_EFFORT = [["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "extra high"], ["max", "max"]];
const CH_MODE = [["auto", "Auto"], ["acceptEdits", "Accept edits"], ["plan", "Plan only"], ["dontAsk", "Don't ask"], ["bypassPermissions", "Bypass permissions"]];
const CH_LISTS = { model: CH_MODEL, effort: CH_EFFORT, mode: CH_MODE };
const CODEX_ACCESS = [["read-only", "Read only"], ["workspace-write", "Workspace"], ["danger-full-access", "Full access"]];
function choicesFor(k, model) {
	if (!isCodex()) return CH_LISTS[k];
	if (k === "model") return CODEX_MODELS;
	if (k === "mode") return CODEX_ACCESS;
	const levels = CH_EFFORT.map(([v, label]) => [v, label[0].toUpperCase() + label.slice(1)]);
	if (model === "gpt-6.3-astra" || model === "gpt-6.2-sol") levels.push(["ultra", "Ultra"]);
	if (model === "gpt-6.3-astra") levels.push(["persistent", "Persistent"]);
	return levels;
}
const confirmFullAccess = (scope) => confirmIn(`Allow full access for ${scope}? Codex can run commands and change files anywhere your account can, without asking during the run.${CLOUD ? " A new command also needs approval on the computer that runs it." : ""}`, { yes: "Use full access", danger: true });
const chWord = (k, v) => (v ? choicesFor(k, "gpt-6.3-astra").find(([x]) => x === v)?.[1] ?? v : "");
/** What a run starts with when the item says nothing: Settings' choice, else what the command says ('' for neither). */
const boardChoice = (k) => { const s = runs.info?.starts; return s ? s.board[k] || s.command[k] || "" : ""; };
/** The item's own choice for `k` (a value, '' for Claude Code's default), or null: the board's. */
const ownChoice = (i, k) => {
	const value = i?.[`agent_${k}`] ?? null;
	if (value && !choicesFor(k, k === "effort" ? itemChoice(i, "model") : "").some(([x]) => x === value)) return null;
	return value;
};
function inheritedChoice(i, k) {
	const value = boardChoice(k);
	if (isCodex() && k === "mode" && !value) return "workspace-write";
	if (k === "effort" && !choicesFor(k, itemChoice(i, "model")).some(([v]) => v === value)) return "";
	return value;
}
const itemChoice = (i, k) => ownChoice(i, k) ?? inheritedChoice(i, k);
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
const runView = { item: 0, list: null, sel: 0, ev: new Map(), all: new Set(), busy: false };
function rvFor(id) {
	if (runView.item !== id) Object.assign(runView, { item: id, list: null, sel: 0, ev: new Map(), all: new Set() });
	return runView;
}
/** Run history, newest first: what the panel loaded, else the newest the board knows of. */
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
/** A reply always targets the run selected in the reader. */
function continueWhy(item) {
	const info = runs.info;
	if (!item?.id || !info) return "Loading…";
	const r = runOf(item);
	// While it runs, it gets it at once, or when it ends if it can't take it now (live.ts tellRun).
	if (item.assigned) return "Arrange a handoff with the current agent first.";
	if (runsOf(item).some(stoppingRun)) return "Wait for the computer to confirm the stop.";
	if (r && !r.ended_at) return "";
	if (runLive(item)) return "Select the running agent to send it a message.";
	if (!r || !RUN_SESSION.test(r.session || "")) return "There’s no previous session to resume.";
	if (!info.on) return "To start an agent, turn on “Let the board start agents” in Settings → Agents.";
	if (!info.allowed) return info.why || "Start the agent on the computer running Workbench.";
	if (!info.folders.includes(item.project)) return "No online computer has this project folder.";
	if (info.continueCommand === "" && (!r.provider || info.kind === r.provider)) return "Set a continue command in Settings → Agents → Launch command.";
	if (info.limited) return info.why;
	return "";
}
/** The reader's reply box may send to the agent: its last run ended with a session it can carry on. */
const canContinue = (item) => !continueWhy(item);
/** Sends the agent `text`: a new run carries on in its session (POST /api/runs/:id/continue). Returns the item. */
async function continueAgent(item, text, target) {
	const r = runOf(item);
	if (!r || r.id !== target) throw new Error("The selected run changed. Select the recipient again to send this draft.");
	const why = continueWhy(item);
	if (why) throw new Error(why);
	const going = !r.ended_at;
	touched(item.id);
	// A run that's going gets it on its stdin (and if it has just ended, the board continues it instead).
	const res = await api(`/api/runs/${r.id}/${going ? "tell" : "continue"}`, { method: "POST", body: JSON.stringify({ message: text }) });
	rvFor(item.id);
	rvTake(res.run);
	runView.sel = res.run.id;
	await Promise.all([loadItems(), runsLoad()]);
	if (runs.panel?.item.id === item.id) runPanelPoll(runs.panel);
	toast(res.queued ? "Your message will be sent when this run ends" : going && !res.continued ? "Message sent to the running agent" : "Message sent to the selected session.");
	return res.item;
}
/** A run that's going takes messages on its stdin (its command reads them: dispatch.ts, `tell`). */
const runTells = (r) => !r.ended_at && String(r.live || "").split(",").includes("tell");
/** The runs that worked on the item: an explanation didn't (dispatch.ts latestRun). */
const workRuns = (i) => runsOf(i).filter((r) => r.kind !== "explain");
/** Run again: an agent's to-do, or one whose last run failed or was stopped, or that stalled while doing. "take":
 * one of yours (or an idea) that Run with an agent hands over first. */
function restartKind(i) {
	if (!i?.id || i.assigned || !OPEN.includes(i.status) || runLive(i)) return "";
	if (takesItem(i)) return i.owner === "kostas" || i.status === "todo" ? "take" : "";
	if (i.owner !== "agent") return "";
	if (i.status === "todo") return "run";
	const last = workRuns(i)[0];
	// A run moved to Claude Desktop goes on there: nothing to restart.
	const broke = !!last?.ended_at && !last.moved && ["failed", "stopped"].includes(last.status);
	if (i.status === "doing" && (broke || i.stale?.why === "stalled")) return "restart";
	if (i.status === "waiting" && broke) return "restart";
	return "";
}
function restartWhy(i) {
	const info = runs.info;
	if (!info) return "Loading…";
	if (!info.on) return "To start an agent, turn on “Let the board start agents” in Settings → Agents.";
	if (!info.allowed) return info.why || "Start the agent on the computer running Workbench.";
	if (!info.folders.includes(i.project)) return CLOUD ? "No online computer has this project folder. Check Settings → Projects." : "Choose a folder for this project in Settings → Projects.";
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
			const facts = [e.is_error ? "ended with an error" : "finished", e.turns != null && `${e.turns} turn${e.turns === 1 ? "" : "s"}`, e.duration_ms != null && minsOf(e.duration_ms), e.cost != null && `$${e.cost.toFixed(2)} at API prices`, e.noted && "see History for the agent’s reply"].filter(Boolean).join(" · ");
			return `<div class="ev ev-result${e.is_error ? " bad" : ""}"><div class="ev-facts">${esc(facts)}</div>${e.text ? md(e.text) : ""}</div>`;
		}
		default: return `<div class="ev ev-out">${esc(e.text)}</div>`;
	}
}
// keyedList keeps the outer template in _html. Cache changing contents separately.
function runContent(el, html) {
	if (el._content === html) return;
	el._content = html;
	el.innerHTML = html;
}
// Keep rows the reader scrolled back to, even as the last twelve events change.
function drawRunFeed(feed, r) {
	const got = runView.ev.get(r.id);
	const follow = feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 1;
	if (!got?.events.length) {
		const text = !got ? "Loading agent output…" : r.ended_at ? "The agent didn’t produce any output." : "Nothing yet.";
		runContent(feed, r.tail && got ? esc(r.tail) : `<p class="run-muted">${text}</p>`);
	} else {
		feed.classList.toggle("live", !r.ended_at);
		const n = got.events.length;
		const first = runView.all.has(r.id) ? 0 : Math.max(0, n - RUN_SHOWN);
		feed._first = follow ? first : Math.min(feed._first ?? first, first);
		const shown = got.events.slice(feed._first);
		if (feed._first) shown.unshift(null);
		// A provider may stream the same final answer twice, as text and as a result.
		keyedList(feed, shown, (e) => e ? e.n : "more", (e) => {
			if (!e) return `<button type="button" class="rd-link run-all" data-run-all>Show all ${n}</button>`;
			if (e.kind !== "result" || e.is_error) return evHtml(e);
			const noted = r.kind === "explain" && r.status === "done";
			const duplicate = e === shown.at(-1) && shown.at(-2)?.kind === "text" && shown.at(-2).text === e.text;
			return evHtml(noted || duplicate ? { ...e, text: "", noted } : e);
		});
	}
	if (follow) feed.scrollTop = feed.scrollHeight;
}
function drawRunHead(top, r, list) {
	const live = !r.ended_at;
	const state = live ? `<span class="run-chip running">${stoppingRun(r) ? "stop requested" : r.kind === "explain" ? "explaining" : "running"} · ${esc(took(r.started_at))}</span>`
		: `<span class="run-chip ${r.moved ? "moved" : r.incomplete ? "stopped" : r.status}">${r.status === "done" && !r.incomplete ? "finished" : runWord(r)}</span>`;
	const facts = [!live && took(r.started_at, r.ended_at), runCost(r)].filter(Boolean).join(" · ");
	const where = runWhere(r);
	drawRunParts(top, {
		title: "<h3>Agent</h3>", state,
		facts: facts && `<span class="run-muted">${esc(facts)}</span>`,
		where: where && `<code class="run-where" title="${esc(r.cwd)}">${esc(where)}</code>`,
		spacer: '<span class="spacer"></span>',
		history: list.length > 1 && '<select class="run-pick" data-run-pick aria-label="Run history"></select>',
	});
	const pick = top.querySelector("[data-run-pick]");
	if (pick && pick !== document.activeElement) {
		runContent(pick, list.map((x) => `<option value="${x.id}"${x.id === r.id ? " selected" : ""}>#${x.id} · ${esc(runWord(x))} · ${esc(ago(x.started_at))}</option>`).join(""));
	}
}
function runSubtitle(r) {
	return `<div class="run-sub">${esc([`#${r.id}`, r.provider === "claude" ? "Claude Code" : r.provider === "codex" ? "Codex" : r.provider === "dsh" ? "DeepSeek Harness" : "", r.computer, r.kind === "explain" && "an explanation", r.continues && `continues #${r.continues}`, r.started_from ? `${ago(r.started_at)} from ${r.started_from}` : ago(r.started_at), r.uses].filter(Boolean).join(" · "))}</div>`;
}
// Keep the next run's controls visible, separate from the previous run's facts.
function choiceHtml(item) {
	if (MEMBER || !runs.info?.starts || !item?.id) return "";
	if (runs.info.kind === "dsh") return '<div class="run-choice run-muted">DeepSeek Harness uses its own settings.</div>';
	const model = itemChoice(item, "model");
	const provider = isCodex() ? "Codex" : "Claude Code";
	const sel = (k, label) => {
		const own = ownChoice(item, k);
		const value = own === null ? "" : own === "" ? "-" : own;
		const inherited = chWord(k, inheritedChoice(item, k)) || "Default";
		const levels = choicesFor(k, model).filter(([x]) => OWNER || x === value || !["bypassPermissions", "danger-full-access"].includes(x));
		const opts = [["", inherited + " (board)"]];
		if ((k !== "mode" && inherited !== "Default") || value === "-") opts.push(["-", provider + " default"]);
		opts.push(...levels);
		return `<label>${label}<select data-run-ch="${k}" aria-label="${label}">${opts.map(([x, t]) => `<option value="${esc(x)}"${x === value ? " selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
	};
	const mode = itemChoice(item, "mode");
	const warning = mode === "danger-full-access" || mode === "bypassPermissions"
		? '<small class="run-err">Can change files outside the project without asking.</small>' : "";
	const reset = hasOwnChoice(item) ? '<button type="button" class="rd-link" data-run-reset>Use board defaults</button>' : "";
	return `<div class="run-choice">
		<div class="run-next"><strong>Next ${provider} run</strong>${reset}</div>
		<div class="run-choice-sels">${sel("model", "Model")}${sel("effort", "Effort")}${sel("mode", "Access")}</div>${warning}
	</div>`;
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
	if (live && r.provider !== "codex" && RUN_UUID.test(r.session || "")) b.push(`<button type="button" class="ghost sm" data-run-move="${r.id}" title="Stop this run and continue the same session in Claude Desktop on this computer">Move to Claude Desktop</button>`);
	const newest = r && runsOf(item)[0]?.id === r.id;
	// Moved to Claude Desktop: it goes on there, so opening it there comes first.
	const desk = r?.desktop ? `<a class="${r.moved && newest ? "primary" : "ghost"} sm btn" href="${esc(r.desktop)}" title="Open this session in Claude Desktop and add it to the sidebar">Open in Claude Desktop</a>` : "";
	if (desk && r.moved) b.push(desk);
	if (r && !live && RUN_SESSION.test(r.session || "")) {
		const why = continueWhy(item);
		b.push(`<button type="button" class="${why || r.moved ? "ghost" : "primary"} sm" data-run-tell${why ? ` disabled title="${esc(why)}"` : ' title="Send a message to resume this session"'}>${r.provider === "codex" ? "Message Codex" : "Message agent"}</button>`);
	} else if (r && live)
		b.push(`<button type="button" class="ghost sm" data-run-tell title="${runTells(r) ? "Send a message now. If the agent is busy, it will get your message when this run ends." : "Send a message when this run ends"}">${r.provider === "codex" ? "Message Codex" : "Message agent"}</button>`);
	if (desk && !r.moved) b.push(desk);
	const run = runBtn(item, r);
	if (run) b.push(run);
	if (r?.session && RUN_UUID.test(r.session))
		b.push(`<button type="button" class="ghost sm" data-run-copy="${esc(`${r.cwd ? `cd ${shq(r.cwd)} && ` : ""}${r.provider === "codex" ? "codex resume" : "claude --resume"} ${r.session}`)}" title="Resume in a terminal">Copy command</button>`);
	else if (r?.session && RUN_DSH.test(r.session))
		b.push(`<button type="button" class="ghost sm" data-run-copy="${esc(`wb continue ${r.id} "…"`)}" title="Resume in a terminal on this computer">Copy continue command</button>`);
	// Any open item, whoever has it, while no agent runs on it (that one can be told instead).
	if (canExplain(item)) {
		const why = restartWhy(item);
		b.push(`<button type="button" class="ghost sm" data-run-explain${why ? ` disabled title="${esc(why)}"` : ' title="Ask an agent to summarize this item, its progress and what you need to do. It won’t change the project."'}>Explain</button>`);
	}
	return b.length ? `<div class="run-acts">${b.join("")}</div>` : "";
}
/** Run (again, or with an agent) when the item can get a fresh agent; disabled with why when it can't now. */
function runBtn(item, r) {
	const again = restartKind(item);
	if (!again) return "";
	const why = restartWhy(item);
	const take = again === "take";
	const what = take ? `Assign this item to a new agent and start it in ${runFolder(item)}` : `Start a new agent in ${runFolder(item)}`;
	return `<button type="button" class="${r ? "ghost" : "primary"} sm" data-run-start${take ? ' data-run-take' : ""}${why ? ` disabled title="${esc(why)}"` : ` title="${esc(what)}"`}>${glyph("play")}${take ? "Run with an agent" : workRuns(item).length ? "Start new session" : "Run"}</button>`;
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
 *  with Allow automatic runs (people.ts, dispatch.ts memberWrote). */
const memberWho = (item) => item?.member_wrote ?? item?.member_touched ?? "";
function memberLine(item) {
	const who = memberWho(item);
	if (!who || !OWNER) return "";
	return `<div class="run-member"><span>${esc(who)} edited this item. Only you can start an agent on it.</span><button type="button" class="ghost sm" data-agents-ok title="Allow agents to read ${esc(who)}’s changes and start automatically through Autopilot.">Allow automatic runs</button></div>`;
}
/** The reader can redraw without unmounting a live run or its controls. */
function runPanel(item) {
	if (!item?.id || (!runOf(item) && (!runs.info?.on || !canExplain(item)) && !memberLine(item))) return "";
	return `<div class="run-box" data-run-item="${esc(item.id)}"></div>`;
}
function drawRunParts(el, parts) {
	// Remove obsolete sections first so keyedList never has to move a focused control past one.
	for (const child of [...el.children]) if (!parts[child.dataset.key]) child.remove();
	keyedList(el, Object.keys(parts).filter((key) => parts[key]), (key) => key, (key) => parts[key]);
}
function runParts(item, r) {
	const member = memberLine(item);
	if (!r) {
		if (!runs.info?.on || !canExplain(item)) return { member };
		const why = restartWhy(item), kind = restartKind(item);
		const explains = "Choose “Explain” for a summary of the item and what you need to do. The agent won’t change the project.";
		const agent = isCodex() ? "Codex" : runs.info?.kind === "dsh" ? "DeepSeek Harness" : "Claude Code";
		const hint = kind === "take" ? `“Run with an agent” assigns this item to ${agent} and starts a session in ${runFolder(item)}. ${explains}`
			: kind ? `Run starts ${agent} in ${runFolder(item)}. You can follow the session here. ${explains}`
			: explains;
		return { top: '<div class="run-top"><h3>Agent</h3></div>', member, choice: choiceHtml(item), actions: actsHtml(item, null),
			hint: `<p class="run-muted run-hint">${esc(why || hint)}</p>` };
	}
	const tail = runView.ev.get(r.id)?.events.length === 0 && r.tail;
	return {
		member, top: '<div class="run-top"></div>', sub: runSubtitle(r),
		error: r.error && `<p class="run-err">${esc(r.error)}</p>`,
		refused: r.refused && `<p class="run-err">Permissions blocked ${esc(r.refused)}. Check Settings → Agents → Launch command.</p>`,
		feed: tail ? `<pre class="run-tail" data-run="${r.id}"></pre>` : `<div class="run-feed" aria-live="polite" data-run="${r.id}"></div>`,
		queued: runQueuedHtml(r), permissions: runPermsHtml(r), choice: choiceHtml(item), actions: actsHtml(item, r),
	};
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
		<div class="perm-acts"><button type="button" class="primary sm" data-perm="${p.id}" data-perm-answer="allow">Allow</button><button type="button" class="ghost sm" data-perm="${p.id}" data-perm-answer="run" title="${esc(`Allow all uses of ${tool} until this run ends`)}">Allow ${esc(tool)} for this run</button><button type="button" class="ghost sm danger" data-perm="${p.id}" data-perm-answer="deny">Deny</button></div></div>`;
}
// Answered from this page, until the board's lists catch up. Kept apart: what api() gives is never changed in place.
const permAnswered = new Set();
/** The run's permissions waiting for you: what its events said last, else the board's list. */
/** Messages waiting for the run to end (live.ts tellRun): they go to the agent then. */
function runQueuedHtml(r) {
	if (r.ended_at || !r.queued) return "";
	let q = [];
	try { q = JSON.parse(r.queued); } catch {}
	return q.length ? `<div class="run-queued"><b>Messages queued until this run ends</b>${q.map((m) => `<div class="run-queued-msg">${md(m.text)}</div>`).join("")}</div>` : "";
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
		toast(answer === "deny" ? "Request denied. The agent will continue without this permission." : answer === "run" ? `Allowed ${permTool(p)} for the rest of this run` : "Request approved");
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
	const box = p.el.querySelector(".run-box");
	const r = runOf(p.item);
	p.live = runLive(p.item);
	drawRunParts(box, runParts(p.item, r));
	if (!r) return;
	drawRunHead(box.querySelector(".run-top"), r, runsOf(p.item));
	drawRunFeed(box.querySelector(".run-feed, .run-tail"), r);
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
	if (runs.panel !== p || !p.el.isConnected) return;
	clearTimeout(runs.timer);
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
			// Refresh the reply controls and item history without moving the panel.
			if (typeof readerRedraw === "function") readerRedraw(p.item.id);
			if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		}
	} catch {}
	if (runs.panel === p && runLive(p.item)) runs.timer = setTimeout(() => runPanelPoll(p), 2000);
}
/** Wires the panel in `el` (which holds runPanel(item)): its buttons, and its output while the run goes on. */
function wireRunPanel(el, item) {
	const p = el._panel ??= { el, item };
	p.item = item;
	// A background inbox refresh must not steal polling from the open sheet.
	if (typeof readerOpen === "function" && readerOpen() && !el.closest("dialog")) return;
	if (runs.panel === p) {
		const started = !p.live && runLive(item);
		runPanelDraw();
		if (started) runPanelPoll(p);
		return;
	}
	runs.panel = p;
	clearTimeout(runs.timer);
	const v = rvFor(item.id);
	el.onclick = (e) => runPanelClick(e, p);
	el.onchange = (e) => runChoiceChange(e, p);
	runPanelDraw();
	// Run history (with their output), once per item; then what they did.
	// (A copy: api() hands back the very object it cached.)
	(v.list ? Promise.resolve() : api(`/api/runs?item=${item.id}`).then((list) => {
		if (runView.item !== item.id) return;
		runView.list = list.map((x) => ({ ...x }));
		if (typeof readerRedraw === "function") readerRedraw(item.id);
	}))
		.catch(() => {})
		.then(() => runPanelPoll(p));
}
/** When the sheet closes, a reader still visible under it (the Inbox pane) takes its live run back. */
function resumeRunPanel() {
	const el = [...document.querySelectorAll(".run-box")].find((el) => el._panel && el.isConnected && el.getClientRects().length && !el.closest("dialog"));
	if (el) wireRunPanel(el, el._panel.item);
}
hooks.readerClosed.push(() => {
	clearTimeout(runs.timer);
	runs.panel = null;
	resumeRunPanel();
});
async function runPanelClick(e, p) {
	const q = (s) => e.target.closest(s);
	if (q("[data-run-all]")) { runView.all.add(runOf(p.item)?.id); return runPanelDraw(); }
	if (q("[data-agents-ok]")) {
		try {
			// A copy: the item may be the very object api() keeps.
			p.item = { ...p.item, ...(await api(`/api/items/${p.item.id}/agents-ok`, { method: "POST", body: "{}" })), member_wrote: "" };
			toast("Automatic runs allowed");
		} catch (err) { toast(err.message); }
		if (typeof readerRefresh === "function") readerRefresh(p.item.id);
		return runPanelDraw();
	}
	const copy = q("[data-run-copy]");
	if (copy) {
		toast((await copyText(copy.dataset.runCopy)) ? "Command copied. Paste it into a terminal on the computer that ran the agent." : `Couldn’t copy the command. ${copy.dataset.runCopy}`);
		return;
	}
	if (q("[data-run-tell]")) { if (typeof readerTellAgent === "function") readerTellAgent(p.item.id); return; }
	if (q("[data-run-reset]")) return saveRunChoices(p, { model: null, effort: null, mode: null });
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
			toast(explain ? "The agent will add a summary to this item" : take ? "Assigned to an agent. Work has started." : "Agent started");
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
		if (typeof readerRedraw === "function") readerRedraw(p.item.id);
		runPanelDraw();
		return runPanelPoll(p);
	}
	const sel = e.target.closest("[data-run-ch]");
	if (!sel) return;
	const k = sel.dataset.runCh;
	const value = sel.value === "" ? null : sel.value === "-" ? "" : sel.value;
	sel.blur();
	sel.value = sel.querySelector("option[selected]")?.value ?? "";
	if (value === "danger-full-access" && !(await confirmFullAccess("this task"))) return;
	return saveRunChoices(p, { [k]: value });
}
async function saveRunChoices(p, patch) {
	const id = p.item.id;
	const controls = p.el.querySelectorAll(".run-choice select, [data-run-reset], [data-run-start], [data-run-tell]");
	const enabled = [...controls].filter(el => !el.disabled);
	for (const el of enabled) el.disabled = true;
	try {
		const i = await api(`/api/items/${id}/agent`, { method: "PUT", body: JSON.stringify(patch) });
		if (p.item.id !== id) return;
		// A copy, as above; the reader asks for the item again.
		p.item = { ...p.item, ...Object.fromEntries(["agent_model", "agent_effort", "agent_mode"].map((key) => [key, i[key] ?? null])) };
		toast(`Future runs on this item will use ${choiceText((x) => itemChoice(i, x)) || "the agent's defaults"}`);
		loadItems();
		if (typeof readerRefresh === "function") readerRefresh(p.item.id);
	} catch (err) { toast(err.message); }
	finally { for (const el of enabled) el.disabled = false; }
	runPanelDraw();
}
/* ---------- Settings → Agents ---------- */

TAB_IC.agents = '<rect x="2.25" y="3" width="11.5" height="9.5" rx="1.75"/><path d="m5 6.25 2 1.75-2 1.75M8.5 9.75h2.5"/>';

function agentDefaults(off, approval) {
	if (runs.info?.kind === "dsh") return {
		model: optionList(['<div class="so-wide">Choose the model and effort level in DeepSeek Harness.</div>']),
		permissions: optionList([approval], { note: 'DeepSeek Harness uses the permissions in its <a href="#settings/agents/command">launch command</a>.' }),
	};
	const cmd = runs.info?.starts?.command ?? {};
	const opts = (k, none) => {
		const said = cmd[k];
		const known = choicesFor(k, setting("agents.codex-model")).some(([x]) => x === said);
		// The command's own value stands for '' (as the command says), so it isn't offered twice.
		return [[ "", said ? `${chWord(k, said)} (as the command says)` : none ], ...choicesFor(k, setting("agents.codex-model")).filter(([x]) => !(known && x === said))];
	};
	const splits = runs.info?.starts?.splits !== false;
	const cant = splits ? "" : " <b>Your launch command runs multiple commands. Set these options directly in the launch command.</b>";
	const modelKey = isCodex() ? "agents.codex-model" : "agents.model";
	const effortKey = isCodex() ? "agents.codex-effort" : "agents.effort";
	const fallback = isCodex() ? "Codex default" : "Claude Code's default";
	const model = optionList([
		optRow({ label: "Model", hint: isCodex() ? "Default for new Codex runs. You can override it on each task." : "Choose a default Claude Code model. You can override it in the agent panel for each item.", bind: { setting: modelKey }, control: ctlSelect({ setting: modelKey }, opts("model", fallback), { label: "Model agents start with" }), off }),
		optRow({ label: "Effort", hint: "Higher effort takes more time and uses more of your plan.", bind: { setting: effortKey }, control: ctlSelect({ setting: effortKey }, opts("effort", fallback), { label: "Effort agents start with" }), off }),
	]);
	if (isCodex()) {
		const bind = { setting: "agents.codex-mode" };
		const modes = cmd.mode ? opts("mode", "Workspace") : CODEX_ACCESS.map(([v, t]) => [v === "workspace-write" && setting(bind.setting) !== v ? "" : v, t]);
		const permissions = optionList([optRow({
			label: "Access",
			hint: "Read only allows inspection. Workspace allows edits in the project. Full access allows commands and changes outside the project without asking. Explanations always use read-only access.",
			bind, control: ctlSelect(bind, modes, { label: "Codex access" }), off,
		})]);
		return { model, permissions };
	}
	const permissions = optionList([
		approval,
		optRow({
			label: "Permission mode",
			hint: `<b>Auto</b> lets Claude Code check actions for risk. <b>Accept edits</b> allows file edits and preapproved commands. <b>Plan only</b> allows reading and planning. <b>Don't ask</b> permits only preapproved actions. <b>Bypass permissions</b> disables permission checks.${CLOUD ? " The computer running the agent asks you before enabling bypass." : ""}${cant}`,
			bind: { setting: "agents.mode" },
			control: ctlSelect({ setting: "agents.mode" }, opts("mode", "As the command says"), { label: "Mode agents start in" }),
			off,
		}),
	], { note: "You can override this mode for an item. Sessions moved to Claude Desktop use the default set there." });
	return { model, permissions };
}
function runsSettings() {
	const info = runs.info;
	if (!info || !Object.keys(state.settingDefs).length) return {};
	const t = runs.test;
	const testOut = runs.testing ? `<small>Checking…</small>`
		: t ? `<small class="${t.ok ? "run-ok" : "run-bad"}">${t.ok ? `Found ${esc(t.path)}: ${esc(t.version)}. All options are supported.` : esc(t.problem)}${!t.ok && t.version ? ` (${esc(t.version)})` : ""}</small>` : "";
	const spent = info.cap ? `$${info.spent.toFixed(2)} of $${info.cap} so far today` : info.spent ? `$${info.spent.toFixed(2)} so far today` : "";
	const off = !setting("agents.on");
	const dsh = info.kind === "dsh";
	const intro = isCodex() ? "Codex uses your local CLI sign-in and plan. Messages arrive after the current run ends." : dsh
		? "DeepSeek Harness runs unattended in the project folder using your saved account, model and limits. It reports no cost, so the daily spending cap only covers Claude Code. DSH cannot ask for permissions on the board and receives messages after its run ends."
		: "Claude Code runs unattended in the project folder using your account, plan limits or API credits.";
	const cmdKey = isCodex() ? "agents.codex-command" : dsh ? "agents.dsh-command" : "agents.command";
	const cmdValue = setting(cmdKey);
	const cmdChanged = JSON.stringify(cmdValue) !== JSON.stringify(state.settingDefs[cmdKey]?.default);
	const cmdHint = `Workbench runs this command in Bash from the project folder. It uses your shell’s PATH and provides
		<code>$WB_PROMPT</code>, <code>$WB_ITEM</code>, <code>$WB_TITLE</code>, <code>$WB_PROJECT</code> and <code>$WB_SESSION</code>.
		${isCodex() ? "Continue resumes the original Codex thread." : dsh ? "Continue uses the session ID returned by DeepSeek Harness." : "Use the session ID with <code>claude --resume</code> to continue in a terminal."}`;
	const cmdUnattended = isCodex() ? "<code>wb codex -w</code> starts Codex in a separate Git worktree. Outside Git it uses the project folder. Sign in with <code>codex login</code> first." : dsh
		? `<code>wb dsh</code> runs DeepSeek Harness in a sandbox with access to the project folder and Workbench tools. It cannot answer approval prompts.
			With <code>-w</code>, it works on a separate branch. It can write to the Git directory to commit changes and to the main checkout during merges.
			<code>--permission-mode danger-full-access</code> removes the sandbox. <code>--approval-policy never</code> rejects actions that require approval.`
		: `The default command gives Claude Code access to Workbench tools. It uses <code>-w</code> to work on a separate branch.
			With <code>--permission-mode auto</code>, Claude Code checks edits and commands for risk. Choose <code>dontAsk</code> to allow only actions approved in your Claude Code settings.
			Add <code>--max-budget-usd 5</code> to cap each run at $5.`;
	const cmdNote = "Use <b>Test the command</b> to check the program version and supported options without starting an agent.";
	const cmdTextarea = `<textarea data-setting="${cmdKey}" data-type="string" rows="3" spellcheck="false" aria-label="The command that starts an agent">${esc(cmdValue)}</textarea>`;
	const approval = optRow({ label: "Ask for permission on the board", hint: `Starting with the next run, review blocked actions in the Inbox or agent panel. Allow once, allow for the run or deny. After ${PERM_MIN} minutes without a reply, the board denies this and all later requests for that run.${dsh ? " This option only applies to Claude Code." : ""}`, bind: { setting: "agents.ask" }, control: ctlToggle({ setting: "agents.ask" }, { label: "Ask for permission on the board" }), off });
	const start = optionList([
		optRow({ label: "Default agent", hint: intro, bind: { setting: "agents.kind" }, control: ctlRadios({ setting: "agents.kind" }, [["codex", "Codex"], ["claude", "Claude Code"], ["dsh", "DeepSeek Harness"]], { label: "Default agent" }) }),
		optRow({ label: "Let the board start agents", hint: "Enables Run, Answer &amp; send and automatic starts.", bind: { setting: "agents.on" }, control: ctlToggle({ setting: "agents.on" }, { label: "Let the board start agents" }) }),
		optRow({ label: "Control agents from paired phones", hint: "Allow paired phones to start, stop and message agents. You can always answer from a phone.", bind: { setting: "agents.phone" }, control: ctlToggle({ setting: "agents.phone" }, { label: "A paired phone may start agents" }), off }),
	]);
	const limits = optionList([
		optRow({ label: "Maximum simultaneous runs", hint: `${info.running} running now.`, bind: { setting: "agents.at-once" }, control: ctlNumber({ setting: "agents.at-once" }, { min: 1, max: 10, unit: "agents", label: "Agents running at once, at most" }), off }),
		optRow({ label: "Daily run limit", hint: `${info.today} started today. The limit resets at <a href="#settings/you">${String(setting("day.start")).padStart(2, "0")}:00</a>.`, bind: { setting: "agents.per-day" }, control: ctlNumber({ setting: "agents.per-day" }, { min: 1, max: 200, unit: "agents", label: "Agents started per day, at most" }), off }),
		optRow({ label: "Daily usage limit", hint: `Pause new runs when today’s <a href="/usage">usage</a> reaches this amount. Active runs can finish. On a subscription, API prices estimate usage without adding a charge. Use 0 for no limit.${isCodex() ? " Codex runs do not count toward this limit." : dsh ? " DeepSeek Harness runs do not count toward this limit." : ""}${spent ? ` <b>${esc(spent)}</b> at API prices.` : ""}`, bind: { setting: "agents.day-dollars" }, control: ctlNumber({ setting: "agents.day-dollars" }, { min: 0, max: 10000, unit: "dollars", label: "No new agent once today's runs come to this many dollars at API prices (0 for no cap)" }), off }),
	]);
	const autopilot = optionList(autopilotRows(off));
	const command = optionList([`<div class="agents-tab"><div class="so-wide run-cmd">
			${cmdTextarea}
			<div class="row"><button type="button" class="ghost sm" data-run-test${runs.testing ? " disabled" : ""}>Test the command</button>${cmdChanged ? `<button type="button" class="ghost sm" data-reset="setting:${cmdKey}">Back to the default</button>` : ""}${testOut}</div>
			<p class="hint">${cmdHint}</p>
			<p class="hint">${cmdUnattended}</p>
			<details class="fold run-prompt" data-key="run-prompt"${isOpen("run-prompt")}><summary>Agent instructions</summary><pre>${esc(info.prompt)}</pre></details></div></div>`], { note: cmdNote });
	return { start, ...agentDefaults(off, approval), limits, autopilot, command };
}
$("#settings-view").addEventListener("click", async (e) => {
	const test = e.target.closest("[data-run-test]");
	if (test) {
		runs.testing = true;
		renderSettings();
		const command = $('#settings-view .run-cmd textarea')?.value;
		try { runs.test = await api("/api/runs/test", { method: "POST", body: JSON.stringify({ command }) }); }
		catch (err) { runs.test = { ok: false, problem: err.message }; }
		runs.testing = false;
		renderSettings();
	}
});
onSettingsChange((key) => {
	if (key === "agents.kind" || key === "agents.command" || key === "agents.codex-command" || key === "agents.dsh-command") runs.test = null;
	if (!key || key.startsWith("agents.")) runsLoad();
});
/* ---------- end: Answer & send ---------- */
