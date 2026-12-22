/* ---------- Organizations: the projects in groups, and the switch that narrows the board to one group ---------- */

// GET /api/orgs (orgs.ts): the board's organizations in order, kept in state.orgs and loaded with the projects
// (loadProjects). A project's `org` is an organization's slug, or '' for Personal; one naming an organization the board
// doesn't know counts as Personal too. With no organizations at all, nothing here shows and the nav is as it was.
//
// The scope is the switch above the nav's Projects: All (""), "personal", or "org:<slug>", kept in this browser.
// inGroup(slug) is the one test every list that narrows to it uses (the nav and its counts, the Inbox, Agents, Jobs,
// the Pages sheet): whether a project's things show now. Things of no project (a job run outside one) show only under
// All. A project opened from a link or a search shows whatever the scope: only lists narrow.
state.orgs = [];
let orgScope = localGet("scope") || "";
// The organization a project is in ('' = Personal), from a project object or a slug.
const knownOrg = (org) => (org && state.orgs.some((o) => o.slug === org) ? org : "");
const orgOf = (slug) => knownOrg(state.allProjects.find((p) => p.slug === slug)?.org);
const groupKey = (org) => (knownOrg(org) ? `org:${org}` : "personal");
// The scope in force: what was picked, while it still names a group the board has.
function scopeNow() {
	if (!orgScope || !state.orgs.length) return "";
	if (orgScope === "personal") return orgScope;
	return state.orgs.some((o) => `org:${o.slug}` === orgScope) ? orgScope : "";
}
const inGroup = (slug) => { const s = scopeNow(); return !s || (!!slug && groupKey(orgOf(slug)) === s); };
// The organization the scope is on, or null (All, Personal).
const scopeOrg = () => { const s = scopeNow(); return s.startsWith("org:") ? state.orgs.find((o) => `org:${o.slug}` === s) ?? null : null; };

// Projects in groups, as the nav and Settings list them: each organization in order, then Personal. One group with
// no name (key "") when the board has no organizations.
function projectGroups(list) {
	if (!state.orgs.length) return [{ key: "", name: "", org: "", projects: list }];
	return [
		...state.orgs.map((o) => ({ key: `org:${o.slug}`, name: o.name, org: o.slug, projects: list.filter((p) => knownOrg(p.org) === o.slug) })),
		{ key: "personal", name: "Personal", org: "", projects: list.filter((p) => !knownOrg(p.org)) },
	];
}

/* The nav's groups: a header that folds (kept in this browser), its rows under it. */
const GRP_CHEVRON = '<path d="m6 4.5 3.5 3.5L6 11.5"/>';
const grpFolded = (key) => folds[`grp:${key}`] === true;
function navGroups(list, on) {
	const s = scopeNow();
	const rows = (ps) => ps.map((p) => navProjectRow(p, on)).join("");
	if (s) return rows(list.filter((p) => groupKey(p.org) === s));
	const gs = projectGroups(list);
	if (gs.length === 1 && !gs[0].key) return rows(list);
	return gs.filter((g) => g.projects.length).map((g) => {
		const folded = grpFolded(g.key), n = g.projects.length;
		const mine = g.projects.reduce((k, p) => k + navMine(p.slug), 0);
		return `<button type="button" class="nav-grp" data-grp="${esc(g.key)}" aria-expanded="${!folded}" title="${esc(g.name)} · ${n} project${n === 1 ? "" : "s"}${mine ? ` · ${mine} waiting on you` : ""}">
			<span class="nav-ic">${navSvg(GRP_CHEVRON)}</span><span class="nav-t">${esc(g.name)}</span><small class="nav-gc">${n}</small>${folded ? navN(mine ? { n: mine, st: "yours" } : null) : ""}</button>
			<div class="nav-list nav-grp-list${folded ? " folded" : ""}">${rows(g.projects)}</div>`;
	}).join("");
}
// The switch: All, Personal, then each organization. Nothing when the board has none.
function scopeSwitch() {
	// A member sees only their organizations (the board sends no others) and never Personal: with one, no switch.
	if (!state.orgs.length || (MEMBER && state.orgs.length < 2)) return "";
	const s = scopeNow();
	// Every project in one group: nothing to switch between, unless one is chosen already.
	if (!s && projectGroups(state.projects).filter((g) => g.projects.length).length < 2) return "";
	const opts = [["", "All"], ...state.orgs.map((o) => [`org:${o.slug}`, o.name]), ...(MEMBER ? [] : [["personal", "Personal"]])];
	return `<select class="k-pick nav-scope" aria-label="Show the projects of" title="Show the projects of">${opts.map(([v, t]) => `<option value="${esc(v)}"${v === s ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
}
document.addEventListener("click", (e) => {
	const b = e.target.closest(".nav-grp[data-grp]");
	if (!b) return;
	const key = `grp:${b.dataset.grp}`;
	if (grpFolded(b.dataset.grp)) delete folds[key]; else folds[key] = true;
	localSet("folds", JSON.stringify(folds));
	renderNav();
});
document.addEventListener("change", (e) => {
	const sel = e.target.closest("select.nav-scope");
	if (sel) setScope(sel.value);
});

// What narrows to the scope registers here, to draw again when it changes (inbox.js, agents.js, jobs.js).
const scopeHooks = [];
const onScope = (fn) => scopeHooks.push(fn);
function setScope(value) {
	orgScope = value;
	localSet("scope", value);
	scopeChanged();
}
function scopeChanged() {
	renderNav();
	retitle();
	hookRun(scopeHooks);
	redraw();
}

async function loadOrgs() {
	// An older cloud board has no organizations: then there are none. A board that can't be reached still has its own.
	const orgs = await api("/api/orgs").catch(() => state.orgs);
	if (orgs === state.orgs) return false;
	const before = JSON.stringify(state.orgs);
	state.orgs = orgs;
	return JSON.stringify(orgs) !== before;
}
