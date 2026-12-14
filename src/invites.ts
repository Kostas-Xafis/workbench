/**
 * Invites (Settings → People → Invite someone): a link that adds one device for one person, open for INVITE_DAYS so
 * it can be sent by message, where the pairing code (devices.ts) is one at a time and lasts minutes. The person is on
 * the board from the moment they're invited, with the organizations they'll see; the link only adds their first
 * device (after that they add their own). One per person: a new link replaces theirs. Kept by each board for itself
 * (sync.ts NOT_MOVED), like devices: the link is this board's address.
 *
 * The code is kept as it is, not hashed, so Settings can show the link again (the pairing code is kept so too); it is
 * longer than a pairing code (INVITE_LENGTH) since it stays open for days, and guessing is slowed by Pairing's
 * limits per address.
 */
import type { Db } from "./db";
import { CODE_ALPHABET, INVITE_LENGTH, normalCode, randomChars } from "./devices";

export const INVITE_DAYS = 7;

export type Invite = { person: string; code: string; expires: number; made_at: string };

export function createInviteTable(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS invites (
		person TEXT PRIMARY KEY,
		code TEXT NOT NULL UNIQUE,
		expires INTEGER NOT NULL,
		made_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);
}

/** XXXX-XXXX-XXXX, as Settings shows it and the link carries it. */
export const showInvite = (code: string) => code.match(/.{1,4}/g)!.join("-");

/** A new link for `person` (theirs before stops working). */
export function makeInvite(db: Db, person: string, now = Date.now()): Invite {
	let code = "";
	do code = randomChars(CODE_ALPHABET, INVITE_LENGTH);
	while (db.query("SELECT 1 FROM invites WHERE code = ?").get(code));
	const expires = now + INVITE_DAYS * 86400e3;
	db.query("INSERT OR REPLACE INTO invites (person, code, expires) VALUES (?, ?, ?)").run(person, code, expires);
	return listInvites(db).find((i) => i.person === person)!;
}

/** Every invite, expired ones too (Settings says so, with a new link to make), shown as XXXX-XXXX-XXXX. */
export function listInvites(db: Db): Invite[] {
	return (db.query("SELECT person, code, expires, made_at FROM invites ORDER BY made_at, rowid").all() as Invite[]).map((i) => ({ ...i, code: showInvite(i.code) }));
}

export function inviteOf(db: Db, person: string): Invite | undefined {
	return listInvites(db).find((i) => i.person === person);
}

export function cancelInvite(db: Db, person: string): boolean {
	return db.query("DELETE FROM invites WHERE person = ?").run(person).changes > 0;
}

/** Whose invite this code is, while it's open (a removed person's is gone with them), or null. */
export function openInvite(db: Db, code: string, now = Date.now()): string | null {
	const row = db.query("SELECT person, expires FROM invites WHERE code = ?").get(normalCode(code)) as { person: string; expires: number } | null;
	if (!row || row.expires <= now) return null;
	return db.query("SELECT 1 FROM people WHERE id = ?").get(row.person) ? row.person : null;
}

/** Uses the invite up: whose it was, or null. */
export function takeInvite(db: Db, code: string, now = Date.now()): string | null {
	const person = openInvite(db, code, now);
	if (person) cancelInvite(db, person);
	return person;
}
