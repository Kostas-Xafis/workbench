/**
 * Board-wide settings: one value per key, kept in the `settings` table as JSON, the same for the board page, the
 * CLI and agents. Every key is declared below with its default and a check that cleans a value or explains what's
 * wrong; a key that isn't declared can't be stored. Settings that differ per device (theme, notifications, …) live
 * in the browser instead (`pref` in index.html), never here.
 *
 * Each section of Settings declares its keys in its own block. Key names are flat, with dots for grouping
 * (`owner.check`), and never change once shipped: the database keeps them.
 */
import type { Db } from "./db";

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
export type Def = {
	/** What it is, in a few words; error messages start with it. */
	about: string;
	default: Json;
	/** Returns the value to store, or throws an Error that says what a good value looks like. */
	check: (v: unknown) => Json;
};
export type Defs = Record<string, Def>;

/* ---------- Checks ---------- */

export const int =
	(min: number, max: number) =>
	(v: unknown): number => {
		const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
		if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw new Error(`a whole number from ${min} to ${max}`);
		return n;
	};
export const oneOf =
	<T extends Json>(...values: T[]) =>
	(v: unknown): T => {
		if (!values.includes(v as T)) throw new Error(`one of ${values.map((x) => JSON.stringify(x)).join(", ")}`);
		return v as T;
	};
export const text =
	(max: number, { empty = true } = {}) =>
	(v: unknown): string => {
		if (typeof v !== "string") throw new Error("text");
		const s = v.trim().replace(/\s+/g, " ");
		if (!empty && !s) throw new Error("can't be empty");
		if (s.length > max) throw new Error(`at most ${max} characters`);
		return s;
	};
export const bool = (v: unknown): boolean => {
	if (typeof v !== "boolean") throw new Error("true or false");
	return v;
};
/** "HH:MM", 24-hour. */
export const clock = (v: unknown): string => {
	const m = typeof v === "string" && v.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
	if (!m) throw new Error("a time like 22:00");
	return `${m[1].padStart(2, "0")}:${m[2]}`;
};

/* ---------- About (name, day start) and Agents (asks, who gets new items) ---------- */
// Who the board is for, when their work day starts, and who gets a new item when nobody says. The owner value
// stays "kostas" in the data and the APIs (filters, --owner, owner: …): only what people and agents read says `name`.

/** Every kind in the board's order, with who gets a new one when nobody says (db.ts KINDS lists the same kinds). */
export const OWNER_DEFAULTS = {
	decision: "kostas",
	setup: "kostas",
	check: "kostas",
	review: "kostas",
	notice: "kostas",
	bug: "agent",
	task: "agent",
	idea: "agent",
} as const;
const YOU: Defs = {
	name: { about: "Your name", default: "Konstantinos", check: text(40, { empty: false }) },
	// Retired: the board's organizations (orgs.ts) took its place, and the database's next open makes a value here one
	// of them and clears it. Still declared so an older app that saves it gets no error.
	org: { about: "The organization this board belonged to (retired: see organizations)", default: "", check: text(60) },
	"day.start": { about: "A work day starts at", default: 5, check: int(0, 23) },
	...Object.fromEntries(
		Object.entries(OWNER_DEFAULTS).map(([kind, owner]) => [
			`owner.${kind}`,
			{ about: `Who gets a new ${kind}`, default: owner, check: oneOf("kostas", "agent") },
		]),
	),
	// Asks that don't block (asks.ts). 0 = an ask with a default waits until the agent gives it a deadline.
	"asks.days": { about: "A default goes ahead after this many days", default: 3, check: int(0, 60) },
	// Per project, open decisions, reviews, checks and setup steps agents filed for you. 0 = no cap.
	"asks.cap": { about: "Open asks from agents per project, at most", default: 20, check: int(0, 500) },
};

/** Days until an ask's default goes ahead when the agent gives no deadline; 0 = no deadline then. */
export const askDays = (db: Db) => getSetting<number>(db, "asks.days");
/** At most this many open asks from agents per project; 0 = no cap. */
export const askCap = (db: Db) => getSetting<number>(db, "asks.cap");

/** The name people and agents read for the owner "kostas". */
export const yourName = (db: Db) => getSetting<string>(db, "name");
/** The hour (0–23) a work day starts: before it, it is still the day before. */
export const dayStartHour = (db: Db) => getSetting<number>(db, "day.start");
/** Who gets a new item of this kind when nobody says. */
export const ownerFor = (db: Db, kind: string) => getSetting<"kostas" | "agent">(db, `owner.${kind}`);
/** "decision, setup, check and review default to Kostas; bug, task and idea to agents." as the settings are now. */
export function ownerDefaultsText(db: Db) {
	const name = yourName(db);
	const kinds = Object.keys(OWNER_DEFAULTS);
	const mine = kinds.filter((k) => ownerFor(db, k) === "kostas");
	const theirs = kinds.filter((k) => !mine.includes(k));
	const list = (ks: string[]) => (ks.length > 1 ? `${ks.slice(0, -1).join(", ")} and ${ks.at(-1)}` : ks[0]);
	if (!theirs.length) return `Every kind defaults to ${name}.`;
	if (!mine.length) return "Every kind defaults to agents.";
	return `${list(mine)} default${mine.length === 1 ? "s" : ""} to ${name}; ${list(theirs)} to agents.`;
}
/* ---------- end: About and Agents ---------- */

// Notifications and the look (theme, zoom) are this browser's own (prefs in index.html): nothing is declared here for them.

/* ---------- Data ---------- */
// Read where they're used: server.ts (nightly backup and tidy), `wb backup`, trackers.ts (history), db.ts (tidy).
const DATA: Defs = {
	"backups.keep": { about: "Backups kept", default: 14, check: int(1, 90) },
	// 0 = every version.
	"keep.report-versions": { about: "Versions kept per report", default: 0, check: int(0, 500) },
	"keep.tracker-history": { about: "Readings kept per tracker", default: 2000, check: int(100, 10000) },
	// 0 = forever; under 30 days a finished item would vanish before anyone looked back at it.
	"keep.closed-items-days": {
		about: "Days to keep done and dropped items",
		default: 0,
		check: (v) => {
			const n = int(0, 3650)(v);
			if (n && n < 30) throw new Error("0 (keep them) or a whole number of days from 30 to 3650");
			return n;
		},
	},
};
/* ---------- end: Data ---------- */

/* ---------- Data: vault and sharing ---------- */
/** The lengths a share link can be started for, in hours; the most it may run (counting extensions) is one of them too. */
export const SHARE_HOURS = [1, 2, 4, 8, 12, 24];
const PRIVACY: Defs = {
	// Used by the vault in the page (index.html), read whenever one of its timers starts.
	"vault.lock-minutes": { about: "Vault locks after this many idle minutes", default: 5, check: int(1, 60) },
	"vault.show-seconds": { about: "A shown secret hides after this many seconds", default: 20, check: int(5, 120) },
	// vaultask.ts: whether agents may ask (Settings → Agents; each request still needs the vault password in a popup on this computer).
	"vault.agents": { about: "Agents may ask for secrets", default: true, check: bool },
	// share.ts. The start length is capped by the most at the moment of use, so the two never disagree.
	"share.default-hours": { about: "Share links start at this many hours", default: 1, check: oneOf(...SHARE_HOURS) },
	"share.max-hours": { about: "A share link runs at most this many hours", default: 8, check: oneOf(...SHARE_HOURS) },
};
/* ---------- end: vault and sharing ---------- */

/* ---------- Updates (About) ---------- */
// updates.ts. The desktop app keeps its own (automatic checks, skipped version) in its app.json; these are for a
// board opened in a plain browser.
const UPDATES: Defs = {
	// Off by default: the board makes no call to the internet unless asked to.
	"updates.check": { about: "Check once a day for a new release", default: false, check: bool },
	"updates.skip": {
		about: "Skipped release",
		default: "",
		check: (v) => {
			const s = text(40)(v).replace(/^v/, "");
			if (s && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(s)) throw new Error("a version like 0.2.0, or empty");
			return s;
		},
	},
};
/* ---------- end: Updates ---------- */

/* ---------- Setup guide ---------- */
// What the setup guide (index.html `#welcome`, setup.ts) remembers: when it was first shown, each step you finished
// or skipped, and whether its "Finish setting up" checklist was dismissed or completed. Whether a step really is
// done is checked live (setup.ts); this only keeps your choices.
export const SETUP_STEPS = ["name", "projects", "agents", "rules", "notify", "board"] as const;
const SETUP: Defs = {
	setup: {
		about: "Setup guide",
		default: { seen: "", steps: {}, dismissed: false, finished: false },
		check: (v) => {
			if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("an object: { seen, steps, dismissed, finished }");
			const o = v as Record<string, unknown>;
			const steps: Record<string, string> = {};
			for (const [k, s] of Object.entries((o.steps ?? {}) as Record<string, unknown>)) {
				if (!(SETUP_STEPS as readonly string[]).includes(k)) throw new Error(`no step "${k}" (${SETUP_STEPS.join(", ")})`);
				if (s !== "done" && s !== "skipped") throw new Error(`step ${k}: "done" or "skipped"`);
				steps[k] = s;
			}
			const seen = o.seen === undefined ? "" : text(40)(o.seen);
			return { seen, steps, dismissed: o.dismissed === true, finished: o.finished === true };
		},
	},
};
/* ---------- end: Setup guide ---------- */

/* ---------- Agents ---------- */
// dispatch.ts: the board starting a Claude Code agent on an item (Answer & send, Run). Off until turned on here.
/** The command a run starts with, in the project's folder (bash, your shell's PATH). The prompt and the rest come in
 * as variables: WB_PROMPT, WB_ITEM (wb-xxxx), WB_TITLE, WB_PROJECT, WB_SESSION (a new session id). auto: the agent
 * edits and runs commands, and Claude Code's checks refuse what looks risky (nobody watches, so nothing is asked);
 * -w: in a git worktree of its own, on a new branch, so your own checkout isn't touched. */
export const AGENT_COMMAND =
	'claude -p "$WB_PROMPT" --output-format stream-json --verbose --permission-mode auto --allowedTools mcp__wb -w --session-id "$WB_SESSION" --name "$WB_TITLE"';
export const CODEX_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"] as const;
export const CODEX_COMMAND = "wb codex -w";
/** The command a DeepSeek Harness (dsh) agent starts with, when Settings → Agents picks it. `wb dsh` is the
 * workbench's runner for it (dsh.ts): it runs `dsh --profile headless --json`, signs in with the DeepSeek account
 * saved in DSH, adds the board's MCP server, and turns DSH's events into what the board shows. -w: a git worktree of
 * its own, as the Claude command's -w; --session-id: its value is the board's new session id (dsh reports the real
 * one, and Continue replaces this flag with --resume "$WB_RESUME"). Its value, `new`, is only a placeholder for that
 * replacement: DSH makes its own session, so the board doesn't use a session id until the agent reports one. */
export const DSH_COMMAND = "wb dsh --session-id new -w";
/** The defaults before it, which left an agent able to do next to nothing ("don't ask" allows only what your
 * settings list). A board that has one of them saved gets today's instead (createSettingsTable). */
const FORMER_AGENT_COMMANDS = [
	'claude -p "$WB_PROMPT" --output-format stream-json --verbose --permission-mode dontAsk --allowedTools mcp__wb --session-id "$WB_SESSION" --name "$WB_TITLE"',
];
/** What a run may start with (Settings → Agents → Agents start with, and an item's own choice): Claude Code's --model
 * aliases, its --effort levels, and the --permission-mode values a headless run can use. No "manual": a run nobody
 * watches can't be asked, so it would refuse every tool. dispatch.ts withChoices puts them in the command. */
export const AGENT_MODELS = ["fable", "opus", "sonnet", "haiku"] as const;
export const AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CODEX_MODES = ["read-only", "workspace-write", "danger-full-access"] as const;
export const CODEX_EFFORTS = [...AGENT_EFFORTS, "ultra", "persistent"] as const;
export const AGENT_MODES = ["auto", "acceptEdits", "plan", "dontAsk", "bypassPermissions"] as const;
export const AGENT_KINDS = ["claude", "codex", "dsh"] as const;
const AGENTS: Defs = {
	"agents.on": { about: "The board may start agents", default: false, check: bool },
	// Each agent keeps its own launch command and defaults.
	"agents.kind": { about: "The agent the board starts: Claude Code, Codex or DeepSeek Harness", default: "codex", check: oneOf(...AGENT_KINDS) },
	"agents.command": { about: "The command that starts Claude Code", default: AGENT_COMMAND, check: text(2000, { empty: false }) },
	"agents.codex-command": { about: "The command that starts Codex", default: CODEX_COMMAND, check: text(2000, { empty: false }) },
	"agents.codex-model": { about: "Codex model (empty uses the command default)", default: CODEX_MODELS[0], check: oneOf("", ...CODEX_MODELS) },
	"agents.codex-effort": { about: "Codex reasoning effort", default: "", check: oneOf("", ...CODEX_EFFORTS) },
	"agents.codex-mode": { about: "Codex access for unattended runs", default: "", check: oneOf("", ...CODEX_MODES) },
	"agents.dsh-command": { about: "The command that starts a DeepSeek Harness agent", default: DSH_COMMAND, check: text(2000, { empty: false }) },
	// '' = made from the command above (dispatch.ts resumeCommand): --resume "$WB_RESUME" for --session-id, no -w.
	"agents.continue-command": { about: "The command that continues an agent's session ('' = made from the command)", default: "", check: text(2000) },
	"agents.dsh-continue-command": { about: "The command that continues a DeepSeek Harness agent's session ('' = made from the command)", default: "", check: text(2000) },
	"agents.at-once": { about: "Agents running at once, at most", default: 1, check: int(1, 10) },
	"agents.per-day": { about: "Agents started per day, at most", default: 5, check: int(1, 200) },
	// Whole dollars, as the Usage page counts them for the sessions the board started. 0 = no cap.
	"agents.day-dollars": { about: "No new agent once today's runs come to this many dollars at API prices", default: 0, check: int(0, 10000) },
	// On: the phone is where an item is often read, and its agent started. Off keeps a phone to answering.
	"agents.phone": { about: "A paired phone may start agents", default: true, check: bool },
	// What runs start with, unless the item has its own choice (dispatch.ts runChoices). '' = as the command says (no
	// flag added or changed), so an untouched board runs its command as it is.
	"agents.model": { about: "Agents start with this model ('' = as the command says)", default: "", check: oneOf("", ...AGENT_MODELS) },
	"agents.effort": { about: "Agents start with this effort ('' = as the command says)", default: "", check: oneOf("", ...AGENT_EFFORTS) },
	"agents.mode": { about: "Agents start in this permission mode ('' = as the command says)", default: "", check: oneOf("", ...AGENT_MODES) },
	// Autopilot's guard rails (autopilot.ts). Hours as "22:00-08:00" ('' = any time), in the zone the page saves with them.
	"agents.autopilot-hours": { about: "Autopilot starts agents only between these times, e.g. 22:00-08:00 ('' = any time)", default: "", check: hoursRange },
	"agents.autopilot-zone": { about: "The time zone autopilot's hours are in ('' = the board's own)", default: "", check: timeZone },
	"agents.autopilot-trackers": { about: "Autopilot pauses while a tracker of its project, or a board-wide one, is at this level", default: "bad", check: oneOf("bad", "warn", "off") },
	// While a run goes (live.ts): a tool call that needs a permission asks you on the board (--permission-prompt-tool),
	// and what you write reaches it at once (--input-format stream-json). Nobody answering is a no, as without it.
	"agents.ask": { about: "Ask me on the board when an agent needs a permission", default: true, check: bool },
	"agents.tell": { about: "Messages reach a running agent at once (off: they wait for the run to end)", default: true, check: bool },
};
function hoursRange(v: unknown): string {
	if (v === "") return "";
	const m = typeof v === "string" && v.trim().match(/^(\S+)\s*[-–]\s*(\S+)$/);
	if (!m) throw new Error("two times like 22:00-08:00, or nothing for any time");
	return `${clock(m[1])}-${clock(m[2])}`;
}
function timeZone(v: unknown): string {
	if (v === "") return "";
	if (typeof v !== "string") throw new Error("a time zone like Europe/Athens");
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: v.trim() }).resolvedOptions().timeZone;
	} catch {
		throw new Error(`no time zone "${v}"`);
	}
}
/* ---------- end: Agents ---------- */

export const SETTINGS: Defs = { ...YOU, ...DATA, ...PRIVACY, ...UPDATES, ...SETUP, ...AGENTS };

/* ---------- Storage ---------- */

export function createSettingsTable(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL,
		updated_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);
	// A former default saved as it was is the default: today's replaces it. A command you changed stays yours.
	for (const old of FORMER_AGENT_COMMANDS) db.query("DELETE FROM settings WHERE key = 'agents.command' AND value = ?").run(JSON.stringify(old));
}

/** Every declared setting: the stored value, or its default. A stored value that no longer passes its check
 * (e.g. a range that narrowed) reads as the default. */
export function getSettings(db: Db): Record<string, Json> {
	const stored = new Map(
		(db.query("SELECT key, value FROM settings").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]),
	);
	const out: Record<string, Json> = {};
	for (const [key, def] of Object.entries(SETTINGS)) {
		out[key] = def.default;
		const raw = stored.get(key);
		if (raw === undefined) continue;
		try {
			out[key] = def.check(JSON.parse(raw));
		} catch {}
	}
	return out;
}

export function getSetting<T extends Json = Json>(db: Db, key: string): T {
	const def = SETTINGS[key];
	if (!def) throw new Error(`no setting "${key}"`);
	const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
	if (!row) return def.default as T;
	try {
		return def.check(JSON.parse(row.value)) as T;
	} catch {
		return def.default as T;
	}
}

/** Sets several at once, all or none; `null` puts a key back to its default. Returns every setting. */
export function updateSettings(db: Db, patch: Record<string, unknown>): Record<string, Json> {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("settings: an object of key: value");
	const writes: [string, string | null][] = [];
	for (const [key, v] of Object.entries(patch)) {
		const def = SETTINGS[key];
		if (!def) throw new Error(`no setting "${key}"`);
		if (v === null) {
			writes.push([key, null]);
			continue;
		}
		let value: Json;
		try {
			value = def.check(v);
		} catch (e) {
			throw new Error(`${def.about}: ${(e as Error).message}`);
		}
		writes.push([key, JSON.stringify(value)]);
	}
	const set = db.query(
		"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
	);
	const del = db.query("DELETE FROM settings WHERE key = ?");
	db.transaction(() => {
		for (const [key, value] of writes) value === null ? del.run(key) : set.run(key, value);
	})();
	return getSettings(db);
}

/** What the page needs to offer "back to default" and explain a key: about and default, per key. */
export function settingDefs() {
	return Object.fromEntries(Object.entries(SETTINGS).map(([k, d]) => [k, { about: d.about, default: d.default }]));
}
