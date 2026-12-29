// Who an ask waits on (people.ts ANYONE, items.for_person): the owner by default, a named person, or anyone; each
// person's Inbox (GET /api/queue) and counts show what waits on them, Everyone's shows all, one answer closes it for
// all; agents and `wb` name who it's for; notifications go to that person's devices only.
import { describe, expect, test } from "bun:test";
import { addItem, getItem, listItems, projectsWithCounts, updateItem, updateProject } from "../src/db";
import { addOrg } from "../src/orgs";
import { addDevice, Pairing, phoneGate } from "../src/devices";
import { addPerson, ANYONE, askerOf, forName, forPersonValue, giveOrg, OWNER_ID, removePerson, waitsOnPerson } from "../src/people";
import { buildQueue } from "../src/queue";
import { boardRoutes } from "../src/routes";
import { mcpHttp } from "../src/mcp";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { reaches } from "../worker/src/push";
import { freshDb } from "./helpers";

type DB = ReturnType<typeof freshDb>;

/** A board with Kostas (the owner) and Maria, who is given the demo project's organization. */
function team() {
	const db = freshDb();
	addOrg(db, "Acme Press");
	updateProject(db, "demo", { org: "acme-press" });
	const maria = addPerson(db, "Maria");
	giveOrg(db, maria.id, "acme-press");
	const ask = (title: string, forPerson?: string) =>
		addItem(db, { title, project: "demo", kind: "check", owner: "kostas", ...(forPerson !== undefined ? { for_person: forPerson } : {}) });
	return { db, maria, ask };
}

describe("who an ask waits on", () => {
	test("by name, id, the owner's name or anyone; nobody else", () => {
		const { db, maria } = team();
		expect(forPersonValue(db, "")).toBe("");
		expect(forPersonValue(db, "Konstantinos")).toBe("");
		expect(forPersonValue(db, "kostas")).toBe("");
		expect(forPersonValue(db, " maria ")).toBe(maria.id);
		expect(forPersonValue(db, maria.id)).toBe(maria.id);
		expect(forPersonValue(db, "Anyone")).toBe(ANYONE);
		expect(() => forPersonValue(db, "Nikos")).toThrow('nobody on the board is called "Nikos"');
		expect(() => addPerson(db, "anyone")).toThrow("means something else");
		expect([forName(db, ""), forName(db, ANYONE), forName(db, maria.id)]).toEqual(["Konstantinos", "anyone", "Maria"]);
	});

	test("waits on them, or on anyone; an agent's item waits on nobody", () => {
		const m = "m1234";
		expect(waitsOnPerson({ owner: "kostas", for_person: "" }, OWNER_ID)).toBe(true);
		expect(waitsOnPerson({ owner: "kostas", for_person: "" }, m)).toBe(false);
		expect(waitsOnPerson({ owner: "kostas", for_person: m }, m)).toBe(true);
		expect(waitsOnPerson({ owner: "kostas", for_person: m }, OWNER_ID)).toBe(false);
		expect(waitsOnPerson({ owner: "kostas", for_person: ANYONE }, m)).toBe(true);
		expect(waitsOnPerson({ owner: "kostas", for_person: ANYONE }, OWNER_ID)).toBe(true);
		expect(waitsOnPerson({ owner: "agent", for_person: m }, m)).toBe(false);
	});

	test("filed and changed by name; history says who by name; a removed person's asks go back to the owner", () => {
		const { db, maria, ask } = team();
		const id = ask("Try the build", "Maria");
		expect(getItem(db, id)).toMatchObject({ for_person: maria.id, for_name: "Maria" });
		updateItem(db, id, { for_person: "anyone" }, "kostas");
		expect(getItem(db, id)!.notes.at(-1)!.text).toBe("for: Maria → anyone");
		updateItem(db, id, { for_person: "Maria" }, "kostas");
		removePerson(db, maria.id);
		expect(getItem(db, id)).toMatchObject({ for_person: "", for_name: "Konstantinos" });
	});

	test("the queue, the lists and the counts per person", () => {
		const { db, maria, ask } = team();
		const k = ask("For Konstantinos");
		const m = ask("For Maria", "Maria");
		const a = ask("For anyone", "anyone");
		addItem(db, { title: "An agent's", project: "demo", owner: "agent" });
		const titles = (person?: string) => buildQueue(db, { person }).items.map((i) => i.title).sort();
		expect(titles(OWNER_ID)).toEqual(["For Konstantinos", "For anyone"]);
		expect(titles(maria.id)).toEqual(["For Maria", "For anyone"]);
		expect(titles()).toEqual(["For Konstantinos", "For Maria", "For anyone"]);
		const q = buildQueue(db, { person: maria.id });
		expect(q).toMatchObject({ team: true, person: maria.id, people: [{ id: OWNER_ID, name: "Konstantinos" }, { id: maria.id, name: "Maria" }] });
		expect(q.items.find((i) => i.id === a)!.for_name).toBe("anyone");
		expect(listItems(db, { for: maria.id }).map((i) => i.id).sort()).toEqual([m, a].sort());
		const mine = (person?: string) => projectsWithCounts(db, person).find((p) => p.slug === "demo")!.mine;
		expect([mine(), mine(OWNER_ID), mine(maria.id)]).toEqual([2, 2, 2]);
		updateItem(db, k, { status: "done" }, "kostas");
		expect([mine(OWNER_ID), mine(maria.id)]).toEqual([1, 2]);
	});

	test("a board with one person is as before: no switch, everything for the owner", () => {
		const db = freshDb();
		addItem(db, { title: "A check", project: "demo", kind: "check", owner: "kostas" });
		const q = buildQueue(db, { person: OWNER_ID });
		expect(q).toMatchObject({ team: false, people: [] });
		expect(q.items.map((i) => i.title)).toEqual(["A check"]);
	});
});

/* ---------- On the board's routes, from each person's phone ---------- */

function board(db: DB) {
	let current: ReturnType<typeof addDevice>["device"] | null = null;
	const gate = phoneGate(db, { port: 0, loopback: () => !current, open: [] });
	const host = {
		db, cloud: true, port: 0, lan: true, compiled: false,
		loopback: () => false, localRead: () => true, boardOnly: () => true,
		gate: { ...gate, device: () => current, who: () => askerOf(db, current) },
		pairing: new Pairing(), pairUrls: () => ["https://board.example"], cookie: (t: string) => `wb_device=${t}`,
		sleep: async () => {}, file: () => null, uiFile: () => new Response(""), uiVersions: async () => ({}), ping: () => ({}),
	};
	type Handler = (req: Request, srv: unknown) => Promise<Response>;
	const routes = boardRoutes(host as never) as unknown as Record<string, Handler | Record<string, Handler>>;
	const srv = { requestIP: () => ({ address: "10.0.0.9" }) };
	const call = async (method: string, path: string, params: Record<string, string> = {}, body?: unknown) => {
		const bare = path.split("?")[0];
		const pattern = Object.keys(routes).find((p) => p.split("/").length === bare.split("/").length && p.split("/").every((s, i) => s.startsWith(":") || s === bare.split("/")[i]))!;
		const req = new Request(`https://board.example${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
		const h = routes[pattern];
		const res = await (typeof h === "function" ? h : h[method])(Object.assign(req, { params }), srv);
		return { status: res.status, body: (await res.json()) as any };
	};
	return { call, as: (d: typeof current) => void (current = d) };
}

describe("each person's Inbox on the board", () => {
	test("Maria's phone shows her asks, Kostas's his, anyone's on both; one answer closes it for all", async () => {
		const { db, maria, ask } = team();
		ask("For Konstantinos");
		ask("For Maria", "Maria");
		const a = ask("For anyone", "anyone");
		const kPhone = addDevice(db, { name: "Konstantinos's phone" }).device;
		const mPhone = addDevice(db, { name: "Maria's phone", person: maria.id }).device;
		const b = board(db);
		const inbox = async (all = false) => (await b.call("GET", `/api/queue${all ? "?all=1" : ""}`)).body.items.map((i: any) => i.title).sort();
		b.as(kPhone);
		expect(await inbox()).toEqual(["For Konstantinos", "For anyone"]);
		expect(await inbox(true)).toEqual(["For Konstantinos", "For Maria", "For anyone"]);
		expect((await b.call("GET", "/api/projects")).body.find((p: any) => p.slug === "demo").mine).toBe(2);
		b.as(mPhone);
		expect(await inbox()).toEqual(["For Maria", "For anyone"]);
		expect(await inbox(true)).toEqual(["For Konstantinos", "For Maria", "For anyone"]);
		// Maria finishes the one for anyone: gone from both.
		const done = await b.call("PATCH", `/api/items/${a}`, { id: String(a) }, { status: "done" });
		expect(done.status).toBe(200);
		expect(await inbox()).toEqual(["For Maria"]);
		b.as(kPhone);
		expect(await inbox()).toEqual(["For Konstantinos"]);
		// And she can hand one to Kostas by name; history says who did.
		b.as(mPhone);
		const m = buildQueue(db, { person: maria.id }).items[0].id;
		await b.call("PATCH", `/api/items/${m}`, { id: String(m) }, { for_person: "kostas" });
		expect(getItem(db, m)!.notes.at(-1)).toMatchObject({ author: "Maria", text: "for: Maria → Konstantinos" });
	});
});

/* ---------- Agents and wb ---------- */

describe("agents and wb name who it's for", () => {
	test("add_item and update_item take for; get_item says it", async () => {
		const { db, maria } = team();
		let n = 1;
		const call = async (name: string, args: Record<string, unknown>) => {
			const req = new Request("http://localhost:4401/mcp?project=demo", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
				body: JSON.stringify({ jsonrpc: "2.0", id: n++, method: "tools/call", params: { name, arguments: args } }),
			});
			const r = ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result;
			return { text: r.content[0].text as string, data: r.structuredContent as any, error: r.isError as boolean };
		};
		const body = "1. Open the app on your phone.\n2. Tap Sync. Right: it says Synced. Wrong: an error.";
		const added = await call("add_item", { title: "Try sync on your phone", kind: "check", body, for: "Maria" });
		expect(added.error).toBe(false);
		const ref = added.data.item.ref;
		expect(getItem(db, Number(listItems(db, { q: ref })[0].id))!.for_person).toBe(maria.id);
		const got = await call("get_item", { ref });
		expect(got.text).toContain("check · for Maria ·");
		expect(got.data.item.for).toBe("Maria");
		await call("update_item", { ref, for: "anyone" });
		expect((await call("get_item", { ref })).data.item.for).toBe("anyone");
		const wrong = await call("add_item", { title: "For a stranger", kind: "check", body, for: "Nikos" });
		expect(wrong.error).toBe(true);
		expect(wrong.text).toContain('nobody on the board is called "Nikos"');
	});

	test("wb add --for, wb show and wb ls --mine", async () => {
		const { db } = team();
		const wb = async (argv: string[]) => {
			const { values: o, positionals: args } = parseWb(argv);
			const lines: string[] = [];
			await runCli({
				db, args, o, cwd: "/tmp/demo", author: "kostas", tty: false, base: "", port: 0,
				out: (l) => lines.push(l), err: (l) => lines.push(l),
				read: async () => { throw new Error("no files"); }, write: async () => {},
			});
			return lines.join("\n");
		};
		const ref = (await wb(["add", "Look at the cover", "--kind", "review", "--for", "Maria", "--project", "demo"])).split("\n")[0];
		await wb(["add", "Mine to check", "--kind", "check", "--project", "demo"]);
		expect(await wb(["show", ref])).toContain("review · for Maria ·");
		const mine = await wb(["ls", "--mine", "--project", "demo"]);
		expect(mine).toContain("Mine to check");
		expect(mine).not.toContain("Look at the cover");
		expect(await wb(["ls", "--project", "demo"])).toContain("Look at the cover  (for Maria)");
	});
});

/* ---------- Notifications ---------- */

describe("notifications go to who it waits on", () => {
	test("an ask's notification reaches its person's devices; one for anyone reaches everyone who sees it", () => {
		const { db, maria } = team();
		const k = askerOf(db, addDevice(db, { name: "K" }).device);
		const m = askerOf(db, addDevice(db, { name: "M", person: maria.id }).device);
		const ev = (forWhom?: string) => ({ kind: "needs" as const, title: "", body: "", tag: "", target: null, project: "demo", ...(forWhom !== undefined ? { for: forWhom } : {}) });
		expect([reaches(k, ev("")), reaches(m, ev(""))]).toEqual([true, false]);
		expect([reaches(k, ev(maria.id)), reaches(m, ev(maria.id))]).toEqual([false, true]);
		expect([reaches(k, ev(ANYONE)), reaches(m, ev(ANYONE))]).toEqual([true, true]);
		// Not an ask (a report, an agent done): everyone who sees the project.
		expect([reaches(k, ev()), reaches(m, ev())]).toEqual([true, true]);
	});
});
