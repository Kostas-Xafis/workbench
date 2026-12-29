/* Product analytics. UTC days are shared by every project, independent of the viewer's time zone. */
(() => {
"use strict";
if (MEMBER) return;
$("#usage-btn").insertAdjacentHTML("afterend", `<a class="nav-row" id="analytics-btn" href="#analytics" data-nav="analytics"
	title="Analytics · Traffic, users and revenue"><span class="nav-ic">${navSvg(NAV_IC.analytics)}</span><span class="nav-t">Analytics</span></a>`);
const nav = $("#analytics-btn");
const labels = { signups: "Signups", visits: "Visits", users: "Users", paying: "Paying users", trials: "Trials", revenue: "Revenue" };
const keys = Object.keys(labels);
const snapshot = k => ["users", "paying", "trials"].includes(k);
const dates = (today, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(today) - (n - 1 - i) * 864e5).toISOString().slice(0, 10));
const dateLabel = d => day(d + "T12:00:00");
const sum = values => values.length ? values.reduce((a, b) => a + b, 0) : null;
const int = n => n.toLocaleString("en-US");
const pct = n => n.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 1 });
const options = (pairs, selected) => pairs.map(([v, name]) =>
	`<option value="${esc(v)}"${String(v) === String(selected) ? " selected" : ""}>${esc(name)}</option>`).join("");

const view = document.createElement("section");
view.hidden = true;
view.id = "analytics-view";
view.setAttribute("aria-label", "Product analytics");
view.innerHTML = `<div class="us">
	<div class="us-bar">
		<select class="k-pick us-pick" aria-label="Project" data-project></select>
		<select class="k-pick us-pick" aria-label="Time range" data-range></select>
		<select class="k-pick us-pick" aria-label="Revenue currency" data-currency hidden></select>
		<span class="spacer"></span>
		<button class="ghost sm" data-add>+ Add data</button>
		<button class="icon-btn" data-refresh title="Refresh sources" aria-label="Refresh sources">${navSvg('<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3"/>')}</button>
	</div>
	<div class="an-status" role="status"></div>
	<div class="an-main"></div>
</div>`;
$("#content").append(view);
const el = selector => $(selector, view);
let data, ui, loading = false, loaded = 0, failure = "", sourceErrors = [];
const projects = () => state.projects.filter(p => inGroup(p.slug) || p.slug === ui.slug);
const href = (changes = {}) => {
	const { slug, range, metric, currency } = { ...ui, ...changes };
	const q = new URLSearchParams();
	if (range !== 30) q.set("range", range);
	if (metric) q.set("metric", metric);
	if (currency) q.set("currency", currency);
	return `#analytics${slug ? "/" + encodeURIComponent(slug) : ""}${q.size ? "?" + q : ""}`;
};
const pick = changes => go(href(changes), { replace: true });
el("[data-project]").onchange = e => go(href({ slug: e.target.value }));
el("[data-range]").onchange = e => pick({ range: Number(e.target.value) });
el("[data-currency]").onchange = e => pick({ currency: e.target.value });
el("[data-refresh]").onclick = () => load(true);
nav.onclick = e => {
	if (e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
	e.preventDefault();
	const on = currentNav();
	go(href({ slug: on?.startsWith("project:") ? on.slice(8) : "", range: 30, metric: "", currency: "" }));
};

// Show the latest reported snapshot in each period, never the sum of daily account balances.
// Compare only like-for-like projects with complete daily totals or snapshots on both end dates.
function summarize(rows, days, currency) {
	const results = {};
	for (const k of keys) {
		const readings = rows.filter(r => r[k] != null && (k !== "revenue" || r.currency === currency));
		const last = readings.at(-1);
		results[k] = {
			value: snapshot(k) ? last?.[k] ?? null : sum(readings.map(r => r[k])),
			date: last?.date,
			full: snapshot(k) ? last?.date === days.at(-1) : readings.length === days.length,
		};
	}
	return results;
}
function total(groups, k) {
	const reporting = groups.filter(g => g.now[k].value != null);
	const value = sum(reporting.map(g => g.now[k].value));
	const comparable = groups.filter(g => g.now[k].value != null || g.before[k].value != null);
	const full = reporting.every(g => g.now[k].full);
	const previous = comparable.every(g => g.now[k].full && g.before[k].full) ? sum(comparable.map(g => g.before[k].value)) : null;
	return { value, previous, count: reporting.length, full };
}

function render(change = "") {
	if (view.hidden) return;
	const list = projects();
	const selected = list.filter(p => !ui.slug || ui.slug === p.slug);
	paint(el("[data-project]"), options([["", "All projects"], ...list.map(p => [p.slug, p.name])], ui.slug));
	paint(el("[data-range]"), options([7, 30, 90].map(n => [n, `Past ${n} days`]), ui.range));
	el("[data-add]").disabled = !list.length || !data || loading;
	el("[data-refresh]").disabled = loading;
	el("[data-refresh]").classList.toggle("us-spin", loading);
	const errors = sourceErrors.filter(e => selected.some(p => p.slug === e.project));
	paint(el(".an-status"), failure ? esc(failure) : loading ? (data ? "Refreshing…" : "Loading analytics…") :
		errors.map(e => esc(`${projectName(e.project)} · ${e.message}. Showing saved data.`)).join("<br>"));
	if (!data) return;
	const main = el(".an-main");
	const all = dates(data.today, ui.range * 2), current = all.slice(ui.range), prior = all.slice(0, ui.range);
	const rows = data.rows.filter(r => r.date >= all[0] && selected.some(p => p.slug === r.project));
	const currencies = [...new Set(rows.map(r => r.currency).filter(Boolean))].sort();
	const currency = currencies.includes(ui.currency) ? ui.currency : currencies[0];
	const currencyPick = el("[data-currency]");
	currencyPick.hidden = currencies.length < 2;
	paint(currencyPick, options(currencies.map(c => [c, c]), currency));
	const money = new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "EUR" });
	const fmt = (k, n) => n == null ? "—" : k === "revenue" ? money.format(n) : int(n);
	const groups = selected.map(p => {
		const rs = rows.filter(r => r.project === p.slug);
		return { p, now: summarize(rs.filter(r => r.date >= current[0]), current, currency),
			before: summarize(rs.filter(r => r.date < current[0]), prior, currency) };
	});
	const totals = Object.fromEntries(keys.map(k => [k, total(groups, k)]));
	const metric = ui.metric || keys.find(k => totals[k].value > 0) || keys.find(k => totals[k].count) || "signups";
	const available = groups.filter(g => keys.some(k => g.now[k].value != null));
	const title = ui.slug ? selected[0]?.name : "All projects";
	if (!selected.length) {
		paint(main, emptyState(ui.slug ? "Project unavailable" : "No projects here", "", '<a href="#analytics">All projects</a>'));
		return;
	}
	const details = `<div class="an-line"><b>${esc(dateLabel(current[0]))} – ${esc(dateLabel(data.today))}</b>
		<span>${ui.slug ? esc(title) : `${available.length} of ${groups.length} projects reporting`} · UTC · Today so far</span></div>`;
	const tile = k => {
		const { value, previous, count, full } = totals[k];
		const change = previous > 0 ? (value - previous) / previous : null;
		const delta = change == null ? "" : `<small class="${change > 0 ? "up" : change < 0 ? "down" : ""}" title="Compared with the preceding ${ui.range} days">${change > 0 ? "+" : ""}${pct(change)}</small>`;
		const hint = !count ? "No readings" : [
			snapshot(k) ? "Latest" : "Period total", !full ? (snapshot(k) ? "older data" : "partial") : "",
			ui.slug ? "" : `${count} project${count === 1 ? "" : "s"}`,
		].filter(Boolean).join(" · ");
		return `<div class="us-tile"><div class="us-k">${labels[k]}${k === "revenue" && currency ? " · " + esc(currency) : ""}</div>
			<div class="us-v">${esc(fmt(k, value))} ${delta}</div><div class="us-h">${hint}</div></div>`;
	};
	const feedNames = p => data.feeds.filter(f => f.project === p.slug).map(f => f.name === "admin" ? "Users report" : f.name === "cloudflare-visits" ? "Cloudflare" : "Analytics feed");
	const columns = ["users", "paying", "trials", "signups", "visits", "revenue"];
	const tableRow = (name, stats) => `<tr><td>${name}</td>${columns.map(k => {
		const s = stats[k];
		const note = s.value != null && !s.full ? (snapshot(k) ? dateLabel(s.date) : "Partial") : "";
		return `<td class="r">${esc(fmt(k, s.value))}${note ? `<div class="us-sub">${esc(note)}</div>` : ""}</td>`;
	}).join("")}</tr>`;
	const table = ui.slug ? rows.filter(r => r.date >= current[0]).reverse().map(r =>
		tableRow(esc(dateLabel(r.date)), summarize([r], [r.date], currency))).join("") :
		groups.sort((a, b) => (b.now[metric].value ?? -1) - (a.now[metric].value ?? -1)).map(({ p, now }) => {
			const feeds = feedNames(p);
			const desc = feeds.join(" + ") || (keys.some(k => now[k].value != null) ? "Imported" : "No readings");
			return tableRow(`<a href="${esc(href({ slug: p.slug }))}">${logo(p)}<span>${esc(p.name)}<span class="us-sub">${esc(desc)}</span></span></a>`, now);
		}).join("");
	const source = ui.slug && feedNames(selected[0]).join(" + ");
	const chart = `<div class="an-panels">
		<div class="us-card"><div class="an-line"><h2>Daily trend</h2>
			<select class="k-pick" aria-label="Chart metric" data-metric>${options(keys.map(k => [k, labels[k]]), metric)}</select></div>
			<div class="an-headline">${esc(fmt(metric, totals[metric].value))} <span>${snapshot(metric) ? "latest" : "in this period"}</span></div>
			<div class="an-chart"></div></div>
		${paidShare(groups)}</div>`;
	const empty = emptyState("No readings in this period", "Add daily figures, connect a source or try a longer range.", '<button class="primary sm" data-entry>Add data</button>');
	const entering = change === "enter";
	const before = !entering && el(".an-ring .ring-fill")?.getAttribute("stroke-dasharray");
	const metricFocused = document.activeElement === el("[data-metric]");
	paint(main, details + (available.length ? `<div class="us-tiles">${["users", "paying", "visits", "revenue"].map(tile).join("")}</div>${chart}` : empty) +
		(table ? `<div class="an-line"><h2>${ui.slug ? "Daily readings" : "Projects"}</h2><span>${esc(source || (ui.slug ? "Imported" : "Ranked by " + labels[metric].toLowerCase()))}</span></div>
		<div class="us-card us-table"><table><thead><tr><th>${ui.slug ? "Date" : "Project"}</th>${columns.map(k => `<th class="r">${labels[k]}</th>`).join("")}</tr></thead><tbody>${table}</tbody></table></div>` : "") +
		`<p class="an-note">A dash means there’s no data. User counts come from each project’s latest report in this period. Visits, signups and revenue are totals for the days reported. Changes compare complete data with the previous ${ui.range} days.${currencies.length > 1 ? " Revenue includes only " + esc(currency) + "." : ""}
		${selected.some(p => feedNames(p).includes("Cloudflare")) ? "Cloudflare visits are sampled website estimates." : ""}
		${selected.some(p => feedNames(p).includes("Users report")) ? "The Users report counts signups among current accounts. Trials and grants are excluded from paying users." : ""}</p>`);
	if (!available.length) return;
	el("[data-metric]").onchange = e => pick({ metric: e.target.value });
	if (metricFocused && document.activeElement !== el("[data-metric]")) el("[data-metric]").focus({ preventScroll: true });
	// The largest projects have their own series. Remaining projects share the final colour.
	const ranked = groups.filter(g => g.now[metric].value != null);
	const names = ranked.slice(0, 4).map(g => g.p.name);
	if (ranked.length > 4) names.push("Others");
	const slot = new Map(ranked.map((g, i) => [g.p.slug, Math.min(i, 4)]));
	const daily = new Map(all.map(date => [date, { date, value: null, count: 0, parts: names.map(() => null) }]));
	for (const r of rows) {
		if (r[metric] == null || (metric === "revenue" && r.currency !== currency)) continue;
		const d = daily.get(r.date), i = slot.get(r.project);
		d.count++;
		d.value = (d.value ?? 0) + r[metric];
		if (i != null) d.parts[i] = (d.parts[i] ?? 0) + r[metric];
	}
	const series = [...daily.values()];
	drawChart(el(".an-chart"), series.slice(ui.range), series.slice(0, ui.range), n => fmt(metric, n), labels[metric], names);
	if (!change || !motionAllowed()) return;
	// Each band contains complete stacks. The comparison line follows the wave across the dates.
	const bands = main.querySelectorAll(".an-band");
	bands.forEach((band, i) => playMotion(band, [
		{ transform: "scaleY(.04)" }, { transform: "scaleY(1)" },
	], entering ? 320 : 210, i * (entering ? 18 : 10)));
	traceTrend(el(".an-comparison"), entering ? 440 : 260, entering ? 95 : 55);
	playMotion(el(".an-headline"), [{ transform: "translateY(10px)", opacity: .15 }, { transform: "none", opacity: 1 }], 230);
	if (change === "metric") return;
	revealTotals(main);
	const ring = el(".an-ring .ring-fill");
	const after = ring?.getAttribute("stroke-dasharray");
	if (after && after !== before) {
		playMotion(ring, [{ strokeDasharray: before || "0 100" }, { strokeDasharray: after }], entering ? 470 : 305);
		playMotion(el(".an-ring b"), [{ transform: "scale(.65)", opacity: 0 }, { transform: "none", opacity: 1 }],
			340, 85, "cubic-bezier(.22, 1.55, .34, 1)");
	}
}

function paidShare(groups) {
	// Both values must refer to the same day for a meaningful denominator.
	const matching = groups.map(g => g.now).filter(s => s.users.date && s.users.date === s.paying.date);
	const users = sum(matching.map(s => s.users.value)), paying = sum(matching.map(s => s.paying.value));
	const share = users ? paying / users : null;
	const line = (name, n) => `<div class="an-key"><span>${name}</span><b>${n == null ? "—" : int(n)}</b></div>`;
	return `<div class="us-card an-share"><h2>Paid share</h2>
		<div class="an-ring">${ringSvg(100 * (share ?? 0), 136, 13)}<b>${share == null ? "—" : pct(share)}</b></div>
		${line("Paying users", paying)}${line("Other users", users == null ? null : users - paying)}
		<div class="an-note">${matching.length ? `Based on ${int(users)} users across ${matching.length} project${matching.length === 1 ? "" : "s"}` : "Report total users and paying users for the same day to see the percentage."}</div></div>`;
}

// Bars for the selected period, a dashed line for the preceding period. Missing days break the line.
function drawChart(box, now, prior, fmt, label, names) {
	if (now.every(r => r.value == null)) {
		paint(box, emptyState(`No ${label.toLowerCase()} readings`, "Choose another metric or add data."));
		return;
	}
	const width = Math.max(box.clientWidth, 240), height = 184, left = 44, bottom = 158;
	const step = (width - left - 12) / now.length, x = i => left + (i + 0.5) * step;
	const max = Math.max(1, ...now.concat(prior).map(r => r.value ?? 0));
	const base = Math.max(label === labels.revenue ? .01 : 1, 10 ** Math.floor(Math.log10(max / 4)));
	const tick = [1, 2, 2.5, 5, 10].map(v => base * v).find(v => v * 4 >= max);
	const y = n => bottom - (bottom - 10) * n / (tick * 4);
	const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
	const count = Math.min(now.length, Math.max(2, Math.floor((width - left) / 78)));
	const ticks = Array.from({ length: count }, (_, i) => Math.round(i * (now.length - 1) / (count - 1)));
	const lines = Array.from({ length: 5 }, (_, i) => `<path class="grid" d="M${left} ${y(tick * i)}H${width}"/><text x="${left - 7}" y="${y(tick * i) + 4}" text-anchor="end">${compact.format(i * tick)}</text>`).join("");
	const previous = prior.some(r => r.value != null);
	const stacks = now.map(({ value, parts }, i) => {
		if (value == null) return "";
		const rect = (j, top, height) => `<rect fill="var(--an-${j})" x="${x(i) - step * .36}" y="${top}" width="${step * .72}" height="${height}" rx="${Math.min(2, step * .12, height / 3)}"/>`;
		if (!value) return rect(0, bottom - 2, 2);
		let total = 0;
		return parts.map((v, j) => {
			if (!v) return "";
			const start = y(total);
			total += v;
			return rect(j, y(total), start - y(total));
		}).join("");
	});
	// Bound the number of animated groups even at 90 days. Missing days keep their place.
	const stride = Math.ceil(now.length / 12);
	let bars = "";
	for (let i = 0; i < stacks.length; i += stride) {
		const band = stacks.slice(i, i + stride).join("");
		if (band) bars += `<g class="an-band">${band}</g>`;
	}
	const legend = names.map((name, j) => `<span><i style="background:var(--an-${j})"></i>${esc(name)}</span>`).join("");
	const path = prior.map(({ value }, i) => value == null ? "" : `${prior[i - 1]?.value != null ? "L" : "M"}${x(i)} ${y(value)}`).join("");
	const points = prior.map(({ value }, i) => value != null && prior[i - 1]?.value == null && prior[i + 1]?.value == null ?
		`<circle cx="${x(i)}" cy="${y(value)}" r="2" fill="var(--muted)"/>` : "").join("");
	paint(box, `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily ${label.toLowerCase()}">
		${lines}${bars}${previous ? `<g class="an-comparison"><path class="prior" d="${path}"/>${points}</g>` : ""}
		${ticks.map((i, j) => `<text x="${x(i)}" y="179" text-anchor="${j === count - 1 ? "end" : "middle"}">${esc(dateLabel(now[i].date).replace(/,? \d{4}$/, ""))}</text>`).join("")}
		<path class="cursor" visibility="hidden"/></svg>
		<input type="range" min="0" max="${now.length - 1}" value="${now.length - 1}" aria-label="Inspect daily ${label.toLowerCase()}">
		<div class="us-tip"></div><div class="an-legend">${legend}${previous ? '<span class="an-previous">Previous period</span>' : ""}</div>`);
	const tip = $(".us-tip", box), cursor = $(".cursor", box), slider = $("input", box);
	let current = -1;
	const describe = r => `${dateLabel(r.date)} · ${fmt(r.value)}${!ui.slug && r.count ? " · " + r.count + (r.count === 1 ? " project" : " projects") : ""}`;
	const show = i => {
		if (i === current) return;
		current = i;
		inspectChart(box, tip);
		slider.value = i;
		const parts = names.length > 1 ? now[i].parts.flatMap((v, j) => v == null ? [] : [`${names[j]} · ${fmt(v)}`]) : [];
		const lines = [describe(now[i]), ...parts, ...(previous ? [describe(prior[i])] : [])];
		slider.setAttribute("aria-valuetext", lines.join(", "));
		cursor.setAttribute("d", `M${x(i)} 6V${bottom}`);
		cursor.removeAttribute("visibility");
		tip.innerHTML = lines.map(esc).join("<br>");
		tip.style.left = Math.max(0, Math.min(box.clientWidth - tip.offsetWidth, x(i) + (i > now.length / 2 ? -tip.offsetWidth - 8 : 8))) + "px";
	};
	const hide = () => { current = -1; cursor.setAttribute("visibility", "hidden"); tip.style.display = "none"; };
	slider.onfocus = slider.oninput = () => show(Number(slider.value));
	slider.onblur = slider.onpointerleave = hide;
	slider.onpointermove = e => { if (e.pointerType === "mouse") show(Math.min(now.length - 1, Math.max(0, Math.floor(e.offsetX / step)))); };
}

async function load(fresh, change = "") {
	if (loading) return;
	loading = true;
	failure = "";
	render(change);
	let arrival = !data ? "enter" : "";
	try {
		data = await api("/api/analytics");
		if (!data.feeds.length) sourceErrors = [];
		if (data.feeds.length && fresh) {
			render(arrival);
			arrival = "";
			data = await api("/api/analytics/refresh", { method: "POST", body: "{}" });
			sourceErrors = data.errors;
		}
	} catch (e) {
		failure = `Couldn’t load analytics. ${e.message}`;
	} finally {
		loaded = Date.now();
		loading = false;
		render(arrival);
	}
}

function csvRows(text) {
	const lines = text.trim().split(/\r?\n/);
	const split = s => s.split(/[,\t]/).map(v => v.trim().replace(/^"(.*)"$/, "$1"));
	const header = split(lines.shift()).map(k => k.toLowerCase());
	if (!header.includes("date") || new Set(header).size !== header.length || header.some(k => !["date", "currency", ...keys].includes(k)))
		throw new Error("Check the header against the column names above.");
	return lines.filter(line => line.trim()).map((line, i) => {
		const values = split(line);
		if (values.length !== header.length) throw new Error(`Row ${i + 1} needs ${header.length} columns.`);
		return Object.fromEntries(header.flatMap((k, j) => {
			const v = values[j];
			if (!v) return [];
			if (keys.includes(k) && !/^\d+(\.\d+)?$/.test(v)) throw new Error(`Invalid ${k} in row ${i + 1}.`);
			return [[k, keys.includes(k) ? Number(v) : v]];
		}));
	});
}

const dialog = document.createElement("dialog");
dialog.id = "an-add";
dialog.setAttribute("aria-labelledby", "an-add-title");
document.body.append(dialog);
function addData() {
	if (loading || !data) return;
	dialog.innerHTML = `<form class="dlg">
		<div class="row"><b id="an-add-title">Add project data</b><span class="spacer"></span><button type="button" class="icon-btn" aria-label="Close">✕</button></div>
		<div class="fields"><label>Project<select name="project" required>${options([["", "Choose a project"], ...projects().map(p => [p.slug, p.name])], ui.slug)}</select></label>
		<label>Method<select name="mode"><option value="day">One day</option><option value="csv">Import CSV</option><option value="cloudflare">Cloudflare Web Analytics</option><option value="feed">Connect a feed</option></select></label></div>
		<div class="fields" data-mode="day"><label>Date (UTC)<input name="date" type="date" value="${data.today}" max="${data.today}" required></label>
		${keys.map(k => `<label>${labels[k]}<input name="${k}" type="number" min="0" step="${k === "revenue" ? "any" : "1"}"></label>`).join("")}
		<label>Currency<input name="currency" placeholder="EUR" maxlength="3"></label></div>
		<div data-mode="csv" hidden>
			<p>Paste a table or choose a CSV file. Include the date and any of these columns.</p>
			<code>date,visits,signups,users,paying,trials,revenue,currency</code>
			<input type="file" accept=".csv,.tsv,text/csv,text/tab-separated-values" aria-label="Read CSV file">
			<textarea aria-label="CSV data" name="csv" placeholder="date,visits,signups&#10;${data.today},420,12"></textarea>
		</div>
		<div data-mode="cloudflare" hidden>
			<p>Connect one website to this project. Workbench reads the last 30 days of sampled visits daily, replacing visits for matching dates.</p>
			<div class="fields">
				<label>Website hostname<input name="host" placeholder="app.example.com" required></label>
				<label>Cloudflare account ID<input name="account" required></label>
			</div>
			<div class="fields"><label>API token<input type="password" name="token" autocomplete="off" required></label></div>
			<p class="hint">Use a <a href="https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/" target="_blank" rel="noreferrer">Cloudflare token</a> with Account Analytics read access. Workbench stores it encrypted with the project’s data sources.</p>
			<p class="hint" data-existing></p>
		</div>
		<div data-mode="feed" hidden>
			<p>Register a read-only JSON endpoint in the project’s folder with this command. Replace the example address with your feed.</p>
			<code data-command></code>
			<p>The endpoint returns a list of daily readings like this one. Include only the metrics it tracks.</p>
			<code>[{"date":"${data.today}","visits":420,"signups":12,"users":150,"paying":18,"trials":4,"revenue":42,"currency":"EUR"}]</code>
			<p>Workbench reads the feed daily and when you refresh Analytics. You can use the existing data source header options for private feeds.</p>
		</div>
		<div class="hint" data-help>Use UTC dates and daily totals for visits, signups and revenue. Users, paying users and trials are account counts on that date. Provided values replace matching readings. Blanks leave them unchanged.</div>
		<div class="error" role="alert"></div>
		<div class="row"><span class="spacer"></span><button type="submit" class="primary">Save readings</button></div>
	</form>`;
	const form = $("form", dialog), fields = form.elements, save = $(".primary", form);
	$(".icon-btn", dialog).onclick = () => dialog.close();
	function adjust() {
		const mode = fields.mode.value;
		for (const section of form.querySelectorAll("[data-mode]")) {
			section.hidden = section.dataset.mode !== mode;
			for (const input of section.querySelectorAll("input,textarea")) input.disabled = section.hidden;
		}
		$("[data-command]", form).textContent = "wb source add analytics https://example.com/analytics" + (fields.project.value ? " --project " + fields.project.value : "");
		save.hidden = mode === "feed";
		$("[data-help]", form).hidden = mode === "cloudflare";
		const linked = data.feeds.some(f => f.project === fields.project.value && f.name === "cloudflare-visits");
		$("[data-existing]", form).textContent = linked ? "This will replace the existing connection. To disconnect, run wb unsource cloudflare-visits --project " + fields.project.value : "";
		save.textContent = mode === "cloudflare" ? (linked ? "Replace connection" : "Connect website") : "Save readings";
		$(".error", form).textContent = "";
	}
	fields.mode.onchange = fields.project.onchange = adjust;
	adjust();
	$('input[type=file]', form).onchange = async e => {
		const file = e.target.files[0];
		if (file) fields.csv.value = await file.text();
	};
	form.onsubmit = async e => {
		e.preventDefault();
		if (fields.mode.value === "feed" || save.disabled) return;
		save.disabled = true;
		try {
			const project = fields.project.value;
			const cloudflare = fields.mode.value === "cloudflare" ? { account: fields.account.value, host: fields.host.value, token: fields.token.value } : undefined;
			const rows = cloudflare ? undefined : fields.mode.value === "csv" ? csvRows(fields.csv.value) : [{
				date: fields.date.value, currency: fields.currency.value.trim().toUpperCase(),
				...Object.fromEntries(keys.filter(k => fields[k].value !== "").map(k => [k, fields[k].valueAsNumber])),
			}];
			data = await api("/api/analytics", { method: "POST", body: JSON.stringify({ project, rows, cloudflare }) });
			dialog.close();
			if (cloudflare) sourceErrors = sourceErrors.filter(e => e.project !== project || !e.message.startsWith("cloudflare-visits"));
			failure = "";
			render();
			toast(cloudflare ? `Connected ${projectName(project)} to Cloudflare` : `Saved ${rows.length} ${rows.length === 1 ? "day" : "days"} for ${projectName(project)}`);
		} catch (error) {
			$(".error", form).textContent = error.message;
		} finally { save.disabled = false; }
	};
	dialog.onclose = () => { fields.token.value = ""; };
	dialog.showModal();
}
view.addEventListener("click", e => { if (e.target.closest("[data-add],[data-entry]")) addData(); });
hooks.refresh.push(() => { if (!view.hidden && !dialog.open && Date.now() - loaded > 60000) load(false); });
let lastProjects;
hooks.redraw.push(() => {
	if (!view.hidden && lastProjects !== state.projects) {
		lastProjects = state.projects;
		render();
	}
});
onScope(() => {
	if (view.hidden) return;
	if (ui.slug && !inGroup(ui.slug)) pick({ slug: "" });
	else render("scope");
});
new ResizeObserver(() => { if (!view.hidden && data) render(); }).observe(view);
defineView({
	name: "analytics", el: view, nav: "analytics",
	match: h => {
		const m = /^#analytics(?:\/([^?]+))?(?:\?(.*))?$/.exec(h);
		if (!m) return null;
		const q = new URLSearchParams(m[2]);
		let slug = "";
		try { slug = decodeURIComponent(m[1] || ""); } catch { return null; }
		return { slug, range: [7, 90].includes(Number(q.get("range"))) ? Number(q.get("range")) : 30,
			metric: keys.includes(q.get("metric")) ? q.get("metric") : "", currency: q.get("currency") || "" };
	},
	title: ({ slug }) => slug ? `Analytics · ${projectName(slug)}` : "Analytics",
	show: (p, { from }) => {
		if (ui?.slug !== p.slug) view.scrollTop = 0;
		const change = from !== "analytics" ? "enter" : ["slug", "range", "currency", "metric"].find(k => ui[k] !== p[k]);
		ui = p;
		if (!loading && Date.now() - loaded > 60000) load(true, change);
		else render(change);
	},
});
})();
