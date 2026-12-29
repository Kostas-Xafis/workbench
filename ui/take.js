/* ---------- Taking an item (take.ts) ---------- */
// "I'll take it" puts your name on an open item, so nobody else starts the same thing; starting an agent on it takes
// it for you. In the reader: who has it, and Take it / Let go / Take it over (one confirm). A row says who has it
// (kit.js rowMeta). It lets go by itself when the item is finished, or after a few quiet days.

const takeOpen = (i) => !!i.id && !["done", "dropped"].includes(i.status);
const takeCall = (id, method, body) => settled(id, () => api(`/api/items/${id}/take`, { method, body: JSON.stringify(body ?? {}) }));

hooks.readerProps.push({
	order: 15,
	html(i, r) {
		if (r.compose || !takeOpen(i)) return "";
		// A guest reads who has it, and takes nothing (access.ts).
		if (GUEST) return i.taken_name ? readerProp("Taken by", `<span class="rd-text">${esc(i.taken_name)}</span>`) : "";
		const mine = i.taken_by && i.taken_by === ME;
		const value = i.assigned && (!MEMBER || mine) ? `<button type="button" class="rd-link" data-take-over>Release assignment</button>` : !i.taken_name
			? `<span class="rd-text">Nobody</span> <button type="button" class="rd-link" data-take>I'll take it</button>`
			: mine
				? `<span class="rd-text">You${i.taken_at ? `, ${esc(ago(i.taken_at))}` : ""}</span> <button type="button" class="rd-link" data-take-go>Let go</button>`
				: `<span class="rd-text">${esc(i.taken_name)}${i.taken_at ? `, ${esc(ago(i.taken_at))}` : ""}</span> <button type="button" class="rd-link" data-take-over>Take it over</button>${ME === "kostas" ? ` <button type="button" class="rd-link" data-take-go>Let go</button>` : ""}`;
		return readerProp(i.assigned ? "Assignment" : "Taken by", value);
	},
	wire(el, i) {
		el.addEventListener("click", async (e) => {
			try {
				if (e.target.closest("[data-take]")) await takeCall(i.id, "POST");
				else if (e.target.closest("[data-take-go]")) await takeCall(i.id, "DELETE");
				else if (e.target.closest("[data-take-over]")) {
					const b = e.target.closest("[data-take-over]");
					if (await confirmIn(b, { text: i.assigned ? "Release this assignment and return it to the queue? Arrange a handoff with the current agent first." : `${i.taken_name} has this. Take it over? They'll see it in its history.`, yes: "Take it over" }))
						await takeCall(i.id, "POST", { over: true });
				}
			} catch (err) {
				toast(err.message);
			}
		});
	},
});

/* ---------- end: taking an item ---------- */
