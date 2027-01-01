// Exercise the page's actual refresh functions, with a controllable frame clock and in-memory answers.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function ui(file: string, from = "", to?: string) {
	const code = readFileSync(join(import.meta.dir, "../ui", file + ".js"), "utf8");
	const a = code.indexOf(from), b = to ? code.indexOf(to, a) : code.length;
	if (a < 0 || b < 0) throw new Error(`Missing section in ${file}.js`);
	return code.slice(a, b);
}

test("cached answers skip serialization but a full replacement is compared by value", () => {
	let reads = 0;
	const cached = [{ toJSON: () => { reads++; return { id: 5 }; } }];
	const sameAnswer = new Function(`${ui("core", "const sameAnswer =", "// The last answer")} return sameAnswer;`)();
	expect(sameAnswer(cached, cached)).toBe(true);
	expect(reads).toBe(0);
	expect(sameAnswer(cached, [{ id: 5 }])).toBe(true);
	expect(sameAnswer(cached, [{ id: 7 }])).toBe(false);
});

// Run the Usage loader without any board poll or WebSocket traffic.
function usagePage() {
	return new Function(`
		${ui("usage", "const EVERY =", "/* The place:")}
		let now = 0, alarm, reply;
		const Date = { now: () => now }, CLOUD = true, usOn = () => true;
		const document = { hidden: false, addEventListener() {} };
		const setTimeout = (fn, delay) => alarm = { fn, at: now + delay };
		const clearTimeout = () => alarm = null;
		const requests = [], shown = [], classes = new Set();
		const el = () => ({ classList: { add: c => classes.add(c), remove: c => classes.delete(c) } });
		const assignColors = () => {}, render = () => shown.push(data.generated);
		const api = (path, opts) => new Promise(resolve => {
			requests.push([path, opts.preview]);
			reply = resolve;
		});
		${ui("usage", "// ---------- loading", "let resizeT;")}
		return { load, requests, shown, classes, document, scheduleLoad,
			async answer(value) { reply(value); await Promise.resolve(); },
			tick(ms) { now += ms; if (alarm && alarm.at <= now) alarm.fn(); }
		};
	`)();
}

test("Usage shows an expired preview, draws the new report as soon as it arrives and refreshes on a quiet board", async () => {
	const p = usagePage();
	p.scheduleLoad();
	await p.answer({ generated: 1, refreshIn: 0 });
	expect(p.shown).toEqual([1]);
	expect(p.requests).toEqual([["/api/usage?fresh=1", true], ["/api/usage?fresh=1", false]]);
	p.tick(1500);
	await p.answer({ generated: 2 });
	expect(p.shown).toEqual([1, 2]);
	p.tick(59999);
	expect(p.requests).toHaveLength(2);
	p.tick(1);
	expect(p.requests).toHaveLength(3);
	p.load(true);
	expect(p.classes.has("us-spin")).toBe(true);
	expect(p.requests).toHaveLength(3);
	await p.answer({ generated: 3 });
	expect(p.classes.size).toBe(0);
	p.document.hidden = true;
	p.tick(60000);
	expect(p.requests).toHaveLength(3);
	p.document.hidden = false;
	p.scheduleLoad();
	expect(p.requests).toHaveLength(4);
});

test("a click during the cached preview forces one fresh Usage read even if the cache is young", async () => {
	const p = usagePage();
	p.scheduleLoad();
	p.load(true);
	p.load(true);
	await p.answer({ generated: 1, refreshIn: 45000 });
	expect(p.requests).toEqual([["/api/usage?fresh=1", true], ["/api/usage?fresh=1", false]]);
	await p.answer({ generated: 2 });
	expect(p.shown).toEqual([1, 2]);
	expect(p.classes.size).toBe(0);
});

test("a slow Usage read waits a full interval after it finishes", async () => {
	const p = usagePage();
	p.load(true);
	p.tick(90000);
	await p.answer({ generated: 1 });
	p.tick(59999);
	expect(p.requests).toHaveLength(1);
	p.tick(1);
	expect(p.requests).toHaveLength(2);
});

test("Usage clamps a preview delay longer than its own minute", async () => {
	const p = usagePage();
	p.scheduleLoad();
	await p.answer({ generated: 1, refreshIn: 3600e3 });
	p.tick(59999);
	expect(p.requests).toHaveLength(1);
	p.tick(1);
	expect(p.requests).toHaveLength(2);
});

test("closing a reader sheet gives a visible Inbox run panel back to its live poll", async () => {
	let open = true, draws = 0, polls = 0;
	const runs = { panel: null as Record<string, unknown> | null, timer: 7 };
	const hooks = { readerClosed: [] as (() => void)[] };
	const runView = { item: 0, list: [] };
	const paneItem = { id: 2 }, nextItem = { id: 3 };
	const sheetEl: Record<string, any> = {
		isConnected: true, getClientRects: () => [{}], closest: (s: string) => (s === "dialog" ? {} : null),
		_panel: { el: null, item: { id: 9 }, live: true },
	};
	const paneEl: Record<string, any> = { isConnected: true, getClientRects: () => [{}], closest: () => null, _panel: null };
	const panePanel = { el: paneEl, item: paneItem, live: true };
	const sheetPanel = sheetEl._panel;
	sheetPanel.el = sheetEl;
	paneEl._panel = panePanel;
	runs.panel = sheetPanel;
	const { wireRunPanel } = new Function("runs", "runView", "hooks", "document", "readerOpen", "runLive", "runPanelDraw", "runPanelPoll", "api", "rvFor",
		`${ui("dispatch", "function wireRunPanel", "async function runPanelClick")}
		return { wireRunPanel };`)(
		runs, runView, hooks, { querySelectorAll: () => [sheetEl, paneEl] }, () => open, () => true, () => draws++, () => polls++,
		async () => [], () => runView, () => {}, () => {},
	);
	wireRunPanel(paneEl, nextItem);
	expect(panePanel.item).toBe(nextItem);
	expect(runs.panel).toBe(sheetPanel);
	expect(polls).toBe(0);
	open = false;
	hooks.readerClosed[0]();
	for (let n = 0; n < 4; n++) await Promise.resolve();
	expect(runs.panel).toBe(panePanel);
	expect(draws).toBe(1);
	expect(polls).toBe(1);
});

test("unchanged badge counts don't rebuild the nav, a colour change still does", () => {
	let renders = 0;
	const { navCount, navCountMany, navMine } = new Function("renderNav", `
		${ui("nav", "const navCounts", "const navN =")}
		return { navCount, navCountMany, navMine };`)(() => renders++);
	const counts = [["inbox", 2, "yours"], ["project:demo", 1, "yours"]];
	navCountMany(counts);
	expect(navMine("demo")).toBe(1);
	navCount("agents", 2, "stuck");
	for (let i = 0; i < 50; i++) {
		navCountMany(counts);
		navCount("agents", 2, "stuck");
	}
	expect(renders).toBe(2);
	navCount("agents", 2, "running");
	navCountMany([["inbox", 1, "yours"], ["project:demo", 0, "yours"]]);
	expect(navMine("demo")).toBe(0);
	expect(renders).toBe(4);
});

test("Jobs keeps both counts fresh off screen without touching its rows", async () => {
	const jobsEl = { hidden: true, append() {} };
	const recent = [{ id: 1 }], running = [{ id: 2 }];
	let answer: unknown = { devices: [{ running, recent }], github: { projects: [{ project: "demo", running, recent }] } };
	const counts: (number | string)[] = [];
	let draws = 0, agentDraws = 0;
	const { jobsLoad, jobsRender } = new Function("jobsElStub", "api", "navCount", "agRender", "countDraw", `
		const $ = () => jobsElStub, onScope = () => {}, defineView = () => {};
		const document = { createElement: () => ({ setAttribute() {}, addEventListener() {},
			querySelector() { countDraw(); return {}; } }) };
		const hooks = { start: [], refresh: [], readerProps: [] }, scopeNow = () => "", inGroup = () => true;
		const agOn = () => true, paint = () => {};
		${ui("jobs")}
		return { jobsLoad, jobsRender };`)(jobsEl, async () => answer, (_: string, count: number | string) => counts.push(count),
			() => agentDraws++, () => draws++);
	await jobsLoad();
	await jobsLoad();
	answer = null;
	await jobsLoad();
	expect(counts).toEqual([2, 2, ""]);
	expect(agentDraws).toBe(2);
	expect(draws).toBe(0);
	jobsEl.hidden = false;
	jobsRender();
	expect(draws).toBeGreaterThan(0);
});

test("progress moves only between known, changed readings on a visible board with motion enabled", () => {
	const page = { hidden: false };
	let reduced = false;
	const advance = new Function("document", "matchMedia", `
		${ui("kit", "function playMotion", "const KIND_GLYPH")}
		return advanceBar;`)(page, (query: string) => ({ matches: query === "(prefers-reduced-motion: no-preference)" && !reduced }));
	const moves: unknown[] = [];
	const bar = (scale: number) => ({
		style: { transform: `scaleX(${scale})` },
		animate: (frames: unknown) => moves.push(frames),
	});
	advance(null, bar(.4));
	advance(bar(.4), null);
	advance(bar(.4), bar(.4));
	advance(bar(.4), { style: { transform: "scaleX(1)" } }); // no Web Animations API
	page.hidden = true;
	advance(bar(.4), bar(.5));
	page.hidden = false;
	reduced = true;
	advance(bar(.5), bar(.6));
	expect(moves).toEqual([]);
	reduced = false;
	advance(bar(0), bar(.75));
	expect(moves).toEqual([[{ transform: "scaleX(0)" }, { transform: "scaleX(0.75)" }]]);
});

test("selection markers follow the old bounds, clean up on interruption and skip reduced motion", () => {
	let reduced = false, reads = 0, removed = 0;
	const motion = { frames: [] as unknown[], oncancel() {} };
	const marker = {
		setAttribute() {},
		remove() { removed++; },
		getBoundingClientRect() { reads++; return { top: 100, left: 80, height: 20, width: 40 }; },
		animate: (frames: unknown[]) => Object.assign(motion, { frames }),
	};
	const { slideMarker, moveHighlight } = new Function("document", "matchMedia", `
		${ui("kit", "function playMotion", "const KIND_GLYPH")}
		return { slideMarker, moveHighlight };`)({ createElement: () => marker }, () => ({ matches: !reduced }));
	const old = { top: 40, left: 20, height: 40, width: 30 };
	expect(slideMarker(old, marker).frames[0].transform).toBe("translateX(-60px) scaleX(0.75)");
	expect(slideMarker(old, marker, true).frames[0].transform).toBe("translateY(-60px) scaleY(2)");
	expect(slideMarker(marker.getBoundingClientRect(), marker)).toBeUndefined();
	moveHighlight(old, { append() {} });
	motion.oncancel();
	expect(removed).toBe(1);
	reduced = true;
	reads = 0;
	expect(slideMarker(old, marker)).toBeUndefined();
	expect(reads).toBe(0);
});

test("entering a long list staggers at most five entries and a hidden view does no work", () => {
	const page = { hidden: true };
	const cascade = new Function("document", "matchMedia", `
		${ui("kit", "function playMotion", "const KIND_GLYPH")}
		return cascade;`)(page, () => ({ matches: true }));
	const delays: number[] = [];
	const row = { animate: (_: unknown, opts: { delay: number }) => delays.push(opts.delay) };
	cascade(null, ".row", 0, 10);
	page.hidden = false;
	cascade({ querySelectorAll: () => Array(500).fill(row) }, ".row", 0, 10);
	expect(delays).toHaveLength(5);
	expect(delays[0]).toBe(0);
	expect(delays.every((delay, i) => !i || delay > delays[i - 1])).toBe(true);
});

test("chart inspection finishes the reveal immediately and moving between points keeps the same tip", () => {
	let reduced = false, finishes = 0, entrances = 0;
	const { traceTrend, inspectChart } = new Function("document", "matchMedia", `
		${ui("kit", "function playMotion", "const KIND_GLYPH")}
		return { traceTrend, inspectChart };`)({}, () => ({ matches: !reduced }));
	const chart = { getAnimations: () => [{ finish() { finishes++; } }] };
	const tip = { style: { display: "" }, animate() { entrances++; } };
	inspectChart(chart, tip);
	inspectChart(chart, tip);
	expect(tip.style.display).toBe("block");
	expect(finishes).toBe(1);
	expect(entrances).toBe(1);
	reduced = true;
	tip.style.display = "none";
	traceTrend(tip, 300);
	inspectChart({}, tip);
	expect(tip.style.display).toBe("block");
	expect(entrances).toBe(1);
});

test("Analytics keeps whole stacks together and caps the wave at twelve groups", () => {
	const drawChart = new Function(`
		const labels = {}, dateLabel = String, esc = String, $ = () => ({});
		function paint(box, html) { box.html = html; }
		${ui("analytics", "function drawChart(", "async function load(")}
		return drawChart;`)();
	for (const days of [7, 30, 90]) {
		const now = Array.from({ length: days }, (_, i) =>
			({ date: i, value: i === 3 ? null : 4, parts: [1, 3] }));
		const box = { clientWidth: 570, html: "" };
		drawChart(box, now, now, String, "Visits", ["One", "Two"]);
		const bands = [...box.html.matchAll(/<g class="an-band">(.*?)<\/g>/g)];
		expect(bands.length).toBeLessThanOrEqual(12);
		expect(bands.flatMap(band => band[1].match(/<rect /g) ?? [])).toHaveLength(2 * (days - 1));
		for (const band of bands) expect((band[1].match(/<rect /g) ?? []).length % 2).toBe(0);
	}
});

test("Usage limits the breakdown to eight animated shares and skips hidden reports", () => {
	const page = { hidden: true };
	const reveal = new Function("document", "matchMedia", `
		${ui("kit", "function playMotion", "const KIND_GLYPH")}
		${ui("usage", "function revealBars(", "const sections =")}
		return revealBars;`)(page, (query: string) => ({ matches: query === "(prefers-reduced-motion: no-preference)" }));
	reveal(null);
	page.hidden = false;
	const delays: number[] = [];
	const bar = { animate: (_: unknown, opts: { delay: number }) => delays.push(opts.delay) };
	reveal({ dataset: { us: "table" }, querySelectorAll: () => Array(250).fill(bar) });
	expect(delays).toHaveLength(8);
	expect(delays[7]).toBeGreaterThan(delays[0]);
});

test("linked jobs include failed checks and preserve the board-wide count", () => {
	const { jobs, link, jbView, jbGhView, jobsRunning, match } = new Function(`
		let match;
		const $ = () => ({append(){}}), onScope = () => {}, defineView = v => { match = v.match; };
		const document = { createElement: () => ({ setAttribute() {}, addEventListener() {} }) };
		const hooks = { start: [], refresh: [], readerProps: [] }, scopeNow = () => "", inGroup = () => true;
		const esc = String, readerProp = (key, html) => html;
		${ui("jobs")}
		return { jobs, link: hooks.readerProps[0].html, jbView, jbGhView, jobsRunning, match };`)();
	const item = { ref: "abcd" };
	const running = [{ item }, { item: null }];
	jobs.data = { devices: [{ running, recent: [] }], github: { projects: [{ running: [], recent: [{ item, status: "failed" }] }] } };
	expect(link(item, {})).toContain('href="#jobs/item/abcd">1 running · 1 failed');
	expect(link({ ref: "efgh" }, {})).toBe("");
	expect(match("#jobs/item/abcd")).toEqual({ ref: item.ref });
	expect(match("#jobs")).toEqual({ ref: "" });
	expect(jbView(item.ref)[0].running).toHaveLength(1);
	expect(jbGhView(item.ref)[0].recent).toHaveLength(1);
	expect(jobsRunning()).toBe(2);
});

test("waiting replies and loader updates draw once per frame, newest details win", async () => {
	const frames = new Map<number, () => void>();
	let serial = 0, draws = 0;
	const pending: ((value: { notes: { text: string }[] }) => void)[] = [];
	const { pv, pjLoadWaits, redraw, projectDraw, projectView } = new Function(
		"requestAnimationFrame", "cancelAnimationFrame", "api", "countDraw", `
		const pv = { waits: new Map(), tab: "work" }, projectView = { hidden: false };
		const $ = () => ({}), pjProject = () => null, state = { projects: [] }, paint = countDraw;
		const hooks = { redraw: [], readerClosed: [], refresh: [] };
		${ui("project", "function pjWaitWhy", "function pjSection")}
		${ui("project", "/* ---------- Drawing ---------- */", "function pjSetTab")}
		${ui("project", "hooks.redraw.push(")}
		return { pv, pjLoadWaits, redraw: hooks.redraw[0], projectDraw, projectView };`)(
		(fn: () => void) => { frames.set(++serial, fn); return serial; },
		(id: number) => frames.delete(id),
		() => new Promise((resolve) => pending.push(resolve)),
		() => draws++,
	);
	const rows = Array.from({ length: 20 }, (_, id) => ({ id, updated_at: "first" }));
	pjLoadWaits(rows);
	pjLoadWaits(rows);
	expect(pending).toHaveLength(20);
	pjLoadWaits([{ id: 0, updated_at: "second" }]);
	pending.pop()!({ notes: [{ text: "new" }] });
	for (const send of pending) send({ notes: [{ text: "old" }] });
	await Promise.resolve();
	for (let i = 0; i < 4; i++) redraw();
	expect(pv.waits.get(0).why).toBe("new");
	expect(pv.waits.get(19).why).toBe("old");
	expect(frames.size).toBe(1);
	for (const fn of [...frames.values()]) fn();
	expect(draws).toBe(1);
	redraw();
	expect(frames.size).toBe(1);
	projectDraw(); // An immediate action consumes any pending refresh.
	expect(draws).toBe(2);
	expect(frames.size).toBe(0);
	projectView.hidden = true;
	redraw();
	expect(frames.size).toBe(0);
	projectView.hidden = false;
	pv.tab = "pages";
	redraw(); // Moving a report group restores focus on the new heading right after redraw().
	expect(draws).toBe(3);
	expect(frames.size).toBe(0);
});
