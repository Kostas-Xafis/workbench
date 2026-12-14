/* ---------- Settings → People (phones, and on the cloud board every device) ---------- */
// The people on the board, each with their devices (people.ts, devices.ts). "Pair a phone" opens a one-time code with
// its QR code, for the person picked beside it (the owner picks; someone new is named in place); each device has
// Remove, and the owner also Move to… (another person), Rename and Remove for a person, and Remove all. /api/devices
// answers this computer only. On the cloud board every device is one of these, computers too: the same code, as a link
// to copy, adds any of them ("Add a device").
// On a board that's on this computer, "Join a shared board" takes such a link (POST /api/sync/join, server.ts).
// for: the person picked beside "Add a device" (an id), kept across redraws.
const phones = { info: null, error: "", busy: false, timer: 0, count: -1, for: null };
const join = { joined: "", busy: false, error: "", said: "" };

async function phonesLoad() {
	// The owner's page; a member's too, which gets only themselves and their own devices.
	if (!OWNER && !MEMBER) return;
	try {
		const info = await api("/api/devices");
		// A phone that paired while the code was showing.
		const before = phones.info?.devices ?? [];
		const added = phones.info?.pairing && info.devices.find((d) => !before.some((b) => b.id === d.id));
		if (added) toast(`Paired: ${added.name}`);
		phones.info = info;
		phones.error = "";
	} catch (e) { phones.error = e.message; }
	if (!CLOUD) try { join.joined = (await api("/api/sync/join")).joined; } catch {}
	phonesWatch();
}
// While a code is open, look every 2 s, so a phone that just paired shows at once.
function phonesWatch() {
	clearTimeout(phones.timer);
	if (!phones.info?.pairing) return;
	phones.timer = setTimeout(async () => {
		if (settings.tab !== "people" || $("#settings-view").hidden) return;
		await phonesLoad();
		renderSettings();
	}, 2000);
}

const phLeft = (ms) => { const m = Math.max(0, Math.ceil(ms / 60e3)); return m <= 1 ? "under a minute left" : `${m} min left`; };

/* Join a shared board: this computer's board stays as it is, and the computer uses the shared one from the next start. */
function pvJoin() {
	if (CLOUD || !OWNER) return "";
	const rows = [];
	if (join.joined)
		rows.push(optRow({
			label: `<span class="sdot on" aria-hidden="true"></span>This computer has joined a shared board`,
			hint: `<code>${esc(join.joined)}</code>. ${app ? "Workbench switches to it by itself in a few seconds (an older app: quit it from its tray menu and open it again)" : "Restart <code>wb serve</code> (or the board's service)"}: it opens the shared board from then on. The board that was here is kept, untouched; <code>wb sync off --keep-local</code> comes back to it.${join.said ? ` ${esc(join.said)}` : ""}`,
			control: "",
		}));
	else
		rows.push(optRow({
			label: "Join a shared board",
			hint: `On a device that's already on it, open Settings → People → <b>Add a device</b> and copy the link. Paste it here: this computer then uses that board, runs its agents and answers <code>wb</code> for it. The board that's here now stays on this computer, untouched.${join.error ? `<br><span class="error">${esc(join.error)}</span>` : ""}`,
			control: `<span class="row"><input type="text" class="join-link" placeholder="https://…/pair?code=XXXX-XXXX" aria-label="The pairing link" autocomplete="off" spellcheck="false"${join.busy ? " disabled" : ""}><button type="button" class="primary sm" data-phones="join"${join.busy ? " disabled" : ""}>${join.busy ? "Joining…" : "Join"}</button></span>`,
		}));
	return optFold("Shared board", rows, { key: "set-data-join", open: !!join.joined || !!join.error, meta: join.joined ? "Joined: restart to open it" : "This board is on this computer" });
}

// Whose a new device is: the people on the board (someone new comes in with Invite someone). Only the owner picks,
// and only once there's someone else; anyone else adds their own.
function phFor(info) {
	if (!info.you?.owner || (info.people ?? []).length < 2) return "";
	const opts = (info.people ?? []).map((p) => `<option value="${esc(p.id)}"${p.id === (phones.for ?? info.you.person) ? " selected" : ""}>${esc(p.name)}${p.id === info.you.person ? " (you)" : ""}</option>`);
	return `<select class="ph-for" aria-label="Whose device">${opts.join("")}</select>`;
}
// What a person sees: the owner everything; a member the organizations given to them, and nothing else.
const orgNameOf = (slug) => state.orgs.find((o) => o.slug === slug)?.name ?? slug;
const phSees = (p) => p.role === "owner" ? "Sees every project" : p.orgs?.length ? `Sees ${p.orgs.map(orgNameOf).join(", ")}${p.guest ? ", reads and adds notes" : ""}` : "Sees nothing yet: give them an organization";

// Invite someone: their name, what they'll see and whether they're a guest, in one dialog next to the button.
// Resolves to { name, orgs, guest }, or null. `orgs`: the organizations ticked to begin with (an organization's card).
function askInvite(anchor, { orgs: chosen = [] } = {}) {
	const dlg = document.createElement("dialog");
	dlg.className = "k-confirm k-anchored ph-invite-dlg";
	const boxes = state.orgs.map((o) => `<label class="ph-org-tick"><input type="checkbox" value="${esc(o.slug)}"${chosen.includes(o.slug) ? " checked" : ""}> ${esc(o.name)}</label>`).join("");
	dlg.innerHTML = `<form method="dialog">
		<label class="org-ask"><span>Their name</span><input type="text" name="name" maxlength="40" required autocomplete="off" placeholder="Maria"></label>
		<div class="ph-inv-part"><span>What they see</span>
			<div class="ph-org-ticks">${boxes || "<small>No organizations yet. They'll see nothing until you make one (Settings → Organizations) and give it to them.</small>"}</div>
			<small class="muted">Only the projects in these. Never your Personal ones.</small></div>
		<div class="ph-inv-part"><span>What they can do</span>
			<label class="ph-role"><input type="radio" name="role" value="member" checked><span><b>Member</b><small>Answers, adds and changes items, runs agents on their own computers</small></span></label>
			<label class="ph-role"><input type="radio" name="role" value="guest"><span><b>Guest</b><small>Reads and adds notes, nothing else</small></span></label></div>
		<div class="k-confirm-row"><button type="button" class="ghost" value="no">Cancel</button><button type="submit" class="primary" value="yes">Make the invite link</button></div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		let done = false;
		const input = dlg.querySelector('input[name="name"]');
		const finish = (answer) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(answer);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => {
			e.preventDefault();
			const name = input.value.trim();
			if (!name) return input.focus();
			finish({ name, orgs: [...dlg.querySelectorAll(".ph-org-ticks input:checked")].map((i) => i.value), guest: dlg.querySelector('input[name="role"]:checked')?.value === "guest" });
		});
		dlg.querySelector('[value="no"]').addEventListener("click", () => finish(null));
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
		dlg.showModal();
		const a = anchor.getBoundingClientRect(), w = dlg.offsetWidth, h = dlg.offsetHeight;
		dlg.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
		dlg.style.top = `${a.bottom + 6 + h < innerHeight ? a.bottom + 6 : Math.max(8, a.top - h - 6)}px`;
		input.focus();
	});
}
// Makes the invite (POST /api/people) and copies its link: shared by People and an organization's card.
async function phInvite(anchor, opts) {
	const ans = await askInvite(anchor, opts);
	if (!ans) return false;
	phones.info = await api("/api/people", { method: "POST", body: JSON.stringify({ ...ans, invite: true }) });
	const inv = phones.info.invites?.find((i) => i.person === phones.info.added);
	const copied = inv?.url && (await copyText(inv.url));
	toast(copied ? `Invite link for ${ans.name} copied: send it to them` : `Invite ready for ${ans.name}: copy its link in Settings → People`);
	return true;
}
const dayOf = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });

// A person's invite (invites.ts): the link to send, until when, or that it expired; New link and Cancel.
function phInviteBlock(info, p) {
	const inv = (info.invites ?? []).find((i) => i.person === p.id);
	if (!inv) return "";
	const joined = p.devices.length > 0;
	const head = inv.open
		? `<b>Invite link</b><small>Open until ${esc(dayOf(inv.expires))}, for one device. Send it to ${esc(p.name)} by message or email: opening it adds that device${joined ? "" : ` and ${esc(p.name)} is in`}.</small>`
		: `<b>The invite expired</b><small>On ${esc(dayOf(inv.expires))}, unused. Make a new link to send.</small>`;
	return `<div class="ph-inv${inv.open ? "" : " expired"}">
		${inv.open && inv.qr ? `<details class="ph-inv-qr"><summary>QR code</summary><div class="set-qr">${inv.qr}</div></details>` : ""}
		<div class="ph-inv-main">${head}
			${inv.open ? `<code class="ph-inv-url">${esc(inv.url)}</code>` : ""}
			<div class="row">${inv.open ? `<button type="button" class="primary sm" data-phones="copy" data-link="${esc(inv.url)}">Copy the link</button>` : ""}<button type="button" class="ghost sm" data-phones="reinvite" data-person="${esc(p.id)}">New link</button><button type="button" class="ghost sm" data-phones="uninvite" data-person="${esc(p.id)}">${joined ? "Cancel the link" : "Cancel the invite"}</button></div>
		</div></div>`;
}

// Organizations to tick, asked in the page next to the button (askName's look): the slugs ticked, or null.
function askOrgs(anchor, { text, chosen = [], yes = "Save" }) {
	const dlg = document.createElement("dialog");
	dlg.className = "k-confirm k-anchored";
	const boxes = state.orgs.map((o) => `<label class="ph-org-tick"><input type="checkbox" value="${esc(o.slug)}"${chosen.includes(o.slug) ? " checked" : ""}> ${esc(o.name)}</label>`).join("");
	dlg.innerHTML = `<form method="dialog"><p>${esc(text)}</p><div class="ph-org-ticks">${boxes || "<small>No organizations yet: make one in Settings → Organizations.</small>"}</div>
		<small class="muted">Only the projects in these. Never Personal.</small>
		<div class="k-confirm-row"><button type="button" class="ghost" value="no">Cancel</button><button type="submit" class="primary" value="yes">${esc(yes)}</button></div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		let done = false;
		const finish = (answer) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(answer);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); finish([...dlg.querySelectorAll("input:checked")].map((i) => i.value)); });
		dlg.querySelector('[value="no"]').addEventListener("click", () => finish(null));
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
		dlg.showModal();
		const a = anchor.getBoundingClientRect(), w = dlg.offsetWidth, h = dlg.offsetHeight;
		dlg.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
		dlg.style.top = `${a.bottom + 6 + h < innerHeight ? a.bottom + 6 : Math.max(8, a.top - h - 6)}px`;
	});
}

// A member's own agent limits (dispatch.ts personLimits), asked next to the button: empty is the board's, and the
// board's (Settings → Agents) is the most they get. Resolves to { atOnce, perDay, cap } (null for empty), or null.
function askLimits(anchor, p) {
	const l = p.agents ?? {};
	const field = (k, label, step) => `<label class="ph-limit">${label}<input type="number" min="0" step="${step}" data-k="${k}" value="${l[k] ?? ""}" placeholder="the board's"></label>`;
	const dlg = document.createElement("dialog");
	dlg.className = "k-confirm k-anchored";
	dlg.innerHTML = `<form method="dialog"><p>${esc(p.name)}'s agents run on their own computers, counted apart from yours.</p>
		<div class="ph-limits">${field("atOnce", "At once", 1)}${field("perDay", "Per day", 1)}${field("cap", "A day's cost, $", 0.5)}</div>
		<small class="muted">Empty: the board's (Settings → Agents), which is also the most.</small>
		<div class="k-confirm-row"><button type="button" class="ghost" value="no">Cancel</button><button type="submit" class="primary" value="yes">Save</button></div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		let done = false;
		const finish = (answer) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(answer);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => {
			e.preventDefault();
			finish(Object.fromEntries([...dlg.querySelectorAll("input[data-k]")].map((i) => [i.dataset.k, i.value === "" ? null : Number(i.value)])));
		});
		dlg.querySelector('[value="no"]').addEventListener("click", () => finish(null));
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
		dlg.showModal();
		const a = anchor.getBoundingClientRect(), w = dlg.offsetWidth, h = dlg.offsetHeight;
		dlg.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
		dlg.style.top = `${a.bottom + 6 + h < innerHeight ? a.bottom + 6 : Math.max(8, a.top - h - 6)}px`;
	});
}

// A person with their devices: Rename and Remove for the owner (never on the owner), and per device Move to… and Remove.
function phPerson(info, p) {
	const owner = !!info.you?.owner, others = (info.people ?? []).filter((x) => x.id !== p.id);
	const dev = (d) => {
		const move = owner && others.length ? `<select class="ph-move" data-ph-move="${esc(d.id)}" aria-label="Give ${esc(d.name)} to"><option value="" selected>Move to…</option>${others.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join("")}</select>` : "";
		const mine = d.person === info.you?.person;
		const rm = d.id === info.me ? `<span class="rd-muted" title="The device you're on can't remove itself: it would lock you out">This device</span>`
			: owner || mine ? `<button type="button" class="ghost sm danger" data-phones="remove" data-id="${esc(d.id)}" aria-label="Remove ${esc(d.name)}">Remove</button>` : "";
		return `<div class="ph-dev"><div class="ph-dev-main"><b>${esc(d.name)}</b>
			<small>Paired ${esc(ago(d.paired_at))} · last seen ${d.last_seen_at ? esc(ago(d.last_seen_at)) : "never"}${d.last_ip ? ` from ${esc(d.last_ip)}` : ""}</small></div>
			<div class="ph-dev-act">${move}${rm}</div></div>`;
	};
	const n = p.devices.length;
	const inv = (info.invites ?? []).find((i) => i.person === p.id);
	const status = n ? `${n} device${n === 1 ? "" : "s"}` : inv?.open ? "Invited, hasn't joined yet" : inv ? "Invite expired" : CLOUD || p.role !== "owner" ? "No devices yet" : "This computer";
	const tools = owner ? `${p.role === "owner" ? "" : `${inv ? "" : `<button type="button" class="ghost sm" data-phones="reinvite" data-person="${esc(p.id)}" title="A link for another device of theirs, open for a week">Invite link</button>`}<button type="button" class="ghost sm" data-phones="orgs" data-person="${esc(p.id)}">Organizations</button>${CLOUD && !p.guest ? `<button type="button" class="ghost sm" data-phones="limits" data-person="${esc(p.id)}">Agent limits</button>` : ""}<button type="button" class="ghost sm" data-phones="guest" data-person="${esc(p.id)}">${p.guest ? "Make a member" : "Make a guest"}</button>`}<button type="button" class="ghost sm" data-phones="rename" data-person="${esc(p.id)}">Rename</button>${p.role === "owner" ? "" : `<button type="button" class="ghost sm danger" data-phones="unperson" data-person="${esc(p.id)}">Remove</button>`}` : "";
	return `<div class="so-wide ph-person" data-person-id="${esc(p.id)}"><div class="ph-person-head"><b>${esc(p.name)}</b><small>${p.role === "owner" ? "Owner · " : p.guest ? "Guest · " : "Member · "}${status}${p.id === info.you?.person ? " · you" : ""}</small><span class="spacer"></span>${tools}</div>
		<small class="ph-sees">${phSees(p)}</small>
		${owner ? phInviteBlock(info, p) : ""}
		${p.devices.map(dev).join("")}</div>`;
}

function pvPhones() {
	const info = phones.info;
	// People, each with their devices (people.ts). On a computer the devices are phones under --lan; on the cloud board every one.
	if (!info) return optGroup("People", [`<div class="so-wide set-empty">${phones.error ? esc(phones.error) : "Loading…"}</div>`]);
	const rows = [];
	const p = info.pairing;
	const add = CLOUD ? "Add a device" : "Pair a phone";
	if (!info.lan)
		rows.push(optRow({
			label: `<span class="sdot off" aria-hidden="true"></span>Phone access is off`,
			hint: app
				? "The board answers this computer only. Turn on <b>Phone access (on my network)</b> in the app's tray menu, then pair a phone here."
				: "The board answers this computer only. Start it with <code>wb serve --lan</code> (Settings → About → Health says how for the service), then pair a phone here.",
			control: `<button type="button" class="primary sm" disabled>Pair a phone</button>`,
		}));
	else if (p)
		rows.push(`<div class="so-wide ph-pair">
			${p.qr ? `<div class="set-qr ph-qr" title="Scan with the phone's camera">${p.qr}</div>` : ""}
			<div class="ph-pair-main">
				<b>${CLOUD ? "One link adds any device" : "Scan this with the phone's camera"}${p.for ? ` <span class="ph-for-who">for ${esc(p.for)}</span>` : ""}</b>
				${p.owner ? "" : `<small>${p.orgs?.length ? `It sees ${esc(p.orgs.join(", "))}, and nothing else.` : "It sees nothing until they're given an organization."}</small>`}
				${CLOUD ? `<small><b>A phone:</b> scan the code with its camera. <b>A browser on any computer:</b> open the link. <b>Another computer with Workbench:</b> there, Settings → Data → <b>Join a shared board</b>, and paste the link (in a terminal: <code>wb sync on "the link"</code>).</small>
				<div class="row"><button type="button" class="primary sm" data-phones="copy" data-link="${esc(p.urls[0] ?? "")}">Copy the link</button></div>` : ""}
				<small>Or open <code>${esc((p.urls[0] ?? "").replace(/\/pair\?.*$/, ""))}</code> on the ${CLOUD ? "device" : "phone"} and type the code:</small>
				<div class="ph-code" aria-label="Pairing code">${esc(p.code)}</div>
				<small>For one ${CLOUD ? "device" : "phone"}, ${esc(phLeft(p.expires - Date.now()))} (until ${esc(clockOf(p.expires))}).</small>
				${p.urls.length > 1 ? `<small>Other addresses of this computer: ${p.urls.slice(1).map((u) => `<code>${esc(u.replace(/\/pair\?.*$/, ""))}</code>`).join(", ")}</small>` : ""}
				${CLOUD ? "" : `<small class="ph-plain">Phones reach the board over plain http, without encryption: pair only on a network you trust.</small>`}
				<div class="row"><button type="button" class="ghost sm" data-phones="new">New code</button><button type="button" class="ghost sm" data-phones="cancel">Cancel</button></div>
			</div></div>`);
	else
		rows.push(optRow({
			label: add,
			hint: CLOUD
				? `${info.you?.owner ? "One of yours" : "Another of yours"}: a phone, a browser or another computer. A link that works once, for 10 minutes, for when the device is at hand.`
				: "A QR code and a code that work once, for 10 minutes. The phone stays paired until you remove it.",
			control: `<span class="row">${phFor(info)}<button type="button" class="${info.you?.owner && info.lan ? "ghost" : "primary"} sm" data-phones="pair"${phones.busy ? " disabled" : ""}>${add}</button></span>`,
		}));
	// Someone else: a person on the board now, and a link for them that stays open for a week.
	if (info.you?.owner && info.lan)
		rows.unshift(optRow({
			label: "Invite someone",
			hint: `A link for one person, open for a week, to send by message or email. You pick what they see (organizations) and what they can do (member or guest). They show below from now on.`,
			control: `<button type="button" class="primary sm" data-phones="invite"${phones.busy ? " disabled" : ""}>Invite someone</button>`,
		}));
	const people = info.people ?? [];
	for (const x of people) rows.push(phPerson(info, x));
	const list = info.devices;
	// The device this page is on (the cloud board: every browser and computer is one) stays: it's never removed here.
	const others = list.filter((d) => d.id !== info.me);
	if (info.you?.owner && others.length > 1)
		rows.push(optRow({
			label: info.me ? "Remove all other devices" : "Remove all phones",
			hint: "Everyone's: each has to pair again.",
			control: `<button type="button" class="ghost sm danger" data-phones="remove-all">${info.me ? "Remove all others" : "Remove all"}</button>`,
		}));
	const meta = !info.lan ? "Phone access off" : `${people.length} ${people.length === 1 ? "person" : "people"} · ${list.length} device${list.length === 1 ? "" : "s"}`;
	const note = MEMBER ? "You and your devices. Only devices added here get in." : CLOUD ? "Everyone on the board, with their devices. Only devices added here get in." : "Everyone on the board, with their phones. Under <code>--lan</code>, only phones paired here get in.";
	return optGroup(`People <small class="ph-meta">${esc(meta)}</small>`, rows, note);
}

$("#settings-view").addEventListener("click", async (e) => {
	const b = e.target.closest("[data-phones]");
	if (!b) return;
	const act = b.dataset.phones;
	try {
		if (act === "invite") {
			if (!(await phInvite(b))) return;
		} else if (act === "reinvite") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			if (!p) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}/invite`, { method: "POST", body: "{}" });
			const inv = phones.info.invites?.find((i) => i.person === p.id);
			toast(inv?.url && (await copyText(inv.url)) ? `New invite link for ${p.name} copied` : `New invite link for ${p.name}`);
		} else if (act === "uninvite") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			if (!p) return;
			const gone = !p.devices.length;
			if (!(await confirmIn(b, { text: gone ? `Cancel ${p.name}'s invite? The link stops working and ${p.name} comes off the board.` : `Cancel the link? It stops working. ${p.name}'s devices stay.`, yes: gone ? "Cancel the invite" : "Cancel the link", danger: gone }))) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}/invite`, { method: "DELETE", body: "{}" });
			toast(gone ? `${p.name}'s invite cancelled` : "Link cancelled");
		} else if (act === "pair" || act === "new") {
			// Whose: the pick beside the button (the owner's only), or (New code) whose the last was.
			let body = {};
			const pick = $("#settings-view .ph-for")?.value;
			if (act === "new") body = phones.info?.pairing?.person ? { person: phones.info.pairing.person } : { name: phones.info?.pairing?.for ?? "", orgs: phones.info?.pairing?.org_slugs ?? [] };
			else if (pick) body = { person: pick };
			// From About → Health's Phone card too: over to People with the code showing.
			if (settings.tab !== "people") location.hash = "#settings/people";
			phones.busy = true;
			phones.info = await api("/api/devices/pairing", { method: "POST", body: JSON.stringify(body) });
		} else if (act === "copy") {
			toast((await copyText(b.dataset.link)) ? "Copied: paste it on the new device" : `Couldn't copy it: ${b.dataset.link}`);
			return;
		} else if (act === "join") {
			const link = $("#settings-view .join-link")?.value.trim() ?? "";
			if (!link) { join.error = "Paste the pairing link first."; renderSettings(); return; }
			Object.assign(join, { busy: true, error: "" });
			renderSettings();
			try {
				const res = await api("/api/sync/join", { method: "POST", body: JSON.stringify({ link }) });
				Object.assign(join, { joined: res.joined, said: res.uploaded ? "That board was empty, so this computer's board went up to it." : "" });
				toast("Joined: restart Workbench to open the shared board");
			} catch (err) { join.error = err.message; }
			join.busy = false;
			renderSettings();
			return;
		} else if (act === "cancel") {
			phones.info = await api("/api/devices/pairing", { method: "DELETE" });
		} else if (act === "remove") {
			const d = phones.info?.devices.find((x) => x.id === b.dataset.id);
			if (!(await confirmIn(b, { text: `Remove “${d?.name ?? "this phone"}”? It stops reaching the board at once, and has to pair again to come back.`, yes: "Remove", danger: true }))) return;
			phones.info = await api(`/api/devices/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
			toast("Removed");
		} else if (act === "orgs") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			const orgs = p && (await askOrgs(b, { text: `What ${p.name} sees`, chosen: p.orgs }));
			if (!orgs) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}/orgs`, { method: "PUT", body: JSON.stringify({ orgs }) });
			toast("Saved");
		} else if (act === "guest") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			if (!p) return;
			const text = p.guest
				? `Make ${p.name} a member? They can answer, add and change items, and start agents on their own computers.`
				: `Make ${p.name} a guest? They keep reading what they see and adding notes, and can't answer, change items, start agents or merge.`;
			if (!(await confirmIn(b, { text, yes: p.guest ? "Make a member" : "Make a guest" }))) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}`, { method: "PATCH", body: JSON.stringify({ guest: !p.guest }) });
			toast("Saved");
		} else if (act === "limits") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			const l = p && (await askLimits(b, p));
			if (!l) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}/agents`, { method: "PUT", body: JSON.stringify(l) });
			toast("Saved");
		} else if (act === "rename") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			const name = p && (await askName(b, { text: `Rename ${p.name}`, value: p.name }));
			if (!name || name === p.name) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}`, { method: "PATCH", body: JSON.stringify({ name }) });
			// The owner's name is the board's name setting.
			if (p.role === "owner") await loadSettings();
			toast("Renamed");
		} else if (act === "unperson") {
			const p = phones.info?.people?.find((x) => x.id === b.dataset.person);
			if (!p) return;
			const n = p.devices.length;
			if (!(await confirmIn(b, { text: `Remove ${p.name}?${n ? ` ${n === 1 ? "Their device stops" : `Their ${n} devices stop`} reaching the board at once.` : ""} What they wrote stays.`, yes: "Remove", danger: true }))) return;
			phones.info = await api(`/api/people/${encodeURIComponent(p.id)}`, { method: "DELETE", body: "{}" });
			toast(`${p.name} removed`);
		} else if (act === "remove-all") {
			const me = phones.info?.me;
			const n = (phones.info?.devices ?? []).filter((d) => d.id !== me).length;
			if (!(await confirmIn(b, { text: `Remove ${me ? `the ${n} other devices` : `all ${n} phones`}? They stop reaching the board at once, and each has to pair again.${me ? " This device stays." : ""}`, yes: me ? "Remove all others" : "Remove all", danger: true }))) return;
			phones.info = await api("/api/devices", { method: "DELETE" });
			toast(phones.info.me ? "Removed every other device" : "Removed every phone");
		} else return;
	} catch (err) { toast(err.message); }
	phones.busy = false;
	phonesWatch();
	renderSettings();
});
// Move to…: the device is someone else's now.
$("#settings-view").addEventListener("change", async (e) => {
	const sel = e.target.closest("select[data-ph-move]");
	if (sel?.value) {
		try {
			phones.info = await api(`/api/devices/${encodeURIComponent(sel.dataset.phMove)}`, { method: "PATCH", body: JSON.stringify({ person: sel.value }) });
			toast(`Moved to ${phones.info.people?.find((x) => x.id === sel.value)?.name ?? "them"}`);
		} catch (err) { toast(err.message); setRedraw(); }
		renderSettings();
		return;
	}
	// The pick beside Add a device is kept across redraws (every 2 s while a code shows, and on each poll).
	const pick = e.target.closest("select.ph-for");
	if (pick) phones.for = pick.value;
});
/* ---------- end: Phones ---------- */
