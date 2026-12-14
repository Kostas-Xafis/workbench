/**
 * The people on a board. Every device (devices.ts: a phone, a browser, a computer that syncs) belongs to one person,
 * and what a device writes is recorded under that person.
 *
 * - **The owner** is the person the board has always had. Their id is "kostas", the same value an item's `owner` and
 *   history's `author` already use for them, so a board with one person reads and writes exactly as before. Their
 *   name is the `name` setting and nothing else: the owner's row keeps no name of its own, so the two can't drift.
 *   This computer itself (its own page, `wb`) is the owner, and so is every device paired before people existed.
 * - **Members** are everyone else: a random id and a name. What they write is recorded under their name as it was
 *   then ("Maria: …"), so history reads the same everywhere (the page, `wb show`, an agent's get_item) and keeps
 *   saying who wrote it after they are renamed or removed.
 *
 * The table moves with the board (`wb sync`, `wb export`), so a computer's copy and the cloud board list the same
 * people. Devices don't move (each board keeps its own), so a device may point at a person the board was moved over
 * from: it shows as an unnamed member (listPeople), never as the owner, until it's renamed, moved or removed.
 *
 * Who asks, per request, is resolved in one place: askerOf(), called by `who` in routes.ts (board on a computer and
 * cloud board alike) and by the cloud board's `wb` (worker/src/cloudcli.ts).
 */
import type { Db } from "./db";
import type { Device } from "./devices";
import { updateSettings, yourName } from "./settings";

/** The owner's id: the same value as an item's owner "kostas" and history's author "kostas". */
export const OWNER_ID = "kostas";
export type Role = "owner" | "member";
/** `guest`: a member who reads and comments only (GUEST_WRITES in access.ts): no answers, agents, merges or changes. */
export type Person = { id: string; name: string; role: Role; created_at: string; guest?: boolean };
export type PersonWithDevices = Person & { devices: Device[]; orgs: string[]; agents?: AgentLimits };
export const PERSON_NAME_MAX = 40;
/** What a device whose person isn't on this board is shown as. */
export const UNKNOWN_PERSON = "Unnamed person";
/** History's authors that mean something already: no member may be called one of them. */
const RESERVED = new Set(["kostas", "web", "agent", "import", "workbench", "board", "someone", "you", "owner", "anyone", "everyone", UNKNOWN_PERSON.toLowerCase()]);

export function createPeopleTables(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS people (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL DEFAULT '',
		role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
		created_at TEXT NOT NULL DEFAULT (datetime('now')),
		CHECK ((role = 'owner') = (id = 'kostas'))
	)`);
	// The organizations a member is given: what their devices see (the projects in them, and nothing else). The owner
	// has none here and sees everything. Moves with the board, like people.
	db.run(`CREATE TABLE IF NOT EXISTS people_orgs (
		person TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
		org TEXT NOT NULL REFERENCES orgs(slug) ON DELETE CASCADE,
		PRIMARY KEY (person, org)
	)`);
	// A member's own agent limits (dispatch.ts personLimits): NULL = the board's.
	const cols = (db.query("PRAGMA table_info(people)").all() as { name: string }[]).map((c) => c.name);
	if (!cols.includes("agents_at_once")) {
		db.run("ALTER TABLE people ADD COLUMN agents_at_once INTEGER");
		db.run("ALTER TABLE people ADD COLUMN agents_per_day INTEGER");
		db.run("ALTER TABLE people ADD COLUMN agents_day_dollars REAL");
	}
	// A guest reads and comments (setGuest): a member with less, never the owner.
	if (!cols.includes("guest")) db.run("ALTER TABLE people ADD COLUMN guest INTEGER NOT NULL DEFAULT 0");
	ensureOwner(db);
}

/** A member's own agent limits; null where they have the board's. The owner's are the board's (Settings → Agents). */
export type AgentLimits = { atOnce: number | null; perDay: number | null; cap: number | null };
export function agentLimitsOf(db: Db, person: string): AgentLimits {
	const row = db.query("SELECT agents_at_once AS atOnce, agents_per_day AS perDay, agents_day_dollars AS cap FROM people WHERE id = ?").get(person) as AgentLimits | null;
	return row ?? { atOnce: null, perDay: null, cap: null };
}
/** Sets a member's own limits (null: the board's). Owner only, checked by the caller. */
export function setAgentLimits(db: Db, person: string, l: Partial<AgentLimits>): AgentLimits {
	if (person === OWNER_ID) throw new Error("the owner's limits are the board's: Settings → Agents");
	if (!db.query("SELECT 1 FROM people WHERE id = ?").get(person)) throw new Error("no such person on this board");
	const num = (v: unknown, name: string, int: boolean) => {
		if (v === null || v === "" || v === undefined) return null;
		const n = Number(v);
		if (!Number.isFinite(n) || n < 0 || (int && !Number.isInteger(n))) throw new Error(`${name}: a ${int ? "whole " : ""}number, 0 or more, or empty for the board's`);
		return n;
	};
	const cols = { atOnce: "agents_at_once", perDay: "agents_per_day", cap: "agents_day_dollars" } as const;
	for (const k of Object.keys(cols) as (keyof AgentLimits)[])
		if (k in l) db.query(`UPDATE people SET ${cols[k]} = ? WHERE id = ?`).run(num(l[k], k, k !== "cap"), person);
	return agentLimitsOf(db, person);
}

/** The owner's row, on a new board, a board from before people, or one moved in without them. */
function ensureOwner(db: Db) {
	db.query("INSERT OR IGNORE INTO people (id, name, role) VALUES (?, '', 'owner')").run(OWNER_ID);
}

type Row = Person;
/** A row as a person: `guest` only when they are one. */
const asPerson = ({ guest, ...r }: Omit<Row, "guest"> & { guest: number | boolean }): Person => (guest ? { ...r, guest: true } : r);

/** Makes a member a guest (reads and comments only), or a member again. The owner is neither. */
export function setGuest(db: Db, id: string, guest: boolean): Person {
	const p = getPerson(db, id);
	if (!p) throw new Error("no such person");
	if (p.role === "owner") throw new Error("the owner is the owner");
	if (!db.query("SELECT 1 FROM people WHERE id = ?").get(id)) throw new Error(`${p.name} isn't on this board yet: rename them first`);
	db.query("UPDATE people SET guest = ? WHERE id = ?").run(guest ? 1 : 0, id);
	return getPerson(db, id)!;
}
const owner = (db: Db, created_at = ""): Person => ({ id: OWNER_ID, name: yourName(db), role: "owner", created_at });
const unknown = (id: string): Person => ({ id, name: UNKNOWN_PERSON, role: "member", created_at: "" });

/**
 * Everyone on the board, the owner first, then members in the order they were added; with anyone a device here
 * points at whom the board doesn't have (an unnamed member). Reads only: a board being moved in is never written to.
 */
export function listPeople(db: Db): Person[] {
	const rows = (db.query("SELECT id, name, role, created_at, guest FROM people ORDER BY role = 'owner' DESC, created_at, rowid").all() as (Row & { guest: number })[]).map(asPerson);
	const own = rows.find((r) => r.role === "owner");
	const out = [owner(db, own?.created_at), ...rows.filter((r) => r.role !== "owner")];
	const lost = db.query("SELECT DISTINCT person FROM devices WHERE person != ? AND person NOT IN (SELECT id FROM people) ORDER BY person").all(OWNER_ID) as { person: string }[];
	return [...out, ...lost.map((l) => unknown(l.person))];
}

/** Each person with their devices, newest paired first. */
export function peopleWithDevices(db: Db, devices: Device[]): PersonWithDevices[] {
	return listPeople(db).map((p) => ({
		...p,
		devices: devices.filter((d) => d.person === p.id),
		orgs: p.role === "owner" ? [] : orgsOf(db, p.id),
		...(p.role === "owner" ? {} : { agents: agentLimitsOf(db, p.id) }),
	}));
}

export function getPerson(db: Db, id: string): Person | undefined {
	if (id === OWNER_ID) return owner(db);
	const row = db.query("SELECT id, name, role, created_at, guest FROM people WHERE id = ?").get(id) as (Row & { guest: number }) | null;
	if (row) return asPerson(row);
	return db.query("SELECT 1 FROM devices WHERE person = ? LIMIT 1").get(id) ? unknown(id) : undefined;
}

/** Someone named on the command line or in a request: their id, or their name in any case. */
export function findPerson(db: Db, ref: unknown): Person | undefined {
	const s = clean(ref);
	if (!s) return undefined;
	const all = listPeople(db);
	return all.find((p) => p.id === s) ?? all.find((p) => p.name.toLowerCase() === s.toLowerCase());
}

const clean = (name: unknown) => String(name ?? "").replace(/\s+/g, " ").trim();

/** A member's name: given, not too long, not a word history already uses, nobody else's. */
export function checkPersonName(db: Db, name: unknown, self = ""): string {
	const n = clean(name);
	if (!n) throw new Error("a person needs a name");
	if (n.length > PERSON_NAME_MAX) throw new Error(`a name is at most ${PERSON_NAME_MAX} characters`);
	if (RESERVED.has(n.toLowerCase())) throw new Error(`"${n}" means something else on the board: pick another name`);
	const clash = listPeople(db).find((p) => p.id !== self && p.name.toLowerCase() === n.toLowerCase());
	if (clash) throw new Error(`${clash.role === "owner" ? "the owner" : "someone on the board"} is already called ${clash.name}`);
	return n;
}

function newId(db: Db) {
	const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
	for (;;) {
		let id = "";
		for (const b of crypto.getRandomValues(new Uint8Array(5))) id += alphabet[b % alphabet.length];
		if (!db.query("SELECT 1 FROM people WHERE id = ?").get(id) && !db.query("SELECT 1 FROM devices WHERE person = ?").get(id)) return id;
	}
}

/** A new member. */
export function addPerson(db: Db, name: unknown): Person {
	ensureOwner(db);
	const n = checkPersonName(db, name);
	const id = newId(db);
	db.query("INSERT INTO people (id, name, role) VALUES (?, ?, 'member')").run(id, n);
	return getPerson(db, id)!;
}

/** Whoever has that name, or a new member called it: what "for Maria" means when a device is added. */
export function personNamed(db: Db, name: unknown): Person {
	return findPerson(db, name) ?? addPerson(db, name);
}

/** A new name. The owner's is the `name` setting; a member's is theirs (what they wrote keeps the name it had). */
export function renamePerson(db: Db, id: string, name: unknown): Person {
	const p = getPerson(db, id);
	if (!p) throw new Error("no such person");
	const n = checkPersonName(db, name, id);
	if (p.role === "owner") updateSettings(db, { name: n });
	else if (db.query("SELECT 1 FROM people WHERE id = ?").get(id)) db.query("UPDATE people SET name = ? WHERE id = ?").run(n, id);
	// Someone a device here points at, whom the board didn't have: they're on it now.
	else db.query("INSERT INTO people (id, name, role) VALUES (?, ?, 'member')").run(id, n);
	return getPerson(db, id)!;
}

/** Removes a member and their devices, which stop reaching the board at once. Returns how many devices went. */
export function removePerson(db: Db, id: string): number {
	const p = getPerson(db, id);
	if (!p) throw new Error("no such person");
	if (p.role === "owner") throw new Error("the owner can't be removed");
	let gone = 0;
	db.transaction(() => {
		// What waited on them waits on the owner again, so no ask is left waiting on nobody.
		db.query("UPDATE items SET for_person = '', updated_at = datetime('now') WHERE for_person = ?").run(id);
		gone = db.query("DELETE FROM devices WHERE person = ?").run(id).changes;
		db.query("DELETE FROM people_orgs WHERE person = ?").run(id);
		db.query("DELETE FROM people WHERE id = ?").run(id);
		db.query("DELETE FROM invites WHERE person = ?").run(id);
	})();
	return gone;
}

/** Gives a device to someone else on the board. */
export function moveDevice(db: Db, device: string, person: string) {
	const p = getPerson(db, person);
	if (!p) throw new Error("no such person");
	if (!db.query("UPDATE devices SET person = ? WHERE id = ?").run(p.id, device.trim().toLowerCase()).changes) throw new Error("no such device");
}

/* ---------- Who asks ---------- */

/**
 * The person behind a request, and their device. Resolved once per request (routes.ts `who`); everything that records
 * an author or depends on the person reads it from here. `device` is null for this computer itself (its own page,
 * `wb`, an agent's MCP server on it), which is the owner.
 */
export type Asker = {
	person: Person;
	device: Device | null;
	/** The owner (or this computer): may add, rename and remove people and give devices to someone else. */
	owner: boolean;
	/** What they may see: null for everything (the owner), else the organizations they're given. */
	orgs: Set<string> | null;
	/** A guest (Person.guest): they read and comment, nothing else (access.ts GUEST_WRITES). */
	guest: boolean;
	/** Whether they may see this project: its organization is one of theirs (never Personal). Read at each call. */
	sees: (project: string | null | undefined) => boolean;
};

export function askerOf(db: Db, device: Device | null): Asker {
	const person = device ? (getPerson(db, device.person) ?? unknown(device.person)) : owner(db);
	const all = person.role === "owner";
	const orgs = all ? null : new Set(orgsOf(db, person.id));
	const sees = (project: string | null | undefined) => {
		if (!orgs) return true;
		if (!project) return false;
		const row = db.query("SELECT org FROM projects WHERE slug = ?").get(project) as { org: string } | null;
		return !!row && row.org !== "" && orgs.has(row.org);
	};
	return { person, device, owner: all, guest: !all && !!person.guest, orgs, sees };
}

/** The projects an asker may see, by slug (archived ones too); null for everything. */
export function visibleProjects(db: Db, a: Asker): Set<string> | null {
	if (!a.orgs) return null;
	const slugs = [...a.orgs];
	if (!slugs.length) return new Set();
	const rows = db.query(`SELECT slug FROM projects WHERE org != '' AND org IN (${slugs.map(() => "?").join(", ")})`).all(...slugs) as { slug: string }[];
	return new Set(rows.map((r) => r.slug));
}

/* ---------- Who an ask waits on ---------- */

/**
 * An item a person has (owner "kostas": an ask, a check, a notice…) waits on someone: `items.for_person`.
 * - '' is the board's owner, as before people: every item from before, and every ask filed without a name.
 * - ANYONE is whoever on the board looks first: it shows in everyone's Inbox, and one answer closes it for all.
 * - Anything else is a member's id. Removing them hands what waited on them back to the owner (removePerson).
 * `owner` stays "kostas" (a person has it, not an agent) whoever it's for: the rest of the board reads it that way.
 */
export const ANYONE = "*";
const ANYONE_WORDS = new Set([ANYONE, "anyone", "everyone"]);

/** The stored value, from a name, an id, "anyone", "me"-less: '' (or the owner's name, or "kostas") is the owner. */
export function forPersonValue(db: Db, v: unknown): string {
	const s = clean(v);
	if (!s || s.toLowerCase() === "owner") return "";
	if (ANYONE_WORDS.has(s.toLowerCase())) return ANYONE;
	const p = findPerson(db, s);
	if (!p) throw new Error(`nobody on the board is called "${s}": name someone on it (wb people), or "anyone"`);
	return p.role === "owner" ? "" : p.id;
}

/** Who it waits on, as the page and `wb` say it: the owner's name, "anyone", or the member's name. */
export function forName(db: Db, forPerson: string | null | undefined): string {
	if (!forPerson) return yourName(db) || "the owner";
	if (forPerson === ANYONE) return "anyone";
	return getPerson(db, forPerson)?.name ?? UNKNOWN_PERSON;
}

/** Whether it waits on `person` (an id): a person has it, and it's theirs or anyone's. */
export function waitsOnPerson(i: { owner: string; for_person?: string | null }, person: string): boolean {
	if (i.owner !== OWNER_ID) return false;
	const f = i.for_person || "";
	return f === ANYONE || (f ? f === person : person === OWNER_ID);
}

/** The same as SQL on items, for the person in $person (owner = 'kostas' is the caller's to add). */
export const FOR_PERSON_SQL = "(for_person = '*' OR for_person = $person OR (for_person = '' AND $person = 'kostas'))";

/* ---------- A member's organizations ---------- */

/** A member's organizations, by slug, in the board's order. The owner's: none here (they see every one). */
export function orgsOf(db: Db, person: string): string[] {
	return (db.query("SELECT o.slug FROM people_orgs p JOIN orgs o ON o.slug = p.org WHERE p.person = ? ORDER BY o.sort, o.name COLLATE NOCASE").all(person) as { slug: string }[]).map((r) => r.slug);
}

function member(db: Db, id: string): Person {
	const p = getPerson(db, id);
	if (!p) throw new Error("no such person");
	if (p.role === "owner") throw new Error("the owner sees every organization already");
	if (!db.query("SELECT 1 FROM people WHERE id = ?").get(id)) throw new Error(`name ${p.name} first (Rename)`);
	return p;
}
const knownOrg = (db: Db, org: string) => {
	const o = db.query("SELECT slug FROM orgs WHERE slug = ?").get(org) as { slug: string } | null;
	if (!o) throw new Error(`no organization "${org}"`);
	return o.slug;
};

/** Gives a member an organization: their devices see its projects from the next request on. */
export function giveOrg(db: Db, person: string, org: string) {
	member(db, person);
	db.query("INSERT OR IGNORE INTO people_orgs (person, org) VALUES (?, ?)").run(person, knownOrg(db, org));
}

/** Takes one away: its projects are gone from their devices at once. */
export function takeOrg(db: Db, person: string, org: string) {
	member(db, person);
	db.query("DELETE FROM people_orgs WHERE person = ? AND org = ?").run(person, org);
}

/** A member's organizations become exactly these. */
export function setOrgsOf(db: Db, person: string, orgs: string[]) {
	member(db, person);
	const want = [...new Set(orgs.map((o) => knownOrg(db, String(o))))];
	db.transaction(() => {
		db.query("DELETE FROM people_orgs WHERE person = ?").run(person);
		for (const o of want) db.query("INSERT INTO people_orgs (person, org) VALUES (?, ?)").run(person, o);
	})();
}

/**
 * The author a person's write is recorded under: for the owner, what it always was (`mine`: "kostas", or "web" for
 * what the page files and edits); for a member, their name.
 */
export const authorOf = (a: Asker, mine = OWNER_ID) => (a.owner ? mine : a.person.name);

/** Why a member may not do something only the owner does, or null when they may. */
export const ownerOnly = (db: Db, a: Asker, what = "change who is on the board") =>
	a.owner ? null : `Only ${yourName(db)}, the board's owner, can ${what}.`;

/* ---------- wb people ---------- */

export function peopleText(db: Db, devices: Device[]): string {
	const plural = (n: number) => `${n} device${n === 1 ? "" : "s"}`;
	return peopleWithDevices(db, devices)
		.map((p) =>
			[
				`${p.name}${p.role === "owner" ? " (owner)" : p.guest ? " (guest)" : ""}  ${p.id} · ${plural(p.devices.length)} · ${p.role === "owner" ? "sees everything" : p.orgs.length ? `sees ${p.orgs.join(", ")}` : "sees nothing yet (wb people give)"}`,
				...(p.devices.length
					? p.devices.map((d) => `  ${d.id}  ${d.name.padEnd(24)} last seen ${d.last_seen_at ?? "never"}`)
					: [p.role === "owner" ? "  (this computer only)" : "  (no devices: wb sync pair --for \"name\" adds one)"]),
			].join("\n"),
		)
		.join("\n\n");
}
