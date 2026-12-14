/* ---------- Live updates (src/pulse.ts) ---------- */
// One WebSocket to the board (GET /api/live) while the page shows. The board says "changed" after any write, and the
// page loads what changed at once (liveRefresh, the same loads as the 10-second look in boot.js, which stays as the
// fallback while the socket is down). It also says who else has an item open, shown in the reader's top line; the
// page tells it which item its reader shows (the one on screen, looked at every LIVE_LOOK_MS).
// What other files ask of this one: liveUp() (the socket is open), liveHere(itemId) → "Maria has it open" or "",
// live.team (the board has more than one person), and liveRefresh() for anything that wants the whole page fresh now.

const live = { ws: null, up: false, tries: 0, timer: 0, sent: undefined, here: {}, team: false, refreshing: false, again: false, lastFull: 0 };
const LIVE_LOOK_MS = 1500;
// The socket's keep-alive: the cloud board answers "ping" without waking (worker/src/helper.ts's auto-response).
const LIVE_PING_MS = 30e3;

const liveUp = () => live.up;

/** Everything the 10-second look loads, at once; one at a time, and once more if something changed meanwhile. */
async function liveRefresh() {
	if (live.refreshing) { live.again = true; return; }
	live.refreshing = true;
	try {
		live.lastFull = Date.now();
		await Promise.allSettled([loadSettings(), loadProjects(), loadItems(), loadLinks(), loadReports(), loadTrackers()]);
		refreshReport();
		hookRun(hooks.refresh);
	} finally {
		live.refreshing = false;
		if (live.again) { live.again = false; liveRefresh(); }
	}
}

function liveConnect() {
	if (live.ws || document.visibilityState !== "visible") return;
	let ws;
	try {
		ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/live`);
	} catch { return liveLater(); }
	live.ws = ws;
	ws.onopen = () => {
		live.up = true;
		live.tries = 0;
		live.sent = undefined;
		liveLook();
		// What changed while it was down.
		if (Date.now() - live.lastFull > 3000) liveRefresh();
	};
	ws.onmessage = (e) => {
		if (e.data === "pong") return;
		let m;
		try { m = JSON.parse(e.data); } catch { return; }
		if (m.t === "changed") liveRefresh();
		else if (m.t === "presence") {
			const team = !!m.team;
			live.here = m.open || {};
			livePaint();
			// Cards say whose agent once there's more than one person (project.js pjRunState).
			if (team !== live.team) { live.team = team; hookRun(hooks.refresh); }
		}
	};
	ws.onclose = () => {
		const was = live.ws === ws;
		if (was) { live.ws = null; live.up = false; live.here = {}; livePaint(); }
		if (was) liveLater();
	};
	ws.onerror = () => { try { ws.close(); } catch {} };
}
// Again after a moment, a little longer each time it fails (1 s up to 30 s).
function liveLater() {
	clearTimeout(live.timer);
	const ms = Math.min(30e3, 1000 * 2 ** Math.min(live.tries++, 5));
	live.timer = setTimeout(liveConnect, ms);
}
function liveSend(m) {
	if (live.up) try { live.ws.send(typeof m === "string" ? m : JSON.stringify(m)); } catch {}
}

/** The item a reader on screen shows, if any: the sheet's first, then the Inbox's pane. */
function liveShown() {
	for (const host of document.querySelectorAll(".rd")) {
		if (!host.getClientRects().length || host.closest("[hidden]")) continue;
		const id = Number(host.dataset.item);
		if (id) return id;
	}
	return null;
}
function liveLook() {
	const id = liveShown();
	if (id === live.sent) return;
	live.sent = id;
	liveSend({ t: "open", item: id });
}

/** Who else has it open, in words: "Maria has it open", "Maria and Nikos have it open". */
function liveHere(id) {
	const names = live.here[id] ?? [];
	if (!names.length) return "";
	const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	return `${who} ${names.length === 1 ? "has" : "have"} it open`;
}
// The readers' lines that say so (reader.js ctxHtml puts one in each).
function livePaint() {
	for (const el of document.querySelectorAll("[data-here]")) {
		const text = liveHere(Number(el.dataset.here));
		el.textContent = text;
		el.hidden = !text;
	}
}

document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") { liveConnect(); liveLook(); }
	else if (live.ws) { const ws = live.ws; live.ws = null; live.up = false; clearTimeout(live.timer); try { ws.close(); } catch {} }
});
setInterval(() => { if (live.up) liveLook(); }, LIVE_LOOK_MS);
setInterval(() => liveSend("ping"), LIVE_PING_MS);
hooks.start.push(() => { live.lastFull = Date.now(); liveConnect(); });
