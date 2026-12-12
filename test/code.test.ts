// GET /api/code: the reader asks for the open item's commits and pull requests (?item=wb-…) from its own project's
// repository, or a project's (?project=); never every item's at once. A member gets an item's code only for an item
// they can see, and nothing of a project they can't.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, getItem } from "../src/db";
import { addDevice, Pairing, phoneGate } from "../src/devices";
import { forgetGitReads } from "../src/git";
import { addOrg } from "../src/orgs";
import { addPerson, askerOf, giveOrg } from "../src/people";
import { boardRoutes } from "../src/routes";
import { freshDb } from "./helpers";

type Device = ReturnType<typeof addDevice>["device"];
type Code = Record<string, { commits: { subject: string }[]; prs: unknown[] }>;

function repoWith(subjects: string[]) {
	const repo = mkdtempSync(join(process.env.WB_TEST_DIR!, "code-"));
	const git = (...args: string[]) => {
		const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
		if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	};
	git("init", "-q");
	subjects.forEach((s, n) => {
		writeFileSync(join(repo, "f"), String(n));
		git("add", "f");
		git("commit", "-qm", s);
	});
	return repo;
}

function board() {
	const db = freshDb();
	db.run("DELETE FROM projects");
	addOrg(db, "Acme Press");
	addOrg(db, "Globex");
	const proj = (slug: string, org: string) => db.query("INSERT INTO projects (slug, name, path, org) VALUES (?, ?, '', ?)").run(slug, slug, org);
	proj("site", "acme-press");
	proj("globex-proj", "globex");
	const ref = (title: string, project: string) => getItem(db, addItem(db, { title, project }, "agent"))!.ref;
	const a = ref("A", "site");
	const b = ref("B", "site");
	const quiet = ref("Quiet", "site");
	const hidden = ref("Hidden", "globex-proj");
	const path = (slug: string, repo: string) => db.query("UPDATE projects SET path = ? WHERE slug = ?").run(repo, slug);
	path("site", repoWith([`Fix the thing (wb-${a})`, `More on it (wb-${a})`, `Other (wb-${b})`, `Both (wb-${b}, wb-${hidden})`]));
	path("globex-proj", repoWith([`Secret OPSX (wb-${a}) (wb-${hidden})`]));
	const maria = addPerson(db, "Maria");
	giveOrg(db, maria.id, "acme-press");
	const phone = addDevice(db, { name: "Maria's phone", person: maria.id }).device;
	let current: Device | null = null;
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
		pairing: new Pairing(),
		pairUrls: () => ["https://board.example"],
		cookie: (t: string) => `wb_device=${t}`,
		sleep: async () => {},
		file: () => null,
		uiFile: () => new Response(""),
		uiVersions: async () => ({}),
		ping: () => ({}),
	};
	const routes = boardRoutes(host as never) as unknown as Record<string, (req: Request, srv: unknown) => Promise<Response>>;
	const get = async (query: string) => {
		const res = await routes["/api/code"](Object.assign(new Request(`https://board.example/api/code${query}`), { params: {} }), { requestIP: () => ({ address: "10.0.0.9" }) });
		return { status: res.status, text: await res.clone().text(), body: (await res.json()) as Code & { error?: string } };
	};
	forgetGitReads();
	return { get, a, b, quiet, hidden, asMember: () => void (current = phone) };
}

describe("GET /api/code", () => {
	test("?item= answers that item's commits from its project's repository, and nothing of another item", async () => {
		const x = board();
		const one = await x.get(`?item=wb-${x.a}`);
		expect(one.status).toBe(200);
		expect(Object.keys(one.body)).toEqual([x.a]);
		expect(one.body[x.a].commits.map((c) => c.subject)).toEqual([`More on it (wb-${x.a})`, `Fix the thing (wb-${x.a})`]);
		// Commits in another project's repository that name it aren't read.
		expect(one.text).not.toContain("OPSX");
		// A bare ref, and an item nothing mentions: there, empty.
		expect(Object.keys((await x.get(`?item=${x.b}`)).body)).toEqual([x.b]);
		expect((await x.get(`?item=wb-${x.quiet}`)).body).toEqual({ [x.quiet]: { commits: [], prs: [] } });
		expect((await x.get("?item=wb-zzzz")).status).toBe(404);
	});

	test("?project= answers the project's; with neither there's no answer for every project", async () => {
		const x = board();
		const all = await x.get("?project=site");
		expect(Object.keys(all.body).sort()).toEqual([x.a, x.b, x.hidden].sort());
		const none = await x.get("");
		expect(none.status).toBe(404);
		expect(none.body.error).toContain("?item=");
		expect((await x.get("?project=nope")).status).toBe(404);
	});

	test("a member: an item they can see has its code; a hidden item or project is as if it didn't exist", async () => {
		const x = board();
		x.asMember();
		const one = await x.get(`?item=wb-${x.a}`);
		expect(one.status).toBe(200);
		expect(one.body[x.a].commits).toHaveLength(2);
		expect((await x.get(`?item=wb-${x.hidden}`)).status).toBe(404);
		expect((await x.get("?project=globex-proj")).status).toBe(404);
		// Their project's: what names a hidden item goes (its key, and a line that names it).
		const site = await x.get("?project=site");
		expect(Object.keys(site.body).sort()).toEqual([x.a, x.b].sort());
		expect(site.text).not.toContain(`wb-${x.hidden}`);
		expect(site.text).not.toContain("OPSX");
	});
});
