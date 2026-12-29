/**
 * Taking an item: "I'll take it" puts a person's name on it, so two people (or their agents) don't start the same
 * thing. Starting an agent on it takes it for whoever started it (dispatch.ts startRun), and an agent can't be started
 * on an item someone else has (itemRefusal) until it's taken over, which is one confirm on the board.
 *
 * - `items.taken_by` is the person's id (people.ts: the owner "kostas" or a member), '' when nobody has it, and
 *   `items.taken_at` when they took it.
 * - It lets go by itself: when the item is done or dropped, and after TAKE_LAPSE_DAYS with no activity on it (no
 *   change, note or agent call since it was taken). Nothing sweeps the column: holderOf reads it that way.
 */
import { releaseAttempt } from "./claims";
import { updateItem, getItem, type Db, type Item } from "./db";
import { getPerson, OWNER_ID, UNKNOWN_PERSON } from "./people";
import { yourName } from "./settings";

export const TAKE_LAPSE_DAYS = 3;

/** A line in its history. Not addNote: taking an item changes nothing an agent reads, so a member taking it doesn't
 * hold agents back (db.ts markItem). */
function addNote(db: Db, id: number, text: string, author: string) {
	db.query("INSERT INTO notes (item_id, text, author) VALUES (?, ?, ?)").run(id, text, author);
	db.query("UPDATE items SET updated_at = datetime('now') WHERE id = ?").run(id);
}
const DAY = 864e5;

export type Holder = { person: string; name: string; at: string };

/** A database time (UTC, "2026-12-13 10:00:00") or an ISO one, in milliseconds; 0 for none. */
const ms = (t: string | null | undefined) => (t ? Date.parse(t.includes("T") ? t : `${t.replace(" ", "T")}Z`) || 0 : 0);

/** Whether the item is someone's now: taken, open, and touched within TAKE_LAPSE_DAYS. */
export function holds(i: Pick<Item, "status"> & { taken_by?: string | null; taken_at?: string | null; updated_at?: string; alive_at?: string | null }, now = Date.now()): boolean {
	if (!i.taken_by || i.status === "done" || i.status === "dropped") return false;
	const last = Math.max(ms(i.taken_at), ms(i.updated_at), ms(i.alive_at));
	return now - last < TAKE_LAPSE_DAYS * DAY;
}

/** A person's name as the board shows it: the owner's is the name setting. */
export function personName(db: Db, id: string): string {
	if (id === OWNER_ID) return yourName(db) || "the owner";
	return getPerson(db, id)?.name ?? UNKNOWN_PERSON;
}

/** Who has the item now, or null. */
export function holderOf(db: Db, i: Parameters<typeof holds>[0], now = Date.now()): Holder | null {
	if (!holds(i, now)) return null;
	return { person: i.taken_by!, name: personName(db, i.taken_by!), at: i.taken_at ?? "" };
}

/** Why `person` may not start work on it because someone else has it, or undefined. */
export function takenRefusal(db: Db, i: Item, person: string): string | undefined {
	const h = holderOf(db, i);
	if (h && h.person !== person) return `${h.name} has wb-${i.ref}: ask them, or take it over first`;
}

/**
 * Puts `person`'s name on the item. Someone else has it: refused unless `over` (take it over), which says so in its
 * history. Already theirs: nothing changes. `by` is the history's author.
 */
export function takeFor(db: Db, id: number, person: string, by: string, o: { over?: boolean; quiet?: boolean } = {}) {
	return db.transaction(() => takeLocked(db, id, person, by, o)).immediate();
}

function takeLocked(db: Db, id: number, person: string, by: string, o: { over?: boolean; quiet?: boolean }) {
	const i = getItem(db, id);
	if (!i) throw new Error(`no item #${id}`);
	if (i.status === "done" || i.status === "dropped") throw new Error(`wb-${i.ref} is ${i.status}`);
	const h = holderOf(db, i);
	if (o.over && db.query("SELECT 1 FROM runs WHERE item_id = ? AND ended_at IS NULL").get(id))
		throw new Error("Stop the run and wait for confirmation before taking over.");
	const attempt = db.query("SELECT person FROM work_attempts WHERE item_id = ? AND ended_at IS NULL").get(id) as {person: string} | null;
	if (attempt && o.over) {
		if (person !== OWNER_ID && person !== attempt.person) throw new Error("Only the owner can release another person's agent.");
		releaseAttempt(db, id);
		updateItem(db, id, { status: i.waiting_on ? "waiting" : "todo", session: "" }, by);
		db.query("UPDATE items SET session_provider = '', session_device = '', alive_at = NULL WHERE id = ?").run(id);
		addNote(db, id, "The previous assignment was released for handoff.", by);
	} else if (attempt && attempt.person !== person) throw new Error("An agent holds this task. Request a handoff first.");
	if (h?.person === person) return getItem(db, id)!;
	if (h && !o.over) throw new Error(`${h.name} has wb-${i.ref} already: take it over to make it yours`);
	db.query("UPDATE items SET taken_by = ?, taken_at = datetime('now') WHERE id = ?").run(person, id);
	const name = personName(db, person);
	if (h) addNote(db, id, `${name} took it over from ${h.name}`, by);
	else if (!o.quiet) addNote(db, id, `${name} took it`, by);
	return getItem(db, id)!;
}

/** Lets go of it: only whoever has it, or the owner. */
export function letGo(db: Db, id: number, person: string, by: string) {
	const i = getItem(db, id);
	if (!i) throw new Error(`no item #${id}`);
	const h = holderOf(db, i);
	if (!h) {
		if (i.taken_by) db.query("UPDATE items SET taken_by = '', taken_at = NULL WHERE id = ?").run(id);
		return getItem(db, id)!;
	}
	if (h.person !== person && person !== OWNER_ID) throw new Error(`${h.name} has wb-${i.ref}: only they can let it go`);
	db.query("UPDATE items SET taken_by = '', taken_at = NULL WHERE id = ?").run(id);
	addNote(db, id, h.person === person ? `${h.name} let it go` : `${personName(db, person)} let go of it for ${h.name}`, by);
	return getItem(db, id)!;
}
