// What a member's device may reach (access.ts): every route is classified; on a board with two organizations and
// Personal projects, a member given one organization sees nothing of the others on any route, an id of theirs answers
// 404, writes to them are refused, the owner's routes are refused; the owner sees everything as before; and changes
// to what a member is given take effect at once. Also `wb` on a member's computer.
import { describe, expect, test } from "bun:test";
import { addItem, addLink, addNote, answerItem, getItem, publishReport, setReportState, updateItem, updateProject } from "../src/db";
import { addDevice, Pairing, phoneGate } from "../src/devices";
import { addOrg, removeOrg } from "../src/orgs";
import { addPerson, askerOf, giveOrg, setOrgsOf, takeOrg, visibleProjects } from "../src/people";
import { ACCESS, CLOUD_PATHS, ruleFor } from "../src/access";
import { boardRoutes } from "../src/routes";
import { addImage } from "../src/images";
import { addGoal } from "../src/goals";
import { addRuling } from "../src/rulings";
import { addTracker } from "../src/trackers";
import { startJob } from "../src/jobs";
import { askPermission } from "../src/live";
import { waitOn } from "../src/links";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { freshDb } from "./helpers";

type DB = ReturnType<typeof freshDb>;
type Device = ReturnType<typeof addDevice>["device"];
type Handler = (req: Request, srv: unknown) => Promise<Response>;

function hostFor(db: DB, current: () => Device | null) {
	const gate = phoneGate(db, { port: 0, loopback: () => !current(), open: [] });
	return {
		db,
		cloud: true,
		port: 0,
		lan: true,
		compiled: false,
		loopback: () => false,
		localRead: () => true,
		boardOnly: () => true,
		gate: { ...gate, device: () => current(), who: () => askerOf(db, current()) },
		pairing: new Pairing(),
		pairUrls: () => ["https://board.example"],
		cookie: (t: string) => `wb_device=${t}`,
		sleep: async () => {},
		file: () => null,
		uiFile: () => new Response(""),
		uiVersions: async () => ({}),
		ping: () => ({}),
	};
}

/** Every route the board registers: "METHOD pattern" (a route that is one function: GET). */
function allRoutes(db: DB) {
	const routes = boardRoutes(hostFor(db, () => null) as never) as unknown as Record<string, Handler | Record<string, Handler>>;
	const out: string[] = [];
	for (const [p, v] of Object.entries(routes)) {
		if (typeof v === "function") out.push(`GET ${p}`);
		else for (const m of Object.keys(v)) out.push(`${m} ${p}`);
	}
	// server.ts adds the join route on a computer.
	out.push("GET /api/sync/join", "POST /api/sync/join");
	return { routes, list: out };
}

describe("every route is classified", () => {
	test("each route the board registers has a rule for members; none is listed that doesn't exist", () => {
		const db = freshDb();
		const { list } = allRoutes(db);
		const missing = list.filter((r) => {
			const [m, p] = r.split(" ");
			return !ruleFor(m, p);
		});
		expect(missing).toEqual([]);
		// The table names no route that's gone (a "*" rule stands for every method of its route).
		const stale = Object.keys(ACCESS).filter((k) => {
			const [m, p] = k.split(" ");
			return m === "*" ? !list.some((r) => r.endsWith(` ${p}`)) : !list.includes(k);
		});
		expect(stale).toEqual([]);
		expect(Object.values(CLOUD_PATHS).every((r) => ["scoped", "member", "owner"].includes(r.cls))).toBe(true);
		// Unclassified means refused: a route added later and not in the table.
		expect(ruleFor("GET", "/api/some-new-route")).toBeUndefined();
	});
});

/* ---------- A board with two organizations and Personal projects ---------- */

const png = new Uint8Array(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex"));
// What only the hidden projects have: none of it may show up in any answer to the member.
const HIDDEN = ["zz-globex-proj", "zz-home-proj", "OPSX", "HOMEX", "HOMEANSWER", "LASTWORDS"];

function seeded() {
	const db = freshDb();
	db.run("DELETE FROM projects");
	addOrg(db, "Acme Press");
	addOrg(db, "Globex");
	const proj = (slug: string, name: string, org: string) => {
		db.query("INSERT INTO projects (slug, name, path, org) VALUES (?, ?, ?, ?)").run(slug, name, `/nonexistent/${slug}`, org);
	};
	proj("site", "Site SITEOK", "acme-press");
	proj("zz-globex-proj", "Globex OPSX", "globex");
	proj("zz-home-proj", "Home HOMEX", "");
	const ids: Record<string, Record<string, number | string>> = {};
	for (const [slug, mark] of [["site", "SITEOK"], ["zz-globex-proj", "OPSX"], ["zz-home-proj", "HOMEX"]] as const) {
		const item = addItem(db, { title: `Decide ${mark}`, project: slug, kind: "decision", options: ["Yes", "No"] }, "agent");
		addNote(db, item, `note ${mark}`, "agent");
		const image = addImage(db, item, { data: png, type: "image/png", width: 1, height: 1 }, `picture ${mark}`, "agent");
		const report = publishReport(db, { project: slug, name: `status-${slug}`, title: `Status ${mark}`, html: `<h1>${mark}</h1>` }).id;
		setReportState(db, report, JSON.stringify({ mark }));
		const link = addLink(db, { label: `Link ${mark}`, url: `https://example.com/${mark}`, project: slug });
		const run = (db.query("INSERT INTO runs (item_id, project, status, ended_at) VALUES (?, ?, 'done', datetime('now')) RETURNING id").get(item, slug) as { id: number }).id;
		const perm = askPermission(db, run, { tool_name: "Bash", input: { command: `echo ${mark}` } }).id;
		const job = startJob(db, { title: `Build ${mark}`, device: "laptop", project: slug }).id;
		const tracker = addTracker(db, { project: slug, name: `t-${slug}`, title: `Tracker ${mark}`, kind: "manual" }).id;
		const goal = addGoal(db, { project: slug, title: `Goal ${mark}` }).id;
		const ruling = addRuling(db, { project: slug, text: `Ruling ${mark}` }, "kostas");
		ids[slug] = { item: getItem(db, item)!.ref, image, report, link, run, permission: perm, job, tracker, goal, ruling, project: slug };
	}
	// Their item waits on one they can't see, and one of those waits on theirs; agents finished work in each.
	const idOf = (slug: string) => (db.query("SELECT id FROM items WHERE ref = ?").get(ids[slug].item) as { id: number }).id;
	waitOn(db, idOf("site"), [idOf("zz-globex-proj")], "kostas");
	waitOn(db, idOf("zz-home-proj"), [idOf("site")], "kostas");
	for (const slug of Object.keys(ids)) addItem(db, { title: `Done by an agent ${slug === "site" ? "SITEOK" : slug === "zz-home-proj" ? "HOMEX" : "OPSX"}`, project: slug, status: "done", owner: "agent" }, "agent");
	// What a hidden item says when it's dealt with is copied into the history of what waited on it: an answer, last words.
	const a = addItem(db, { title: "Site waits A SITEOK", project: "site" }, "kostas");
	const g2 = addItem(db, { title: "Globex blocker OPSX", project: "zz-globex-proj" }, "agent");
	waitOn(db, a, [g2], "kostas");
	addNote(db, g2, "LASTWORDS OPSX secret plan", "kostas");
	updateItem(db, g2, { status: "done" }, "kostas");
	const bItem = addItem(db, { title: "Site waits B SITEOK", project: "site" }, "kostas");
	const h2 = addItem(db, { title: "Home question HOMEX", project: "zz-home-proj", kind: "decision", options: ["Yes"] }, "agent");
	waitOn(db, bItem, [h2], "kostas");
	answerItem(db, h2, "HOMEANSWER", "kostas");
	// A ruling of their project drawn from a hidden item; and more of everything in the hidden projects, so a count
	// of the whole board shows: running jobs and runs, items waiting on theirs, asks.
	addRuling(db, { project: "site", text: "Ruling from elsewhere SITEOK", item: g2 }, "kostas");
	for (const slug of ["zz-globex-proj", "zz-home-proj"]) {
		for (let n = 0; n < 3; n++) {
			startJob(db, { title: `Running ${slug}`, device: "laptop", project: slug });
			const w = addItem(db, { title: `Waiter ${slug}`, project: slug }, "kostas");
			waitOn(db, w, [idOf("site")], "kostas");
			db.query("INSERT INTO runs (item_id, project, status, started_at) VALUES (?, ?, 'running', datetime('now'))").run(w, slug);
			addItem(db, { title: `Ask ${slug}`, project: slug, kind: "decision", options: ["Yes"] }, "agent");
		}
	}
	ids.extra = { a: getItem(db, a)!.ref, b: getItem(db, bItem)!.ref, g2: getItem(db, g2)!.ref, h2: getItem(db, h2)!.ref, g2id: g2 } as never;
	// Board-wide things (no project): the owner's.
	addLink(db, { label: "Board link HOMEX", url: "https://example.com/board" });
	startJob(db, { title: "Board job HOMEX", device: "laptop" });
	const maria = addPerson(db, "Maria");
	giveOrg(db, maria.id, "acme-press");
	const phone = addDevice(db, { name: "Maria's phone", person: maria.id }).device;
	const laptop = addDevice(db, { name: "Laptop" }).device;
	let current: Device | null = phone;
	const { routes, list } = (() => {
		const r = boardRoutes(hostFor(db, () => current) as never) as unknown as Record<string, Handler | Record<string, Handler>>;
		return { routes: r, list: allRoutes(db).list };
	})();
	const srv = { requestIP: () => ({ address: "10.0.0.9" }) };
	const call = async (method: string, pattern: string, params: Record<string, string> = {}, body?: unknown, query = "") => {
		const path = pattern.replace(/:(\w+)/g, (_, k) => encodeURIComponent(params[k] ?? "x"));
		const req = new Request(`https://board.example${path}${query}`, {
			method,
			headers: { "content-type": "application/json" },
			body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
		});
		const v = routes[pattern];
		const h = typeof v === "function" ? v : v?.[method];
		if (!h) return { status: 0, text: "" };
		try {
			const res = await h(Object.assign(req, { params }), srv);
			return { status: res.status, text: await res.text() };
		} catch (e) {
			// What needs a computer (git, a logo) fails here; it said nothing.
			return { status: 500, text: String((e as Error).message) };
		}
	};
	return { db, ids, maria, phone, laptop, call, list, as: (d: Device | null) => void (current = d) };
}

/** The params of a route, for the things of one project. */
function paramsFor(pattern: string, ids: Record<string, number | string>): Record<string, string> {
	const rule = ruleFor("GET", pattern) ?? Object.values(ACCESS)[0];
	const kind = Object.entries(ACCESS).find(([k]) => k.endsWith(` ${pattern}`))?.[1].id ?? rule.id;
	const p: Record<string, string> = { file: "core.js", n: "1", image: String(ids.image), name: "x" };
	if (pattern.includes(":slug")) p.slug = String(ids.project);
	if (pattern.includes(":id")) p.id = String(ids[kind ?? "item"] ?? ids.item);
	return p;
}

describe("a member with one organization", () => {
	test("no GET answers anything of a project they can't see, nor anything board-wide", async () => {
		const b = seeded();
		const leaks: string[] = [];
		const gets = b.list.filter((r) => r.startsWith("GET ")).map((r) => r.slice(4));
		for (const pattern of gets) {
			const rule = ruleFor("GET", pattern)!;
			for (const query of ["", "?project=zz-globex-proj", "?project=zz-home-proj", `?item=${b.ids["zz-globex-proj"].item}`, "?q=OPSX"]) {
				const r = await b.call("GET", pattern, paramsFor(pattern, b.ids.site), undefined, query);
				for (const h of HIDDEN) if (r.text.includes(h)) leaks.push(`${pattern}${query} → ${h} (${r.status})`);
				if (rule.cls === "owner" && r.status) expect([pattern, r.status]).toEqual([pattern, 403]);
			}
		}
		expect(leaks).toEqual([]);
	});

	test("what they see is there: their organization's project, its item, report, link, run…", async () => {
		const b = seeded();
		const site = b.ids.site;
		const ok = async (pattern: string, params: Record<string, string> = {}) => {
			const r = await b.call("GET", pattern, params);
			expect([pattern, r.status]).toEqual([pattern, 200]);
			return r.text;
		};
		expect(JSON.parse(await ok("/api/projects")).map((p: { slug: string }) => p.slug)).toEqual(["site"]);
		expect(JSON.parse(await ok("/api/orgs")).map((o: { slug: string; projects: string[] }) => [o.slug, o.projects])).toEqual([["acme-press", ["site"]]]);
		expect(await ok("/api/items")).toContain("Decide SITEOK");
		expect(await ok("/api/items/:id", { id: String(site.item) })).toContain("note SITEOK");
		expect(await ok("/api/reports")).toContain("Status SITEOK");
		expect(await ok("/r/:id", { id: String(site.report) })).toContain("<h1>SITEOK</h1>");
		expect(await ok("/api/links")).toContain("Link SITEOK");
		expect(await ok("/api/runs/:id", { id: String(site.run) })).toContain('"project":"site"');
		expect(await ok("/api/jobs")).toContain("Build SITEOK");
		expect(await ok("/api/trackers")).toContain("Tracker SITEOK");
		expect(await ok("/api/goals")).toContain("Goal SITEOK");
		expect(await ok("/api/rulings")).toContain("Ruling SITEOK");
		expect(await ok("/api/search", {})).toBeDefined();
		const settings = JSON.parse(await ok("/api/settings"));
		expect(settings.name).toBe("Kostas");
		expect(settings["agents.command"]).toBeUndefined();
	});

	test("ids of what they can't see answer 404 on every route that takes one", async () => {
		const b = seeded();
		const wrong: string[] = [];
		for (const r of b.list) {
			const [method, pattern] = r.split(" ");
			const rule = ruleFor(method, pattern);
			if (rule?.cls !== "scoped" || !rule.id) continue;
			for (const hidden of ["zz-globex-proj", "zz-home-proj"]) {
				const res = await b.call(method, pattern, paramsFor(pattern, b.ids[hidden]), { text: "x", answer: "Yes", caption: "x", data: "x", message: "x" });
				if (res.status !== 404) wrong.push(`${method} ${pattern} (${hidden}) → ${res.status}`);
				for (const h of HIDDEN) if (res.text.includes(h)) wrong.push(`${method} ${pattern} leaks ${h}`);
			}
		}
		expect(wrong).toEqual([]);
		// An id that doesn't exist answers the same.
		expect((await b.call("GET", "/api/items/:id", { id: "zzzz" })).status).toBe(404);
	});

	test("writes into a project they can't see, and the owner's routes, are refused; nothing changes", async () => {
		const b = seeded();
		const before = (b.db.query("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
		for (const project of ["zz-globex-proj", "zz-home-proj", ""]) {
			expect((await b.call("POST", "/api/items", {}, { title: "Sneak", project })).status).toBe(404);
			expect((await b.call("POST", "/api/goals", {}, { title: "Sneak", project })).status).toBe(404);
			expect((await b.call("POST", "/api/rulings", {}, { text: "Sneak", project })).status).toBe(404);
			expect((await b.call("POST", "/api/links", {}, { label: "Sneak", url: "https://x.example", project })).status).toBe(404);
			expect((await b.call("POST", "/api/jobs", {}, { title: "Sneak", project })).status).toBe(404);
		}
		// No project named at all: refused, not filed where they can't see.
		expect((await b.call("POST", "/api/items", {}, { title: "Sneak" })).status).toBe(400);
		// Moving their own item out of their sight.
		const mine = String(b.ids.site.item);
		expect((await b.call("PATCH", "/api/items/:id", { id: mine }, { project: "zz-home-proj" })).status).toBe(404);
		// A run: not on any item (agents are the owner's).
		expect((await b.call("POST", "/api/runs", {}, { item: b.ids["zz-globex-proj"].item })).status).toBe(403);
		expect((b.db.query("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n).toBe(before);
		expect(b.db.query("SELECT project FROM items WHERE ref = ?").get(mine)).toEqual({ project: "site" });

		const owners = b.list.filter((r) => {
			const [m, p] = r.split(" ");
			return ruleFor(m, p)?.cls === "owner" && m !== "GET";
		});
		expect(owners.length).toBeGreaterThan(30);
		for (const r of owners) {
			const [m, p] = r.split(" ");
			if (p === "/api/sync/join") continue;
			const res = await b.call(m, p, paramsFor(p, b.ids.site), {});
			expect([r, res.status, res.text]).toEqual([r, 403, expect.stringContaining("the board's owner")]);
		}
		// MCP over HTTP is the owner's: an agent through a member's computer gets nothing from it.
		expect((await b.call("POST", "/mcp", {}, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(403);
		// In their own project they write as before.
		expect((await b.call("POST", "/api/items", {}, { title: "Filed by Maria SITEOK", project: "site" })).status).toBe(201);
		expect((await b.call("POST", "/api/items/:id/notes", { id: mine }, { text: "Seen" })).status).toBe(200);
	});

	test("the owner sees everything, as before", async () => {
		const b = seeded();
		b.as(b.laptop);
		const items = JSON.parse((await b.call("GET", "/api/items")).text) as { project: string }[];
		expect([...new Set(items.map((i) => i.project))].sort()).toEqual(["site", "zz-globex-proj", "zz-home-proj"]);
		expect((await b.call("GET", "/api/items/:id", { id: String(b.ids["zz-home-proj"].item) })).status).toBe(200);
		expect((await b.call("GET", "/api/links")).text).toContain("Board link HOMEX");
		expect((await b.call("GET", "/api/data")).status).toBe(200);
		// This computer itself too.
		b.as(null);
		expect((await b.call("GET", "/api/projects")).text).toContain("zz-home-proj");
	});

	test("what they're given takes effect at once: given, taken, a project moved, the organization removed", async () => {
		const b = seeded();
		const slugs = async () => (JSON.parse((await b.call("GET", "/api/projects")).text) as { slug: string }[]).map((p) => p.slug).sort();
		expect(await slugs()).toEqual(["site"]);
		giveOrg(b.db, b.maria.id, "globex");
		expect(await slugs()).toEqual(["site", "zz-globex-proj"]);
		takeOrg(b.db, b.maria.id, "acme-press");
		expect(await slugs()).toEqual(["zz-globex-proj"]);
		expect((await b.call("GET", "/api/items/:id", { id: String(b.ids.site.item) })).status).toBe(404);
		// Their project moved to Personal: gone for them.
		updateProject(b.db, "zz-globex-proj", { org: "" });
		expect(await slugs()).toEqual([]);
		updateProject(b.db, "zz-globex-proj", { org: "globex" });
		expect(await slugs()).toEqual(["zz-globex-proj"]);
		// The organization removed: out of their set, its projects in Personal.
		removeOrg(b.db, "globex");
		expect(await slugs()).toEqual([]);
		expect(b.db.query("SELECT COUNT(*) AS n FROM people_orgs").get()).toEqual({ n: 0 });
		// With no organization at all, the board is empty.
		expect(JSON.parse((await b.call("GET", "/api/items")).text)).toEqual([]);
		setOrgsOf(b.db, b.maria.id, ["acme-press"]);
		expect(visibleProjects(b.db, askerOf(b.db, b.phone))).toEqual(new Set(["site"]));
	});

	test("wb on a member's computer: only what they see, only the item commands", async () => {
		const b = seeded();
		const wb = async (argv: string[]) => {
			const { values: o, positionals: args } = parseWb(argv);
			const lines: string[] = [];
			const code = await runCli({
				db: b.db,
				args,
				o,
				cwd: "/nonexistent/zz-globex-proj",
				author: "Maria",
				tty: false,
				base: "",
				port: 0,
				device: b.phone.id,
				who: askerOf(b.db, b.phone),
				out: (l) => lines.push(l),
				err: (l) => lines.push(l),
				read: async () => {
					throw new Error("no files");
				},
				write: async () => {},
			});
			return { code, text: lines.join("\n") };
		};
		const ls = await wb(["ls", "--all"]);
		expect(ls.text).toContain("Decide SITEOK");
		for (const h of HIDDEN) expect(ls.text).not.toContain(h);
		expect((await wb(["ls", "--project", "zz-globex-proj"])).text).toContain('unknown project "zz-globex-proj"');
		expect((await wb(["show", `wb-${b.ids["zz-home-proj"].item}`])).code).toBe(1);
		expect((await wb(["show", `wb-${b.ids.site.item}`])).text).toContain("note SITEOK");
		expect((await wb(["note", `wb-${b.ids["zz-globex-proj"].item}`, "x"])).code).toBe(1);
		// The folder they're in belongs to a project they can't see: add needs one they can.
		expect((await wb(["add", "Sneak"])).text).toContain("not inside a known project");
		expect((await wb(["add", "Mine", "--project", "site"])).code).toBe(0);
		const projects = await wb(["projects"]);
		expect(projects.text).toContain("site");
		expect(projects.text).not.toContain("zz-");
		for (const cmd of [["reports"], ["links"], ["export"], ["vault"], ["org"], ["people"], ["trackers"]])
			expect((await wb(cmd)).text).toContain("is for the board's owner");
	});
});

/* ---------- What an independent review found, one test each ---------- */

describe("a member, as the review probed", () => {
	const extra = (b: ReturnType<typeof seeded>) => b.ids.extra as unknown as { a: string; b: string; g2: string; h2: string; g2id: number };

	test("1, 7, 12: starts and steers no agent, not even on their own items", async () => {
		const b = seeded();
		const site = b.ids.site;
		const mine = { id: String(site.item) };
		const steer: [string, string, Record<string, string>, unknown][] = [
			["POST", "/api/runs", {}, { item: site.item }],
			["POST", "/api/runs/:id/continue", { id: String(site.run) }, { message: "go" }],
			["POST", "/api/runs/:id/tell", { id: String(site.run) }, { message: "go" }],
			["POST", "/api/runs/:id/stop", { id: String(site.run) }, {}],
			["POST", "/api/runs/:id/move", { id: String(site.run) }, {}],
			["POST", "/api/runs/:id/permissions", { id: String(site.run) }, { tool_name: "Bash", input: { command: "rm -rf /" } }],
			["POST", "/api/permissions/:id", { id: String(site.permission) }, { answer: "allow" }],
			["POST", "/api/items/:id/land", mine, {}],
			["PUT", "/api/items/:id/agent", mine, { mode: "bypassPermissions" }],
			["POST", "/api/projects/:slug/agents", { slug: "site" }, {}],
			["PUT", "/api/projects/:slug/autopilot", { slug: "site" }, { on: true }],
			["POST", "/api/trackers/:id/refresh", { id: String(site.tracker) }, {}],
		];
		for (const [m, p, params, body] of steer) {
			const r = await b.call(m, p, params, body);
			expect([p, r.status]).toEqual([p, 403]);
		}
		expect(b.db.query("SELECT COUNT(*) AS n FROM run_permissions").get()).toEqual({ n: 3 });
		expect(b.db.query("SELECT agent_mode FROM items WHERE ref = ?").get(site.item)).toEqual({ agent_mode: null });
		// The Agents place says they start none; reading runs stays.
		const info = JSON.parse((await b.call("GET", "/api/runs")).text);
		expect([info.allowed, info.on]).toEqual([false, false]);
		expect((await b.call("GET", "/api/runs/:id", { id: String(site.run) })).status).toBe(200);
		expect(JSON.parse((await b.call("GET", "/api/agents")).text).start.allowed).toBe(false);
	});

	test("2, 6: whatever a body names (an item, a goal, refs) answers alike hidden or missing", async () => {
		const b = seeded();
		const hidden = b.ids["zz-globex-proj"];
		const same = async (m: string, p: string, params: Record<string, string>, body: (v: string) => unknown, hiddenValue: string, missing: string) => {
			const h = await b.call(m, p, params, body(hiddenValue));
			const x = await b.call(m, p, params, body(missing));
			expect([p, h.status, h.text.replace(hiddenValue.replace(/^wb-/, ""), "?")]).toEqual([p, x.status, x.text.replace(missing.replace(/^wb-/, ""), "?")]);
			for (const w of HIDDEN) expect(h.text).not.toContain(w);
			return h;
		};
		const idOfRef = (ref: string) => String((b.db.query("SELECT id FROM items WHERE ref = ?").get(ref) as { id: number }).id);
		await same("POST", "/api/rulings", {}, (v) => ({ project: "site", text: "x", item: v }), String(hidden.item), "zzzz");
		await same("POST", "/api/rulings", {}, (v) => ({ project: "site", text: "x", item: v }), idOfRef(String(hidden.item)), "99999");
		await same("POST", "/api/jobs", {}, (v) => ({ project: "site", title: "j", item: v }), idOfRef(String(hidden.item)), "99999");
		await same("POST", "/api/items", {}, (v) => ({ project: "site", title: "x", goal_id: Number(v) }), String(hidden.goal), "99999");
		await same("PATCH", "/api/items/:id", { id: String(b.ids.site.item) }, (v) => ({ goal_id: Number(v) }), String(hidden.goal), "99999");
		await same("PUT", "/api/projects/:slug/order", { slug: "site" }, (v) => ({ refs: [v] }), String(hidden.item), "zzzz");
		// Nothing was made.
		expect(b.db.query("SELECT COUNT(*) AS n FROM jobs WHERE title = 'j'").get()).toEqual({ n: 0 });
		// A ruling of theirs drawn from a hidden item: the item isn't named.
		const rulings = JSON.parse((await b.call("GET", "/api/rulings")).text) as { text: string; item_ref: string; question: string }[];
		const drawn = rulings.find((r) => r.text.startsWith("Ruling from elsewhere"))!;
		expect([drawn.item_ref, drawn.question]).toEqual(["", ""]);
	});

	test("3, 5: what a hidden item said, copied into theirs, isn't shown: JSON, search, wb show", async () => {
		const b = seeded();
		const x = extra(b);
		for (const ref of [x.a, x.b]) {
			const t = (await b.call("GET", "/api/items/:id", { id: ref })).text;
			expect(t).toContain("Something you don't see changed this.");
			for (const w of HIDDEN) expect(t).not.toContain(w);
		}
		const lines: string[] = [];
		const { values: o, positionals: args } = parseWb(["show", `wb-${x.b}`]);
		await runCli({ db: b.db, args, o, cwd: "/", author: "Maria", tty: false, base: "", port: 0, who: askerOf(b.db, b.phone), out: (l) => lines.push(l), err: (l) => lines.push(l), read: async () => { throw new Error("x"); }, write: async () => {} });
		const shown = lines.join("\n");
		expect(shown).toContain("Something you don't see changed this.");
		for (const w of HIDDEN) expect(shown).not.toContain(w);
	});

	test("4: wb start|wait|done|drop --project never moves an item where they can't see it", async () => {
		const b = seeded();
		const ref = `wb-${b.ids.site.item}`;
		const before = b.db.query("SELECT project, status FROM items WHERE ref = ?").get(String(b.ids.site.item));
		for (const cmd of ["start", "wait", "done", "drop", "edit"]) {
			const lines: string[] = [];
			const { values: o, positionals: args } = parseWb([cmd, ref, "--project", "zz-globex-proj"]);
			const code = await runCli({ db: b.db, args, o, cwd: "/", author: "Maria", tty: false, base: "", port: 0, who: askerOf(b.db, b.phone), out: (l) => lines.push(l), err: (l) => lines.push(l), read: async () => { throw new Error("x"); }, write: async () => {} });
			expect([cmd, code]).toEqual([cmd, 1]);
		}
		expect(b.db.query("SELECT project, status FROM items WHERE ref = ?").get(String(b.ids.site.item))).toEqual(before);
		expect(before).toMatchObject({ project: "site" });
	});

	test("8: wb over the network records a member's writes under their name, whatever author it sends", async () => {
		const b = seeded();
		const { runCloudCli } = await import("../worker/src/cloudcli");
		for (const author of ["web", "agent", "Kostas", "kostas", "Someone"]) {
			const req = new Request("https://b/api/sync/cli", { method: "POST", body: JSON.stringify({ args: ["note", `wb-${b.ids.site.item}`, `as ${author}`], options: {}, cwd: "/", author }) });
			const r = (await (await runCloudCli(b.db, req, "https://b", b.phone.id, askerOf(b.db, b.phone))).json()) as { code: number };
			expect(r.code).toBe(0);
		}
		const authors = (b.db.query("SELECT DISTINCT author FROM notes WHERE text LIKE 'as %'").all() as { author: string }[]).map((n) => n.author);
		expect(authors).toEqual(["Maria"]);
	});

	test("9: counts are of what they see; no commands, spending or computers", async () => {
		const b = seeded();
		const get = async (p: string, params: Record<string, string> = {}) => JSON.parse((await b.call("GET", p, params)).text);
		const runs = await get("/api/runs");
		for (const k of ["command", "continueCommand", "spent", "computers", "starts", "prompt"]) expect([k, k in runs]).toEqual([k, false]);
		expect(runs.running).toBe(runs.active.length);
		expect(runs.active.every((r: { project: string }) => r.project === "site")).toBe(true);
		const jobs = await get("/api/jobs");
		expect(jobs.counts.running).toBe(jobs.devices.reduce((n: number, d: { running: unknown[] }) => n + d.running.length, 0));
		expect(jobs.counts.running).toBe(1);
		const agents = await get("/api/agents");
		for (const k of Object.keys(agents.counts)) expect([k, agents.counts[k]]).toEqual([k, agents[k].length]);
		const queue = await get("/api/queue");
		expect(queue.asks).toBe(queue.items.filter((e: { notice: boolean }) => !e.notice).length);
		// Their item is waited on by six hidden ones: none of them counts.
		const mine = await get("/api/items/:id", { id: String(b.ids.site.item) });
		expect(mine.unblocks).toBe(0);
		const listed = (await get("/api/items")).find((i: { ref: string }) => i.ref === b.ids.site.item);
		expect(listed.unblocks).toBe(0);
		// The owner's count is the board's.
		b.as(b.laptop);
		expect((await get("/api/items/:id", { id: String(b.ids.site.item) })).unblocks).toBeGreaterThan(5);
		expect((await get("/api/jobs")).counts.running).toBeGreaterThan(5);
	});

	test("10: a member's code never replaces one open for someone else", async () => {
		const b = seeded();
		b.as(b.laptop);
		const owner = JSON.parse((await b.call("POST", "/api/devices/pairing", {}, { name: "Newbie", orgs: ["globex"] })).text).pairing.code;
		b.as(b.phone);
		expect((await b.call("POST", "/api/devices/pairing", {}, {})).status).toBe(409);
		b.as(b.laptop);
		expect(JSON.parse((await b.call("GET", "/api/devices")).text).pairing.code).toBe(owner);
	});
});
