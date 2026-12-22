/* ---------- Start next: agents' work you could set going from the top of the Inbox (inbox.js draws it in its head) ---------- */

// One quiet line ("4 ready to start"), unfolded by its arrow (kept in this browser): the first startable item of each
// project's Next up (GET /api/queue's `next`, plan.ts), as many as the limits leave room for, started one after another
// through Run's own path (sendItem, dispatch.js), so each starts with its own model, effort and mode. Only where the
// board may start agents (Run's checks); a project whose autopilot is on is left out (it starts its own).
// What finished while you were away is Catch up's (catchup.js), and what to unblock first is the top of the Inbox's own
// lists, so neither is said here again.
const PLAN_START_MAX = 4;
const plan = { starting: false };

const planAuto = (slug) => !!state.allProjects?.find((p) => p.slug === slug)?.autopilot || !!state.projects.find((p) => p.slug === slug)?.autopilot;
const planOpen = () => folds["ib:start"] === true;

// What Start next would start, and why not more: null where the board doesn't start agents from here.
function planStarts() {
	const info = typeof runs === "object" ? runs.info : null;
	if (!info?.on || !info.allowed) return null;
	const all = (ib.q?.next ?? []).filter((i) => inGroup(i.project) && !planAuto(i.project) && (canSend(i) || (info.limited && sendWhy(i) === info.why)));
	const free = info.limited ? 0 : Math.max(0, Math.min(info.atOnce - info.running, info.perDay - info.today));
	const n = Math.min(free, all.length, PLAN_START_MAX);
	const pick = all.slice(0, n || Math.min(all.length, PLAN_START_MAX));
	const why = n ? (all.length > n && free === n ? `${all.length - n} more when a slot is free` : "") : info.why || "No free slot: the limits are reached (Settings → Agents).";
	return { pick, n, why };
}

// The Inbox's head calls this: "" where nothing can be started.
function planHtml() {
	const s = planStarts();
	if (!s?.pick.length) return "";
	const open = planOpen();
	return `<section class="pl" aria-label="Start next"><button type="button" class="pl-line" data-pl-fold aria-expanded="${open}"><span>${s.pick.length} ready to start</span>${IB_ARROW}</button>
		${open ? `<ul class="pl-list">${s.pick.map((i, n) => `<li><button type="button" class="pl-title${n < s.n ? "" : " pl-off"}" data-pl-open="${i.id}"><span>${esc(i.title)}</span><small>${esc(projectName(i.project))}</small></button></li>`).join("")}</ul>
			<div class="pl-start"><button type="button" class="primary sm" data-pl-start${s.n && !plan.starting ? "" : " disabled"}>${plan.starting ? "Starting…" : s.n === 1 ? "Start it" : `Start these ${s.n || s.pick.length}`}</button>${s.why ? `<span class="pl-why">${esc(s.why)}</span>` : ""}</div>` : ""}</section>`;
}

/* ---------- What it does ---------- */

const planRepaint = () => { if (ibOn() && ib.loaded && !ib.accepting) ibPaintHead(); };
async function planStart() {
	const s = planStarts();
	if (!s?.n || plan.starting) return;
	const list = s.pick.slice(0, s.n);
	plan.starting = true;
	planRepaint();
	let started = 0;
	const failed = [];
	try {
		for (const i of list) {
			try { await sendItem(i.id); started++; } catch (e) { failed.push(`wb-${i.ref}: ${e.message}`); }
		}
	} finally { plan.starting = false; }
	const rest = (ib.q?.next?.length ?? 0) - list.length;
	toast([
		started ? `Started ${started === list.length ? (started === 1 ? "it" : `all ${started}`) : `${started} of ${list.length}`}` : "None started",
		failed.length ? `${failed.length === 1 ? "one" : failed.length} didn't: ${failed[0]}` : "",
		!failed.length && s.why && rest > 0 ? s.why : "",
	].filter(Boolean).join(". "));
	await inboxLoad();
	planRepaint();
}

$(".ib-head", inboxEl).addEventListener("click", (e) => {
	const t = e.target;
	if (t.closest("[data-pl-fold]")) {
		if (planOpen()) delete folds["ib:start"]; else folds["ib:start"] = true;
		localSet("folds", JSON.stringify(folds));
		return planRepaint();
	}
	if (t.closest("[data-pl-start]")) return planStart();
	const open = t.closest("[data-pl-open]");
	if (open) openItemById(Number(open.dataset.plOpen)).catch((err) => toast(err.message));
});
// Runs load on their own (dispatch.js): Start next follows what they allow.
hooks.redraw.push(planRepaint);
