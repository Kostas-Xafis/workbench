/* ---------- Answering: every way an item is answered or settled, in one place ---------- */
// The reader (ui/reader.js) and the queue (ui/queue.js) both answer through `act`: answer, ack, object, done, drop,
// defer, give back, note, update. Each call reloads the board and gives back the item as it is now. With
// { send: true }, an answer or objection also starts an agent on the item in one go (POST /api/runs, dispatch.ts):
// nothing is answered when the agent can't start, and the call throws the reason.
// Also here: what an ask is and says (its choices, the recommended ones, its default and deadline), shared by the
// cards (ui/asks.js), the reader and the queue.

const ASK_KINDS = ["decision", "review", "notice"];
const askList = (s) => { try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const askRecommended = (i) => askList(i.recommended);
// An item's choices, from its options (a JSON list).
const optionsOf = (i) => { try { const l = JSON.parse(i.options || "[]"); return Array.isArray(l) ? l.map(String) : []; } catch { return []; } };
const askMany = (i) => i.pick === "many" && optionsOf(i).length > 0;
// What happens if you say nothing, in words ('' = nothing happens by itself). Same as defaultText in asks.ts.
function askDefaultText(i) {
	if (!i.default_answer) return "";
	if (i.pick === "many" && i.default_answer.startsWith("[")) { const l = askList(i.default_answer); return l.length ? l.join("; ") : "none of them"; }
	return i.default_answer;
}
const askExplicit = (i) => i?.kind === "decision" && i.approval !== "routine";
const askGoesAhead = (i) => !askExplicit(i) && ASK_KINDS.includes(i.kind) && (!!i.default_answer || i.kind === "notice");
// Yours and open: answering is up to you.
const askOpen = (i) => i.owner === "kostas" && OPEN.includes(i.status);
/** When an open ask of yours goes ahead by itself: { at, soon (within a day), what, text }, or null. */
function askDue(i) {
	if (!askOpen(i) || !i.decide_by || !askGoesAhead(i)) return null;
	const at = parseTime(i.decide_by);
	const what = askDefaultText(i);
	return { at, soon: at - Date.now() < 86400e3, what, text: what ? `Goes ahead with ${what} ${when(at)}` : `Closes as seen ${when(at)}` };
}
/** What the agent recommends, in words: its recommended options, else an option marked "(recommended)", else the default. */
function askRecommends(i) {
	const rec = askRecommended(i);
	if (rec.length) return rec.join("; ");
	const marked = optionsOf(i).find((o) => /\(recommended\)\s*$/i.test(o));
	if (marked) return marked.replace(/\s*\(recommended\)\s*$/i, "");
	return askDefaultText(i);
}

// The ticks on pick-many decisions, by item: they start as the agent's recommendation and outlive redraws.
const askTicks = new Map();
const askTicked = (i) => askTicks.get(i.id) ?? new Set(askExplicit(i) ? [] : askRecommended(i));
function askTick(i, option, on) {
	const set = new Set(askTicked(i));
	if (on) set.add(option); else set.delete(option);
	askTicks.set(i.id, set);
}

// Items this tab just changed, so it doesn't notify about its own doing.
const localChanges = new Map();
const touched = (id) => localChanges.set(Number(id), Date.now());

/* The calls. */
async function settled(id, call) {
	touched(id);
	const item = await call();
	askTicks.delete(Number(id));
	await Promise.all([loadItems(), loadProjects()]);
	refreshReport();
	hookRun(hooks.settled, item);
	return item;
}
const itemPost = (id, path, body = {}) => api(`/api/items/${id}/${path}`, { method: "POST", body: JSON.stringify(body) });
// Answer or object, and start an agent on it (dispatch.ts): POST /api/runs answers first, then starts.
const answerRun = (id, body) => settled(id, async () => {
	const res = await startOnComputer({ item: Number(id), ...body });
	if (typeof runsLoad === "function") await runsLoad();
	return res.item;
});
const act = {
	/** An option, your own words, or for a pick-many decision the ticked options ([] = none of them). */
	answer: (id, answer, { send = false, shortcut = false } = {}) => send ? answerRun(id, { answer, shortcut }) : settled(id, () => itemPost(id, "answer", { answer, shortcut })),
	/** Takes a decision's answer back: open again, yours to answer (asks.ts reopenAsk). */
	reopen: (id) => { askReopened = Number(id); return settled(id, () => itemPost(id, "reopen")); },
	/** No objections (a review), Got it (a notice): closes it. */
	ack: (id) => settled(id, () => itemPost(id, "ack")),
	/** Your objection, in your words: back to the agent as a to-do. */
	object: (id, text, { send = false } = {}) => send ? answerRun(id, { object: text }) : settled(id, () => itemPost(id, "object", { text })),
	done: (id) => act.update(id, { status: "done" }),
	drop: (id) => act.update(id, { status: "dropped" }),
	/** Out of the queue until "tomorrow", "in 3 days", "next week" or a date (YYYY-MM-DD); "none" brings it back. */
	defer: (id, until) => settled(id, () => itemPost(id, "defer", { until })),
	/** Back to the agent with your line (empty: "You decide, with your recommendation."). */
	giveBack: (id, text = "") => settled(id, () => itemPost(id, "give-back", { text })),
	/** A line in its history, from you. */
	note: (id, text) => settled(id, () => itemPost(id, "notes", { text })),
	/** Any of the item's fields: { status }, { title }, { body }, { goal_id }, { decide_by: "2026-11-30" | "none" }… */
	update: (id, patch) => settled(id, () => api(`/api/items/${id}`, { method: "PATCH", body: JSON.stringify(patch) })),
};
// The decision just taken back, so the Inbox brings its selection back to it.
let askReopened = null;
/** Says a decision was answered, with Undo: picking an option is one click, so it must be just as easy to take back. */
function toastAnswered(id, said) {
	toast(said, { confirmed: true, action: "Undo", run: () => act.reopen(id).then(() => toast("Answer taken back: pick again")).catch((e) => toast(e.message)) });
}
/* ---------- end: Answering ---------- */
