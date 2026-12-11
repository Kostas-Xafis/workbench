/**
 * What a member's device may reach (people.ts): the one table of every route, and the guard that enforces it.
 *
 * The owner (and this computer itself) reaches everything, as before people. A member sees only the projects of the
 * organizations they're given. Every route of the board (src/routes.ts, src/server.ts) and every path only the cloud
 * board answers (worker/src/board.ts) is in ACCESS, in one of three classes, for members:
 *
 * - **scoped**: data of the projects they see, and nothing else. Anything addressed by an id (an item, a run, a report,
 *   a picture, a job…) is looked up through its project, and one they can't see answers 404, as if it didn't exist.
 *   A write names its project in its body (`project`, or `item` for a run) and is refused the same way. Every JSON
 *   answer is then sifted: lists lose what's in projects they can't see, and anything that belongs to no project
 *   (board-wide links, trackers, jobs). See `sift`.
 * - **member**: needs no project (the page and its files, pairing, their own devices, their own notifications).
 * - **owner**: refused, with the reason (settings, people, organizations, projects, the vault, data, backups,
 *   sharing, data sources, health, MCP, the computer helper, moving the board…).
 *
 * A route that isn't in the table is refused to members: a route added later is never open by accident, and
 * test/access.test.ts fails until it's classified.
 */
import { resolveItem, type Db } from "./db";
import { ownerOnly, type Asker } from "./people";

/** What an id in a route's path is: the thing it is looked up as, to find its project. */
export type Kind = "item" | "run" | "report" | "image" | "job" | "tracker" | "link" | "goal" | "ruling" | "permission" | "project";
/** How a scoped answer is sifted beyond the general rule (sift): its top-level keys are project slugs or item refs,
 * or it's one of the lists that name projects by slug. */
type Out = "projects" | "orgs" | "slugs" | "keys-project" | "keys-ref" | "settings" | "devices";
export type Rule = {
	cls: "scoped" | "member" | "owner";
	/** scoped: the path's id is one of these (`:slug` for a project, else `:id`). */
	id?: Kind;
	/** scoped: the JSON body names a project (or for a run, its `item`): "required" for what it creates, "optional"
	 * for what it changes (moving it). */
	body?: "required" | "optional" | "item";
	out?: Out;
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
	"POST /api/items/:id/object": S({ id: "item" }),
	"POST /api/items/:id/defer": S({ id: "item" }),
	"POST /api/items/:id/give-back": S({ id: "item" }),
	"POST /api/items/:id/notes": S({ id: "item" }),
	"POST /api/items/:id/images": S({ id: "item" }),
	"GET /api/items/:id/check": S({ id: "item" }),
	"PUT /api/items/:id/check/steps/:n": S({ id: "item" }),
	"POST /api/items/:id/check/steps/:n/photos": S({ id: "item" }),
	"DELETE /api/items/:id/check/steps/:n/photos/:image": S({ id: "item" }),
	"POST /api/items/:id/check/finish": S({ id: "item" }),
	"POST /api/items/:id/check/reset": S({ id: "item" }),
	"PUT /api/items/:id/agent": S({ id: "item" }),
	"GET /api/items/:id/diff": S({ id: "item" }),
	"POST /api/items/:id/land": S({ id: "item" }),
	"GET /api/images/:id": S({ id: "image" }),
	"PATCH /api/images/:id": S({ id: "image" }),
	"DELETE /api/images/:id": S({ id: "image" }),
	"GET /api/search": S(),
	"GET /api/today": S(),
	"GET /api/queue": S(),

	// ---- Goals, rulings, links: per project (board-wide ones are the owner's) ----
	"GET /api/goals": S(),
	"POST /api/goals": S({ body: "required" }),
	"GET /api/goals/items": S({ out: "keys-ref" }),
	"PATCH /api/goals/:id": S({ id: "goal", body: "optional" }),
	"GET /api/rulings": S(),
	"POST /api/rulings": S({ body: "required" }),
	"PATCH /api/rulings/:id": S({ id: "ruling", body: "optional" }),
	"GET /api/links": S(),
	"POST /api/links": S({ body: "required" }),
	"PATCH /api/links/:id": S({ id: "link", body: "optional" }),
	"DELETE /api/links/:id": S({ id: "link" }),
	"GET /api/links/:id/icon": S({ id: "link" }),

	// ---- Reports and pages ----
	"GET /api/reports": S(),
	"GET /api/reports/:id": S({ id: "report" }),
	"GET /api/reports/:id/state": S({ id: "report" }),
	"PUT /api/reports/:id/state": S({ id: "report" }),
	"DELETE /api/reports/:id/state": S({ id: "report" }),
	"GET /r/:id": S({ id: "report" }),

	// ---- Trackers: read and refreshed per project; their commands run on a computer, so the owner sets them ----
	"GET /api/trackers": S(),
	"GET /api/trackers/:id": S({ id: "tracker" }),
	"POST /api/trackers/:id/refresh": S({ id: "tracker" }),
	"POST /api/trackers/:id/reading": S({ id: "tracker" }),

	// ---- Agents, runs, jobs, code ----
	"GET /api/runs": S(),
	"POST /api/runs": S({ body: "item" }),
	"GET /api/runs/prompt/:id": S({ id: "item" }),
	"GET /api/runs/:id": S({ id: "run" }),
	"GET /api/runs/:id/events": S({ id: "run" }),
	"POST /api/runs/:id/tell": S({ id: "run" }),
	"POST /api/runs/:id/continue": S({ id: "run" }),
	"POST /api/runs/:id/stop": S({ id: "run" }),
	"POST /api/runs/:id/move": S({ id: "run" }),
	"POST /api/runs/:id/permissions": S({ id: "run" }),
	"GET /api/permissions": S(),
	"GET /api/permissions/:id": S({ id: "permission" }),
	"POST /api/permissions/:id": S({ id: "permission" }),
	"GET /api/agents": S(),
	"GET /api/jobs": S(),
	"POST /api/jobs": S({ body: "required" }),
	"GET /api/jobs/:id": S({ id: "job" }),
	"PATCH /api/jobs/:id": S({ id: "job" }),
	"POST /api/jobs/:id/end": S({ id: "job" }),
	"GET /api/git": S(),
	"GET /api/code": S({ out: "keys-project" }),

	// ---- The owner's alone ----
	"PATCH /api/settings": O,
	"DELETE /api/devices": O,
	"PATCH /api/devices/:id": O,
	"POST /api/people": O,
	"PATCH /api/people/:id": O,
	"DELETE /api/people/:id": O,
	"PUT /api/people/:id/orgs": O,
	"POST /api/projects": O,
	"PATCH /api/projects/:slug": O,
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
	"POST /api/sync/cli": S(),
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
	"* /api/helper": O,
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

/**
 * A JSON answer as a member may have it. In any list, an object that belongs to a project they can't see goes: one
 * with a `project` (an empty one is board-wide: goes too), else one that names an item (`ref`, or `item_id`) of such
 * a project. What stays is sifted the same way, all the way down.
 */
export function sift(db: Db, a: Asker, data: unknown, out?: Out): unknown {
	const refs = new Map<string, boolean>();
	const ids = new Map<number, boolean>();
	const seesRef = (ref: string) => {
		if (!refs.has(ref)) {
			const p = itemProject(db, ref);
			refs.set(ref, p === undefined ? true : a.sees(p));
		}
		return refs.get(ref)!;
	};
	const seesItem = (id: number) => {
		if (!ids.has(id)) {
			const p = (db.query("SELECT project FROM items WHERE id = ?").get(id) as { project: string } | null)?.project;
			ids.set(id, p === undefined ? true : a.sees(p));
		}
		return ids.get(id)!;
	};
	const keep = (o: unknown): boolean => {
		if (!o || typeof o !== "object" || Array.isArray(o)) return true;
		const r = o as Record<string, unknown>;
		if ("project" in r && (typeof r.project === "string" || r.project === null)) return a.sees(r.project as string);
		if (typeof r.ref === "string" && /^[a-z0-9]{4}$/.test(r.ref) && ("title" in r || "status" in r)) return seesRef(r.ref);
		if (typeof r.item_id === "number") return seesItem(r.item_id);
		// A wrapper round an item or a run (the Agents place's lanes): theirs.
		for (const k of ["item", "run", "report"]) if (r[k] && typeof r[k] === "object" && !Array.isArray(r[k])) return keep(r[k]);
		return true;
	};
	// Words that name an item they can't see ("Waits on wb-k3f9 (its title)", in a history): the item isn't named.
	const hidden = new Map<string, string | null>();
	const redact = (text: string) => {
		if (!text.includes("wb-")) return text;
		let t = text;
		for (const m of text.matchAll(/wb-([a-z0-9]{4})\b/g)) {
			const ref = m[1];
			if (!hidden.has(ref)) {
				const row = db.query("SELECT title, project FROM items WHERE ref = ?").get(ref) as { title: string; project: string } | null;
				hidden.set(ref, row && !a.sees(row.project) ? row.title : null);
			}
			const title = hidden.get(ref);
			if (title == null) continue;
			t = t.split(`wb-${ref} (${title})`).join("an item you don't see").split(`wb-${ref}`).join("an item you don't see");
			if (title.length >= 4) t = t.split(title).join("…");
		}
		return t;
	};
	const walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.filter(keep).map(walk);
		if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
		if (typeof v === "string") return redact(v);
		return v;
	};
	let d = data;
	if (out === "settings" && d && typeof d === "object") return Object.fromEntries(Object.entries(d).filter(([k]) => memberSetting(k)));
	if (out === "projects" && Array.isArray(d)) d = d.filter((p) => a.sees((p as { slug?: string }).slug));
	if (out === "slugs" && Array.isArray(d)) d = d.filter((p) => a.sees((p as { slug?: string }).slug));
	if (out === "orgs" && Array.isArray(d))
		d = d
			.filter((o) => a.orgs?.has((o as { slug: string }).slug))
			.map((o) => ({ ...(o as object), projects: ((o as { projects?: string[] }).projects ?? []).filter((s) => a.sees(s)) }));
	if (out === "keys-project" && d && typeof d === "object" && !Array.isArray(d)) d = Object.fromEntries(Object.entries(d).filter(([k]) => a.sees(k)));
	if (out === "keys-ref" && d && typeof d === "object" && !Array.isArray(d)) d = Object.fromEntries(Object.entries(d).filter(([k]) => seesRef(k)));
	if (out === "devices" && d && typeof d === "object") {
		// Only themselves: their person, their devices, and a code only when it's for them.
		const info = d as { devices?: { person: string }[]; people?: { id: string }[]; pairing?: { person?: string } | null };
		const me = a.person.id;
		return {
			...info,
			devices: (info.devices ?? []).filter((x) => x.person === me),
			people: (info.people ?? []).filter((p) => p.id === me),
			pairing: info.pairing?.person === me ? info.pairing : null,
		};
	}
	return walk(d);
}

/* ---------- The guard ---------- */

const json = (data: unknown, status: number) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
export const NOT_FOUND = "not found";
const refused = (db: Db, a: Asker) => json({ error: ownerOnly(db, a, "do this here") }, 403);

/**
 * Runs a request's handler as the asker may: the owner's at once; a member's by its rule (refused when it has none or
 * it's the owner's; ids and bodies checked through their projects; JSON answers sifted). `run` may answer null (the
 * cloud board's computer helper passes a route on); null comes back then.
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
	if (rule.cls === "scoped") {
		// A list asked for one project (?project=, ?item=): one they can't see is as if it didn't exist ("*" is all of theirs).
		const q = new URL(req.url).searchParams;
		const project = q.get("project");
		if (project && project !== "*" && !a.sees(project)) return json({ error: NOT_FOUND }, 404);
		const item = q.get("item");
		if (item && !a.sees(itemProject(db, item))) return json({ error: NOT_FOUND }, 404);
		if (rule.id) {
			const raw = params[rule.id === "project" ? "slug" : "id"] ?? "";
			const p = projectOf(db, rule.id, raw);
			if (p === undefined || !a.sees(p))
				return rule.id === "report" && !req.url.includes("/api/") ? new Response("no such report", { status: 404 }) : json({ error: NOT_FOUND }, 404);
		}
		if (rule.body && req.method !== "GET" && req.method !== "HEAD") {
			const body = (await req.clone().json().catch(() => null)) as Record<string, unknown> | null;
			if (rule.body === "item") {
				const p = body?.item === undefined ? undefined : itemProject(db, String(body.item));
				if (p === undefined || !a.sees(p)) return json({ error: NOT_FOUND }, 404);
			} else if (body && "project" in body) {
				if (!a.sees(String(body.project ?? ""))) return json({ error: `no project ${String(body.project ?? "")}` }, 404);
			} else if (rule.body === "required") return json({ error: "say which project (one you can see)" }, 400);
		}
	}
	const res = await run();
	if (!res || !(res.headers.get("content-type") ?? "").startsWith("application/json")) return res;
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
	return new Response(JSON.stringify(sift(db, a, data, rule.out)), { status: res.status, headers });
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
