/* ---------- Settings → Workspace (name, day start) and Agents (asks, who gets new items) ---------- */
// Board settings: `name` (what people and agents read for the owner "kostas", which stays as it is in the data),
// `day.start` (the hour a work day turns over, for daily agent limits) and `owner.<kind>` (who gets a new item of that kind).
const YOU_KIND_HINT = {
	decision: "A question only you can answer",
	setup: "Accounts, consoles, stores",
	check: "Try something on a device",
	review: "Review text or a design",
	notice: "What changed, for you to see",
	bug: "Something broken",
	task: "Code work",
	idea: "Later, maybe",
};
let youError = "";
const youName = () => setting("name") || "Konstantinos";
const youTime = (t) => t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// The work day it is now with this start hour. Before the hour, it's still the day before.
function youToday(hour) {
	const d = new Date(Date.now() - hour * 3600e3);
	const from = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour);
	const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hour);
	const at = (t) => `${t.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}, ${youTime(t)}`;
	return `Today runs from ${at(from)} to ${at(to)}`;
}
const youReady = () => Object.keys(state.settingDefs).length > 0;
// Workspace: your name, and when your day starts.
function setYouRender() {
	if (!youReady()) return youError ? `<p class="error">${esc(youError)}</p>` : `<div class="set-empty">Loading…</div>`;
	const hour = Number(setting("day.start"));
	const hours = Array.from({ length: 24 }, (_, h) => [h, youTime(new Date(2000, 0, 1, h))]);
	return optionList([
		optRow({
			label: "Your name",
			hint: "The name agents and the <code>wb</code> command use for you.",
			bind: { setting: "name" },
			control: ctlText({ setting: "name" }, { placeholder: "Konstantinos", maxlength: 40, label: "Your name" }),
		}),
		optRow({
			label: "Start of workday",
			hint: `Daily agent run and spending limits reset at this hour.<span class="you-today" aria-live="polite">${esc(youToday(hour))}</span>`,
			bind: { setting: "day.start" },
			control: ctlSelect({ setting: "day.start" }, hours, { label: "Start of workday" }),
		}),
	]);
}
// Agents: what they may ask of you, and who a new item goes to when nobody says.
function setAsksRender() {
	if (!youReady()) return youError ? `<p class="error">${esc(youError)}</p>` : `<div class="set-empty">Loading…</div>`;
	const name = youName();
	const owners = KIND_NAMES.map(([kind, label]) => optRow({
		label: `${kindGlyph(kind)}${esc(label)}`,
		hint: esc(YOU_KIND_HINT[kind] ?? ""),
		bind: { setting: `owner.${kind}` },
		control: `<span class="you-owner">${ctlRadios({ setting: `owner.${kind}` }, [["kostas", name], ["agent", "An agent"]], { label: `Who gets a new ${kind}` })}</span>`,
	}));
	const requests = optionList([
		optRow({
			label: "Open requests per project",
			hint: "Limit how many decisions, reviews, checks and setup requests agents can leave open. Your own items and urgent (P1) requests are exempt. Use 0 for no limit.",
			bind: { setting: "asks.cap" },
			control: ctlNumber({ setting: "asks.cap" }, { min: 0, max: 500, unit: "requests", label: "Open requests per project (0 for no limit)" }),
		}),
		optRow({
			label: "Apply defaults after",
			hint: "If an agent sets no deadline, wait this long before applying a default or marking a notice as seen. Use 0 to wait indefinitely. Decisions that need your approval always wait for you.",
			bind: { setting: "asks.days" },
			control: ctlNumber({ setting: "asks.days" }, { min: 0, max: 60, unit: "days", label: "Apply defaults after this many days (0 to 60)" }),
		}),
		optRow({
			label: "Agents may ask for secrets",
			hint: "Each request needs your vault password. Turn this off to refuse all requests.",
			bind: { setting: "vault.agents" },
			control: ctlToggle({ setting: "vault.agents" }, { label: "Agents may ask for secrets" }),
		}),
	]);
	return { requests, owners: `<div class="you-tab">${optionList(owners, { note: "Choose who gets each type of item when no one is assigned." })}</div>` };
}
function setAgentsRender() {
	const requests = setAsksRender();
	if (typeof requests === "string") return requests;
	const runs = runsSettings();
	return { ...requests, ...runs, model: (runs.model || "") + (runs.permissions || "") };
}
async function setAgentsLoad() { await Promise.allSettled([setYouLoad(), typeof runsLoad === "function" ? runsLoad() : null]); }
async function setAgentsPoll() { await Promise.allSettled([typeof runsLoad === "function" ? runsLoad() : null, setYouPoll()]); }
async function setYouLoad() {
	youError = "";
	if (Object.keys(state.settingDefs).length) return;
	await loadSettings();
	if (!Object.keys(state.settingDefs).length) youError = "Settings couldn't be loaded. Is the board running?";
	renderSettings();
}
// Keeps "Today runs from …" current across the turn of the day.
async function setYouPoll() {
	if (!youReady()) return setYouLoad();
	renderSettings();
}
onSettingsChange((key) => {
	// The reader names you by the name here; a new item's owner follows its kind until you pick one.
	if (readerOpen()) {
		if (sheet.compose && !sheet.ownerPicked) sheet.draft.owner = setting(`owner.${sheet.draft.kind}`) ?? sheet.draft.owner;
		sheet.render();
	}
	// An empty or padded name is refused or trimmed, while the field would keep what was typed.
	const input = $('#settings-view input[data-setting="name"]');
	if (key === "name" && input) input.value = youName();
});
/* ---------- end: Settings → Workspace → You, and Agents ---------- */
