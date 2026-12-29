// People (people.ts): the owner and members, every device someone's, the migration from boards without people, who a
// pairing code adds a device for, history by name, the owner-only guard, `wb people`, and that the table moves with
// sync and the export while devices stay.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { addItem, getItem, open, updateProject } from "../src/db";
import { addOrg } from "../src/orgs";
import { addDevice, deviceByToken, listDevices, loginDevice, Pairing, phoneGate } from "../src/devices";
import {
	addPerson,
	askerOf,
	authorOf,
	findPerson,
	getPerson,
	listPeople,
	moveDevice,
	OWNER_ID,
	orgsOf,
	ownerOnly,
	peopleWithDevices,
	removePerson,
	renamePerson,
	UNKNOWN_PERSON,
} from "../src/people";
import { getSettings, updateSettings, yourName } from "../src/settings";
import { columnsOf, NOT_MOVED, readRows, tableNames, wipe, writeRows } from "../src/sync";
import { exportLines } from "../src/export";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { boardRoutes } from "../src/routes";
import { freshDb } from "./helpers";
import { listInvites, makeInvite } from "../src/invites";

type DB = ReturnType<typeof freshDb>;

const wb = async (db: DB, argv: string[], extra: Record<string, unknown> = {}) => {
	const { values: o, positionals: args } = parseWb(argv);
	const lines: string[] = [];
	const code = await runCli({
		db,
		args,
		o,
		cwd: "/tmp",
		author: "kostas",
		tty: false,
		base: "",
		port: 0,
		out: (l) => lines.push(l),
		err: (l) => lines.push(l),
		read: async () => {
			throw new Error("no files here");
		},
		write: async () => {},
		...extra,
	});
	return { code, text: lines.join("\n") };
};

describe("people", () => {
	test("a board has its owner from the start, named by the name setting, and nothing else", () => {
		const db = freshDb();
		expect(listPeople(db)).toEqual([{ id: OWNER_ID, name: "Konstantinos", role: "owner", created_at: expect.any(String) }]);
		updateSettings(db, { name: "Ana" });
		expect(getPerson(db, OWNER_ID)?.name).toBe("Ana");
		// The owner's row keeps no name of its own: the setting is the one source.
		expect(db.query("SELECT name FROM people WHERE id = ?").get(OWNER_ID)).toEqual({ name: "" });
	});

	test("members: added, found by id or name, renamed, removed with their devices; names are checked", () => {
		const db = freshDb();
		const maria = addPerson(db, "  Maria   Lopez ");
		expect(maria).toMatchObject({ name: "Maria Lopez", role: "member" });
		expect(maria.id).toMatch(/^[2-9a-z]{5}$/);
		expect(findPerson(db, "maria lopez")?.id).toBe(maria.id);
		expect(findPerson(db, maria.id)?.name).toBe("Maria Lopez");
		expect(findPerson(db, "kostas")?.role).toBe("owner");
		expect(() => addPerson(db, "MARIA LOPEZ")).toThrow("already called Maria Lopez");
		updateSettings(db, { name: "Ana" });
		expect(() => addPerson(db, "ana")).toThrow("the owner is already called Ana");
		updateSettings(db, { name: null });
		for (const word of ["agent", "Web", "import", "workbench"]) expect(() => addPerson(db, word)).toThrow("means something else");
		expect(() => addPerson(db, "")).toThrow("needs a name");
		expect(() => addPerson(db, "x".repeat(41))).toThrow("at most 40");

		expect(renamePerson(db, maria.id, "Maria").name).toBe("Maria");
		// The owner's new name is the setting.
		renamePerson(db, OWNER_ID, "Konstantinos P");
		expect(getSettings(db).name).toBe("Konstantinos P");
		expect(() => renamePerson(db, OWNER_ID, "Maria")).toThrow("already called Maria");

		const phone = addDevice(db, { name: "Maria's phone", person: maria.id }).device;
		const laptop = addDevice(db, { name: "Laptop" }).device;
		expect(laptop.person).toBe(OWNER_ID);
		expect(peopleWithDevices(db, listDevices(db)).map((p) => [p.name, p.devices.map((d) => d.name)])).toEqual([
			["Konstantinos P", ["Laptop"]],
			["Maria", ["Maria's phone"]],
		]);
		// Moved to the owner and back.
		moveDevice(db, phone.id, OWNER_ID);
		expect(listDevices(db).find((d) => d.id === phone.id)?.person).toBe(OWNER_ID);
		moveDevice(db, phone.id, maria.id);
		expect(() => moveDevice(db, phone.id, "nobody")).toThrow("no such person");
		expect(() => moveDevice(db, "zzzz", maria.id)).toThrow("no such device");

		expect(() => removePerson(db, OWNER_ID)).toThrow("the owner can't be removed");
		expect(removePerson(db, maria.id)).toBe(1);
		expect(listDevices(db).map((d) => d.name)).toEqual(["Laptop"]);
		expect(listPeople(db).map((p) => p.name)).toEqual(["Konstantinos P"]);
	});

	test("a board from before people: one owner, and every device is theirs", () => {
		const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "people-old-"));
		const file = join(dir, "workbench.db");
		// The devices table as it was, with two paired phones, and the owner's name set.
		const raw = new Database(file);
		raw.run(`CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
			paired_at TEXT NOT NULL DEFAULT (datetime('now')), last_seen_at TEXT, last_ip TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '')`);
		raw.run("INSERT INTO devices (id, name, token_hash) VALUES ('ab23', 'Pixel', 'h1'), ('cd45', 'iPad', 'h2')");
		raw.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))");
		raw.run(`INSERT INTO settings (key, value) VALUES ('name', '"Ana"')`);
		raw.close();
		const db = open(file);
		expect(listPeople(db).map((p) => [p.name, p.role])).toEqual([["Ana", "owner"]]);
		expect(listDevices(db).map((d) => d.person)).toEqual([OWNER_ID, OWNER_ID]);
		expect(askerOf(db, listDevices(db)[0])).toMatchObject({ owner: true, person: { id: OWNER_ID, name: "Ana" } });
		db.close();
		// Opening it again changes nothing.
		const again = open(file);
		expect((again.query("SELECT COUNT(*) AS n FROM people").get() as { n: number }).n).toBe(1);
		again.close();
	});

	test("with one person, who asks is the owner and authors stay what they were", () => {
		const db = freshDb();
		const phone = addDevice(db, { name: "Phone" }).device;
		for (const a of [askerOf(db, null), askerOf(db, phone)]) {
			expect(a.owner).toBe(true);
			expect(authorOf(a)).toBe("kostas");
			expect(authorOf(a, "web")).toBe("web");
			expect(ownerOnly(db, a)).toBeNull();
		}
	});

	test("the app window a ticket signs in keeps its device when the cookie is gone, and old duplicates go", () => {
		const db = freshDb();
		const computer = addDevice(db, { name: "Computer" }).device;
		const ua = "Workbench app user agent";
		const name = "Workbench app on laptop";
		// Leftovers from before tickets knew their computer: the newest is the window's device.
		addDevice(db, { name, ua });
		const newest = addDevice(db, { name, ua }).device;
		const one = loginDevice(db, { origin: computer.id, name, ua });
		expect(one.device.id).toBe(newest.id);
		expect(listDevices(db).filter((d) => d.name === name).map((d) => d.id)).toEqual([newest.id]);
		expect(deviceByToken(db, one.token)?.id).toBe(newest.id);
		// Its cookie gone again: the same device, a fresh token, and the old token stops working.
		const two = loginDevice(db, { origin: computer.id, name, ua });
		expect(two.device.id).toBe(newest.id);
		expect(deviceByToken(db, one.token)).toBeNull();
		expect(deviceByToken(db, two.token)?.id).toBe(newest.id);
		// The same name from another computer is another window.
		const other = addDevice(db, { name: "Other computer" }).device;
		const theirs = loginDevice(db, { origin: other.id, name, ua });
		expect(theirs.device.id).not.toBe(newest.id);
		expect(listDevices(db).filter((d) => d.name === name)).toHaveLength(2);
	});

	test("a device whose person this board doesn't have is an unnamed member, never the owner", () => {
		const db = freshDb();
		const lost = addDevice(db, { name: "Old phone", person: "zq7k2" }).device;
		const a = askerOf(db, lost);
		expect(a.owner).toBe(false);
		expect(a.person).toMatchObject({ id: "zq7k2", name: UNKNOWN_PERSON, role: "member" });
		expect(listPeople(db).map((p) => p.name)).toEqual(["Konstantinos", UNKNOWN_PERSON]);
		// Named, they're on the board.
		renamePerson(db, "zq7k2", "Nikos");
		expect(askerOf(db, lost).person.name).toBe("Nikos");
		expect((db.query("SELECT COUNT(*) AS n FROM people").get() as { n: number }).n).toBe(2);
	});

	test("a pairing code carries whose device it adds", () => {
		const p = new Pairing();
		const { code } = p.open(Date.now(), { name: "Maria" });
		expect(p.openFor()).toEqual({ person: "", name: "Maria", orgs: [] });
		expect(p.take(code, "10.0.0.2")).toEqual({ person: "", name: "Maria", orgs: [] });
		const second = p.open(Date.now(), { person: "ab2cd" }).code;
		expect(p.take(second, "10.0.0.2")).toEqual({ person: "ab2cd", name: "", orgs: [] });
		// Someone new, with the organizations they'll see.
		const third = p.open(Date.now(), { name: "Nikos", orgs: ["acme-press", "globex"] }).code;
		expect(p.take(third, "10.0.0.2")).toEqual({ person: "", name: "Nikos", orgs: ["acme-press", "globex"] });
		// No one named: the owner ('' and '').
		expect(p.take(p.open().code, "10.0.0.2")).toEqual({ person: "", name: "", orgs: [] });
	});

	test("the table moves with sync and is in the export; devices and their people column stay with their board", () => {
		const db = freshDb();
		const maria = addPerson(db, "Maria");
		addDevice(db, { name: "Maria's phone", person: maria.id });
		expect(tableNames(db)).toContain("people");
		expect(NOT_MOVED.has("devices")).toBe(true);
		expect(columnsOf(db, "devices")).toContain("person");
		// Rows go from one board to another as sync moves them: wiped, then written with their ids.
		const other = freshDb();
		wipe(other, ["people"]);
		const cols = columnsOf(db, "people");
		writeRows(other, "people", cols, readRows(db, "people", cols, 0).rows);
		expect(listPeople(other)).toEqual(listPeople(db));
		const lines = [...exportLines(db)];
		const header = JSON.parse(lines[0]);
		expect(header.tables.find((t: { name: string }) => t.name === "people").columns).toEqual(["id", "name", "role", "created_at", "agents_at_once", "agents_per_day", "agents_day_dollars", "guest"]);
		expect(header.tables.some((t: { name: string }) => t.name === "devices")).toBe(false);
		expect(lines.some((l) => l.includes('"t":"people"') && l.includes("Maria"))).toBe(true);
	});

	test("wb people lists everyone with their devices; a member's computer can't unpair anything", async () => {
		const db = freshDb();
		const maria = addPerson(db, "Maria");
		const mine = addDevice(db, { name: "Laptop" }).device;
		const hers = addDevice(db, { name: "Pixel", person: maria.id }).device;
		const herLaptop = addDevice(db, { name: "Her laptop", person: maria.id }).device;
		const { text } = await wb(db, ["people"]);
		expect(text).toContain("Konstantinos (owner)  kostas · 1 device");
		expect(text).toContain(`Maria  ${maria.id} · 2 devices`);
		expect(text).toMatch(new RegExp(`  ${hers.id}  Pixel`));
		expect((await wb(db, ["devices"])).text).toMatch(/Pixel\s+Maria\s+paired/);
		// What a member sees: given and taken by name or id, an organization by name or slug.
		addOrg(db, "Acme Press");
		expect((await wb(db, ["people", "give", "maria", "Acme Press"])).text).toBe("Maria sees acme-press");
		expect((await wb(db, ["people"])).text).toContain(`Maria  ${maria.id} · 2 devices · sees acme-press`);
		expect((await wb(db, ["people", "take", maria.id, "acme-press"])).text).toBe("Maria sees nothing (no organization)");
		expect((await wb(db, ["people", "give", "Konstantinos", "acme-press"])).text).toContain("the owner sees every organization already");
		expect((await wb(db, ["people", "give", "maria", "nope"])).code).toBe(1);
		const asMaria = { who: askerOf(db, herLaptop), device: herLaptop.id };
		for (const id of [mine.id, "all", hers.id]) {
			const refused = await wb(db, ["unpair", id], asMaria);
			expect([refused.code, refused.text]).toEqual([1, expect.stringContaining("wb unpair is for the board's owner (Konstantinos)")]);
		}
		expect(listDevices(db)).toHaveLength(3);
		// What Maria writes with wb on her computer is the cloud board's business (worker/src/cloudcli.ts names her).
		expect(yourName(db)).toBe("Konstantinos");
	});
});

/* ---------- The routes, with a person asking ---------- */

/** The board's routes as a device of `as` (or this computer) calls them: boardOnly like the cloud board's own page. */
function board(db: DB) {
	let current: ReturnType<typeof addDevice>["device"] | null = null;
	const pairing = new Pairing();
	const gate = phoneGate(db, { port: 0, loopback: () => !current, open: [] });
	const host = {
		db,
		cloud: true,
		port: 0,
		lan: true,
		compiled: false,
		loopback: () => false,
		localRead: () => true,
		boardOnly: () => true,
		gate: { ...gate, device: () => current, who: () => askerOf(db, current) },
		pairing,
		pairUrls: () => ["https://board.example"],
		cookie: (t: string) => `wb_device=${t}`,
		sleep: async () => {},
		file: () => null,
		uiFile: () => new Response(""),
		uiVersions: async () => ({}),
		ping: () => ({}),
	};
	const routes = boardRoutes(host as never) as unknown as Record<string, Record<string, (req: Request, srv: unknown) => Promise<Response>>>;
	const srv = { requestIP: () => ({ address: "10.0.0.9" }) };
	const call = async (method: string, path: string, params: Record<string, string> = {}, body?: unknown) => {
		const bare = path.split("?")[0];
		const pattern = Object.keys(routes).find((p) => p.split("/").length === bare.split("/").length && p.split("/").every((s, i) => s.startsWith(":") || s === bare.split("/")[i]))!;
		const req = new Request(`https://board.example${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
		const res = await routes[pattern][method](Object.assign(req, { params }), srv);
		return { status: res.status, body: (await res.json()) as any };
	};
	return { call, as: (d: typeof current) => void (current = d) };
}

describe("people on the board's routes", () => {
	test("a code for someone new adds them when it's used; their device writes under their name", async () => {
		const db = freshDb();
		addOrg(db, "Acme Press");
		updateProject(db, "demo", { org: "acme-press" });
		const laptop = addDevice(db, { name: "Laptop" }).device;
		const b = board(db);
		b.as(laptop);
		const opened = await b.call("POST", "/api/devices/pairing", {}, { name: "Maria", orgs: ["acme-press"] });
		expect(opened.status).toBe(201);
		expect(opened.body.pairing).toMatchObject({ for: "Maria", orgs: ["Acme Press"] });
		// Nobody is added until the code is used.
		expect(listPeople(db).map((p) => p.name)).toEqual(["Konstantinos"]);
		b.as(null);
		const paired = await b.call("POST", "/api/pair", {}, { code: opened.body.pairing.code, name: "Pixel" });
		expect(paired.status).toBe(201);
		const maria = findPerson(db, "Maria")!;
		const pixel = listDevices(db).find((d) => d.name === "Pixel")!;
		expect(pixel.person).toBe(maria.id);
		expect(orgsOf(db, maria.id)).toEqual(["acme-press"]);

		// History reads "Maria: …"; the owner's stays "kostas" (and "web" for what the page files).
		const id = addItem(db, { title: "Pick a colour", project: "demo", kind: "decision", options: ["Red", "Blue"] }, "agent");
		const ref = getItem(db, id)!.ref;
		b.as(pixel);
		expect((await b.call("POST", `/api/items/${ref}/notes`, { id: ref }, { text: "Looks good" })).status).toBe(200);
		expect((await b.call("POST", `/api/items/${ref}/answer`, { id: ref }, { answer: "Blue" })).status).toBe(200);
		const filed = await b.call("POST", "/api/items", {}, { title: "Filed by Maria", project: "demo" });
		b.as(laptop);
		await b.call("POST", `/api/items/${ref}/notes`, { id: ref }, { text: "Agreed" });
		const notes = getItem(db, id)!.notes.map((n) => [n.author, n.text]);
		expect(notes).toContainEqual(["Maria", "Looks good"]);
		expect(notes.some(([a, t]) => a === "Maria" && /answer/.test(t))).toBe(true);
		expect(notes).toContainEqual(["kostas", "Agreed"]);
		expect(getItem(db, filed.body.id)!.notes[0].author).toBe("Maria");
		// The page files as "web" for the owner, as it always did.
		const own = await b.call("POST", "/api/items", {}, { title: "Filed by the owner", project: "demo" });
		expect(getItem(db, own.body.id)!.notes[0].author).toBe("web");
	});

	test("a code for someone on the board; New code keeps whose it is; the device list says who", async () => {
		const db = freshDb();
		const maria = addPerson(db, "Maria");
		const b = board(db);
		const opened = await b.call("POST", "/api/devices/pairing", {}, { person: maria.id });
		expect(opened.body.pairing).toMatchObject({ for: "Maria", person: maria.id });
		const info = await b.call("GET", "/api/devices");
		expect(info.body.people.map((p: { name: string }) => p.name)).toEqual(["Konstantinos", "Maria"]);
		expect(info.body.you).toEqual({ person: OWNER_ID, owner: true });
		// By name works too; a new name is checked when the code is made.
		expect((await b.call("POST", "/api/devices/pairing", {}, { person: "maria" })).body.pairing.person).toBe(maria.id);
		expect((await b.call("POST", "/api/devices/pairing", {}, { name: "agent" })).status).toBe(400);
		// A code for someone removed before it's used adds nothing.
		const code = (await b.call("POST", "/api/devices/pairing", {}, { person: maria.id })).body.pairing.code;
		removePerson(db, maria.id);
		const late = await b.call("POST", "/api/pair", {}, { code, name: "Pixel" });
		expect(late.status).toBe(400);
		expect(late.body.error).toContain("no longer on the board");
		expect(listDevices(db)).toEqual([]);
	});

	test("only the owner adds, renames and removes people or moves devices; a member is told why", async () => {
		const db = freshDb();
		const maria = addPerson(db, "Maria");
		const laptop = addDevice(db, { name: "Laptop" }).device;
		const pixel = addDevice(db, { name: "Pixel", person: maria.id }).device;
		const tablet = addDevice(db, { name: "Tablet", person: maria.id }).device;
		const b = board(db);
		b.as(pixel);
		const no = [
			await b.call("POST", "/api/people", {}, { name: "Nikos" }),
			await b.call("PATCH", `/api/people/${maria.id}`, { id: maria.id }, { name: "Mary" }),
			await b.call("DELETE", `/api/people/${OWNER_ID}`, { id: OWNER_ID }, {}),
			await b.call("PATCH", `/api/devices/${laptop.id}`, { id: laptop.id }, { person: maria.id }),
			await b.call("DELETE", `/api/devices/${laptop.id}`, { id: laptop.id }, {}),
			await b.call("DELETE", "/api/devices", {}, {}),
			await b.call("POST", "/api/devices/pairing", {}, { name: "Nikos" }),
			await b.call("PATCH", "/api/settings", {}, { name: "Maria" }),
			await b.call("PUT", `/api/people/${maria.id}/orgs`, { id: maria.id }, { orgs: [] }),
		];
		for (const r of no) expect([r.status, r.body.error]).toEqual([403, expect.stringContaining("Only Konstantinos, the board's owner, can")]);
		expect(listDevices(db)).toHaveLength(3);
		// What's hers she may do: a code for a device of her own, removing one of her devices; and everything else.
		const own = await b.call("POST", "/api/devices/pairing", {}, {});
		expect([own.status, own.body.pairing.for, own.body.you]).toEqual([201, "Maria", { person: maria.id, owner: false }]);
		expect((await b.call("DELETE", `/api/devices/${tablet.id}`, { id: tablet.id }, {})).status).toBe(200);
		expect((await b.call("GET", "/api/settings")).status).toBe(200);

		// The owner does all of it.
		b.as(laptop);
		expect((await b.call("POST", "/api/people", {}, { name: "Nikos" })).status).toBe(201);
		const renamed = await b.call("PATCH", `/api/people/${maria.id}`, { id: maria.id }, { name: "Mary" });
		expect(renamed.body.people.map((p: { name: string }) => p.name)).toEqual(["Konstantinos", "Mary", "Nikos"]);
		const owner = await b.call("PATCH", `/api/people/${OWNER_ID}`, { id: OWNER_ID }, { name: "Konstantinos P" });
		expect(owner.body.people[0].name).toBe("Konstantinos P");
		expect(yourName(db)).toBe("Konstantinos P");
		expect((await b.call("DELETE", `/api/people/${OWNER_ID}`, { id: OWNER_ID }, {})).status).toBe(400);
		const nikos = findPerson(db, "Nikos")!;
		const moved = await b.call("PATCH", `/api/devices/${pixel.id}`, { id: pixel.id }, { person: nikos.id });
		expect(moved.body.people.find((p: { name: string }) => p.name === "Nikos").devices.map((d: { name: string }) => d.name)).toEqual(["Pixel"]);
		const gone = await b.call("DELETE", `/api/people/${nikos.id}`, { id: nikos.id }, {});
		expect(gone.body.devices.map((d: { name: string }) => d.name)).toEqual(["Laptop"]);
	});
});

/* ---------- Invites (invites.ts): a link open for a week, for someone on the board from the start ---------- */

describe("invites", () => {
	test("Invite someone puts them on the board now, with what they see; their link adds one device, once", async () => {
		const db = freshDb();
		addOrg(db, "Acme Press");
		const b = board(db);
		const made = await b.call("POST", "/api/people", {}, { name: "Maria", orgs: ["acme-press"], guest: true, invite: true });
		expect(made.status).toBe(201);
		const maria = findPerson(db, "Maria")!;
		expect(made.body.added).toBe(maria.id);
		expect(maria.guest).toBe(true);
		expect(orgsOf(db, maria.id)).toEqual(["acme-press"]);
		const inv = made.body.invites.find((i: { person: string }) => i.person === maria.id);
		expect(inv.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
		expect(inv.url).toBe(`https://board.example/pair?code=${inv.code}`);
		expect(inv.open).toBe(true);
		// Open for a week, not ten minutes.
		expect(inv.expires - Date.now()).toBeGreaterThan(6.9 * 86400e3);
		// The short pairing code is untouched: both can be open at once.
		expect(made.body.pairing).toBeNull();

		// The pairing page greets them.
		b.as(null);
		expect((await b.call("GET", `/api/pair?code=${inv.code}`)).body.invited).toBe("Maria");
		const paired = await b.call("POST", "/api/pair", {}, { code: inv.code, name: "Maria's phone" });
		expect(paired.status).toBe(201);
		expect(listDevices(db).find((d) => d.name === "Maria's phone")!.person).toBe(maria.id);
		// Used up.
		const again = await b.call("POST", "/api/pair", {}, { code: inv.code, name: "Another" });
		expect(again.status).toBe(400);
		expect(again.body.error).toContain("invite link doesn't work");
		expect((await b.call("GET", "/api/devices")).body.invites).toEqual([]);
	});

	test("an expired invite stays on the person as expired; New link replaces it; Cancel takes off someone who never joined", async () => {
		const db = freshDb();
		const b = board(db);
		await b.call("POST", "/api/people", {}, { name: "Nikos", invite: true });
		const nikos = findPerson(db, "Nikos")!;
		const first = makeInvite(db, nikos.id, Date.now() - 8 * 86400e3);
		const info = (await b.call("GET", "/api/devices")).body;
		expect(info.invites.find((i: { person: string }) => i.person === nikos.id)).toMatchObject({ code: first.code, open: false });
		b.as(null);
		expect((await b.call("POST", "/api/pair", {}, { code: first.code, name: "Late" })).status).toBe(400);
		b.as(null);
		const fresh = (await b.call("POST", `/api/people/${nikos.id}/invite`, { id: nikos.id }, {})).body.invites[0];
		expect(fresh.code).not.toBe(first.code);
		expect(fresh.open).toBe(true);
		const cancelled = await b.call("DELETE", `/api/people/${nikos.id}/invite`, { id: nikos.id }, {});
		expect(cancelled.body.removed).toBe(true);
		expect(findPerson(db, "Nikos")).toBeUndefined();
		expect(cancelled.body.invites).toEqual([]);
	});

	test("cancelling the link of someone who has a device keeps them; a member sees no invites and can't make one", async () => {
		const db = freshDb();
		const maria = addPerson(db, "Maria");
		const pixel = addDevice(db, { name: "Pixel", person: maria.id }).device;
		const b = board(db);
		await b.call("POST", `/api/people/${maria.id}/invite`, { id: maria.id }, {});
		b.as(pixel);
		expect((await b.call("POST", `/api/people/${maria.id}/invite`, { id: maria.id }, {})).status).toBe(403);
		b.as(null);
		const cancelled = await b.call("DELETE", `/api/people/${maria.id}/invite`, { id: maria.id }, {});
		expect(cancelled.body.removed).toBe(false);
		expect(findPerson(db, "Maria")?.id).toBe(maria.id);
		// Removing a person takes their invite with them; invites stay with their board.
		makeInvite(db, maria.id);
		removePerson(db, maria.id);
		expect(listInvites(db)).toEqual([]);
		expect(NOT_MOVED.has("invites")).toBe(true);
	});
});
