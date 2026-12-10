/* ---------- Settings → Data → Phones (Devices, on the cloud board) ---------- */
// Phones paired with the board for `--lan` (devices.ts): "Pair a phone" opens a one-time code with its QR code, and
// the list of paired phones has Remove and Remove all. /api/devices answers this computer only. On the cloud board
// every device is one of these, computers too: the same code, as a link to copy, adds any of them ("Add a device").
// On a board that's on this computer, "Join a shared board" takes such a link (POST /api/sync/join, server.ts).
const phones = { info: null, error: "", busy: false, timer: 0, count: -1 };
const join = { joined: "", busy: false, error: "", said: "" };

async function phonesLoad() {
	if (!OWNER) return;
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
		if (settings.tab !== "data" || $("#settings-view").hidden) return;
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
			hint: `<code>${esc(join.joined)}</code>. ${app ? "Quit Workbench from its tray menu and open it again" : "Restart <code>wb serve</code> (or the board's service)"}: it opens the shared board from then on. The board that was here is kept, untouched; <code>wb sync off --keep-local</code> comes back to it.${join.said ? ` ${esc(join.said)}` : ""}`,
			control: "",
		}));
	else
		rows.push(optRow({
			label: "Join a shared board",
			hint: `On a device that's already on it, open Settings → Data → <b>Add a device</b> and copy the link. Paste it here: this computer then uses that board, runs its agents and answers <code>wb</code> for it. The board that's here now stays on this computer, untouched.${join.error ? `<br><span class="error">${esc(join.error)}</span>` : ""}`,
			control: `<span class="row"><input type="text" class="join-link" placeholder="https://…/pair?code=XXXX-XXXX" aria-label="The pairing link" autocomplete="off" spellcheck="false"${join.busy ? " disabled" : ""}><button type="button" class="primary sm" data-phones="join"${join.busy ? " disabled" : ""}>${join.busy ? "Joining…" : "Join"}</button></span>`,
		}));
	return optFold("Shared board", rows, { key: "set-data-join", open: !!join.joined || !!join.error, meta: join.joined ? "Joined: restart to open it" : "This board is on this computer" });
}

function pvPhones() {
	const info = phones.info;
	// On the cloud board a computer is a device like a phone: the section is named for all of them.
	const what = CLOUD ? "Devices" : "Phones";
	if (!info) return optFold(what, [`<div class="so-wide set-empty">${phones.error ? esc(phones.error) : "Loading…"}</div>`], { key: "set-data-phones" });
	const rows = [];
	const p = info.pairing;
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
				<b>${CLOUD ? "One link adds any device" : "Scan this with the phone's camera"}</b>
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
			label: CLOUD ? "Add a device" : "Pair a phone",
			hint: CLOUD
				? "A phone, a browser or another computer: one link (and a QR code) that works once, for 10 minutes. The device then stays on the board until you remove it."
				: "Shows a QR code and a code that work once, for 10 minutes. The phone then stays paired until you remove it.",
			control: `<button type="button" class="primary sm" data-phones="pair"${phones.busy ? " disabled" : ""}>${CLOUD ? "Add a device" : "Pair a phone"}</button>`,
		}));
	const list = info.devices;
	// The device this page is on (the cloud board: every browser and computer is one) stays: it's never removed here.
	const others = list.filter((d) => d.id !== info.me);
	rows.push(optRow({
		label: `${CLOUD ? "Devices on the board" : "Paired phones"}${list.length ? ` <span class="pv-count">${list.length}</span>` : ""}`,
		hint: "Each one can open and change the board until you remove it. Removing one stops it at once.",
		control: others.length > 1 ? `<button type="button" class="ghost sm danger" data-phones="remove-all">${info.me ? "Remove all others" : "Remove all"}</button>` : "",
	}));
	if (!list.length) rows.push(`<div class="so-wide set-empty">${CLOUD ? "No devices yet." : "No phones paired yet."}</div>`);
	for (const d of list)
		rows.push(`<div class="so-wide ph-dev"><div class="ph-dev-main"><b>${esc(d.name)}</b>
			<small>Paired ${esc(ago(d.paired_at))} · last seen ${d.last_seen_at ? esc(ago(d.last_seen_at)) : "never"}${d.last_ip ? ` from ${esc(d.last_ip)}` : ""}</small></div>
			${d.id === info.me ? `<span class="rd-muted" title="The device you're on can't remove itself: it would lock you out">This device</span>`
				: `<button type="button" class="ghost sm danger" data-phones="remove" data-id="${esc(d.id)}" aria-label="Remove ${esc(d.name)}">Remove</button>`}</div>`);
	return optFold(what, rows, { key: "set-data-phones", open: !!p, meta: !info.lan ? "Off" : list.length ? `${list.length} paired` : "None paired", note: CLOUD ? "Only devices added here get in: phones, browsers and computers alike. Anything else gets the pairing page and nothing more." : "Under <code>--lan</code>, only phones paired here get in. Anything else on the network gets the pairing page and nothing more." });
}

$("#settings-view").addEventListener("click", async (e) => {
	const b = e.target.closest("[data-phones]");
	if (!b) return;
	const act = b.dataset.phones;
	try {
		if (act === "pair" || act === "new") {
			// From About → Health's Phone card too: over to Data with the code showing.
			folds["set-data-phones"] = true;
			localSet("folds", JSON.stringify(folds));
			if (settings.tab !== "data") location.hash = "#settings/data";
			phones.busy = true;
			phones.info = await api("/api/devices/pairing", { method: "POST" });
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
/* ---------- end: Phones ---------- */
