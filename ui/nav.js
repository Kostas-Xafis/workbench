/* ---------- The nav: one column on the left (a bar at the bottom on a phone) ---------- */

// From the top: the brand, the entries views ask for (defineView's `entry`, router.js), "Projects" with one row per
// project (its logo, name and how many asks wait on Kostas there; in groups by organization, with the switch that
// narrows the board to one, when the board has organizations: orgs.js), a chip for each tracker at warn or worse, and at
// the foot Settings and More. Optional tools keep their own routes and keyboard access. On phones More also opens
// the cross-project Pages sheet. Jobs in progress stay visible on the closed group.
// navCount(name, n, state): the count beside a view's entry ("inbox", "agents", …), in a state's colour ("yours",
// "running", "stuck", "failed", "done", or nothing for neutral); 0, "" or null hides it.
const NAV_IC = {
	projects: '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1"/><rect x="9" y="9" width="4.75" height="4.75" rx="1"/>',
	pages: '<path d="M3.75 1.75h5.5l3 3v9.5h-8.5z"/><path d="M9.25 1.75v3h3M6 8.25h4M6 10.75h4"/>',
	more: '<circle cx="3.5" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12.5" cy="8" r=".9"/>',
	settings: '<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>',
	analytics: '<path d="M2 2.5v11h12M4.5 9.5l3-3 2 1.5L14 3.5M11 3.5h3v3"/>',
	usage: '<path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5"/>',
	jobs: '<rect x="2" y="2.75" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 10.75v2.75"/>',
	vault: '<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
	bell: '<path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11zM6.5 13.5a1.5 1.5 0 0 0 3 0"/>',
	warn: '<path d="M8 2.25 14.25 13.25H1.75z"/><path d="M8 6.5v3M8 11.4v.1"/>',
};
const navSvg = (d) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g stroke-width="1.5">${d}</g></svg>`;
const navCounts = new Map();
function navCount(name, n, st) {
	navCountMany([[name, n, st]]);
}
// Several at once ([[name, n, state], …]), drawn once.
function navCountMany(list) {
	let changed = false;
	for (const [name, n, st] of list) {
		const last = navCounts.get(name);
		if (last && last.n === n && last.st === st) continue;
		navCounts.set(name, { n, st });
		changed = true;
	}
	if (changed) renderNav();
}
// What waits on you in a project (the Inbox's count, inbox.js): the same number in the nav's row, the phone's Projects
// sheet and the project's page.
const navMine = (slug) => navCounts.get(`project:${slug}`)?.n || 0;
const navN = (c) => (c && c.n ? `<i class="nav-n${c.st ? ` st-${c.st}` : ""}">${esc(c.n)}</i>` : "");
const navEntries = () => VIEWS.filter((v) => v.entry).sort((a, b) => (a.entry.order ?? 50) - (b.entry.order ?? 50));
const entryHref = (v) => v.entry.href ?? (v.default ? "#" : `#${v.name}`);

function navEntryRow(v, on) {
	const c = navCounts.get(v.name);
	return `<a class="nav-row" href="${esc(entryHref(v))}" data-nav="${esc(v.name)}" title="${esc(v.entry.label)}${c?.n ? ` · ${esc(c.n)}` : ""}"${on === v.name ? ' aria-current="page"' : ""}>
		<span class="nav-ic">${navSvg(v.entry.icon ?? "")}</span><span class="nav-t">${esc(v.entry.label)}</span>${navN(c)}</a>`;
}
function navProjectRow(p, on) {
	const key = `project:${p.slug}`;
	const c = navCounts.get(key);
	return `<a class="nav-row" href="#project/${encodeURIComponent(p.slug)}" data-nav="${esc(key)}" title="${esc(p.name)}${c?.n ? ` · ${c.n} waiting on you` : ""}"${on === key ? ' aria-current="page"' : ""}>
		<span class="nav-ic">${logo(p)}</span><span class="nav-t">${esc(p.name)}</span>${navN(c)}</a>`;
}
// Trackers at warn or worse, worst first: "Isokratis · Uploads of local builds" and, always in full, "10/10" (the name
// gives way). A project's links to its page, where its meters are; one for every project opens the tracker.
function navWarnings() {
	const lv = { bad: 2, warn: 1 };
	return state.trackers.filter((t) => lv[t.level] && !isArchived(t.project) && (!t.project || inGroup(t.project))).sort((a, b) => lv[b.level] - lv[a.level]).map((t) => {
		const ms = t.reading?.meters ?? [];
		const m = ms.find((x) => x.level === t.level) ?? ms[0];
		const what = [t.project ? projectName(t.project) : t.title, ms.length > 1 && m?.label ? m.label : t.project ? t.title : ""].filter(Boolean).join(" · ");
		const value = m ? shortValue(m) : "";
		const cls = `nav-warn st-${t.level === "bad" ? "failed" : "stuck"}`;
		const body = `<span class="nav-ic">${navSvg(NAV_IC.warn)}</span><span class="nav-t">${esc(what)}</span>${value ? `<b class="nav-v">${esc(value)}</b>` : ""}`;
		return t.project ? `<a class="${cls}" href="#project/${encodeURIComponent(t.project)}" title="${esc(trkTip(t))}">${body}</a>`
			: `<button type="button" class="${cls}" data-tracker="${t.id}" title="${esc(trkTip(t))}">${body}</button>`;
	}).join("");
}
// A chip for every project's tracker opens it (in the nav or the phone's Projects sheet).
document.addEventListener("click", (e) => {
	const b = e.target.closest(".nav-warn[data-tracker]");
	if (!b) return;
	if (navSheet.open) navSheet.close();
	openTracker(Number(b.dataset.tracker));
});

let navSelected;
function renderNav() {
	const on = currentNav();
	const moved = navSelected && on && on !== navSelected;
	const previous = moved && $('#nav .nav-row[aria-current="page"]');
	const before = previous && markerRect(previous);
	const group = previous && previous.closest(".nav-scroll, .nav-foot");
	navSelected = on;
	paint($("#nav-entries"), navEntries().map((v) => navEntryRow(v, on)).join(""));
	// In groups when the board has organizations, narrowed to the switch's pick (orgs.js).
	paint($("#nav-scope"), scopeSwitch());
	paint($("#nav-projects"), navGroups(state.projects, on) || `<div class="nav-none">${state.projects.length ? "No projects here" : "No projects yet"}</div>`);
	paint($("#nav-warn"), navWarnings());
	const tools = $("#nav-tools");
	const activeTool = ["jobs", "vault", "usage", "analytics"].includes(on);
	if (activeTool && tools.dataset.page !== on) tools.open = true;
	tools.dataset.page = on || "";
	for (const b of document.querySelectorAll("#nav .nav-foot [data-nav], #nav-tools summary")) {
		if (b.dataset.nav === on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
		// A foot row's count (Jobs: how many run), after its label.
		const n = navN(navCounts.get(b.dataset.nav || "jobs"));
		const was = b.querySelector(".nav-n");
		if (was?.outerHTML !== n) { was?.remove(); if (n) b.insertAdjacentHTML("beforeend", n); }
	}
	const foot = activeTool || on === "settings";
	const tab = (attrs, icon, label, current, n = "") => `<${attrs.startsWith("href") ? "a" : "button type=\"button\""} class="tab" ${attrs}${current ? ' aria-current="page"' : ""}>
		<span class="nav-ic">${icon}</span><span class="nav-t">${esc(label)}</span>${n}</${attrs.startsWith("href") ? "a" : "button"}>`;
	// A report highlights its project (the nav's row); in the bar it's a page, so one tab is current, not two.
	const page = router.view?.name === "report";
	paint($("#tabbar"), navEntries().map((v) => tab(`href="${esc(entryHref(v))}"`, navSvg(v.entry.icon ?? ""), v.entry.label, on === v.name, navN(navCounts.get(v.name)))).join("")
		+ tab('data-sheet="projects"', navSvg(NAV_IC.projects), "Projects", !page && on?.startsWith("project:"))
		+ tab('data-sheet="more"', navSvg(NAV_IC.more), "More", foot || page, navN(navCounts.get("jobs"))));
	if (moved) {
		const row = $('#nav .nav-row[aria-current="page"]');
		if (group && group.contains(row)) moveHighlight(before, row);
		const icon = before ? row?.querySelector(".nav-ic") : $('#tabbar [aria-current="page"] .nav-ic');
		playMotion(icon, [
			{ transform: "translateY(2px) scale(.8) rotate(-8deg)" },
			{ transform: "translateY(-3px) scale(1.14) rotate(5deg)", offset: .45 },
			{ transform: "none" },
		], 230);
	}
	if (navSheet.open) navSheetFill(navSheet.dataset.what);
}
// The older name, from when the projects were a strip.
const renderProjects = () => renderNav();

/* The phone's sheets: Projects, Pages and More. */
const navSheet = document.createElement("dialog");
navSheet.id = "nav-sheet";
navSheet.className = "nav-sheet";
document.body.append(navSheet);
// A report as a row (pages.js has what it's drawn with): its icon (or the page glyph), its title, how long ago it changed.
const navPageRow = (r) => `<a class="nav-row" href="${reportHref(r)}"${isCurrent(r) ? ' aria-current="page"' : ""}>
	<span class="nav-ic">${reportMark(r) || navSvg(NAV_IC.pages)}</span><span class="nav-t">${esc(r.title)}</span><small class="nav-age">${esc(ago(r.updated_at).replace(" ago", ""))}</small></a>`;
// Every project's reports, whatever project shows: project by project, each as on its Pages tab (its groups in its own
// order, the days after the pages people wrote), except that pages without a group go first, right under the project,
// where nobody takes them for the last group's.
// Of a project's day pages, the newest two: the rest are on its Pages tab, and a week of them per project is a long sheet.
const NAV_DAYS = 2;
function navPages() {
	const all = reportGroups("").filter((g) => inGroup(g.project)), days = (g) => g.reports.every(isDay);
	if (!all.length) return emptyState("No pages yet", "Agents publish them, such as a status, a plan or release notes, and each day with activity gets a page of what moved.");
	return [...new Set(all.map((g) => g.project))].map((slug) => {
		const p = state.projects.find((x) => x.slug === slug), gs = all.filter((g) => g.project === slug);
		return `<div class="nav-head">${p ? `<span class="nav-ic">${logo(p)}</span>` : ""}<span class="nav-t">${esc(projectName(slug))}</span></div>
			<div class="nav-list">${[...gs.filter((g) => !g.grp), ...gs.filter((g) => g.grp && !days(g)), ...gs.filter((g) => g.grp && days(g))]
				.map((g) => (g.grp ? `<div class="nav-label">${esc(g.grp)}</div>` : "") + (days(g) ? g.reports.slice(0, NAV_DAYS) : g.reports).map(navPageRow).join("")).join("")}</div>`;
	}).join("");
}
function navSheetFill(what) {
	const on = currentNav();
	const row = (attrs, name, label) => {
		const tag = attrs.startsWith("href") ? "a" : "button";
		const active = on === name || (name === "pages" && router.view?.name === "report");
		return `<${tag} class="nav-row" ${attrs}${tag === "button" ? ' type="button"' : ""}${active ? ' aria-current="page"' : ""}><span class="nav-ic">${navSvg(NAV_IC[name])}</span><span class="nav-t">${esc(label)}</span>${navN(navCounts.get(name))}</${tag}>`;
	};
	const body = what === "projects"
		? `<div class="nav-label">Projects</div>${scopeSwitch()}<div class="nav-list">${navGroups(state.projects, on) || `<div class="nav-none">No projects here</div>`}</div>${navWarnings()}`
		: what === "pages" ? navPages()
		: `<div class="nav-label">More</div><div class="nav-list">
			${row('data-sheet="pages"', "pages", "Pages")}${row('href="#jobs"', "jobs", "Jobs")}
			${MEMBER ? "" : row('href="#usage"', "usage", "Usage") + row('href="#analytics"', "analytics", "Analytics") + row('data-more="vault"', "vault", "Vault")}
			${row('href="#settings"', "settings", "Settings")}${$("#notify").hidden ? "" : row('data-more="notify"', "bell", notifyOn() ? "Notifications on" : "Notifications off")}</div>`;
	navSheet.dataset.what = what;
	navSheet.setAttribute("aria-label", ({ projects: "Projects", pages: "Pages", more: "More" })[what]);
	paint(navSheet, `<div class="nav-sheet-in">${body}</div>`);
}
// Reports that load while the Pages sheet is open show in it (their loader draws again, but not the nav).
hooks.redraw.push(() => { if (navSheet.open && navSheet.dataset.what === "pages") navSheetFill("pages"); });
$("#tabbar").addEventListener("click", (e) => {
	const b = e.target.closest("[data-sheet]");
	if (!b) return;
	navSheetFill(b.dataset.sheet);
	navSheet.showModal();
});
navSheet.addEventListener("click", (e) => {
	if (e.target === navSheet) return navSheet.close();
	if (e.target.closest('[data-sheet="pages"]')) {
		navSheetFill("pages");
		navSheet.querySelector("a, button")?.focus();
		return;
	}
	const more = e.target.closest("[data-more]")?.dataset.more;
	if (more) $(`#${more === "vault" ? "vault-btn" : "notify"}`).click();
	if (more || e.target.closest("a")) navSheet.close();
});
