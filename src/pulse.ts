/**
 * Live updates for open pages: the board tells them the moment something changed, so they load what changed at once
 * instead of at their next look (every 10 s, ui/boot.js, which stays as the fallback), and who else has an item open.
 *
 * One WebSocket per page, GET /api/live (routes.ts), through the same gate and access rules as every other route:
 * - **Board → page:** `{ t: "changed" }` after a write (said at most every CHANGED_MS, the last one always), and
 *   `{ t: "presence", open: { <item id>: ["Maria"] } }` when who has what open moves: everyone else's, never the
 *   page's own, and only items in projects that page's person sees; `team` says whether the board has more than one
 *   person (a card then says whose agent is running on it).
 * - **Page → board:** `{ t: "open", item: <id> | null }`: the item its reader shows, or none.
 *
 * The transport is each host's own: Bun's WebSockets on a computer (server.ts), the Durable Object's hibernatable ones
 * on the cloud board (worker/src/board.ts). Both keep a Peer per socket and hand this file the list.
 *
 * What counts as a write: on the cloud board every write passes through it (pushAfter). On a computer, `wb` and an
 * agent's MCP server write to the same database from their own processes, so the board looks at the database itself
 * (dbStamp) a few times a second while a page is connected.
 */
import type { Db } from "./db";
import { askerOf, listPeople, UNKNOWN_PERSON, type Asker } from "./people";
import { listDevices } from "./devices";

/** What a socket is, kept with it (a hibernated Durable Object's socket keeps it as its attachment). */
export type Peer = { id: string; device: string | null; item: number | null };
export type ToPage = { t: "changed" } | { t: "presence"; open: Record<number, string[]>; team: boolean };
export type FromPage = { t: "open"; item: number | null };

/** "changed" goes out at most this often; a burst of writes ends with one. */
export const CHANGED_MS = 250;
/** How often a computer's board looks at its database while a page is connected. */
export const LOOK_MS = 400;
export const LIVE_PATH = "/api/live";

/** A page's message, or null when it isn't one. */
export function readFromPage(data: unknown): FromPage | null {
	try {
		const m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
		if (m?.t !== "open") return null;
		const item = m.item === null || m.item === undefined ? null : Number(m.item);
		return { t: "open", item: item !== null && Number.isInteger(item) && item > 0 ? item : null };
	} catch {
		return null;
	}
}

/** The person behind a peer: this computer itself (no device) is the owner. */
const askerFor = (db: Db, p: Peer): Asker => askerOf(db, p.device ? (listDevices(db).find((d) => d.id === p.device) ?? null) : null);

/**
 * What each peer is told of who has what open: everyone else's items, by person, each name once and in order. A
 * person with the item open on two devices is still one name; their own other device is not "someone else".
 */
export function presenceFor(db: Db, peers: Peer[]): Map<string, Record<number, string[]>> {
	const askers = new Map(peers.map((p) => [p.id, askerFor(db, p)]));
	const projectOf = new Map<number, string>();
	const project = (item: number) => {
		if (!projectOf.has(item)) projectOf.set(item, (db.query("SELECT project FROM items WHERE id = ?").get(item) as { project: string } | null)?.project ?? "");
		return projectOf.get(item)!;
	};
	const out = new Map<string, Record<number, string[]>>();
	for (const me of peers) {
		const mine = askers.get(me.id)!;
		const open: Record<number, string[]> = {};
		for (const other of peers) {
			if (other.id === me.id || other.item === null) continue;
			const them = askers.get(other.id)!;
			// Both must see it: a page can say any number, and one it may not open is nobody's business.
			const where = project(other.item);
			if (them.person.id === mine.person.id || !where || !mine.sees(where) || !them.sees(where)) continue;
			const names = (open[other.item] ??= []);
			if (!names.includes(them.person.name)) names.push(them.person.name);
		}
		for (const names of Object.values(open)) names.sort((a, b) => a.localeCompare(b));
		out.set(me.id, open);
	}
	return out;
}

/** A stamp that moves with every commit to the database, by this connection or any other process. */
export function dbStamp(db: Db): string {
	const others = (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
	const mine = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
	return `${others}.${mine}`;
}

/**
 * The live side of a board, whatever carries it: `peers` lists the sockets open now, `send` sends to one. Writes say
 * `changed()`; a page saying what it has open is `opened()`; a socket coming or going is `moved()`.
 */
export class Pulse {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private lastSent = 0;
	private lastPresence = new Map<string, string>();

	constructor(
		private readonly db: Db,
		private readonly peers: () => Peer[],
		private readonly send: (peer: Peer, msg: ToPage) => void,
		private readonly now = () => Date.now(),
	) {}

	/** Something was written: every page hears of it now, or (in a burst) at most CHANGED_MS after the last time. */
	changed() {
		if (this.timer) return;
		const wait = Math.max(0, this.lastSent + CHANGED_MS - this.now());
		const go = () => {
			this.timer = null;
			this.lastSent = this.now();
			for (const p of this.peers()) this.send(p, { t: "changed" });
		};
		if (wait === 0) go();
		else this.timer = setTimeout(go, wait);
	}

	/** Who has what open moved (a page opened or closed an item, or a socket came or went): each page whose view of it changed is told. */
	moved() {
		const peers = this.peers();
		const all = presenceFor(this.db, peers);
		const team = listPeople(this.db).filter((p) => p.name !== UNKNOWN_PERSON).length > 1;
		const seen = new Set<string>();
		for (const p of peers) {
			seen.add(p.id);
			const open = all.get(p.id) ?? {};
			const sig = JSON.stringify([open, team]);
			// A page that just came gets it even when it's empty, so it starts from what's true.
			if (this.lastPresence.get(p.id) === sig) continue;
			this.lastPresence.set(p.id, sig);
			this.send(p, { t: "presence", open, team });
		}
		for (const id of [...this.lastPresence.keys()]) if (!seen.has(id)) this.lastPresence.delete(id);
	}

	/** A new socket: it's told who has what open (and nothing is "changed" yet: it has just loaded). */
	joined(peer: Peer) {
		this.lastPresence.delete(peer.id);
		this.moved();
	}

	stop() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}
}
