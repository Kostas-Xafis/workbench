/* ---------- What the board showed last, kept in this browser: the next open draws it at once ---------- */

// The page remembers the last answer to each address with its ETag (`kept`, core.js), but only while it's open, so
// every open began at "Loading…" with the whole board on its way. The answers the opening draws from (KEEP) are also
// kept in this browser's own database (IndexedDB), and start() (boot.js) opens from them:
// 1. keptOpen(): while the page draws itself for the first time, api() takes its answers from here, without asking.
// 2. keptDrawn(): from then on api() asks the board as ever, starting with everything that was just drawn (keptAsk).
//    It sends the kept ETags, so what hasn't changed is a 304 and draws nothing, and the rest is what changed.
// It's written when the page is idle, once a minute at most after the opening, and when it's put away. It's dropped
// when it's another person's, from other versions of the page's scripts (an answer may have another shape), older than
// KEEP_DAYS, when this device is no longer paired (core.js; the pairing page deletes it too) and by Delete local copy
// (Settings → About).
// Without IndexedDB (a private window, a browser that refuses it) nothing here does anything.
// The same file says when the board can't be reached, and as of when what shows is (boardLost, boardHeard).
const KEEP_DAYS = 14;
// A database that doesn't answer (it happens in Safari) holds the opening back this long at most, once.
const KEEP_WAIT = 1000;
// Written this long after an answer: soon while the page opens (the Agents place's first answer can take a while, and a
// visit can be short), then once a minute.
const keptDelay = () => (performance.now() < 30e3 ? 4000 : 60e3);
// The addresses kept, each with what asks the board for it again. A * is the part that changes from open to open: only
// the last one asked is kept, so there are never more records than lines here. Not kept: the vault, usage, data
// sources and jobs (an address or a command may hold a key), and /api/items with every detail (notifications').
const keptProjects = () => loadProjects();
const KEEP = {
	"/api/projects": keptProjects,
	"/api/orgs": keptProjects,
	"/api/settings": () => loadSettings(),
	"/api/settings/defs": async () => { state.settingDefs = await api("/api/settings/defs"); },
	"/api/items?bodies=open&view=board": () => loadItems(),
	"/api/items?bodies=open&view=board&project=*": () => loadItems(),
	"/api/links": () => loadLinks(),
	"/api/reports": () => loadReports(),
	"/api/trackers": () => loadTrackers(),
	"/api/git": () => loadRepos(),
	"/api/goals": () => loadGoals(),
	"/api/rulings": () => loadRulings(),
	"/api/autopilot": () => apLoad(),
	"/api/runs": () => runsLoad(),
	"/api/queue": () => inboxLoad(),
	"/api/queue?all=1": () => inboxLoad(),
	"/api/catchup": () => catchLoad(),
	"/api/agents?project=*&since=*": () => agLoad(),
	// The Inbox asks for this one once a minute at most: now all the same.
	"/api/agents?since=*": () => { ib.agentsAt = 0; return ibAgentsLoad(); },
	"/api/today?project=*&since=*": () => loadProjectDone(),
};
const keep = {
	db: null, opening: localGet("kept") === "1", off: false,
	// What was read (by key), which of it was drawn and not yet asked again, and what's written (key → address and ETag).
	records: new Map(), drawn: new Set(), wrote: new Map(), timer: 0,
	// When the board last answered, and when it did for each key; the wait before a failure is said.
	heard: 0, seen: {}, lost: 0,
};

/* ---------- What fits (test/kept.test.ts) ---------- */

/** The key an address is kept under; "" when it isn't kept. */
function keptKey(path) {
	const key = path.replace(/([?&](?:project|since)=)[^&]*/g, "$1*");
	return Object.hasOwn(KEEP, key) ? key : "";
}
/** What an answer looks like from outside: how long its lists are, and that they're of objects. A record says its own. */
const keptShape = (data) => Array.isArray(data) ? `${data.length} ${data.every((x) => x && typeof x === "object")}`
	: Object.entries(data).map(([k, v]) => `${k} ${Array.isArray(v) ? v.length : typeof v}`).join();
/** A record as it's written. A tracker's command stays out (it may hold a key), so its list is asked for whole. */
function keptRecord(key, path, { tag, data }) {
	if (key === "/api/trackers") { data = data.map(({ command, ...t }) => t); tag = ""; }
	return { key, path, tag, data, shape: keptShape(data) };
}
/** Whether a record read back is one, whole: anything else is left out, and asked for as if it weren't kept. */
const keptWhole = (r) => !!r && typeof r.path === "string" && !!r.key && keptKey(r.path) === r.key && typeof r.tag === "string"
	&& !!r.data && typeof r.data === "object" && keptShape(r.data) === r.shape;
/** Whether what's kept is this page's: the same person and scripts, and not too old. `about` came with it, `now` is this page's. */
const keptFits = (about, now) => !!about && about.who === now.who && about.files === now.files && about.at <= now.at && keptYoung(about.at, now.at);
const keptYoung = (at, now) => now - at < KEEP_DAYS * 86400e3;
/** What can be drawn for an address: its own record, or one that says the same. Undefined when there's none. */
function keptFor(path, records) {
	const own = records.get(keptKey(path)), mine = own?.path === path;
	const q = new URLSearchParams(path.split("?")[1]);
	// One project's items are among every project's too, in the same order: whichever the board answered last.
	const all = path.startsWith("/api/items?bodies=open&view=board&project=") && records.get("/api/items?bodies=open&view=board");
	if (all && !(mine && own.seen >= all.seen)) return all.data.filter((i) => i.project === q.get("project"));
	if (mine) return own.data;
	// The Agents place since another visit: the same lanes, and of what finished, what's since then.
	if (own && path.startsWith("/api/agents?project=*&")) {
		const since = Date.parse(q.get("since"));
		const finished = own.data.finished.filter((x) => parseTime(x.done_at) >= since);
		return { ...own.data, finished, counts: { ...own.data.counts, finished: finished.length } };
	}
}

/* ---------- The browser's database ---------- */

function keptDb() {
	return keep.db ??= new Promise((ok, no) => {
		const r = indexedDB.open("workbench", 1);
		r.onupgradeneeded = () => r.result.createObjectStore("kept", { keyPath: "key" });
		r.onsuccess = () => {
			// Deleted from elsewhere (the pairing page), or closed by the browser: opened again when it's needed.
			r.result.onversionchange = () => { r.result.close(); keep.db = null; };
			r.result.onclose = () => { keep.db = null; };
			ok(r.result);
		};
		r.onerror = r.onblocked = () => no(r.error);
	}).catch((e) => { keep.db = null; throw e; });
}
const keptStore = async (mode) => (await keptDb()).transaction("kept", mode).objectStore("kept");
// Whose board this is, and the versions of the scripts that draw it (index.html names each by its hash).
function keptAbout() {
	const { person = "", member = "", guest = "", cloud = "" } = document.documentElement.dataset;
	return { key: "about", who: [person, member, guest, cloud].join("|"), files: [...document.querySelectorAll('script[src^="/ui/"]')].map((s) => s.getAttribute("src")).join(" "), at: Date.now() };
}
async function keptRead() {
	const all = await Promise.race([
		keptStore("readonly").then((box) => new Promise((ok, no) => { const r = box.getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); })),
		new Promise((_, no) => setTimeout(() => no(new Error("this browser's database doesn't answer")), KEEP_WAIT)),
	]);
	// Every script of the page is named once it's all here.
	if (document.readyState === "loading") await new Promise((ok) => document.addEventListener("DOMContentLoaded", ok, { once: true }));
	const about = all.find((r) => r?.key === "about");
	if (!keptFits(about, keptAbout())) throw new Error("another person's, or another version's");
	keep.heard = about.at;
	keep.seen = { ...about.seen };
	for (const r of all) {
		if (!keptWhole(r) || !keptYoung(keep.seen[r.key], Date.now())) continue;
		keep.records.set(r.key, { ...r, seen: keep.seen[r.key] });
		if (!r.tag) continue;
		kept.set(r.path, { tag: r.tag, data: r.data });
		keep.wrote.set(r.key, `${r.path} ${r.tag}`);
	}
}
// Read as soon as this file runs, while the rest of the page loads.
const keptReady = keep.opening ? keptRead().catch(() => { keptForget(); }) : Promise.resolve();

/** Writes what changed since the last time. The board's answers are written whole; one that didn't change isn't. */
async function keptSave() {
	clearTimeout(keep.timer);
	keep.timer = 0;
	if (keep.off || keep.opening || !keep.heard) return;
	try {
		const box = await keptStore("readwrite");
		// Nothing here is this page's yet: what's left from before goes.
		if (!keep.wrote.size) box.clear();
		// The last one asked of those that share a key (`kept` has it last).
		const last = new Map();
		for (const [path, answer] of kept) { const key = keptKey(path); if (key) last.set(key, [path, answer]); }
		for (const [key, [path, answer]] of last) {
			const id = `${path} ${answer.tag}`;
			if (keep.wrote.get(key) === id) continue;
			box.put(keptRecord(key, path, answer));
			keep.wrote.set(key, id);
		}
		box.put({ ...keptAbout(), at: keep.heard, seen: keep.seen });
		// A place not opened for that long.
		for (const key of Object.keys(KEEP)) if (!keptYoung(keep.seen[key], Date.now())) { box.delete(key); keep.wrote.delete(key); }
		// No room, say: all of it again next time.
		box.transaction.onabort = () => keep.wrote.clear();
		// Now, not when the page gets round to it: it may be on its way out.
		box.transaction.commit?.();
		localSet("kept", "1");
	} catch { keep.wrote.clear(); }
}
const keptIdle = () => (window.requestIdleCallback ? requestIdleCallback(keptSave, { timeout: 5000 }) : keptSave());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") keptSave(); });
addEventListener("pagehide", keptSave);

/** Drops everything kept, here and in the browser. `stop`: and this page keeps nothing more (Delete local copy, unpaired). */
async function keptForget({ stop = false } = {}) {
	if (stop) keep.off = true;
	keep.opening = false;
	for (const m of [keep.records, keep.wrote, kept]) m.clear();
	try { localStorage.removeItem("wb.kept"); } catch {}
	try { (await keptStore("readwrite")).clear(); } catch {}
}
// Dropped by another tab of this browser: this one doesn't write it again.
addEventListener("storage", (e) => { if (e.key === "wb.kept" && !e.newValue) keep.off = true; });

/* ---------- The opening ---------- */

/** What api() gives while the page first draws itself; undefined to ask the board. */
async function keptAnswer(path) {
	await keptReady;
	const data = keep.opening && keptKey(path) ? keptFor(path, keep.records) : undefined;
	if (data !== undefined) keep.drawn.add(keptKey(path));
	return data;
}
/** Whether the board can open from what's kept: everything start() waits for is there, and the project it opens on. */
async function keptOpen() {
	await keptReady;
	const has = (path) => keptFor(path, keep.records) !== undefined;
	return keep.opening &&= ["/api/projects", "/api/orgs", "/api/settings", "/api/settings/defs", "/api/items?bodies=open&view=board", "/api/links", "/api/reports", "/api/trackers"].every(has)
		&& (!state.project || keptFor("/api/projects", keep.records).some((p) => p.slug === state.project));
}
/** The first view is drawn: from here on the board is asked, first of all for what was drawn from what's kept. */
async function keptDrawn() {
	// Every kept answer is drawn before a new task starts: none of them waits for anything.
	if (keep.opening) await new Promise((ok) => setTimeout(ok));
	keep.opening = false;
	keep.records.clear();
	keptAsk();
	// Open by the time the page is put away, which leaves no time for it.
	if (!keep.off) keptDb().catch(() => {});
}
function keptAsk() {
	for (const again of new Set([...keep.drawn].map((key) => KEEP[key]))) (async () => again())().catch(() => {});
}

/* ---------- Whether the board answers ---------- */

const lostEl = document.createElement("p");
lostEl.id = "board-lost";
lostEl.setAttribute("role", "status");
lostEl.hidden = true;
$("#content").append(lostEl);
/** A request that got no answer: asked once more a moment later, unless another one is answered meanwhile. */
function boardLost() { keep.lost ||= setTimeout(boardCheck, 1500); }
async function boardCheck() {
	try {
		const res = await fetch("/api/ping", { cache: "no-store", signal: AbortSignal.timeout(4000) });
		if (res.status < 502) return boardHeard();
	} catch {}
	if (!keep.lost) return;
	const at = keep.heard && (dayDiff(new Date(keep.heard)) === 0 ? clockOf(keep.heard) : when(keep.heard));
	lostEl.textContent = `Can't reach the board.${at ? ` Showing it as of ${at}.` : ""}`;
	lostEl.hidden = false;
	keep.lost = setTimeout(boardCheck, 5000);
}
/** The board answered: `path` when it's one of the page's own reads, which is now as the board has it. */
function boardHeard(path) {
	if (keep.lost) {
		clearTimeout(keep.lost);
		keep.lost = 0;
		// Back: everything again at once, and what's still only from what was kept.
		if (!lostEl.hidden) { lostEl.hidden = true; liveRefresh(); keptAsk(); }
	}
	if (path === undefined) return;
	keep.heard = Date.now();
	const key = keptKey(path);
	if (key) keep.seen[key] = keep.heard;
	keep.drawn.delete(key);
	if (!keep.off) keep.timer ||= setTimeout(keptIdle, keptDelay());
}

/** Settings → Appearance. */
const keptRow = () => optRow({
	label: `Reopen the last board view<span class="scope browser" title="${SCOPE.browser[1]}">${SCOPE.browser[0]}</span>`,
	hint: keep.off ? "Local copy deleted. Workbench will save a new copy the next time you open the board."
		: `This device keeps a copy for up to ${KEEP_DAYS} days for faster startup. It excludes the vault, usage and data sources. Removing the device clears the copy.`,
	control: `<button type="button" class="ghost sm" data-kept-forget${keep.off ? " disabled" : ""}>Delete local copy</button>`,
});
document.addEventListener("click", (e) => {
	if (e.target.closest("[data-kept-forget]")) keptForget({ stop: true }).then(() => { toast("Forgotten"); renderSettings(); });
});
