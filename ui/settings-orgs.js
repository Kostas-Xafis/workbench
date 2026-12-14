/* ---------- Settings → Organizations ---------- */
// Your own projects and the organizations you work for, on one board (orgs.ts, orgs.js). A card per organization: its
// name (Rename), its projects each with Move to…, Add projects (from Personal), up and down, Remove (its projects go
// back to Personal), and the members who see it, with their devices. Then Personal, the projects in none.
// The projects come from the Projects tab's list (settings.projects), the organizations from state.orgs, the people
// from Data's (phones, settings-phones.js). They change where projects change: canChangeBoard().
TAB_IC.orgs = '<path d="M3 14V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1V14M10 6.5h2a1 1 0 0 1 1 1V14M1.75 14h12.5M5.5 5h2M5.5 7.75h2M5.5 10.5h2"/>';
addSettingsTab({ key: "orgs", label: "Organizations", local: true, scope: "board", says: "Groups of projects, and which of them each person sees.", render: () => orgsTab(), load: () => orgsTabLoad(), poll: () => orgsTabLoad() }, "projects");
TAB_ALIAS.organizations = "orgs";
// Settings → People (settings-phones.js): its own tab, after Organizations. A member's device on the cloud board has
// it too, reduced to themselves and their own devices; on a board on a computer only that computer manages devices.
TAB_IC.people = '<circle cx="6" cy="5.25" r="2.25"/><path d="M1.75 13.5c.4-2.4 2.1-3.75 4.25-3.75s3.85 1.35 4.25 3.75M10.5 3.25a2.1 2.1 0 0 1 0 4.1M12 9.9c1.3.45 2 1.6 2.25 3.6"/>';
addSettingsTab({ key: "people", label: "People", local: !(MEMBER && CLOUD), scope: "board", says: () => MEMBER ? "You and your devices. The owner decides who else is on the board." : "Who's on the board, what each person sees, and their devices.", render: () => pvPhones(), load: () => phonesLoad().then(() => renderSettings()), poll: () => phonesLoad().then(() => renderSettings()) }, "orgs");
Object.assign(TAB_ALIAS, { phones: "people", devices: "people" });

async function orgsTabLoad() {
	await Promise.allSettled([loadSettingsProjects(), loadOrgs(), phonesLoad()]);
	renderSettings();
}

const orgDis = () => (canChangeBoard() ? "" : " disabled");
// "Move to…": every other organization, and Personal when it's in one.
function orgMoveSelect(p) {
	const here = knownOrg(p.org);
	const opts = [...state.orgs.filter((o) => o.slug !== here).map((o) => [`org:${o.slug}`, o.name]), ...(here ? [["personal", "Personal"]] : [])];
	if (!opts.length) return "";
	return `<select class="org-move" data-org-move="${esc(p.slug)}" aria-label="Move ${esc(p.name)} to"${orgDis()}><option value="" selected>Move to…</option>${opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("")}</select>`;
}
const orgProjRow = (p) => `<div class="org-proj" data-slug="${esc(p.slug)}">${logo(p)}<div class="main"><b>${esc(p.name)}</b><code>${esc(p.slug)}</code></div>${orgMoveSelect(p)}</div>`;
// Who sees an organization: the owner sees every one; the members given it, each with their devices, see its
// projects and nothing else (people.ts). Add a member here, or take it from one (×).
function orgPeople(o) {
	const info = phones.info;
	const members = (info?.people ?? []).filter((p) => p.role !== "owner");
	const have = members.filter((p) => p.orgs?.includes(o.slug));
	const rest = members.filter((p) => !p.orgs?.includes(o.slug));
	const invited = (p) => (info?.invites ?? []).find((i) => i.person === p.id);
	const row = (p) => `<li>${esc(p.name)}${p.guest ? " <small>guest</small>" : ""}<small>${p.devices.length ? esc(p.devices.map((d) => d.name).join(", ")) : invited(p)?.open ? "invited, hasn't joined yet" : invited(p) ? "invite expired" : "no devices yet"}</small><button type="button" class="icon-btn" data-org-person="${esc(p.id)}" data-org-give="0" title="Take ${esc(o.name)} from ${esc(p.name)}" aria-label="Take ${esc(o.name)} from ${esc(p.name)}"${orgDis()}>×</button></li>`;
	const list = !info ? `<small class="muted">${esc(phones.error || "Loading…")}</small>`
		: have.length ? `<ul class="org-devs org-people">${have.map(row).join("")}</ul>` : `<small class="muted">No members see it yet.</small>`;
	const add = rest.length ? `<select class="org-add" data-org-member="${esc(o.slug)}" aria-label="Give ${esc(o.name)} to a member"${orgDis()}><option value="" selected>Add a member…</option>${rest.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select>` : "";
	// Someone not on the board yet: invited with this organization ticked (settings-phones.js phInvite).
	const invite = CLOUD || info?.lan ? `<button type="button" class="ghost sm" data-org-invite="${esc(o.slug)}"${orgDis()}>Invite someone…</button>` : "";
	return `<div class="org-dev"><div class="org-sub">People</div><small class="muted">You see every organization; the people you invite or add here see only the ones they're given.</small>${list}${add || invite ? `<div class="org-tools">${invite}${add}</div>` : ""}</div>`;
}
// A member's organizations change: the whole set, as /api/people/:id/orgs takes it.
async function orgGive(person, slug, give) {
	const p = phones.info?.people?.find((x) => x.id === person);
	if (!p) return;
	const orgs = give ? [...new Set([...(p.orgs ?? []), slug])] : (p.orgs ?? []).filter((s) => s !== slug);
	try {
		phones.info = await api(`/api/people/${encodeURIComponent(person)}/orgs`, { method: "PUT", body: JSON.stringify({ orgs }) });
		toast(give ? `${p.name} sees ${orgName(slug)} now` : `${p.name} no longer sees ${orgName(slug)}`);
	} catch (e) { toast(e.message); }
	setRedraw();
	renderSettings();
}
function orgCard(o, i, active) {
	const ps = active.filter((p) => knownOrg(p.org) === o.slug);
	const personal = active.filter((p) => !knownOrg(p.org));
	const up = (dir, ok, label) => `<button type="button" class="icon-btn" data-org-act="${dir}" title="${label}" aria-label="${label}: ${esc(o.name)}"${ok && canChangeBoard() ? "" : " disabled"}>${svg16(dir === "up" ? '<path d="m4.5 10 3.5-3.5 3.5 3.5"/>' : '<path d="m4.5 6 3.5 3.5 3.5-3.5"/>')}</button>`;
	const add = personal.length ? `<select class="org-add" data-org-add="${esc(o.slug)}" aria-label="Add a project to ${esc(o.name)}"${orgDis()}><option value="" selected>Add projects…</option>${personal.map((p) => `<option value="${esc(p.slug)}">${esc(p.name)}</option>`).join("")}</select>` : "";
	return `<section class="set-card org-card" data-org="${esc(o.slug)}">
		<div class="org-head"><div class="ord">${up("up", i > 0, "Move up")}${up("down", i < state.orgs.length - 1, "Move down")}</div>
			<h4>${esc(o.name)}</h4><small class="muted">${ps.length} project${ps.length === 1 ? "" : "s"}</small><span class="spacer"></span>
			<button type="button" class="ghost sm" data-org-act="rename"${orgDis()}>Rename</button>
			<button type="button" class="ghost sm danger" data-org-act="remove"${orgDis()}>Remove</button></div>
		${ps.map(orgProjRow).join("") || `<div class="set-empty">No projects in it yet.</div>`}
		${add ? `<div class="org-tools">${add}</div>` : ""}
		${orgPeople(o)}</section>`;
}
function orgsTab() {
	const ps = settings.projects;
	if (!ps) return `<div class="set-empty">Loading…</div>`;
	const active = ps.filter((p) => !p.archived_at);
	const personal = active.filter((p) => !knownOrg(p.org));
	return `<section class="set-sec org-tab" aria-labelledby="set-orgs-h">
		<div class="set-sec-head"><h3 id="set-orgs-h">Organizations</h3><small>Your own projects and the organizations you work for, on one board.</small>
			<span class="spacer"></span><button type="button" class="primary sm" data-org-act="new"${orgDis()}>+ New organization</button></div>
		${state.orgs.map((o, i) => orgCard(o, i, active)).join("") || `<div class="set-empty">No organizations yet. Make one, then move its projects into it.</div>`}
		<section class="set-card org-card" data-org="">
			<div class="org-head"><h4>Personal</h4><small class="muted">${personal.length} project${personal.length === 1 ? "" : "s"} in no organization · only you see these</small></div>
			${personal.map(orgProjRow).join("") || `<div class="set-empty">Every project is in an organization.</div>`}</section>
	</section>`;
}

// A name, asked in the page next to the button (confirmIn's look): resolves the name typed, or null.
function askName(anchor, { text, value = "", yes = "Save" }) {
	const dlg = document.createElement("dialog");
	dlg.className = "k-confirm k-anchored";
	dlg.innerHTML = `<form method="dialog"><label class="org-ask"><span>${esc(text)}</span><input type="text" maxlength="60" required value="${esc(value)}" autocomplete="off"></label>
		<div class="k-confirm-row"><button type="button" class="ghost" value="no">Cancel</button><button type="submit" class="primary" value="yes">${esc(yes)}</button></div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		let done = false;
		const input = dlg.querySelector("input");
		const finish = (answer) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(answer);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); finish(input.value.trim() || null); });
		dlg.querySelector('[value="no"]').addEventListener("click", () => finish(null));
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
		dlg.addEventListener("click", (e) => { if (e.target === dlg) finish(null); });
		dlg.showModal();
		const a = anchor.getBoundingClientRect(), w = dlg.offsetWidth, h = dlg.offsetHeight;
		dlg.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
		dlg.style.top = `${a.bottom + 6 + h < innerHeight ? a.bottom + 6 : Math.max(8, a.top - h - 6)}px`;
		input.focus();
		input.select();
	});
}

// Every change: the call, then the projects (Settings' list and the board's, with the organizations) again.
async function orgCall(path, method, body, ok) {
	if (!canChangeBoard()) return toast("Organizations change only where the board's settings do");
	try {
		await api(path, { method, body: JSON.stringify(body ?? {}) });
		await afterProjectChange();
		renderSettings();
		if (ok) toast(ok);
		return true;
	} catch (e) {
		toast(e.message);
		// A select that was changed shows what's saved again.
		const shell = $("#settings-view .set-body");
		if (shell) shell._html = null;
		renderSettings();
		return false;
	}
}
const orgName = (slug) => state.orgs.find((o) => o.slug === slug)?.name ?? slug;
const moveTo = (slug, value) => {
	const org = value === "personal" ? "" : value.replace(/^org:/, "");
	return orgCall(`/api/projects/${encodeURIComponent(slug)}`, "PATCH", { org }, `${projectName(slug)} → ${org ? orgName(org) : "Personal"}`);
};

$("#settings-view").addEventListener("click", async (e) => {
	const b = e.target.closest("[data-org-act]");
	if (!b) return;
	const act = b.dataset.orgAct, slug = b.closest("[data-org]")?.dataset.org ?? "";
	const o = state.orgs.find((x) => x.slug === slug);
	if (act === "new") {
		const name = await askName(b, { text: "The organization's name", yes: "Add" });
		if (name) await orgCall("/api/orgs", "POST", { name }, `${name} added`);
	} else if (act === "rename" && o) {
		const name = await askName(b, { text: `Rename ${o.name}`, value: o.name });
		if (name && name !== o.name) await orgCall(`/api/orgs/${encodeURIComponent(o.slug)}`, "PATCH", { name }, "Renamed");
	} else if (act === "remove" && o) {
		const n = (settings.projects ?? []).filter((p) => p.org === o.slug).length;
		if (!(await confirmIn(b, { text: `Remove ${o.name}? ${n ? `Its ${n === 1 ? "project goes" : `${n} projects go`} back to Personal; nothing else changes.` : "It has no projects."}`, yes: "Remove", danger: true }))) return;
		await orgCall(`/api/orgs/${encodeURIComponent(o.slug)}`, "DELETE", {}, `${o.name} removed`);
	} else if ((act === "up" || act === "down") && o) {
		const order = state.orgs.map((x) => x.slug), i = order.indexOf(o.slug), j = i + (act === "up" ? -1 : 1);
		if (j < 0 || j >= order.length) return;
		[order[i], order[j]] = [order[j], order[i]];
		await orgCall("/api/org-order", "PUT", { slugs: order });
		$(`#settings-view [data-org="${CSS.escape(o.slug)}"] [data-org-act="${act}"]`)?.focus();
	}
});
$("#settings-view").addEventListener("click", async (e) => {
	const inv = e.target.closest("[data-org-invite]");
	if (inv) {
		try { if (await phInvite(inv, { orgs: [inv.dataset.orgInvite] })) renderSettings(); } catch (err) { toast(err.message); }
		return;
	}
	const b = e.target.closest("[data-org-person]");
	if (b) orgGive(b.dataset.orgPerson, b.closest("[data-org]")?.dataset.org ?? "", b.dataset.orgGive === "1");
});
$("#settings-view").addEventListener("change", (e) => {
	const member = e.target.closest("select[data-org-member]");
	if (member?.value) return orgGive(member.value, member.dataset.orgMember, true);
	const move = e.target.closest("select[data-org-move]");
	if (move?.value) return moveTo(move.dataset.orgMove, move.value);
	const add = e.target.closest("select[data-org-add]");
	if (add?.value) return moveTo(add.value, `org:${add.dataset.orgAdd}`);
});
/* ---------- end: Settings → Organizations ---------- */
