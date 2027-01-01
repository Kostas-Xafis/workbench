/* ---------- Usage: Claude Code and ChatGPT (Codex), a place of its own (#usage) ---------- */

// From GET /api/usage (usage.ts), which reads Claude Code and Codex transcripts on this computer (on the cloud board, a computer
// that syncs with it reads them): cost at API list prices and tokens by type, for every project or one, over a
// time range, charted by project, model or app, and broken down by project, session, model, day or app. It opens from
// the foot of the nav, for the project you're on; members don't have it (the board refuses them).
//
// Its address keeps what it shows, so Back, a reload and a link come back to it: #usage, #usage/<project key> (a board
// project's slug, or "~…" for a folder that isn't on the board), and the rest after "?": app, range (24h, 7d, 30d,
// 90d, all; 30d unless said), metric (tokens; cost unless said), split (the chart's: project, model, app) and table
// (the breakdown's: project, session, model, day, app). Opening a project from the list is a step in history; the
// other choices change the address in place. The old page at /usage sends you here (routes.ts).
//
// Everything is inside one function, so its names don't meet the board's (scripts share one global scope).
(() => {
"use strict";

// Row columns from /api/usage
const H = 0, MODEL = 1, PROJ = 2, SESS = 3, APP = 4, SIDE = 5, REQ = 6, IN = 7, W5 = 8, W1 = 9, CR = 10, OUT = 11, COST = 12, OTHER = 13, LONG = 14, FAST = 15;
const HOUR = 3600e3, DAY = 864e5;
const RANGES = [["24h", "Past 24 hours"], ["7d", "Past 7 days"], ["30d", "Past 30 days"], ["90d", "Past 90 days"], ["all", "All time"]];
const METRICS = [["cost", "Cost"], ["tokens", "Tokens"]];
const APP_NAMES = { codex: "ChatGPT (Codex)", "claude-desktop": "Claude Desktop", cli: "Claude CLI", "sdk-cli": "Claude Agent SDK", "sdk-ts": "Claude Agent SDK", "sdk-py": "Claude Agent SDK", unknown: "Unknown" };
const SLOTS = 8;
// Usage has its own clock. The board's fallback poll can itself be a minute apart.
const EVERY = 60e3;

const ui = { project: "", app: "", range: "30d", metric: "cost", split: "", table: "", tableAll: false };
let data = null, loadErr = "", loading = false, manual = false;
let nextLoad = 0, loadTimer;

/* The place: a bar of choices over what they show. */
const view = document.createElement("section");
view.id = "usage-view";
view.setAttribute("aria-label", "Usage");
view.hidden = true;
view.innerHTML = `<div class="us">
	<div class="us-bar">
		<select class="k-pick us-pick" data-us="project" aria-label="Project"></select>
		<select class="k-pick us-pick" data-us="app" aria-label="App"></select>
		<select class="k-pick us-pick" data-us="range" aria-label="Time range"></select>
		<span class="spacer"></span>
		<div class="us-seg" data-us="metric" role="group" aria-label="Measure"></div>
		<button type="button" class="icon-btn" data-us="refresh" title="Refresh usage" aria-label="Refresh usage"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round"><g stroke-width="1.5"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3"/></g></svg></button>
	</div>
	<div class="us-main" data-us="main"></div>
</div>`;
$("#content").append(view);
const q = (s) => view.querySelector(s);
const el = (k) => q(`[data-us="${k}"]`);
const usOn = () => !view.hidden;

// ---------- formatting ----------
const fmtTok = (n) => {
	const a = Math.abs(n);
	if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e11 ? 0 : a >= 1e10 ? 1 : 2).replace(/\.0+$/, "") + "B";
	if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e8 ? 0 : 1).replace(/\.0$/, "") + "M";
	if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "K";
	return String(Math.round(n));
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmtCost = (n) => (n > 0 && n < 0.01 ? "<$0.01" : usd.format(n));
const fmtCostShort = (n) => (n >= 1e4 ? "$" + (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "K" : n >= 100 ? "$" + Math.round(n) : n >= 1 ? "$" + n.toFixed(n >= 10 ? 0 : 1).replace(/\.0$/, "") : n > 0 ? "$" + n.toFixed(2) : "$0");
const fmtInt = (n) => Math.round(n).toLocaleString("en-US");
const fmtPct = (x) => (x >= 0.995 ? "100" : x >= 0.1 ? (x * 100).toFixed(1) : x > 0 && x < 0.001 ? "<0.1" : (x * 100).toFixed(1)) + "%";
const fmtVal = (n) => (ui.metric === "cost" ? fmtCost(n) : fmtTok(n));
const fmtAxis = (n) => (ui.metric === "cost" ? fmtCostShort(n) : fmtTok(n));
const tokens = (r) => r[IN] + r[W5] + r[W1] + r[CR] + r[OUT] + (r[OTHER] || 0);
const noPrice = (t) => t.tokens > 0 && t.unpriced === t.tokens;
const costLabel = (t) => noPrice(t) ? "—" : fmtCost(t.cost);
const requests = (t) => t.other ? (t.req ? fmtInt(t.req) + "+ requests" : "Requests unknown") : plural(t.req, "request");
const metricOf = (r) => (ui.metric === "cost" ? r[COST] : tokens(r));
// Days and times as the rest of the board writes them (time.js): "3 Nov", "Tue 3 Nov", "14:05".
const fDay = (t) => day(t);
const fLong = (t) => day(t, { weekday: true });
const fTime = (t) => clockText(new Date(t));
const fHour = (t) => `${new Date(t).toLocaleDateString([], { weekday: "short" })} ${fTime(t)}`;
const dur = (ms) => {
	const m = Math.round(ms / 60000);
	if (m < 1) return "<1 min";
	if (m < 60) return m + " min";
	const h = Math.floor(m / 60);
	return h < 48 ? `${h} h ${m % 60} min` : `${Math.round(h / 24)} days`;
};
const plural = (n, w) => `${fmtInt(n)} ${w}${n === 1 ? "" : "s"}`;
const appName = (a) => APP_NAMES[a] ?? a;
const modelName = (m) => {
	if (m.startsWith("gpt-")) return m.replace(/^gpt-/, "GPT-").replace(/-([a-z])/g, (_, c) => " " + c.toUpperCase());
	const x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(m);
	return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? "." + x[3] : ""}` : m.replace(/^claude-/, "");
};

// ---------- time buckets ----------
function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function rangeStart() {
	const now = Date.now();
	if (ui.range === "24h") return Math.floor(now / HOUR) * HOUR - 23 * HOUR;
	if (ui.range === "7d") return startOfDay(now) - 6 * DAY;
	if (ui.range === "30d") return startOfDay(now) - 29 * DAY;
	if (ui.range === "90d") return startOfDay(now) - 89 * DAY;
	let min = Infinity;
	for (const r of data.rows) if (r[H] < min) min = r[H];
	return min === Infinity ? startOfDay(now) - 29 * DAY : startOfDay(min);
}
/** The chart's buckets: hours for a day, 6 hours for a week, days up to ~4 months, weeks beyond. */
function buckets(start) {
	const now = Date.now();
	const out = [];
	if (ui.range === "24h") { for (let t = start; t <= now; t += HOUR) out.push(t); return { list: out, unit: "hour" }; }
	if (ui.range === "7d") {
		for (let d = start; d <= now; d = startOfDay(d + DAY + 2 * HOUR)) for (let h = 0; h < 24; h += 6) { const t = new Date(d); t.setHours(h); if (t.getTime() <= now) out.push(t.getTime()); }
		return { list: out, unit: "6h" };
	}
	const days = Math.round((now - start) / DAY);
	if (days <= 130) { for (let d = start; d <= now; d = startOfDay(d + DAY + 2 * HOUR)) out.push(d); return { list: out, unit: "day" }; }
	const d = new Date(start); d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
	for (let t = d.getTime(); t <= now; t = startOfDay(t + 7 * DAY + 2 * HOUR)) out.push(t);
	return { list: out, unit: "week" };
}
function bucketIndex(list, t) {
	let lo = 0, hi = list.length - 1;
	if (t < list[0]) return -1;
	while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (list[mid] <= t) lo = mid; else hi = mid - 1; }
	return lo;
}
const bucketLabel = (t, unit) =>
	unit === "hour" ? fHour(t) : unit === "6h" ? `${fDay(t)}, ${fTime(t)}–${fTime(t + 6 * HOUR)}` : unit === "week" ? `Week of ${fDay(t)}` : fLong(t);

// ---------- entities and colours ----------
// Colour follows the entity, never its rank in the current view: slots go by all-time cost, once per load.
let colorOf = {};
function assignColors() {
	colorOf = { project: new Map(), model: new Map(), app: new Map() };
	for (const [dim, col] of [["project", PROJ], ["model", MODEL], ["app", APP]]) {
		const tot = new Map();
		for (const r of data.rows) tot.set(r[col], (tot.get(r[col]) ?? 0) + r[COST]);
		[...tot].sort((a, b) => b[1] - a[1]).forEach(([id], i) => colorOf[dim].set(id, i < SLOTS - 1 ? `var(--us-s${i + 1})` : "var(--us-so)"));
	}
}
const dims = {
	project: { col: PROJ, name: (i) => data.projects[i].name, color: (i) => colorOf.project.get(i) },
	model: { col: MODEL, name: (i) => modelName(data.models[i].id), color: (i) => colorOf.model.get(i) },
	app: { col: APP, name: (i) => appName(data.apps[i]), color: (i) => colorOf.app.get(i) },
};

// ---------- filters ----------
function projectIndexSet() {
	if (!ui.project) return null;
	const s = new Set();
	data.projects.forEach((p, i) => { if (p.key === ui.project || (ui.project === "~other" && !p.board)) s.add(i); });
	return s;
}
function filtered() {
	const start = rangeStart();
	const ps = projectIndexSet();
	const ai = ui.app ? data.apps.indexOf(ui.app) : -1;
	return { start, rows: data.rows.filter((r) => r[H] + HOUR > start && (!ps || ps.has(r[PROJ])) && (ai < 0 || r[APP] === ai)) };
}
function sum(rows) {
	const t = { req: 0, in: 0, w5: 0, w1: 0, cr: 0, out: 0, cost: 0, other: 0, unpriced: 0, sessions: new Set(), savings: 0, sub: 0, subTokens: 0, subPriced: false };
	for (const r of rows) {
		t.req += r[REQ]; t.in += r[IN]; t.w5 += r[W5]; t.w1 += r[W1]; t.cr += r[CR]; t.out += r[OUT]; t.cost += r[COST];
		t.other += r[OTHER] || 0;
		t.sessions.add(r[SESS]);
		const p = data.models[r[MODEL]].price;
		if (r[SIDE]) {
			t.sub += r[COST];
			t.subTokens += tokens(r);
			if (p) t.subPriced = true;
		}
		if (p) t.savings += (r[CR] * (p[0] - p[2]) * (r[LONG] || r[FAST] ? 2 : 1)) / 1e6;
		else t.unpriced += tokens(r);
	}
	t.tokens = t.in + t.w5 + t.w1 + t.cr + t.out + t.other;
	t.value = ui.metric === "cost" ? t.cost : t.tokens;
	return t;
}
function group(rows, col) {
	const m = new Map();
	for (const r of rows) {
		let g = m.get(r[col]);
		if (!g) m.set(r[col], (g = { id: r[col], rows: [] }));
		g.rows.push(r);
	}
	return [...m.values()].map((g) => ({ id: g.id, ...sum(g.rows) })).sort((a, b) => b.value - a.value);
}

// ---------- the address ----------
const fromHash = (h) => {
	const m = /^#usage(?:\/([^?]*))?(?:\?(.*))?$/.exec(h);
	if (!m) return null;
	let project = "";
	try { project = decodeURIComponent(m[1] ?? ""); } catch {}
	const p = new URLSearchParams(m[2] ?? "");
	return {
		project,
		app: p.get("app") ?? "",
		range: RANGES.some(([k]) => k === p.get("range")) ? p.get("range") : "30d",
		metric: p.get("metric") === "tokens" ? "tokens" : "cost",
		split: p.get("split") ?? "",
		table: p.get("table") ?? "",
	};
};
const toHash = (s) => {
	const p = new URLSearchParams();
	if (s.app) p.set("app", s.app);
	if (s.range && s.range !== "30d") p.set("range", s.range);
	if (s.metric === "tokens") p.set("metric", "tokens");
	if (s.split) p.set("split", s.split);
	if (s.table) p.set("table", s.table);
	const qs = p.toString();
	return `#usage${s.project ? `/${encodeURIComponent(s.project)}` : ""}${qs ? `?${qs}` : ""}`;
};
/** The usage of a board project, or of everything (""): where the nav's row sends you. */
const usageHref = (slug = "") => toHash({ project: slug });
// A choice made here: the address says it too, in place (no step in history, no routing again).
function remember() {
	const h = toHash(ui);
	if (location.hash !== h) {
		history.replaceState(null, "", location.pathname + location.search + h);
		router.hash = location.hash;
		router.params = fromHash(h);
	}
	retitle();
}
const scopeName = () => {
	if (!ui.project) return "All projects";
	if (ui.project === "~other") return "Other folders";
	return data?.projects.find((p) => p.key === ui.project)?.name ?? projectName(ui.project);
};

// ---------- controls ----------
// 2–4 fixed choices: a segmented row (Cost / Tokens; the chart's Projects / Models / Apps). More: a dropdown.
function seg(box, list, key, cur = ui[key]) {
	const selected = 'button[aria-pressed="true"]';
	const before = $(selected, box);
	const move = before && before.dataset.k !== cur && markerRect(before);
	const focused = before?.dataset.k !== cur && box.contains(document.activeElement);
	paint(box, list.map(([k, l]) => `<button type="button" data-k="${esc(k)}" aria-pressed="${cur === k}">${cur === k ? '<i aria-hidden="true"></i>' : ""}${esc(l)}</button>`).join(""));
	if (focused) $(selected, box)?.focus({ preventScroll: true });
	if (move) slideMarker(move, $("i", box));
	box.onclick = (e) => {
		const b = e.target.closest("button[data-k]");
		if (b && b.dataset.k !== cur) choose(key, b.dataset.k);
	};
}
const options = (list, cur) => list.map(([k, l]) => `<option value="${esc(k)}"${cur === k ? " selected" : ""}>${esc(l)}</option>`).join("");
function choose(key, value) {
	if (key === "project") {
		view.scrollTop = 0;
		ui.split = ui.table = "";
	}
	ui[key] = value;
	if (key !== "split") ui.tableAll = false;
	remember();
	// Regrouping a chart or table leaves the rest of the report (and scroll position) alone.
	if (key !== "split" && key !== "table") return render(key);
	const { start, rows } = filtered();
	if (key === "split") {
		seg(el("split"), splits(), "split");
		if (!el("hit")) return; // No usage or no prices. Keep the existing explanation.
		drawChart(rows, start, ui.split);
		traceTrend(q(".us-trend"), 260);
	} else {
		drawTable(rows, sum(rows), globalScope());
		pending.delete("table");
		sections.unobserve(el("table"));
		revealBars(el("table"));
	}
}
const globalScope = () => !ui.project || ui.project === "~other";
const splits = () => [["project", "Projects"], ["model", "Models"], ["app", "Apps"]].filter(([k]) => k !== "project" || globalScope());
function fillPicks() {
	const tot = new Map();
	for (const r of data.rows) tot.set(r[PROJ], (tot.get(r[PROJ]) ?? 0) + r[COST]);
	const board = [], other = [];
	data.projects.forEach((p, i) => (p.board ? board : other).push([p, tot.get(i) ?? 0]));
	board.sort((a, b) => b[1] - a[1]); other.sort((a, b) => b[1] - a[1]);
	const opt = (v, l) => `<option value="${esc(v)}"${ui.project === v ? " selected" : ""}>${esc(l)}</option>`;
	const known = new Set(["", "~other", ...data.projects.map((p) => p.key)]);
	// A board project with no usage yet still shows by name, with nothing in it, rather than falling back to all.
	const extra = ui.project && !known.has(ui.project) ? opt(ui.project, projectName(ui.project)) : "";
	paint(el("project"), opt("", "All projects") + extra +
		(board.length ? `<optgroup label="Board projects">${board.map(([p]) => opt(p.key, p.name)).join("")}</optgroup>` : "") +
		(other.length ? `<optgroup label="Other folders">${opt("~other", "All other folders")}${other.map(([p]) => opt(p.key, p.name)).join("")}</optgroup>` : ""));
	el("project").value = ui.project;
	const apps = [...new Set(data.apps)];
	paint(el("app"), `<option value="">All apps</option>` + apps.map((a) => `<option value="${esc(a)}"${ui.app === a ? " selected" : ""}>${esc(appName(a))}</option>`).join(""));
	el("app").value = apps.includes(ui.app) ? ui.app : "";
	paint(el("range"), options(RANGES, ui.range));
	el("range").value = ui.range;
}
for (const key of ["project", "app", "range"]) el(key).onchange = e => choose(key, e.target.value);
el("refresh").onclick = () => load(true);
seg(el("metric"), METRICS, "metric");

// ---------- render ----------
function render(change = "") {
	if (!usOn()) return;
	sections.disconnect();
	seg(el("metric"), METRICS, "metric");
	const main = el("main");
	if (!data) {
		paint(main, loadErr ? emptyState("Couldn't read usage", loadErr, `<button type="button" class="ghost" data-us-retry>Try again</button>`)
			: emptyState("Reading usage…", "The first scan reads local Claude Code and Codex sessions."));
		return;
	}
	fillPicks();
	const { start, rows } = filtered();
	const t = sum(rows);
	const missing = [...new Set(rows.filter((r) => !data.models[r[MODEL]].price).map((r) => data.models[r[MODEL]].id))];
	const isGlobal = globalScope();
	const split = ui.split || (isGlobal ? "project" : "model");
	const unitWord = ui.metric === "cost" ? "cost" : "processed tokens";
	main.innerHTML = `
		<div class="us-hero">
			<div>
				<div class="us-big">${ui.metric === "cost" ? costLabel(t) : fmtTok(t.tokens)}</div>
				<div class="us-big-sub">${plural(t.sessions.size, "session")} · ${requests(t)}${ui.metric === "cost" ? ` · ${fmtTok(t.tokens)} tokens` : ` · ${costLabel(t)}`}</div>
				<div class="us-big-note">${esc(scopeName())} · API list prices</div>
				${t.unpriced ? `<div class="us-big-note">${fmtTok(t.unpriced)} tokens excluded from cost estimates</div>` : ""}
				<ul class="us-legend" data-us="hero"></ul>
			</div>
			<div class="us-card">
				<div class="us-chart-head">
					<h2 data-us="chart-title"></h2><span class="spacer"></span>
					<div class="us-seg" data-us="split" role="group" aria-label="Split the chart by"></div>
				</div>
				<div class="us-chart" data-us="chart"></div>
				<div class="us-chart-legend" data-us="chart-legend"></div>
			</div>
		</div>
		<section>
			<h2>Totals</h2>
			<div class="us-tiles" data-us="tiles"></div>
		</section>
		<section>
			<h2>Usage breakdown</h2>
			<div class="us-card us-mix" data-us="mix"></div>
		</section>
		<section>
			<h2>When you work <small>${unitWord} by weekday and hour, your local time</small></h2>
			<div class="us-card" data-us="heat"></div>
		</section>
		<section>
			<div class="us-bd-head"><h2>Breakdown</h2><span class="spacer"></span><select class="k-pick us-pick" data-us="table-by" aria-label="Break down by"></select></div>
			<div class="us-card us-table" data-us="table"></div>
		</section>
		<p class="us-foot">
			${data.codexFiles != null ? `Scanned ${plural(data.files - data.codexFiles, "Claude Code file")} and ${plural(data.codexFiles, "Codex file")}, including archives. ChatGPT web and mobile chats are outside this report.` : "Includes local Claude Code sessions."}
			Cost estimates use API list prices. Subscription charges and plan limits are separate.
			${t.other ? `Codex reports ${fmtTok(t.other)} tokens without a breakdown or request count.` : ""}
			${missing.length ? `Cost estimates exclude ${esc(missing.join(", "))}.` : ""}
			Updated ${esc(ago(new Date(data.generated)))}.
		</p>`;

	// Hero list: in one project, its models; across projects, the projects (click one to open it).
	const heroDim = isGlobal ? "project" : "model";
	const heroGroups = group(rows, dims[heroDim].col);
	const heroShown = heroGroups.slice(0, 6);
	el("hero").innerHTML = heroShown.map((g) => {
		const d = dims[heroDim];
		const share = t.value ? g.value / t.value : 0;
		const name = heroDim === "project"
			? `<button type="button" class="us-name" data-project="${esc(data.projects[g.id].key)}" title="This project's usage">${esc(d.name(g.id))}<small>${plural(g.sessions.size, "session")}</small></button>`
			: `<span class="us-name">${esc(d.name(g.id))}<small>${requests(g)}</small></span>`;
		return `<li><span class="us-dot" style="background:${d.color(g.id)}"></span>${name}<span class="us-val">${ui.metric === "cost" ? costLabel(g) : fmtTok(g.tokens)}</span>
			<span class="us-meta">${fmtPct(share)} of ${ui.metric === "cost" ? "cost" : "tokens"} · ${ui.metric === "cost" ? fmtTok(g.tokens) + " tokens" : costLabel(g)}</span></li>`;
	}).join("") + (heroGroups.length > heroShown.length ? `<li><span></span><span class="us-meta us-more-note">and ${heroGroups.length - heroShown.length} more in the breakdown below</span></li>` : "");

	seg(el("split"), splits(), "split", split);
	if (ui.metric === "cost" && noPrice(t)) {
		el("chart-title").textContent = "Cost";
		el("chart").innerHTML = emptyState("No prices available", "Select Tokens to see activity over time.");
	} else drawChart(rows, start, split);
	drawTiles(t);
	drawMix(rows, t);
	if (ui.metric === "cost" && noPrice(t)) el("heat").closest("section").hidden = true;
	else drawHeat(rows);
	drawTable(rows, t, isGlobal);
	if (!motionAllowed()) return;
	// A resize or a poll can replace sections before the user reaches them.
	if (change) {
		if (change !== "metric") pending.add("mix");
		pending.add("heat");
		pending.add("table");
	}
	for (const key of pending) sections.observe(el(key));
	if (!change) return;
	traceTrend(q(".us-trend"), change === "enter" ? 460 : 260);
	const direction = change === "metric" && ui.metric === "cost" ? -1 : 1;
	playMotion(q(".us-big"), [
		{ transform: `translateY(${direction * 20}px) scale(.93)`, opacity: 0 },
		{ transform: "none", opacity: 1 },
	], 280, 0, "cubic-bezier(.22, 1.4, .34, 1)");
	cascade(el("hero"), ".us-val", direction * 14, 0, 30);
	if (change !== "metric") revealTotals(el("tiles"));
}

// Lower charts play once, when reached. Never animate hundreds of cells or table rows.
const pending = new Set();
function revealBars(box) {
	if (!motionAllowed()) return;
	// Narrow tables omit the share bars. Bring the new labels in instead.
	if (box.dataset.us === "table" && matchMedia("(max-width: 760px)").matches) return cascade(box, ".us-name-cell", -10, 0);
	const bars = box.querySelectorAll(".us-stack, .us-sbar i");
	for (let i = 0; i < Math.min(bars.length, 8); i++) {
		playMotion(bars[i], [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], 310, i * (box.dataset.us === "mix" ? 70 : 18));
	}
}
// Wait until the first bar or row clears the bottom edge of the viewport.
const sections = new IntersectionObserver(entries => {
	for (const { target, isIntersecting } of entries) {
		if (!isIntersecting || !usOn() || !target.isConnected || !pending.delete(target.dataset.us)) continue;
		sections.unobserve(target);
		if (target.dataset.us === "heat") {
			target.querySelectorAll(".us-heat-row").forEach((row, i) => playMotion(row, [
				{ transform: "translateX(-12px)", opacity: .1 }, { transform: "none", opacity: 1 },
			], 265, 32 * i));
		} else revealBars(target);
	}
}, { root: view, rootMargin: "0px 0px -72px" });

// A project picked from the list: a step in history, so Back goes to where you were.
function openProject(key) {
	go(toHash({ ...ui, project: key, split: "", table: "" }));
}
view.addEventListener("click", (e) => {
	const p = e.target.closest("[data-project]");
	if (p) return openProject(p.dataset.project);
	if (e.target.closest("[data-us-retry]")) return load(true);
	if (e.target.closest("[data-us-more]")) { ui.tableAll = true; const { rows } = filtered(); drawTable(rows, sum(rows), globalScope()); }
});
view.addEventListener("change", (e) => {
	if (e.target.matches('[data-us="table-by"]')) choose("table", e.target.value);
});

// ---------- chart: a line per series over time, crosshair + tooltip ----------
function drawChart(rows, start, split) {
	const d = dims[split];
	const { list, unit } = buckets(start);
	const unitTitle = { hour: "Hourly", "6h": "Every 6 hours,", day: "Daily", week: "Weekly" }[unit];
	el("chart-title").textContent = `${unitTitle} ${ui.metric === "cost" ? "cost" : "processed tokens"}`;
	// Series: up to 7 named, the rest folded into "Other", biggest first.
	const totals = group(rows, d.col);
	const named = totals.filter((g) => d.color(g.id) !== "var(--us-so)").slice(0, SLOTS - 1);
	const namedIds = new Set(named.map((g) => g.id));
	const series = named.map((g) => ({ key: g.id, name: d.name(g.id), color: d.color(g.id), v: new Float64Array(list.length) }));
	const other = { key: "other", name: "Other", color: "var(--us-so)", v: new Float64Array(list.length) };
	const byKey = new Map(series.map((s) => [s.key, s]));
	for (const r of rows) {
		const i = bucketIndex(list, r[H]);
		if (i < 0) continue;
		(namedIds.has(r[d.col]) ? byKey.get(r[d.col]) : other).v[i] += metricOf(r);
	}
	if (other.v.some((x) => x > 0)) series.push(other);
	const wrap = el("chart");
	if (!rows.length) { wrap.innerHTML = emptyState("No usage in this period", "Try a longer date range or select all projects."); el("chart-legend").innerHTML = ""; return; }

	const W = Math.max(320, wrap.clientWidth), Hh = 250, ml = 52, mr = 8, mt = 10, mb = 26;
	const iw = W - ml - mr, ih = Hh - mt - mb;
	const n = list.length;
	const stackTop = new Float64Array(n);
	for (const s of series) for (let i = 0; i < n; i++) stackTop[i] += s.v[i];
	let max = 0;
	// Each series is drawn at its own value (not stacked), so a small one stays a low line instead of riding on the
	// others' total; the tooltip still adds them up.
	for (const s of series) for (let i = 0; i < n; i++) max = Math.max(max, s.v[i]);
	const ticks = niceTicks(max || 1);
	const ymax = ticks[ticks.length - 1];
	const x = (i) => ml + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
	const y = (v) => mt + ih - (v / ymax) * ih;
	let svg = `<svg viewBox="0 0 ${W} ${Hh}" height="${Hh}" role="img" aria-label="${esc(el("chart-title").textContent)}">`;
	for (const tv of ticks) svg += `<line class="gl" x1="${ml}" x2="${W - mr}" y1="${y(tv)}" y2="${y(tv)}"/><text class="ax" x="${ml - 8}" y="${y(tv) + 3.5}" text-anchor="end">${esc(fmtAxis(tv))}</text>`;
	// x labels: about five, evenly spaced
	const want = Math.min(n, W < 560 ? 3 : 5);
	for (let k = 0; k < want; k++) {
		const i = want === 1 ? 0 : Math.round((k / (want - 1)) * (n - 1));
		const t = list[i];
		const lab = unit === "hour" ? fTime(t) : fDay(t);
		svg += `<text class="ax" x="${x(i)}" y="${Hh - 6}" text-anchor="${k === 0 ? "start" : k === want - 1 ? "end" : "middle"}">${esc(lab.toUpperCase())}</text>`;
	}
	// Biggest first, so the smaller lines are drawn over it and stay visible; a light fill under each.
	const fillOpacity = series.length > 1 ? ".12" : ".22";
	svg += '<g class="us-trend">';
	for (const s of series) {
		let top = "";
		for (let i = 0; i < n; i++) top += `${i ? "L" : "M"}${x(i).toFixed(1)},${y(s.v[i]).toFixed(1)}`;
		svg += `<path d="${top}L${x(n - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z" fill="${s.color}" fill-opacity="${fillOpacity}"/>`;
		svg += `<path d="${top}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
	}
	svg += `</g><line class="base" x1="${ml}" x2="${W - mr}" y1="${y(0)}" y2="${y(0)}"/>`;
	svg += `<g data-us="xh" visibility="hidden"><line class="xh" y1="${mt}" y2="${mt + ih}"/>
		${series.map(s => `<circle r="4" fill="${s.color}" stroke="var(--card)" stroke-width="1.5"/>`).join("")}</g>`;
	svg += `<rect data-us="hit" x="${ml - 6}" y="0" width="${iw + 12}" height="${Hh}" fill="transparent" tabindex="0" aria-label="Move along the chart for values"/></svg><div class="us-tip" data-us="tip"></div>`;
	wrap.innerHTML = svg;
	el("chart-legend").innerHTML = series.length > 1 ? series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join("") : "";

	const tip = el("tip"), xh = el("xh"), hit = el("hit");
	let cur = -1;
	const show = (i) => {
		if (cur === i) return;
		inspectChart(wrap, tip);
		cur = i;
		xh.setAttribute("transform", `translate(${x(i)} 0)`);
		xh.setAttribute("visibility", "visible");
		series.forEach((s, j) => xh.children[j + 1].setAttribute("cy", y(s.v[i])));
		const lines = series.filter((s) => s.v[i] > 0 || series.length <= 4).map((s) => `<div class="us-tip-r"><i style="background:${s.color}"></i><span>${esc(s.name)}</span><b>${esc(fmtVal(s.v[i]))}</b></div>`).join("");
		tip.innerHTML = `<div class="us-tip-h">${esc(bucketLabel(list[i], unit))}</div>${lines}${series.length > 1 ? `<div class="us-tip-r us-tip-tot"><span></span><span>Total</span><b>${esc(fmtVal(stackTop[i]))}</b></div>` : ""}`;
		const px = (x(i) / W) * wrap.clientWidth;
		const tw = tip.offsetWidth;
		tip.style.left = Math.max(0, Math.min(wrap.clientWidth - tw, px + 14 + tw > wrap.clientWidth ? px - tw - 14 : px + 14)) + "px";
		tip.style.top = "8px";
	};
	const hide = () => { cur = -1; xh.setAttribute("visibility", "hidden"); tip.style.display = "none"; };
	hit.addEventListener("pointermove", (e) => {
		const box = wrap.getBoundingClientRect();
		const sx = ((e.clientX - box.left) / box.width) * W;
		show(Math.max(0, Math.min(n - 1, Math.round(n === 1 ? 0 : ((sx - ml) / iw) * (n - 1)))));
	});
	hit.addEventListener("pointerleave", hide);
	hit.addEventListener("focus", () => show(n - 1));
	hit.addEventListener("blur", hide);
	hit.addEventListener("keydown", (e) => {
		if (e.key === "ArrowLeft") { show(Math.max(0, (cur < 0 ? n : cur) - 1)); e.preventDefault(); }
		if (e.key === "ArrowRight") { show(Math.min(n - 1, cur + 1)); e.preventDefault(); }
	});
}
function niceTicks(max) {
	const raw = max / 4;
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
	const out = [];
	for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
	if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
	return out;
}

// ---------- totals ----------
function drawTiles(t) {
	const uncachedCost = t.cost && t.cost + t.savings;
	const tile = (k, v, h = "") => `<div class="us-tile"><div class="us-k">${esc(k)}</div><div class="us-v">${v}</div>${h ? `<div class="us-h">${h}</div>` : ""}</div>`;
	el("tiles").innerHTML = [
		tile("Estimated cost", esc(costLabel(t)), t.unpriced ? "Some prices unavailable" : t.sessions.size ? `${esc(fmtCost(t.cost / t.sessions.size))} per session` : ""),
		tile("Processed tokens", esc(fmtTok(t.tokens)), requests(t)),
		tile("Cached input", esc(fmtTok(t.cr)), t.tokens ? `${fmtPct(t.cr / t.tokens)} of tokens` : ""),
		tile("Cache writes", esc(fmtTok(t.w5 + t.w1)), t.w1 ? `${fmtPct(t.w1 / (t.w5 + t.w1))} kept for 1 hour` : ""),
		tile("Uncached input", esc(fmtTok(t.in))),
		tile("Output", esc(fmtTok(t.out)), t.req ? `${esc(fmtTok(t.out / t.req))} per request` : ""),
		tile("Cache savings", noPrice(t) ? "—" : esc(fmtCost(t.savings)), uncachedCost ? `${fmtPct(t.savings / uncachedCost)} less than uncached` : ""),
		ui.metric === "tokens" || (t.subTokens && !t.subPriced)
			? tile("Subagents", fmtTok(t.subTokens), t.tokens ? `${fmtPct(t.subTokens / t.tokens)} of tokens` : "")
			: tile("Subagents", esc(fmtCost(t.sub)), t.cost ? `${fmtPct(t.sub / t.cost)} of cost` : ""),
	].join("");
}

// ---------- composition: tokens vs cost by type ----------
function drawMix(rows, t) {
	// Cost by type needs per-model prices, so add it up per row.
	const c = { in: 0, w: 0, cr: 0, out: 0 };
	for (const r of rows) {
		const p = data.models[r[MODEL]].price;
		if (!p) continue;
		const inputRate = (r[LONG] || r[FAST] ? 2 : 1) / 1e6;
		c.in += r[IN] * p[0] * inputRate;
		c.out += r[OUT] * p[1] * (r[LONG] ? 1.5 : r[FAST] ? 2 : 1) / 1e6;
		c.cr += r[CR] * p[2] * inputRate;
		c.w += (r[W5] * p[3] + r[W1] * p[4]) * inputRate;
	}
	const types = [
		["Input", "var(--us-t1)", t.in, c.in],
		["Cache write", "var(--us-t2)", t.w5 + t.w1, c.w],
		["Cache read", "var(--us-t3)", t.cr, c.cr],
		["Output", "var(--us-t4)", t.out, c.out],
	];
	const bar = (idx, total, fmt, label) => {
		const parts = idx === 2 && t.other ? [...types, ["Unclassified", "var(--us-so)", t.other]] : types;
		return `<div class="us-mix-row"><div class="us-mix-lab"><span>${label}</span><span>${esc(fmt(total))}</span></div>
		<div class="us-stack" role="img" aria-label="${esc(label)}: ${parts.map((ty) => `${ty[0]} ${fmt(ty[idx])}`).join(", ")}">${parts.filter((ty) => ty[idx] > 0).map((ty) => `<div style="flex:${ty[idx] / (total || 1)};background:${ty[1]}" title="${esc(ty[0])}: ${esc(fmt(ty[idx]))} (${fmtPct(ty[idx] / (total || 1))})"></div>`).join("")}</div>
		<div class="us-mix-legend">${parts.map((ty) => `<span><i style="background:${ty[1]}"></i>${esc(ty[0])} <b>${esc(fmt(ty[idx]))}</b> <span>${fmtPct(total ? ty[idx] / total : 0)}</span></span>`).join("")}</div></div>`;
	};
	const ctot = c.in + c.w + c.cr + c.out;
	el("mix").innerHTML = bar(2, t.tokens, fmtTok, "Tokens by type") + (noPrice(t) ? "" : bar(3, ctot, fmtCost, "Cost by type"));
}

// ---------- heatmap: weekday × hour ----------
function drawHeat(rows) {
	const grid = Array.from({ length: 7 }, () => new Float64Array(24));
	const reqs = Array.from({ length: 7 }, () => new Float64Array(24));
	for (const r of rows) {
		const d = new Date(r[H]);
		const wd = (d.getDay() + 6) % 7;
		grid[wd][d.getHours()] += metricOf(r);
		reqs[wd][d.getHours()] += r[REQ];
	}
	let max = 0;
	for (const row of grid) for (const v of row) max = Math.max(max, v);
	const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
	const shade = (v) => (v <= 0 ? "var(--sunk)" : `color-mix(in oklab, var(--us-seq) ${Math.round(18 + 82 * Math.sqrt(v / max))}%, var(--card))`);
	let html = `<div class="us-heat" role="img" aria-label="Usage by weekday and hour"><div><span></span>`;
	for (let h = 0; h < 24; h++) html += `<span class="us-hx">${h % 3 === 0 ? h : ""}</span>`;
	html += "</div>";
	days.forEach((name, wd) => {
		html += `<div class="us-heat-row"><span class="us-hl">${name}</span>`;
		for (let h = 0; h < 24; h++) html += `<span class="us-c" style="background:${shade(grid[wd][h])}" title="${name} ${String(h).padStart(2, "0")}:00–${String(h + 1).padStart(2, "0")}:00 · ${esc(fmtVal(grid[wd][h]))} · ${fmtInt(reqs[wd][h])} requests"></span>`;
		html += "</div>";
	});
	html += `</div><div class="us-heat-scale">Less ${[0.02, 0.15, 0.4, 0.7, 1].map((f) => `<i style="background:${shade(f * max)}"></i>`).join("")} More${max ? ` · busiest hour ${esc(fmtVal(max))}` : ""}</div>`;
	el("heat").innerHTML = html;
}

// ---------- breakdown table ----------
function drawTable(rows, t, isGlobal) {
	const tabs = [...(isGlobal ? [["project", "By project"]] : []), ["session", "By session"], ["model", "By model"], ["day", "By day"], ["app", "By app"]];
	if (!tabs.some(([k]) => k === ui.table)) ui.table = "";
	const which = ui.table || (isGlobal ? "project" : "session");
	const by = el("table-by");
	paint(by, options(tabs, which));
	by.value = which;
	const share = (v) => `<div class="us-share"><span>${fmtPct(t.value ? v / t.value : 0)}</span><span class="us-sbar"><i style="width:${Math.max(0.5, (t.value ? v / t.value : 0) * 100)}%"></i></span></div>`;
	const numCols = (g) => `<td class="r us-narrow-hide">${g.other ? g.req ? fmtInt(g.req) + "+" : "—" : fmtInt(g.req)}</td><td class="r">${esc(costLabel(g))}</td><td class="r">${share(g.value)}</td><td class="r">${esc(fmtTok(g.tokens))}</td>`;
	const head = (first) => `<thead><tr><th>#</th><th>${first}</th><th class="r us-narrow-hide">Requests</th><th class="r">Cost</th><th class="r">Share</th><th class="r">Tokens</th></tr></thead>`;
	let body = "", list;
	const LIMIT = 25;
	if (which === "day") {
		const m = new Map();
		for (const r of rows) { const d = startOfDay(r[H]); let a = m.get(d); if (!a) m.set(d, (a = [])); a.push(r); }
		list = [...m].sort((a, b) => b[0] - a[0]).map(([d, rs]) => ({ id: d, ...sum(rs) }));
		body = (ui.tableAll ? list : list.slice(0, LIMIT)).map((g, i) => `<tr><td class="us-rank">${i + 1}</td><td class="us-name-cell">${esc(fLong(g.id))}<div class="us-sub">${plural(g.sessions.size, "session")}</div></td>${numCols(g)}</tr>`).join("");
	} else if (which === "session") {
		list = group(rows, SESS);
		body = (ui.tableAll ? list : list.slice(0, LIMIT)).map((g, i) => {
			const s = data.sessions[g.id];
			const pj = data.projects[s.project];
			const bits = [isGlobal || ui.project === "~other" ? pj?.name : "", s.branch, `${fDay(s.first)} ${fTime(s.first)}`, dur(s.last - s.first), appName(data.apps[s.app])].filter(Boolean);
			return `<tr><td class="us-rank">${i + 1}</td><td class="us-name-cell"><div class="us-nm"><span>${esc(s.title || "Untitled session")}</span></div><div class="us-sub">${esc(bits.join(" · "))}${g.sub ? ` · subagents ${esc(fmtCost(g.sub))}` : ""}</div></td>${numCols(g)}</tr>`;
		}).join("");
	} else {
		const d = dims[which];
		list = group(rows, d.col);
		body = (ui.tableAll ? list : list.slice(0, LIMIT)).map((g, i) => {
			let sub = plural(g.sessions.size, "session");
			if (which === "project") { const p = data.projects[g.id]; sub += p.board ? "" : " · not on the board"; }
			if (which === "model") { const p = data.models[g.id].price; if (p) sub += ` · from $${p[0]} in / $${p[1]} out per M`; }
			const goTo = which === "project" ? ` class="us-go" data-project="${esc(data.projects[g.id].key)}" title="This project's usage"` : "";
			return `<tr${goTo}><td class="us-rank">${i + 1}</td><td class="us-name-cell"><div class="us-nm"><i style="background:${d.color(g.id)}"></i><span>${esc(d.name(g.id))}</span></div><div class="us-sub">${esc(sub)}</div></td>${numCols(g)}</tr>`;
		}).join("");
	}
	const firstCol = { project: "Project", session: "Session", model: "Model", day: "Day", app: "App" }[which];
	el("table").innerHTML = list.length
		? `<table>${head(firstCol)}<tbody>${body}</tbody></table>${list.length > LIMIT && !ui.tableAll ? `<div class="us-more"><button type="button" class="ghost sm" data-us-more>Show all ${fmtInt(list.length)}</button></div>` : ""}`
		: emptyState("No usage in this period");
}

// ---------- loading ----------
function scheduleLoad() {
	clearTimeout(loadTimer);
	if (loading || !usOn() || document.hidden) return;
	const delay = nextLoad - Date.now();
	if (delay <= 0) load();
	else loadTimer = setTimeout(scheduleLoad, delay);
}
document.addEventListener("visibilitychange", scheduleLoad);

async function load(clicked = false) {
	// A click joins an in-flight fresh read. During the initial preview it requests a fresh read next.
	if (clicked) {
		manual = true;
		el("refresh").classList.add("us-spin");
		if (data) el("main").classList.add("is-loading");
	}
	if (loading) return;
	clearTimeout(loadTimer);
	const first = !data;
	const preview = first && CLOUD && !clicked;
	let changed = false;
	loading = true;
	if (first) el("refresh").classList.add("us-spin");
	try {
		const d = await api("/api/usage?fresh=1", { preview });
		if (d.error) throw new Error(d.error);
		// A preview says how much of the cache's minute is left. Clamp it, and always wait a
		// full interval after a fresh read: a slow scan must not start another one at once.
		const wait = preview && Number.isFinite(d.refreshIn) ? Math.min(EVERY, Math.max(0, d.refreshIn)) : EVERY;
		nextLoad = Date.now() + wait;
		loadErr = "";
		// The same answer (api() gives back the very object on a 304): nothing to draw again.
		if (d !== data) { data = d; assignColors(); changed = true; }
	} catch (e) {
		loadErr = e.message;
		if (data && manual) toast(`Couldn't read usage: ${e.message}`);
		if (!data) changed = true;
		nextLoad = Date.now() + EVERY;
	} finally {
		loading = false;
		manual = preview && manual;
		el("refresh").classList.remove("us-spin");
		el("main").classList.remove("is-loading");
	}
	if (changed) render(first ? "enter" : "");
	if (manual) return load(true);
	scheduleLoad();
}
let resizeT;
addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (usOn() && data) render(); }, 120); });

defineView({
	name: "usage",
	el: view,
	// A member's device has no usage (the board refuses it): their #usage is the Inbox.
	match: (h) => (MEMBER ? null : fromHash(h)),
	hide: () => { clearTimeout(loadTimer); sections.disconnect(); pending.clear(); },
	show: (p, { from }) => {
		// Another project (picked from the list, or Back): its usage from the top.
		if (p.project !== ui.project) view.scrollTop = 0;
		const change = from !== "usage" ? "enter" : Object.keys(p).find(key => p[key] !== ui[key]);
		Object.assign(ui, p, { tableAll: false });
		render(change);
		scheduleLoad();
	},
	title: () => (ui.project ? `Usage · ${scopeName()}` : "Usage"),
	nav: "usage",
});

// The nav's row (index.html) opens it for the project you're on, else for all of them.
const navBtn = $("#usage-btn");
navBtn.onclick = (e) => {
	if (e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
	e.preventDefault();
	const on = currentNav();
	go(usageHref(on?.startsWith("project:") ? on.slice(8) : ""));
};
if (MEMBER) navBtn.hidden = true;
})();
/* ---------- end: Usage ---------- */
