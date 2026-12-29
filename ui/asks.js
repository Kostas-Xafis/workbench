/* ---------- Asks that don't block: notices, defaults with a deadline, several picks (asks.ts) ---------- */
// The reader shows the deadline and what happens if nobody responds. You can edit the date here and the default
// with its date among the properties. What an ask is and the calls that answer it are in ui/answer.js.

/* ---------- In the reader ---------- */

const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const askShows = (i) => !!i.id && askOpen(i) && ASK_KINDS.includes(i.kind);
// What saying nothing does, in a sentence.
function askNothing(i) {
	const what = askDefaultText(i);
	if (!i.decide_by) return "There’s no deadline. This stays open until you respond.";
	const by = `${day(i.decide_by, { relative: true })} at ${clockText(toDate(i.decide_by))}`;
	if (i.kind === "notice") return `If you don’t respond by ${by}, Workbench will mark this notice as seen.`;
	if (!what) return "";
	return `If you don’t respond by ${by}, Workbench will record “${what}” as your answer.`;
}
// Under the title: one quiet line, highlighted within a day, with the date to change or remove.
hooks.readerDoc.push({
	slot: "lead",
	html(i, r) {
		if (!askShows(i)) return "";
		if (askExplicit(i)) return `<p class="ask-lead">This decision needs your answer. Workbench won’t choose for you.</p>`;
		if (!askGoesAhead(i)) return "";
		const line = askNothing(i);
		if (!line) return "";
		const due = askDue(i);
		const edit = r.askDate === i.id
			? `<input type="date" class="ask-lead-date" data-ask-date value="${i.decide_by ? localDate(parseTime(i.decide_by)) : ""}" min="${localDate(new Date())}" aria-label="Deadline">`
			: `<button type="button" class="rd-link" data-ask-change>${i.decide_by ? "Change date" : "Set a date"}</button>`;
		return `<p class="ask-lead${due?.soon ? " soon" : ""}">${esc(line)} ${edit}${i.decide_by ? `<button type="button" class="rd-link" data-ask-nodate>Remove date</button>` : ""}</p>`;
	},
	wire(el, i, r) {
		el.addEventListener("click", (e) => {
			if (e.target.closest("[data-ask-change]")) { r.askDate = i.id; r.render(); el.ownerDocument.querySelector("[data-ask-date]")?.showPicker?.(); }
			if (e.target.closest("[data-ask-nodate]")) r.set({ decide_by: "none" });
		});
		el.addEventListener("change", (e) => {
			if (!e.target.matches("[data-ask-date]")) return;
			r.askDate = 0;
			r.set({ decide_by: e.target.value || "none" });
		});
	},
});
// In the properties: what goes ahead (one of the choices, or your words), and on which day.
hooks.readerProps.push({
	order: 90,
	html(i) {
		if (!askShows(i)) return "";
		const policy = i.kind === "decision" ? readerProp("Approval", MEMBER
			? `<span class="rd-text">${askExplicit(i) ? "Explicit answer" : "Routine choice"}</span>`
			: `<select class="rd-val" data-ask-policy aria-label="Approval"><option value="explicit"${askExplicit(i) ? " selected" : ""}>Explicit answer</option><option value="routine"${!askExplicit(i) ? " selected" : ""}>Routine choice</option></select>`) : "";
		if (askExplicit(i)) return policy;
		// A member reads it: what goes ahead by itself is the owner's to set (access.ts).
		if (MEMBER) return policy + readerProp("If unanswered", `<span class="rd-text">${esc(askDefaultText(i) || "Wait for a reply")}${i.decide_by ? ` · ${esc(localDate(parseTime(i.decide_by)))}` : ""}</span>`);
		const options = i.kind === "decision" && i.pick !== "many" ? optionsOf(i) : [];
		const what = options.length
			? `<select class="rd-val" data-ask-default aria-label="If unanswered">${[["", "Wait for a reply"], ...options.map((o) => [o, o])].map(([v, l]) => `<option value="${esc(v)}"${v === (i.default_answer || "") ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`
			: i.kind === "notice" ? `<span class="rd-text">Mark as seen</span>`
			: `<input class="rd-val" data-ask-default value="${esc(askDefaultText(i))}" placeholder="Wait for a reply" aria-label="If unanswered">`;
		const when = askGoesAhead(i)
			? `<input type="date" class="rd-val" data-ask-when value="${i.decide_by ? localDate(parseTime(i.decide_by)) : ""}" min="${localDate(new Date())}" aria-label="Deadline">${i.decide_by ? `<button type="button" class="rd-link" data-ask-nodate>Remove date</button>` : ""}`
			: "";
		return policy + readerProp("If unanswered", what + when);
	},
	wire(el, i, r) {
		el.addEventListener("change", (e) => {
			if (e.target.matches("[data-ask-policy]")) r.set({ approval: e.target.value });
			if (e.target.matches("[data-ask-default]")) r.set({ default_answer: e.target.value });
			if (e.target.matches("[data-ask-when]")) r.set({ decide_by: e.target.value || "none" });
		});
		el.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); e.target.blur(); } });
		el.addEventListener("click", (e) => { if (e.target.closest("[data-ask-nodate]")) r.set({ decide_by: "none" }); });
	},
});
/* ---------- end: Asks ---------- */
