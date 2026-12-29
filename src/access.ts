/**
 * What a member's device may reach (people.ts): the one table of every route, and the guard that enforces it.
 *
 * The owner (and this computer itself) reaches everything, as before people. A member sees only the projects of the
 * organizations they're given. Every route of the board (src/routes.ts, src/server.ts) and every path only the cloud
 * board answers (worker/src/board.ts) is in ACCESS, in one of three classes, for members:
 *
 * - **scoped**: data of the projects they see, and nothing else. Anything addressed by an id (an item, a run, a report,
 *   a picture, a job…) is looked up through its project, and one they can't see answers 404, as if it didn't exist.
 *   A write names its project in its body, and anything else its body names (an item, a goal, a report, a run, a
 *   link: BODY_NAMES) is looked up the same way: hidden answers exactly as missing does. Every answer is then sifted
 *   (MemberView): lists lose what's in projects they can't see and anything of no project (board-wide links,
 *   trackers, jobs); a field naming a hidden item is emptied; a line of text naming one is replaced whole; counts are
 *   counted again from what they see; an error never names what's hidden.
 * - **member**: needs no project (the page and its files, pairing, their own devices, their own notifications).
 * - **owner**: refused, with the reason (settings, people, organizations, projects, the vault, data, backups,
 *   sharing, data sources, health, MCP, moving the board, and steering an agent). On the cloud board a member starts
 *   agents on items they see, which run on their own computer within their limits, and stops their own; their
 *   computer's helper connects, and gets only those runs (worker/src/helper.ts).
 *
 * A route that isn't in the table is refused to members: a route added later is never open by accident, and
 * test/access.test.ts fails until it's classified.
 */
import { resolveItem, type Db, type SearchScope } from "./db";
import { ownerOnly, type Asker } from "./people";
import { yourName } from "./settings";
import { maskedPath } from "./folders";

/** What an id in a route's path is: the thing it is looked up as, to find its project. */
export type Kind = "item" | "run" | "report" | "image" | "job" | "tracker" | "link" | "goal" | "ruling" | "permission" | "project";
/** How a scoped answer is sifted beyond the general rule (sift): its top-level keys are project slugs or item refs,
 * or it's one of the lists that name projects by slug. */
type Out = "projects" | "orgs" | "slugs" | "keys-project" | "keys-ref" | "settings" | "devices" | "runs";
export type Rule = {
	cls: "scoped" | "member" | "owner";
	/** scoped: the path's id is one of these (`:slug` for a project, else `:id`). */
	id?: Kind;
	/** scoped: the JSON body names a project: "required" for what it creates, "optional" for what it changes (moving
	 * it). Whatever else a body names (items, goals, reports, runs, links: BODY_NAMES) is checked on every write. */
	body?: "required" | "optional";
	out?: Out;
	/** scoped: the body and the answer are a page's own data (a report's saved inputs), taken and given as they are. */
	raw?: true;
	/** A write a guest may make too (they read and comment, nothing else). */
	guest?: true;
};

const S = (more: Omit<Rule, "cls"> = {}): Rule => ({ cls: "scoped", ...more });
const M = (out?: Out): Rule => ({ cls: "member", ...(out ? { out } : {}) });
const O: Rule = { cls: "owner" };

/**
 * Every route, by "METHOD pattern" ("*" for any method). A route the server answers as one function (no methods)
 * is listed under the method the page uses.
 */
export const ACCESS: Record<string, Rule> = {
	// ---- The page, its files, pairing: no project ----
	"GET /": M(),
	"GET /ui/:file": M(),
	"GET /api/ping": M(),
	"GET /favicon.svg": M(),
	"GET /pair": M(),
	"GET /api/pair": M(),
	"POST /api/pair": M(),
	"GET /manifest.webmanifest": M(),
	"GET /icons/:file": M(),
	"GET /api/settings/defs": M(),
	"GET /api/update": M(),
	"GET /api/tracker-presets": M(),
	// What the page needs to draw (names, owners by kind, the day's start); nothing about the computer.
	"GET /api/settings": M("settings"),
	// Their own person and devices, and a code for a device of their own (routes.ts refuses one for anyone else).
	"GET /api/devices": M("devices"),
	"POST /api/devices/pairing": M("devices"),
	"DELETE /api/devices/pairing": M("devices"),
	"DELETE /api/devices/:id": M("devices"),

	// ---- Projects and organizations: read, filtered; changed by the owner ----
	"GET /api/projects": S({ out: "projects" }),
	"GET /api/orgs": S({ out: "orgs" }),
	"GET /api/projects/:slug/logo": S({ id: "project" }),
	"PUT /api/projects/:slug/report-order": S({ id: "project" }),
	"PUT /api/projects/:slug/order": S({ id: "project" }),
	"GET /api/autopilot": S({ out: "slugs" }),

	// ---- Items and what hangs on them ----
	"GET /api/items": S(),
	"POST /api/items": S({ body: "required" }),
	"GET /api/items/:id": S({ id: "item" }),
	"PATCH /api/items/:id": S({ id: "item", body: "optional" }),
	"POST /api/items/:id/answer": S({ id: "item" }),
	"POST /api/items/:id/ack": S({ id: "item" }),
	"POST /api/items/:id/reopen": S({ id: "item" }),
	"POST /api/items/:id/object": S({ id: "item" }),
	"POST /api/items/:id/defer": S({ id: "item" }),
	"POST /api/items/:id/take": S({ id: "item", body: "optional" }),
	"DELETE /api/items/:id/take": S({ id: "item" }),
	"POST /api/items/:id/give-back": S({ id: "item" }),
	"POST /api/items/:id/notes": S({ id: "item", guest: true }),
	"POST /api/items/:id/images": S({ id: "item" }),
	"GET /api/items/:id/check": S({ id: "item" }),
	"PUT /api/items/:id/check/steps/:n": S({ id: "item" }),
	"POST /api/items/:id/check/steps/:n/photos": S({ id: "item" }),
	"DELETE /api/items/:id/check/steps/:n/photos/:image": S({ id: "item" }),
	"POST /api/items/:id/check/finish": S({ id: "item" }),
	"POST /api/items/:id/check/reset": S({ id: "item" }),
	"GET /api/items/:id/diff": S({ id: "item" }),
	"GET /api/images/:id": S({ id: "image" }),
	"PATCH /api/images/:id": S({ id: "image" }),
	"DELETE /api/images/:id": S({ id: "image" }),
	"GET /api/search": S(),
	"GET /api/today": S(),
	// Catch up: what finished since they last looked, and up to where they've looked (their own, no project in it).
	"GET /api/catchup": S(),
	"PUT /api/catchup": M(),
	"GET /api/queue": S(),
	// Live updates (pulse.ts): what it says is filtered by the asker itself (presenceFor), and "changed" names nothing.
	"GET /api/live": M(),

	// ---- Goals, rulings, links: per project (board-wide ones are the owner's) ----
	"GET /api/goals": S(),
	"GET /api/goals/items": S({ out: "keys-ref" }),
	"GET /api/rulings": S(),
	"GET /api/links": S(),
	"GET /api/links/:id/icon": S({ id: "link" }),

	// ---- Reports and pages ----
	"GET /api/reports": S(),
	"GET /api/reports/:id": S({ id: "report" }),
	"GET /api/reports/:id/state": S({ id: "report", raw: true }),
	"PUT /api/reports/:id/state": S({ id: "report", raw: true }),
	"DELETE /api/reports/:id/state": S({ id: "report" }),
	"GET /r/:id": S({ id: "report" }),

	// ---- Trackers: read and refreshed per project; their commands run on a computer, so the owner sets them ----
	"GET /api/trackers": S(),
	"GET /api/trackers/:id": S({ id: "tracker" }),
	// A reading is what agents read as the project's state (project_overview): the owner's to record.
	"POST /api/trackers/:id/reading": O,

	// ---- Agents, runs, jobs, code ----
	"GET /api/runs/prompt/:id": S({ id: "item" }),
	"GET /api/runs/:id": S({ id: "run" }),
	"GET /api/runs/:id/events": S({ id: "run" }),
	"GET /api/permissions": S(),
	"GET /api/permissions/:id": S({ id: "permission" }),
	"GET /api/agents": S(),
	"GET /api/runs": S({ out: "runs" }),
	"GET /api/jobs": S(),
	"POST /api/jobs": S({ body: "required" }),
	"GET /api/jobs/:id": S({ id: "job" }),
	"PATCH /api/jobs/:id": S({ id: "job" }),
	"POST /api/jobs/:id/end": S({ id: "job" }),
	"GET /api/git": S(),
	// One item's or one project's code (guarded checks ?item= and ?project=), keyed by the refs it mentions.
	"GET /api/code": S({ out: "keys-ref" }),

	// ---- The owner's alone ----
	"PATCH /api/settings": O,
	"DELETE /api/devices": O,
	"PATCH /api/devices/:id": O,
	"POST /api/people": O,
	"PATCH /api/people/:id": O,
	"DELETE /api/people/:id": O,
	"PUT /api/people/:id/orgs": O,
	"POST /api/people/:id/invite": O,
	"DELETE /api/people/:id/invite": O,
	"PUT /api/people/:id/agents": O,
	"POST /api/projects": O,
	"PATCH /api/projects/:slug": O,
	"PUT /api/projects/:slug/folder": O,
	"DELETE /api/projects/:slug": O,
	"POST /api/projects/:slug/agents": O,
	"PUT /api/projects/:slug/autopilot": O,
	"POST /api/orgs": O,
	"PATCH /api/orgs/:slug": O,
	"DELETE /api/orgs/:slug": O,
	"PUT /api/org-order": O,
	"PUT /api/project-order": O,
	"POST /api/update/check": O,
	"GET /api/data": O,
	"GET /api/data/tidy": O,
	"POST /api/data/tidy": O,
	"POST /api/data/backups": O,
	"GET /api/data/backups/:name": O,
	"* /api/data/backups/:name/restore": O,
	"GET /api/data/export": O,
	"POST /api/data/compact": O,
	"GET /api/settings/privacy": O,
	"GET /api/settings/projects": O,
	"GET /api/settings/folders": O,
	"GET /api/settings/health": O,
	"GET /api/setup": O,
	"GET /usage": O,
	"GET /api/usage": O,
	"GET /api/analytics": O,
	"POST /api/analytics": O,
	"POST /api/analytics/refresh": O,
	"* /mcp": O,
	"GET /api/sources": O,
	"POST /api/reports/:id/fetch": O,
	"GET /api/share/check": O,
	"GET /api/shares": O,
	"POST /api/shares/stop-all": O,
	"POST /api/reports/:id/share": O,
	"DELETE /api/reports/:id/share": O,
	"POST /api/reports/:id/share/extend": O,
	"POST /api/links/icons/refresh": O,
	"POST /api/trackers": O,
	"PATCH /api/trackers/:id": O,
	"DELETE /api/trackers/:id": O,
	"POST /api/runs/test": O,
	// Agents: a member starts one on an item they see, which runs on their own computer within their limits (the
	// cloud board only: on a computer the board's own page is the owner's, routes.ts runFrom), and stops their own.
	// Steering one (answering it, telling it, continuing, moving it) stays the owner's.
	"POST /api/runs": S(),
	"POST /api/runs/:id/tell": O,
	"POST /api/runs/:id/continue": O,
	"POST /api/runs/:id/stop": S({ id: "run" }),
	"POST /api/runs/:id/move": O,
	"POST /api/runs/:id/permissions": O,
	"POST /api/permissions/:id": O,
	"POST /api/items/:id/land": O,
	"PUT /api/items/:id/agent": O,
	"POST /api/items/:id/agents-ok": O,
	// What agents read as the project's own (project_overview, get_item, list_links): goals, rulings and links are
	// the owner's to write, so nothing a member wrote reaches an agent that way.
	"POST /api/goals": O,
	"PATCH /api/goals/:id": O,
	"POST /api/rulings": O,
	"PATCH /api/rulings/:id": O,
	"POST /api/links": O,
	"PATCH /api/links/:id": O,
	"DELETE /api/links/:id": O,
	// A tracker's refresh runs its command on a computer.
	"POST /api/trackers/:id/refresh": O,
	"POST /api/runs/:id/desktop": O,
	"GET /api/vault": O,
	"POST /api/vault": O,
	"POST /api/vault/rekey": O,
	"GET /api/vault/access": O,
	"GET /api/secrets": O,
	"POST /api/secrets": O,
	"GET /api/secrets/:id": O,
	"PATCH /api/secrets/:id": O,
	"DELETE /api/secrets/:id": O,
	// The board on a computer only (server.ts).
	"GET /api/sync/join": O,
	"POST /api/sync/join": O,
};

/**
 * The paths only the cloud board answers (worker/src/board.ts), outside the route table, in the same classes. Paths
 * under /api/sync/, /api/push/ and /api/helper/ that aren't here are refused to members.
 */
export const CLOUD_PATHS: Record<string, Rule> = {
	"GET /sw.js": M(),
	"POST /api/sync/claim": M(),
	"GET /login": M(),
	// A ticket makes a browser of the same person's (board.ts login).
	"POST /api/sync/ticket": M(),
	// `wb` from a computer: cli.ts runs a member's commands in their scope (memberCli).
	// A guest's wb runs only what reads, and notes (cli.ts GUEST_COMMANDS).
	"POST /api/sync/cli": S({ guest: true }),
	// Their own device's notifications (worker/src/push.ts); what's sent to it is sifted there.
	"GET /api/push": M(),
	"POST /api/push/subscribe": M(),
	"DELETE /api/push/subscribe": M(),
	"POST /api/push/test": M(),
	// Moving a board, data sources' keys, the computer helper: the owner's.
	"GET /api/sync/tables": O,
	"POST /api/sync/wipe": O,
	"GET /api/sync/rows": O,
	"POST /api/sync/rows": O,
	"POST /api/sync/sources/reseal": O,
	"POST /api/sync/sources/export": O,
	// A member's computer runs the agents they start, and nothing else of the board's (worker/src/helper.ts).
	"* /api/helper": M(),
};

/** The rule for a request: its method's, else any method's; undefined when it isn't classified (refused). */
export function ruleFor(method: string, pattern: string, table: Record<string, Rule> = ACCESS): Rule | undefined {
	const m = method === "HEAD" ? "GET" : method;
	return table[`${m} ${pattern}`] ?? table[`* ${pattern}`];
}

/* ---------- Looking things up through their project ---------- */

const PROJECT_OF: Record<Exclude<Kind, "project" | "item">, string> = {
	run: "SELECT project FROM runs WHERE id = ?",
	report: "SELECT project FROM reports WHERE id = ?",
	image: "SELECT i.project FROM images m JOIN items i ON i.id = m.item_id WHERE m.id = ?",
	job: "SELECT project FROM jobs WHERE id = ?",
	tracker: "SELECT project FROM trackers WHERE id = ?",
	link: "SELECT project FROM links WHERE id = ?",
	goal: "SELECT project FROM goals WHERE id = ?",
	ruling: "SELECT project FROM rulings WHERE id = ?",
	permission: "SELECT r.project FROM run_permissions p JOIN runs r ON r.id = p.run_id WHERE p.id = ?",
};

/** An item by "wb-k3f9", "k3f9" or its number: its project, or undefined. */
export function itemProject(db: Db, ref: string): string | undefined {
	const id = resolveItem(db, String(ref ?? ""));
	return id === undefined ? undefined : (db.query("SELECT project FROM items WHERE id = ?").get(id) as { project: string }).project;
}

/** The project the thing an id names is in, or undefined when there's no such thing. */
export function projectOf(db: Db, kind: Kind, id: string): string | undefined {
	if (kind === "project") return db.query("SELECT 1 FROM projects WHERE slug = ?").get(id) ? id : undefined;
	if (kind === "item") return itemProject(db, id);
	return (db.query(PROJECT_OF[kind]).get(Number(id)) as { project: string } | null)?.project ?? undefined;
}

/* ---------- Sifting an answer ---------- */

const MEMBER_SETTINGS = ["name", "day.start", "asks.days", "asks.cap", "agents.on", "agents.phone", "agents.model", "agents.effort", "agents.mode"];
const memberSetting = (k: string) => MEMBER_SETTINGS.includes(k) || k.startsWith("owner.");

/** What a line of text that names something they can't see becomes: the whole line, since what follows the name
 * (an answer, an agent's last words) is the hidden item's too. */
export const HIDDEN_LINE = "Something you don't see changed this.";

/**
 * What a member may see of an answer: one per answer (it keeps what it looked up). sift() for JSON, text() for a
 * line (`wb` output), html() for a page.
 */
export class MemberView {
	private refs = new Map<string, boolean>();
	private ids = new Map<number, boolean>();
	private words: RegExp | null | undefined;
	constructor(
		private readonly db: Db,
		private readonly a: Asker,
	) {}
	get who() {
		return this.a;
	}

	seesRef(ref: string) {
		const r = ref.toLowerCase();
		if (!this.refs.has(r)) {
			const row = this.db.query("SELECT project FROM items WHERE ref = ?").get(r) as { project: string } | null;
			this.refs.set(r, !row || this.a.sees(row.project));
		}
		return this.refs.get(r)!;
	}
	seesItem(id: number) {
		if (!this.ids.has(id)) {
			const row = this.db.query("SELECT project FROM items WHERE id = ?").get(id) as { project: string } | null;
			this.ids.set(id, !row || this.a.sees(row.project));
		}
		return this.ids.get(id)!;
	}
	/** A line naming an item they can't see (wb-xxxx): replaced whole. */
	text(line: string): string {
		if (!line.includes("wb-")) return line;
		for (const m of line.matchAll(/wb-([a-z0-9]{4})\b/gi)) if (!this.seesRef(m[1])) return HIDDEN_LINE;
		return line;
	}
	/** A page: each line, and each JSON string in it (a day page carries its notes as data), as text() has it. */
	html(page: string): string {
		if (!/wb-[a-z0-9]{4}/i.test(page)) return page;
		const strings = page.replace(/"(?:[^"\\\n]|\\.)*"/g, (q) => (q.includes("wb-") && this.text(q) === HIDDEN_LINE ? JSON.stringify(HIDDEN_LINE) : q));
		return strings
			.split("\n")
			.map((l) => (this.text(l) === HIDDEN_LINE ? l.replace(/>[^<]*wb-[a-z0-9]{4}[^<]*</gi, `>${HIDDEN_LINE}<`).replace(/wb-[a-z0-9]{4}/gi, (m) => (this.seesRef(m.slice(3)) ? m : "")) : l))
			.join("\n");
	}
	/**
	 * An error mentions nothing they can't see: a hidden project's slug or name, a hidden goal's title. What they typed
	 * themselves (`given`: the request's address and body, the command line) stays, so a hidden one and a missing one
	 * read the same ("unknown project "x"").
	 */
	error(msg: string, given = ""): string {
		if (this.words === undefined) {
			const projects = (this.db.query("SELECT slug, name FROM projects").all() as { slug: string; name: string }[]).filter((p) => !this.a.sees(p.slug));
			const goals = (this.db.query("SELECT project, title FROM goals").all() as { project: string; title: string }[]).filter((g) => !this.a.sees(g.project));
			const all = [...projects.flatMap((p) => [p.slug, p.name]), ...goals.map((g) => g.title)].filter((w) => w.length >= 2);
			const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			this.words = all.length ? new RegExp(`(^|[^\\w-])(${all.map(esc).join("|")})(?![\\w-])`, "i") : null;
		}
		const t = this.text(msg);
		if (t === HIDDEN_LINE) return NOT_FOUND;
		if (!this.words) return t;
		const typed = given.toLowerCase();
		const left = given ? t.replace(new RegExp(this.words.source, "gi"), (m, pre: string, w: string) => (typed.includes(w.toLowerCase()) ? m : `${pre}\u0000`)) : t.replace(new RegExp(this.words.source, "gi"), (m, pre: string) => `${pre}\u0000`);
		return left.includes("\u0000") ? NOT_FOUND : t;
	}

	/** An object they may have: one of a project they can't see, of no project, or naming a hidden item, isn't. */
	keep = (o: unknown): boolean => {
		if (!o || typeof o !== "object" || Array.isArray(o)) return true;
		const r = o as Record<string, unknown>;
		if ("project" in r && (typeof r.project === "string" || r.project === null)) return this.a.sees(r.project as string);
		if (typeof r.ref === "string" && /^[a-z0-9]{4}$/.test(r.ref) && ("title" in r || "status" in r)) return this.seesRef(r.ref);
		if (typeof r.item_id === "number") return this.seesItem(r.item_id);
		// A wrapper round an item or a run (the Agents place's lanes): theirs.
		for (const k of ["item", "run", "report"]) if (r[k] && typeof r[k] === "object" && !Array.isArray(r[k])) return this.keep(r[k]);
		return true;
	};

	/** Fields of a kept object that name a hidden item (a ruling's item_ref and question) are emptied; counts of
	 * what waits on an item, and what it waits on, are counted again from what they see; what describes the owner's
	 * computer (commands, run folders, process ids, which device started a run, its session there) goes. */
	fields(r: Record<string, unknown>) {
		for (const k of ["command", "continueCommand", "cwd", "pid", "tag", "started_from", "session_device", "computer"]) delete r[k];
		if (typeof r.item_id === "number" && "started_at" in r) for (const k of ["session", "desktop"]) delete r[k];
		// A project's folder only as maskedPath has it (no account name): a member's own computer finds its copy by it,
		// and by its remote, to run their agents. Where the owner's own computers keep it goes.
		if (typeof r.slug === "string" && "org" in r && "path" in r) {
			r.path = maskedPath(String(r.path ?? ""));
			delete r.here;
		}
		if (Array.isArray(r.limits) && r.limits.every((x) => typeof x === "string")) r.limits = (r.limits as string[]).filter((x) => this.error(x) === x);
		const hiddenItem = (typeof r.item_id === "number" && !this.seesItem(r.item_id)) || (typeof r.item_ref === "string" && r.item_ref && !this.seesRef(r.item_ref));
		if (hiddenItem) {
			if ("item_id" in r) r.item_id = null;
			if ("item_ref" in r) r.item_ref = "";
			if ("question" in r) r.question = "";
		}
		if (typeof r.id === "number" && typeof r.ref === "string" && ("unblocks" in r || "waiting_on" in r)) {
			const seen = (rows: { project: string }[]) => rows.filter((x) => this.a.sees(x.project)).length;
			if ("unblocks" in r && typeof r.unblocks === "number" && r.unblocks > 0)
				r.unblocks = seen(this.db.query(`SELECT w.project FROM item_links l JOIN items w ON w.id = l.item_id WHERE l.blocker_id = ? AND w.status = 'waiting'`).all(r.id) as { project: string }[]);
			if ("waiting_on" in r && typeof r.waiting_on === "number" && r.waiting_on > 0)
				r.waiting_on = seen(this.db.query("SELECT b.project FROM item_links l JOIN items b ON b.id = l.blocker_id WHERE l.item_id = ?").all(r.id) as { project: string }[]);
		}
	}

	/** Counts beside the lists they count, counted again from the lists as sifted. */
	private recount(r: Record<string, unknown>) {
		const c = r.counts;
		if (c && typeof c === "object" && !Array.isArray(c)) {
			const counts = c as Record<string, unknown>;
			for (const k of Object.keys(counts)) {
				if (Array.isArray(r[k])) counts[k] = (r[k] as unknown[]).length;
				else {
					// Counted one level down: jobs' running per computer, GitHub's running per project.
					const lists = Object.values(r).filter((v): v is Record<string, unknown>[] => Array.isArray(v) && v.some((e) => e && typeof e === "object" && Array.isArray((e as Record<string, unknown>)[k])));
					if (lists.length) counts[k] = lists[0].reduce((n, e) => n + (Array.isArray(e[k]) ? (e[k] as unknown[]).length : 0), 0);
				}
			}
		}
		// The jobs view: a computer with nothing of theirs on it isn't named.
		if (Array.isArray(r.devices) && r.devices.every((d) => d && typeof d === "object" && "running" in d && "recent" in d))
			r.devices = (r.devices as { running: unknown[]; recent: unknown[] }[]).filter((d) => d.running.length || d.recent.length);
		// The queue: its asks and notices.
		if (typeof r.asks === "number" && typeof r.notices === "number" && Array.isArray(r.items)) {
			const items = r.items as { notice?: boolean }[];
			r.asks = items.filter((e) => !e.notice).length;
			r.notices = items.filter((e) => e.notice).length;
		}
	}

	private walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.filter(this.keep).map(this.walk);
		if (v && typeof v === "object") {
			const out: Record<string, unknown> = {};
			// A field holding an object of something hidden (an item, a run) is emptied.
			for (const [k, x] of Object.entries(v)) out[k] = x && typeof x === "object" && !Array.isArray(x) && !this.keep(x) ? null : this.walk(x);
			this.fields(out);
			this.recount(out);
			return out;
		}
		if (typeof v === "string") return this.text(v);
		return v;
	};

	/**
	 * Whether an item matches a search as they see it: in its own words, or a note of it they're shown whole. A note
	 * that names an item they can't see is replaced when shown (text()), so it can't match either: otherwise a
	 * search could test guesses at a hidden answer copied into it.
	 */
	matchesItem(id: number, q: string): boolean {
		const want = q.trim().toLowerCase();
		if (!want) return true;
		const row = this.db.query("SELECT ref, title, body, area FROM items WHERE id = ?").get(id) as { ref: string; title: string; body: string; area: string } | null;
		if (!row) return false;
		if (row.ref === want.replace(/^wb-/, "") || `${row.title}\n${row.body}\n${row.area}`.toLowerCase().includes(want)) return true;
		const notes = this.db.query("SELECT text FROM notes WHERE item_id = ?").all(id) as { text: string }[];
		return notes.some((n) => n.text.toLowerCase().includes(want) && this.text(n.text) !== HIDDEN_LINE);
	}
	/** What of a report's text they're shown: a line naming a hidden item is gone. */
	private reportSeen(id: number): string {
		const t = (this.db.query("SELECT text FROM report_versions WHERE report_id = ? ORDER BY n DESC LIMIT 1").get(id) as { text: string } | null)?.text ?? "";
		return t.split("\n").map((l) => (this.text(l) === HIDDEN_LINE ? "" : l)).join("\n");
	}
	/**
	 * For a search (db.ts search), before any list is cut to its first few: whether a row they may see matches on
	 * what they're shown of it. Cutting first and sifting after would let them count: 15 of their own matches and
	 * one hidden would come back as 14.
	 */
	scope(q: string): SearchScope {
		const want = q.trim().toLowerCase();
		return {
			sees: (p) => this.a.sees(p),
			keep: (kind, row) => {
				if (kind === "item") return this.matchesItem(Number(row.id), want);
				if (kind === "report") return `${row.title} ${row.name ?? ""}`.toLowerCase().includes(want) || this.reportSeen(Number(row.id)).toLowerCase().includes(want);
				const r = { ...row };
				this.fields(r);
				const text = this.text(String(r.text ?? ""));
				return `${text === HIDDEN_LINE ? "" : text} ${r.question ?? ""} ${r.item_ref ?? ""} ${r.item_ref ? `wb-${r.item_ref}` : ""}`.toLowerCase().includes(want);
			},
		};
	}
	/** A search's answer: what matched only on words they aren't shown goes; a report's snippet is cut from what they see. */
	searched(data: unknown, q: string): unknown {
		const want = q.trim().toLowerCase();
		if (!want) return data;
		const fit = (o: unknown): boolean => {
			if (!o || typeof o !== "object" || Array.isArray(o)) return true;
			const r = o as Record<string, unknown>;
			if (typeof r.id === "number" && typeof r.ref === "string" && typeof r.title === "string") return this.matchesItem(r.id, want);
			if (typeof r.text === "string" && "question" in r) return `${r.text} ${r.question ?? ""} ${r.item_ref ?? ""}`.toLowerCase().includes(want);
			if (typeof r.id === "number" && "snippet" in r && typeof r.title === "string") {
				const seen = this.reportSeen(r.id);
				const at = seen.toLowerCase().indexOf(want);
				r.snippet = at < 0 ? "" : (at > 60 ? "…" : "") + seen.slice(Math.max(0, at - 60), at + want.length + 80);
				return at >= 0 || `${r.title} ${r.name ?? ""}`.toLowerCase().includes(want);
			}
			return true;
		};
		const walk = (v: unknown): unknown =>
			Array.isArray(v) ? v.filter(fit).map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
		return walk(data);
	}

	/** A JSON answer as they may have it; `status` says whether it's an error (whose words are checked too). */
	sift(data: unknown, out?: Out, status = 200, given = ""): unknown {
		const a = this.a;
		let d = data;
		if (status >= 400 && d && typeof d === "object" && typeof (d as { error?: unknown }).error === "string")
			return { ...(d as object), error: this.error((d as { error: string }).error, given) };
		if (out === "settings" && d && typeof d === "object") return Object.fromEntries(Object.entries(d).filter(([k]) => memberSetting(k)));
		if (out === "projects" && Array.isArray(d)) d = d.filter((p) => a.sees((p as { slug?: string }).slug));
		if (out === "slugs" && Array.isArray(d)) d = d.filter((p) => a.sees((p as { slug?: string }).slug));
		if (out === "orgs" && Array.isArray(d))
			d = d
				.filter((o) => a.orgs?.has((o as { slug: string }).slug))
				.map((o) => ({ ...(o as object), projects: ((o as { projects?: string[] }).projects ?? []).filter((s) => a.sees(s)) }));
		if (out === "keys-project" && d && typeof d === "object" && !Array.isArray(d)) d = Object.fromEntries(Object.entries(d).filter(([k]) => a.sees(k)));
		if (out === "keys-ref" && d && typeof d === "object" && !Array.isArray(d)) d = Object.fromEntries(Object.entries(d).filter(([k]) => this.seesRef(k)));
		if (out === "devices" && d && typeof d === "object") {
			// Only themselves: their person, their devices, and a code only when it's for them.
			const info = d as { devices?: { person: string }[]; people?: { id: string }[]; pairing?: { person?: string } | null };
			const me = a.person.id;
			return {
				...info,
				devices: (info.devices ?? []).filter((x) => x.person === me),
				people: (info.people ?? []).filter((p) => p.id === me),
				pairing: info.pairing?.person === me ? info.pairing : null,
				invites: [],
			};
		}
		if (out === "runs" && d && typeof d === "object") {
			// What the Agents place reads, of their projects: no commands, limits, spending or computers. Whether they may
			// start one themselves comes from the cloud board (member_start: their limits, their computers); on a
			// computer they start none.
			const r = this.walk(d) as { active?: { started_at?: string }[]; runs?: { started_at?: string }[]; permissions?: unknown[]; folders?: string[]; member_start?: { allowed?: boolean; why?: string } };
			const day = new Date().toISOString().slice(0, 10);
			const own = r.member_start;
			return {
				on: !!own,
				allowed: !!own?.allowed,
				why: own ? String(own.why ?? "") : a.guest ? guestRefusal(this.db) : "Agents are started by the board's owner.",
				limited: false,
				desktop: false,
				running: (r.active ?? []).length,
				today: (r.runs ?? []).filter((x) => (x.started_at ?? "").startsWith(day)).length,
				folders: (r.folders ?? []).filter((f) => a.sees(f)),
				permissions: r.permissions ?? [],
				active: r.active ?? [],
				runs: r.runs ?? [],
			};
		}
		return this.walk(d);
	}
}

/** A JSON answer as a member may have it (MemberView.sift). */
export const sift = (db: Db, a: Asker, data: unknown, out?: Out, status = 200) => new MemberView(db, a).sift(data, out, status);

/* ---------- What a body names ---------- */

/** The fields a write's body may name something by, and what (every scoped handler's body, read through). */
const BODY_NAMES: Record<string, "item" | "goal" | "report" | "run" | "link"> = {
	item: "item",
	item_id: "item",
	items: "item",
	blocks: "item",
	on: "item",
	waits_on: "item",
	not_on: "item",
	"not-on": "item",
	refs: "item",
	blocker: "item",
	blocker_id: "item",
	goal: "goal",
	goal_id: "goal",
	report: "report",
	report_id: "report",
	run: "run",
	run_id: "run",
	link: "link",
	link_id: "link",
};

/** Why a body can't be taken: the first thing it names that's hidden or missing (they answer alike), or null. */
function bodyRefusal(db: Db, a: Asker, body: Record<string, unknown>): string | null {
	for (const [key, kind] of Object.entries(BODY_NAMES)) {
		if (!(key in body)) continue;
		const values = (Array.isArray(body[key]) ? (body[key] as unknown[]) : [body[key]]).filter((v) => v !== null && v !== undefined && v !== "" && v !== "none");
		for (const v of values) {
			const s = String(v).trim();
			// A goal by its title is looked up in the item's own project (which is theirs): only a number names one apart.
			if (kind === "goal" && !/^#?\d+$/.test(s)) continue;
			const p = kind === "item" ? itemProject(db, s) : projectOf(db, kind, s.replace(/^#/, ""));
			if (p === undefined || !a.sees(p)) return `no ${kind} ${kind === "item" ? s.replace(/^wb-/i, "") : s}`;
		}
	}
	return null;
}

/* ---------- What a member writes ---------- */

/** Item fields only the owner sets: what Merge it merges, what an agent resumes, what goes ahead by itself. */
const OWNER_FIELDS = ["branch", "session", "revision", "merge_target", "default_answer", "recommended", "decide_by", "approval"];

/* ---------- The guard ---------- */

const json = (data: unknown, status: number) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
export const NOT_FOUND = "not found";
const refused = (db: Db, a: Asker) => json({ error: ownerOnly(db, a, "do this here") }, 403);

/** Why a guest can't: they read and comment. The page shows it as it is. */
export const guestRefusal = (db: Db) =>
	`Guests read and add notes. To answer, start agents, merge or change things, ask ${yourName(db) || "the board's owner"} to make you a member.`;

/**
 * Runs a request's handler as the asker may: the owner's at once; a member's by its rule (refused when it has none or
 * it's the owner's; ids, queries and bodies checked through their projects; answers sifted). `run` may answer null
 * (the cloud board's computer helper passes a route on); null comes back then.
 */
export async function guarded(
	db: Db,
	a: Asker,
	rule: Rule | undefined,
	req: Request,
	params: Record<string, string>,
	run: () => Response | null | Promise<Response | null>,
): Promise<Response | null> {
	if (a.owner) return run();
	if (!rule || rule.cls === "owner") return refused(db, a);
	// A guest writes notes and nothing else of the board's (their own devices and notifications are theirs).
	if (a.guest && rule.cls === "scoped" && !rule.guest && req.method !== "GET" && req.method !== "HEAD") return json({ error: guestRefusal(db) }, 403);
	// What the request said itself: an error may name it back (access.ts MemberView.error).
	const given = `${decodeURIComponent(new URL(req.url).pathname + new URL(req.url).search)} ${req.method !== "GET" && req.method !== "HEAD" ? await req.clone().text().catch(() => "") : ""}`;
	if (rule.cls === "scoped") {
		// What a query names (?project=, ?item=, ?goal=): one they can't see is as if it didn't exist ("*" is all of theirs).
		const q = new URL(req.url).searchParams;
		const project = q.get("project");
		if (project && project !== "*" && !a.sees(project)) return json({ error: NOT_FOUND }, 404);
		const item = q.get("item");
		if (item && !a.sees(itemProject(db, item))) return json({ error: NOT_FOUND }, 404);
		const goal = q.get("goal");
		if (goal && /^\d+$/.test(goal) && !a.sees(projectOf(db, "goal", goal))) return json({ error: NOT_FOUND }, 404);
		if (rule.id) {
			const raw = params[rule.id === "project" ? "slug" : "id"] ?? "";
			const p = projectOf(db, rule.id, raw);
			if (p === undefined || !a.sees(p))
				return rule.id === "report" && !req.url.includes("/api/") ? new Response("no such report", { status: 404 }) : json({ error: NOT_FOUND }, 404);
		}
		if (req.method !== "GET" && req.method !== "HEAD" && !rule.raw) {
			const body = (await req.clone().json().catch(() => null)) as Record<string, unknown> | null;
			if (body && typeof body === "object" && !Array.isArray(body)) {
				// An item's branch is what Merge it merges, its session what an agent resumes, and a default answer what
				// goes ahead by itself at its deadline (asks.ts applyDue): the owner's to set.
				if (OWNER_FIELDS.some((k) => k in body)) return json({ error: ownerOnly(db, a, "set an item's branch, session, default answer, recommendation or deadline") }, 403);
				if ("project" in body && !a.sees(String(body.project ?? ""))) return json({ error: `no project ${String(body.project ?? "")}` }, 404);
				const no = bodyRefusal(db, a, body);
				if (no) return json({ error: no }, 404);
			}
			if (rule.body === "required" && !(body && "project" in body)) return json({ error: "say which project (one you can see)" }, 400);
		}
	}
	const res = await run();
	if (!res || (rule.raw && res.ok)) return res;
	const type = res.headers.get("content-type") ?? "";
	const view = new MemberView(db, a);
	if (type.startsWith("text/html")) {
		const headers = new Headers(res.headers);
		headers.delete("content-length");
		headers.delete("etag");
		return new Response(view.html(await res.text()), { status: res.status, headers });
	}
	if (!type.startsWith("application/json")) return res;
	const text = await res.text();
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return new Response(text, res);
	}
	const headers = new Headers(res.headers);
	headers.delete("content-length");
	headers.delete("etag");
	const q = new URL(req.url).searchParams.get("q") ?? "";
	const sifted = view.sift(data, rule.out, res.status, given);
	return new Response(JSON.stringify(q && res.ok ? view.searched(sifted, q) : sifted), { status: res.status, headers });
}

/** Every handler of a route table (Bun.serve's shape), guarded by its rule in ACCESS. */
export function guardRoutes<T extends Record<string, unknown>>(db: Db, who: (req: Request, srv: never) => Asker, routes: T): T {
	type Handler = (req: Request, srv: unknown) => Response | Promise<Response>;
	const wrap =
		(pattern: string, method: string | null, h: Handler): Handler =>
		async (req, srv) => {
			const a = who(req, srv as never);
			const rule = ruleFor(method ?? req.method, pattern);
			return (await guarded(db, a, rule, req, (req as Request & { params?: Record<string, string> }).params ?? {}, () => h(req, srv)))!;
		};
	const out: Record<string, unknown> = {};
	for (const [path, v] of Object.entries(routes)) {
		if (typeof v === "function") out[path] = wrap(path, null, v as Handler);
		else if (v && typeof v === "object" && !(v instanceof Response))
			out[path] = Object.fromEntries(Object.entries(v).map(([m, h]) => [m, wrap(path, m, h as Handler)]));
		else out[path] = v;
	}
	return out as T;
}
