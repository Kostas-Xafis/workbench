// The cloud board on a real (local) Worker: `wrangler dev` with its own throwaway Durable Object storage, started
// here and stopped at the end. Run from worker/: `bun test` (CI: .github/workflows/worker.yml).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { maskedPath } from "../../src/folders";
import { addItem, addNote, getItem, listItems, open, publishReport, reportHtml, upsertProject, PART_CHARS, DB_PATH } from "../../src/db";
import { addImage } from "../../src/images";
import { cloudLogin, linkCode, readSync, syncOff, syncOn, type SyncConfig } from "../../src/sync";
import { deriveVault, dialog, resetCooldown } from "../../src/vaultask";
import { vaultHere } from "../../src/cloudvault";
import { permissionHere } from "../../src/relay";
import { addSource, sourceFetch } from "../../src/sources";
import { importExport, localTarget } from "../../src/export";
import { createHash } from "node:crypto";

const PORT = Number(process.env.WB_CLOUD_TEST_PORT ?? 8797);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "test-owner-key";
const dir = process.env.WB_TEST_DIR!;
let proc: ReturnType<typeof Bun.spawn>;
let token = "";
const helpers: ReturnType<typeof Bun.spawn>[] = [];

const api = (path: string, init: RequestInit = {}, auth = token) =>
	fetch(`${BASE}${path}`, {
		...init,
		redirect: "manual",
		headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
	});

beforeAll(async () => {
	mkdirSync(join(dir, "state"), { recursive: true });
	proc = Bun.spawn(
		[join(import.meta.dir, "..", "node_modules", ".bin", "wrangler"), "dev", "--ip", "127.0.0.1", "--port", String(PORT), "--var", `WB_OWNER_KEY:${KEY}`, "--persist-to", join(dir, "state"), "--show-interactive-dev-session=false"],
		{ cwd: join(import.meta.dir, ".."), env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdout: "ignore", stderr: "pipe" },
	);
	for (let i = 0; i < 300; i++) {
		try {
			if ((await fetch(`${BASE}/api/ping`)).ok) return;
		} catch {}
		await Bun.sleep(100);
	}
	throw new Error(`the local Worker didn't start: ${await new Response(proc.stderr as ReadableStream).text()}`);
});

afterAll(() => {
	for (const h of helpers) h.kill();
	proc?.kill();
});

describe("getting in", () => {
	test("the ping says it's a cloud board, and nothing else answers without a device", async () => {
		expect(await (await api("/api/ping")).json()).toMatchObject({ app: "workbench", cloud: true, sync: 1, claimed: false });
		expect((await api("/api/items")).status).toBe(401);
		const page = await api("/", { headers: { accept: "text/html" } });
		expect(page.status).toBe(302);
		expect(page.headers.get("location")).toBe("/pair");
		expect((await api("/ui/core.js")).status).toBe(401);
		// What a phone needs to pair answers anyway.
		expect((await api("/pair")).status).toBe(200);
		expect((await api("/icons/icon-256.png")).headers.get("content-type")).toBe("image/png");
	});

	test("the owner key gets the first device; a wrong one gets nothing", async () => {
		expect((await api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: "nope" }) })).status).toBe(403);
		const res = await api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name: "Test laptop" }) });
		expect(res.status).toBe(201);
		const body = (await res.json()) as { token: string; device: { name: string } };
		expect(body.device.name).toBe("Test laptop");
		token = body.token;
		expect((await api("/api/items")).status).toBe(200);
		expect(((await (await api("/api/ping")).json()) as { claimed: boolean }).claimed).toBe(true);
	});

	test("a pairing code gives a browser its cookie, and the page knows it's the cloud board", async () => {
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: "{}" })).json()) as { pairing: { code: string } };
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code, name: "Phone" }) }, "");
		expect(paired.status).toBe(201);
		const cookie = paired.headers.get("set-cookie") ?? "";
		expect(cookie).toMatch(/^wb_device=[\w-]+;.*HttpOnly; Secure; SameSite=Strict/);
		const page = await api("/", { headers: { cookie: cookie.split(";")[0] } }, "");
		expect(page.status).toBe(200);
		expect(await page.text()).toContain('<html data-cloud="1"');
		// Used up.
		expect((await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code }) }, "")).status).toBe(400);
	});

	test("a login ticket signs a browser in once", async () => {
		const res = await api("/api/sync/ticket", { method: "POST", body: JSON.stringify({ name: "App" }) });
		const { url } = (await res.json()) as { url: string };
		const ticket = new URL(url).searchParams.get("ticket")!;
		const count = async () => ((await (await api("/api/devices")).json()) as { devices: unknown[] }).devices.length;
		const before = await count();
		// The first visit only moves on to itself, within the board's own site, where a SameSite=Strict cookie is sent.
		const hop = await fetch(`${url}&next=%2F`, { redirect: "manual" });
		expect(hop.status).toBe(200);
		expect(hop.headers.get("set-cookie")).toBeNull();
		const there = (await hop.text()).match(/url=([^"]+)"/)![1].replace(/&#38;/g, "&");
		expect(there).toBe(`/login?ticket=${ticket}&next=%2F&here=1`);
		const first = await fetch(`${BASE}${there}`, { redirect: "manual" });
		expect(first.status).toBe(200);
		const set = first.headers.get("set-cookie")!;
		expect(set).toMatch(/^wb_device=/);
		expect(await first.text()).toContain('http-equiv="refresh" content="0; url=/"');
		expect(await count()).toBe(before + 1);
		const firstMe = ((await (await fetch(`${BASE}/api/devices`, { headers: { cookie: set.split(";")[0] } })).json()) as { me: string }).me;
		const again = await fetch(`${BASE}${there}`, { redirect: "manual" });
		expect(again.headers.get("location")).toBe("/pair?next=%2F");
		// The window comes back (the app starts again) with its cookie: the same device, no new one.
		const next = ((await (await api("/api/sync/ticket", { method: "POST", body: JSON.stringify({ name: "App" }) })).json()) as { url: string }).url;
		const back = await fetch(`${next}&here=1`, { redirect: "manual", headers: { cookie: set.split(";")[0] } });
		expect(back.status).toBe(200);
		expect(back.headers.get("set-cookie")).toBeNull();
		expect(await count()).toBe(before + 1);
		// The app starts again after an update without its cookie: the ticket's computer and its name give the same
		// device back, with a fresh token, instead of adding another row.
		const lost = ((await (await api("/api/sync/ticket", { method: "POST", body: JSON.stringify({ name: "App" }) })).json()) as { url: string }).url;
		const backWithout = await fetch(`${lost}&here=1`, { redirect: "manual" });
		expect(backWithout.headers.get("set-cookie")).toMatch(/^wb_device=/);
		expect(await count()).toBe(before + 1);
		const nextMe = ((await (await fetch(`${BASE}/api/devices`, { headers: { cookie: backWithout.headers.get("set-cookie")!.split(";")[0] } })).json()) as { me: string }).me;
		expect(nextMe).toBe(firstMe);
		expect((await fetch(`${BASE}/api/devices`, { headers: { cookie: set.split(";")[0] } })).status).toBe(401);
		// A page can't make one: it takes the token in a header, and no Origin.
		expect((await api("/api/sync/ticket", { method: "POST", body: "{}", headers: { origin: BASE } })).status).toBe(403);
	});

	test("Remove all keeps the device that asks, and a page can't remove the device it's on: nobody locks the board", async () => {
		type Info = { me: string; devices: { id: string; name: string }[] };
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: "{}" })).json()) as { pairing: { code: string } };
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code, name: "Tablet" }) }, "");
		const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0];
		const page = (path: string, init: RequestInit = {}) => api(path, { ...init, headers: { cookie } }, "");
		const seen = (await (await page("/api/devices")).json()) as Info;
		const tablet = seen.devices.find((d) => d.name === "Tablet")!;
		expect(seen.me).toBe(tablet.id);
		expect(seen.devices.length).toBeGreaterThan(1);
		// Its own Remove: refused, and it still gets in.
		const own = await page(`/api/devices/${tablet.id}`, { method: "DELETE", body: "{}" });
		expect(own.status).toBe(400);
		expect(((await own.json()) as { error: string }).error).toContain("the device you're on");
		// Remove all, asked by the tablet: every other device goes, the computer's too, and the tablet stays.
		const left = (await (await page("/api/devices", { method: "DELETE", body: "{}" })).json()) as Info;
		expect(left.devices.map((d) => d.id)).toEqual([tablet.id]);
		expect((await page("/api/items")).status).toBe(200);
		expect(((await (await api("/api/ping", {}, "")).json()) as { claimed: boolean }).claimed).toBe(true);
		expect((await api("/api/items")).status).toBe(401);
		// The computer comes back with the owner key, as a new device, for the tests after this one.
		const again = (await (await api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name: "Test computer" }) }, "")).json()) as { token: string };
		token = again.token;
		expect((await api("/api/items")).status).toBe(200);
	});
});

describe("the board", () => {
	test("the page names its files by version, kept for good; a poll with nothing new gets 304", async () => {
		const page = await api("/");
		const html = await page.text();
		expect(html).toContain('<html data-cloud="1"');
		const m = html.match(/src="\/ui\/core\.js\?v=([\w-]+)"/);
		expect(m).not.toBeNull();
		expect(html).not.toMatch(/(?:href|src)="\/ui\/[^"?]+"/);
		const file = await api(`/ui/core.js?v=${m![1]}`);
		expect(file.status).toBe(200);
		expect(file.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
		expect((await api("/ui/core.js")).headers.get("cache-control")).toBe("no-cache");
		const items = await api("/api/items");
		const tag = items.headers.get("etag")!;
		expect(tag).toBeTruthy();
		const same = await api("/api/items", { headers: { "if-none-match": tag } });
		expect(same.status).toBe(304);
		expect(await same.text()).toBe("");
		// What the computer helper answers in the cloud (git, pull requests) too.
		const git = await api("/api/git");
		expect((await api("/api/git", { headers: { "if-none-match": git.headers.get("etag")! } })).status).toBe(304);
	});

	test("projects, items and notes, with the board's own rules", async () => {
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "demo", name: "Demo", path: "/home/me/demo" }) })).status).toBe(201);
		const added = await api("/api/items", { method: "POST", body: JSON.stringify({ project: "demo", title: "From the cloud", kind: "decision", options: ["A", "B"] }) });
		expect(added.status).toBe(201);
		const items = (await (await api("/api/items?project=demo")).json()) as { ref: string; owner: string }[];
		expect(items).toHaveLength(1);
		expect(items[0].owner).toBe("kostas");
		const answered = await api(`/api/items/${items[0].ref}/answer`, { method: "POST", body: JSON.stringify({ answer: "2" }) });
		expect(((await answered.json()) as { answer: string; owner: string }).answer).toBe("B");
		// Writes are JSON only, as on a computer.
		expect((await api("/api/items", { method: "POST", body: "x", headers: { "content-type": "text/plain" } })).status).toBe(415);
	});

	test("a device added for someone else is theirs: what it writes, and what its tickets and wb write, say their name", async () => {
		type Info = { you: { person: string; owner: boolean }; pairing: { code: string; for: string } | null; people: { id: string; name: string; devices: { name: string }[] }[] };
		// The owner key's device is the owner's.
		expect(((await (await api("/api/devices")).json()) as Info).you).toEqual({ person: "kostas", owner: true });
		// She'll see the demo project's organization, and only that.
		expect((await api("/api/orgs", { method: "POST", body: JSON.stringify({ name: "Acme Press" }) })).status).toBe(201);
		expect((await api("/api/projects/demo", { method: "PATCH", body: JSON.stringify({ org: "acme-press" }) })).status).toBe(200);
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: JSON.stringify({ name: "Maria", orgs: ["acme-press"] }) })).json()) as Info;
		expect(made.pairing!.for).toBe("Maria");
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing!.code, name: "Maria's phone" }) }, "");
		expect(paired.status).toBe(201);
		const herToken = /wb_device=([^;]+)/.exec(paired.headers.get("set-cookie") ?? "")![1];
		const hers = (path: string, init: RequestInit = {}) => api(path, init, herToken);
		const seen = (await (await hers("/api/devices")).json()) as Info;
		const maria = seen.people.find((p) => p.name === "Maria")!;
		expect(seen.you).toEqual({ person: maria.id, owner: false });
		expect(maria.devices.map((d) => d.name)).toEqual(["Maria's phone"]);

		// What she writes on the page says her name.
		const item = ((await (await api("/api/items?project=demo")).json()) as { ref: string }[])[0].ref;
		expect((await hers(`/api/items/${item}/notes`, { method: "POST", body: JSON.stringify({ text: "Seen on my phone" }) })).status).toBe(200);
		// So does `wb` on a computer of hers, whatever author it sends (an agent there too: it acts for her).
		const cli = (author: string, text: string) =>
			hers("/api/sync/cli", { method: "POST", body: JSON.stringify({ args: ["note", `wb-${item}`, text], options: {}, cwd: "/", author }) });
		expect((await cli("kostas", "From her terminal")).status).toBe(200);
		expect((await cli("agent", "From her agent")).status).toBe(200);
		const notes = ((await (await api(`/api/items/${item}`)).json()) as { notes: { author: string; text: string }[] }).notes.map((n) => `${n.author}: ${n.text}`);
		expect(notes).toEqual(expect.arrayContaining(["Maria: Seen on my phone", "Maria: From her terminal", "Maria: From her agent"]));

		// A login ticket from her device makes a browser of hers.
		const { url } = (await (await hers("/api/sync/ticket", { method: "POST", body: JSON.stringify({ name: "Maria's laptop" }) })).json()) as { url: string };
		expect((await fetch(`${url}&here=1`, { redirect: "manual" })).headers.get("set-cookie")).toMatch(/^wb_device=/);
		const after = (await (await api("/api/devices")).json()) as Info;
		expect(after.people.find((p) => p.id === maria.id)!.devices.map((d) => d.name).sort()).toEqual(["Maria's laptop", "Maria's phone"]);

		// Who is on the board is the owner's to change.
		const refused = await hers("/api/people", { method: "POST", body: JSON.stringify({ name: "Nikos" }) });
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toContain("the board's owner");
		expect((await hers("/api/devices/pairing", { method: "POST", body: JSON.stringify({ name: "Nikos" }) })).status).toBe(403);
		expect((await api("/api/devices/pairing", { method: "DELETE", body: "{}" })).status).toBe(200);
	});

	test("a member sees only their organization's projects: lists, ids, wb over the network, and nothing of the owner's", async () => {
		// A project of another organization and a Personal one, each with an item; Maria sees neither.
		expect((await api("/api/orgs", { method: "POST", body: JSON.stringify({ name: "Globex" }) })).status).toBe(201);
		for (const [slug, org] of [["zz-globex-proj", "globex"], ["zz-home-proj", ""]])
		{
			expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug, name: `Hidden ${slug}`, path: "" }) })).status).toBe(201);
			expect((await api(`/api/projects/${slug}`, { method: "PATCH", body: JSON.stringify({ org }) })).status).toBe(200);
		}
		const hidden: string[] = [];
		for (const project of ["zz-globex-proj", "zz-home-proj"]) {
			const { id } = (await (await api("/api/items", { method: "POST", body: JSON.stringify({ project, title: `Secret OPSX ${project}` }) })).json()) as { id: number };
			hidden.push(((await (await api(`/api/items/${id}`)).json()) as { ref: string }).ref);
		}
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: JSON.stringify({ name: "Nikos", orgs: ["acme-press"] }) })).json()) as { pairing: { code: string } };
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code, name: "Nikos's phone" }) }, "");
		const nikos = /wb_device=([^;]+)/.exec(paired.headers.get("set-cookie") ?? "")![1];
		const his = (path: string, init: RequestInit = {}) => api(path, init, nikos);
		const leaks = async (path: string) => {
			const r = await his(path);
			const text = await r.text();
			expect([path, /zz-|OPSX/.test(text)]).toEqual([path, false]);
			return { status: r.status, text };
		};
		for (const path of ["/api/projects", "/api/orgs", "/api/items", "/api/items?bodies=open&view=board", "/api/search?q=OPSX", "/api/today", "/api/queue", "/api/agents", "/api/runs", "/api/jobs", "/api/reports", "/api/links", "/api/trackers", "/api/goals", "/api/rulings", "/api/git", "/api/code", "/api/devices", "/api/settings", "/"])
			// What a computer answers (git, code) may say none is online; it still says nothing it shouldn't.
			expect([path, (await leaks(path)).status]).toEqual([path, ["/api/git", "/api/code", "/api/agents"].includes(path) ? expect.any(Number) : 200]);
		expect(JSON.parse((await leaks("/api/projects")).text).map((p: { slug: string }) => p.slug)).toEqual(["demo"]);
		expect((await leaks("/")).text).toContain('data-member="1"');
		for (const ref of hidden) {
			expect((await his(`/api/items/${ref}`)).status).toBe(404);
			expect((await leaks(`/api/code?item=wb-${ref}`)).status).toBe(404);
			expect((await his(`/api/items/${ref}/notes`, { method: "POST", body: JSON.stringify({ text: "x" }) })).status).toBe(404);
		}
		expect((await his("/api/items", { method: "POST", body: JSON.stringify({ project: "zz-home-proj", title: "Sneak" }) })).status).toBe(404);
		// wb from a computer of his: the same scope.
		const cli = async (args: string[], options: Record<string, unknown> = {}) =>
			(await (await his("/api/sync/cli", { method: "POST", body: JSON.stringify({ args, options, cwd: "/", author: "kostas" }) })).json()) as { lines: [string, string][]; code: number };
		const ls = await cli(["ls"], { all: true });
		expect(ls.code).toBe(0);
		expect(ls.lines.map((l) => l[1]).join("\n")).not.toMatch(/zz-|OPSX/);
		expect((await cli(["show", `wb-${hidden[0]}`])).code).toBe(1);
		expect((await cli(["export"])).lines[0][1]).toContain("is for the board's owner");
		// No agent, even on an item he sees: the computer helper's routes refuse it too.
		const demoRef = ((await (await his("/api/items?project=demo")).json()) as { ref: string }[])[0].ref;
		// He may start one, on a computer of his own: none is online.
		const run = await his("/api/runs", { method: "POST", body: JSON.stringify({ item: demoRef }) });
		expect(run.status).toBe(503);
		expect(((await run.json()) as { error: string }).error).toContain("None of your computers");
		expect((await his(`/api/items/${demoRef}/agent`, { method: "PUT", body: JSON.stringify({ mode: "bypassPermissions" }) })).status).toBe(403);
		expect((await his(`/api/items/${demoRef}/land`, { method: "POST", body: "{}" })).status).toBe(403);
		expect(((await (await his("/api/runs")).json()) as { allowed: boolean }).allowed).toBe(false);
		// wb from his computer writes as him, whatever author it sends.
		const asWeb = (await (await his("/api/sync/cli", { method: "POST", body: JSON.stringify({ args: ["note", `wb-${demoRef}`, "Said as web"], options: {}, cwd: "/", author: "web" }) })).json()) as { code: number };
		expect(asWeb.code).toBe(0);
		const said = ((await (await api(`/api/items/${demoRef}`)).json()) as { notes: { author: string; text: string }[] }).notes.find((n) => n.text === "Said as web");
		expect(said?.author).toBe("Nikos");
		// What he files is his: nothing starts an agent on it by itself, and the owner sees why.
		const filed = (await (await his("/api/items", { method: "POST", body: JSON.stringify({ project: "demo", owner: "agent", kind: "task", title: "Filed by Nikos" }) })).json()) as { id: number };
		expect(((await (await api(`/api/items/${filed.id}`)).json()) as { member_wrote: string }).member_wrote).toBe("Nikos");
		// A body naming a hidden item answers as a missing one.
		const a = await his("/api/jobs", { method: "POST", body: JSON.stringify({ project: "demo", title: "x", item: hidden[0] }) });
		const b = await his("/api/jobs", { method: "POST", body: JSON.stringify({ project: "demo", title: "x", item: "zzzz" }) });
		expect([a.status, (await a.text()).replace(hidden[0], "?")]).toEqual([b.status, (await b.text()).replace("zzzz", "?")]);
		// What's the owner's: refused, with why.
		for (const [method, path] of [["GET", "/api/data"], ["GET", "/api/vault"], ["PATCH", "/api/settings"], ["POST", "/api/orgs"], ["GET", "/api/sync/tables"], ["GET", "/api/data/export"], ["POST", "/mcp"]] as const) {
			const r = await his(path, method === "GET" ? {} : { method, body: "{}" });
			expect([method, path, r.status]).toEqual([method, path, 403]);
		}
		// The computers he may use are his own: none, and none of the owner's.
		expect(await (await his("/api/helper")).json()).toEqual({ computers: [] });
		// Taken away, at once.
		const info = (await (await api("/api/devices")).json()) as { people: { id: string; name: string }[] };
		const id = info.people.find((p) => p.name === "Nikos")!.id;
		expect((await api(`/api/people/${id}/orgs`, { method: "PUT", body: JSON.stringify({ orgs: [] }) })).status).toBe(200);
		expect(JSON.parse(await (await his("/api/projects")).text())).toEqual([]);
		// The owner still sees everything.
		expect(((await (await api("/api/projects")).json()) as { slug: string }[]).map((p) => p.slug).sort()).toEqual(["demo", "zz-globex-proj", "zz-home-proj"]);
	});

	test("what needs a computer says so; what the page polls for comes back empty", async () => {
		const backups = await api("/api/data/backups");
		expect(backups.status).toBe(501);
		expect(((await backups.json()) as { error: string }).error).toContain("point-in-time recovery");
		// What the computer helper does, with no computer online.
		const usage = await api("/api/usage");
		expect(usage.status).toBe(503);
		expect(((await usage.json()) as { error: string }).error).toContain("No computer is online");
		expect(await (await api("/api/git")).json()).toEqual([]);
		expect((await api("/api/runs", { method: "POST", body: JSON.stringify({ item: "x" }) })).status).toBe(503);
		expect(((await (await api("/api/runs")).json()) as { allowed: boolean }).allowed).toBe(false);
		expect((await api("/api/projects/demo/logo")).status).toBe(404);
	});

	test("MCP over HTTP with the device token; never from a page", async () => {
		const call = (body: unknown, headers: Record<string, string> = {}) =>
			api("/mcp?project=demo", { method: "POST", body: JSON.stringify(body), headers: { accept: "application/json, text/event-stream", ...headers } });
		const init = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
		expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("workbench");
		const list = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_items", arguments: { status: "all" } } }, { "mcp-protocol-version": "2025-06-18" });
		expect(JSON.stringify(await list.json())).toContain("From the cloud");
		expect((await call({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { origin: "https://example.com" })).status).toBe(403);
		expect((await api("/mcp", { method: "POST", body: "{}" }, "")).status).toBe(401);
	});
});

describe("sync on and off", () => {
	test("a board goes up whole (ids, notes, a long page in parts, a picture), and comes back with what changed", async () => {
		// This computer's board: its own project, items, a page longer than a cloud row, a picture.
		const db = open();
		upsertProject(db, { slug: "mine", name: "Mine", path: "/home/me/mine" });
		const id = addItem(db, { project: "mine", title: "Made on this computer" }, "kostas");
		addNote(db, id, "a note from here", "kostas");
		const long = `<!doctype html><title>Long</title><p>${"Ελληνικά καὶ English. ".repeat(Math.ceil((PART_CHARS * 2.5) / 22))}</p>`;
		publishReport(db, { project: "mine", name: "long", html: long });
		const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
		addImage(db, id, { data: new Uint8Array(png), type: "image/png", width: 1, height: 1 }, "one pixel", "kostas");
		const ref = getItem(db, id)!.ref;
		db.close();

		// The cloud board has items already (the tests above), so this computer's board goes up only when asked.
		const joined = await syncOn(BASE, { key: KEY, name: "Second computer" });
		expect(joined.uploaded).toBe(false);
		await syncOff({ keepLocal: true });
		const { uploaded, cfg } = await syncOn(BASE, { key: KEY, name: "This computer", replace: true });
		expect(uploaded).toBe(true);
		expect(readSync()?.url).toBe(BASE);

		const item = (await (await api(`/api/items/${ref}`, {}, cfg.token)).json()) as { title: string; notes: { text: string }[]; images: { id: number }[] };
		expect(item.title).toBe("Made on this computer");
		expect(item.notes.map((n) => n.text)).toContain("a note from here");
		const pic = await api(`/api/images/${item.images[0].id}`, {}, cfg.token);
		expect(new Uint8Array(await pic.arrayBuffer())).toEqual(new Uint8Array(png));
		const reports = (await (await api("/api/reports?project=mine", {}, cfg.token)).json()) as { id: number }[];
		expect(await (await api(`/r/${reports[0].id}`, {}, cfg.token)).text()).toContain(long.slice(-200));
		// The demo project from before is gone: replaced by this computer's board.
		expect(((await (await api("/api/projects", {}, cfg.token)).json()) as { slug: string }[]).map((p) => p.slug)).toEqual(["mine"]);

		// Done in the cloud, then sync off brings it down.
		await api(`/api/items/${ref}/notes`, { method: "POST", body: JSON.stringify({ text: "a note from the cloud" }) }, cfg.token);
		const { kept } = await syncOff();
		expect(readSync()).toBeNull();
		expect(kept && existsSync(kept)).toBeTruthy();
		const back = open(DB_PATH);
		const mine = getItem(back, listItems(back, { project: "mine" })[0].id)!;
		// With the board's own history notes in between ("created", "image added: …").
		expect(mine.notes.map((n) => n.text).filter((t) => t.startsWith("a note"))).toEqual(["a note from here", "a note from the cloud"]);
		expect(reportHtml(back, reports[0].id)?.html).toBe(long);
		back.close();
		// This computer's device on the cloud board went with it.
		expect((await api("/api/items", {}, cfg.token)).status).toBe(401);
	});

	test("a pairing link is all a new computer needs: the address and the code in one", async () => {
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: "{}" })).json()) as { pairing: { code: string } };
		const link = `${BASE}/pair?code=${made.pairing.code}`;
		expect(linkCode(link)).toBe(made.pairing.code);
		expect(linkCode(BASE)).toBe("");
		expect(linkCode(`${BASE}/items?code=XXXX-XXXX`)).toBe("");
		// With no link, code or key there's nothing to join with.
		await expect(syncOn(BASE, { name: "No way in" })).rejects.toThrow("give a pairing link");
		const { cfg, uploaded } = await syncOn(link, { name: "Joined by link" });
		expect(uploaded).toBe(false);
		expect(readSync()?.url).toBe(BASE);
		const devices = (await (await api("/api/devices", {}, cfg.token)).json()) as { devices: { name: string }[] };
		expect(devices.devices.some((d) => d.name === "Joined by link")).toBe(true);
		// Once: the code is used up.
		await syncOff({ keepLocal: true });
		await expect(syncOn(link, { name: "Again" })).rejects.toThrow();
		expect(readSync()).toBeNull();
	});

	test("a member's link joins too: the board is used as it is, never replaced, and sync off brings nothing down", async () => {
		// Nina sees one organization's project, with an item in it.
		expect((await api("/api/orgs", { method: "POST", body: JSON.stringify({ name: "Join Co" }) })).status).toBe(201);
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "joined", name: "Joined", path: "" }) })).status).toBe(201);
		expect((await api("/api/projects/joined", { method: "PATCH", body: JSON.stringify({ org: "join-co" }) })).status).toBe(200);
		const added = (await (await api("/api/items", { method: "POST", body: JSON.stringify({ project: "joined", title: "Seen from Nina's computer" }) })).json()) as { id: number };
		const ref = ((await (await api(`/api/items/${added.id}`)).json()) as { ref: string }).ref;
		const memberLink = async () => {
			const made = (await (await api("/api/devices/pairing", { method: "POST", body: JSON.stringify({ person: "Nina", orgs: ["join-co"] }) })).json()) as { pairing: { code: string } };
			return `${BASE}/pair?code=${made.pairing.code}`;
		};
		expect((await api("/api/people", { method: "POST", body: JSON.stringify({ name: "Nina", orgs: ["join-co"] }) })).status).toBe(201);

		// --replace is the owner's: refused, and the device it got goes again.
		const before = ((await (await api("/api/devices")).json()) as { devices: unknown[] }).devices.length;
		await expect(syncOn(await memberLink(), { name: "Nina's laptop", replace: true })).rejects.toThrow("only the board's owner can replace");
		expect(readSync()).toBeNull();
		expect(((await (await api("/api/devices")).json()) as { devices: unknown[] }).devices.length).toBe(before);

		const said: string[] = [];
		const { cfg, uploaded } = await syncOn(await memberLink(), { name: "Nina's laptop", log: (l) => said.push(l) });
		expect(uploaded).toBe(false);
		expect(said.join("\n")).toContain("as a member's");
		expect(readSync()?.url).toBe(BASE);
		// The device stayed, it's hers, and her wb runs on the board in her scope.
		const mine = (await (await api("/api/devices", {}, cfg.token)).json()) as { you: { owner: boolean }; devices: { name: string }[] };
		expect(mine.you.owner).toBe(false);
		expect(mine.devices.map((d) => d.name)).toContain("Nina's laptop");
		const ls = (await (await api("/api/sync/cli", { method: "POST", body: JSON.stringify({ args: ["ls"], options: { project: "joined" }, cwd: "/", author: "kostas" }) }, cfg.token)).json()) as { code: number; lines: [string, string][] };
		expect(ls.code).toBe(0);
		expect(ls.lines.map((l) => l[1]).join("\n")).toContain(`wb-${ref}`);

		// Sync off: nothing of the board comes down to her computer; her device goes.
		const off: string[] = [];
		expect(await syncOff({ log: (l) => off.push(l) })).toEqual({ kept: undefined });
		expect(off.join("\n")).toContain("nothing comes down");
		expect(readSync()).toBeNull();
		expect((await api("/api/items", {}, cfg.token)).status).toBe(401);
	});

	test("a ticket for `wb open` comes from this computer's token", async () => {
		const { cfg } = await syncOn(BASE, { key: KEY, name: "Again" });
		const url = await cloudLogin(cfg, "Browser");
		expect(url).toStartWith(`${BASE}/login?ticket=`);
		await syncOff({ keepLocal: true });
	});
});

describe("the computer helper", () => {
	const ROOT = join(import.meta.dir, "..", "..");
	const repo = join(dir, "helper-repo");
	const fake = join(dir, "fake-claude");
	const command = `${fake} -p "$WB_PROMPT" --output-format stream-json --verbose`;
	// The helpers' gh for GitHub runs (src/ghruns.ts, WB_GH): it answers with what the test put in these files.
	const fakeGh = join(dir, "fake-gh");
	writeFileSync(fakeGh, `#!/usr/bin/env bash\ncase "$1 $2" in "run list") cat ${join(dir, "gh-runs.json")};; "run view") cat ${join(dir, "gh-jobs.json")};; *) exit 1;; esac\n`);
	chmodSync(fakeGh, 0o755);
	type RunRow = { id: number; status: string; ended_at: string | null; tail: string; pid: number; cost: number | null; result: string; started_from: string };
	const json = async <T>(res: Response | Promise<Response>) => (await res) .json() as Promise<T>;
	const get = <T>(path: string) => json<T>(api(path));
	const post = (path: string, body: unknown = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
	const until = async <T>(what: string, f: () => Promise<T | undefined | null | false>, ms = 30e3): Promise<T> => {
		for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) {
			const v = await f();
			if (v) return v;
		}
		throw new Error(`timed out waiting for ${what}`);
	};
	/** A helper as a computer runs it: the local server's process, synced with the cloud board through its own device. */
	async function startHelper(name: string, via: "ws" | "poll" = "ws", env: Record<string, string> = {}, as?: { token: string; device: { id: string } }) {
		const claimed = as ?? (await json<{ token: string; device: { id: string } }>(api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name }) }, "")));
		const home = join(dir, `computer-${name.replace(/\W+/g, "-")}`);
		mkdirSync(home, { recursive: true });
		const cfg: SyncConfig = { url: BASE, token: claimed.token, device: claimed.device.id, since: new Date().toISOString() };
		writeFileSync(join(home, "workbench.db.sync.json"), JSON.stringify(cfg), { mode: 0o600 });
		let out = "";
		const p = Bun.spawn(["bun", join(ROOT, "src", "server.ts")], {
			cwd: home,
			env: {
				...process.env,
				WB_DB: join(home, "workbench.db"),
				WB_PORT: "0",
				XDG_RUNTIME_DIR: join(home, "run"),
				WB_RUNS_SCOPE: "0",
				WB_HELPER_ASK: "0",
				CLAUDE_CONFIG_DIR: join(home, "claude"),
				CODEX_HOME: join(home, "codex"),
				WB_GH: fakeGh,
				// A run's stdin closes this long after its turn's result (15 s on a real computer): the tests that talk to
				// a running agent wait it out several times.
				WB_INPUT_IDLE_MS: "3000",
				...(via === "poll" ? { WB_HELPER_WS: "0" } : {}),
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		helpers.push(p);
		(async () => {
			for await (const chunk of p.stdout as ReadableStream<Uint8Array>) out += new TextDecoder().decode(chunk);
		})();
		await until(`${name} online`, async () =>
			(await json<{ computers: { name: string; via: string }[] }>(api("/api/helper", {}, as?.token ?? token))).computers.some((c) => c.name === name && c.via === via),
		);
		return { cfg, log: () => out, proc: p };
	}
	let item = { id: 0, ref: "" };
	let slow = { id: 0, ref: "" };
	let tracker = 0;
	let sessionRun = 0;
	/** Computer C's device, the one that polls. */
	let polled = "";

	test("with no computer online, the board says so in words", async () => {
		// A real repository, with a commit that names an item and a logo.
		mkdirSync(join(repo, "assets"), { recursive: true });
		// The session is the one the board made ($WB_SESSION), or the one it continues ($WB_RESUME, with --resume).
		writeFileSync(fake, `#!/usr/bin/env bash
sid="\${WB_RESUME:-$WB_SESSION}"
[ -n "$WB_RESUME" ] && [ "$1" != "--resume" ] && { echo "not resumed: $*"; exit 2; }
echo '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"fake-model","cwd":"'"$PWD"'"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Reading '"$WB_ITEM"'"},{"type":"tool_use","name":"Bash","input":{"command":"git status"}}]}}'
case "$WB_TITLE" in *slow*) sleep 30;; esac
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"total_cost_usd":0.25,"result":"All done.","session_id":"'"$sid"'"}'
`);
		chmodSync(fake, 0o755);
		expect((await post("/api/projects", { slug: "repo", name: "Repo", path: repo })).status).toBe(201);
		const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Build it", owner: "agent" }))).id;
		item = { id, ref: (await get<{ ref: string }>(`/api/items/${id}`)).ref };
		const sid = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "A slow one", owner: "agent" }))).id;
		slow = { id: sid, ref: (await get<{ ref: string }>(`/api/items/${sid}`)).ref };
		writeFileSync(join(repo, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');
		const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: repo });
		git("init", "-q", "-b", "main");
		git("add", ".");
		git("commit", "-q", "-m", `Start the thing (wb-${item.ref})`);
		expect((await api("/api/settings", { method: "PATCH", body: JSON.stringify({ "agents.kind": "claude", "agents.on": true, "agents.command": command, "agents.per-day": 50 }) })).status).toBe(200);
		const t = await json<{ id: number }>(post("/api/trackers", { project: "repo", name: "count", command: "echo 7/10", every: 3600 }));
		tracker = t.id;

		const panel = await get<{ allowed: boolean; why: string; on: boolean }>("/api/runs");
		expect(panel.on).toBe(true);
		expect(panel.allowed).toBe(false);
		expect(panel.why).toContain("No computer is online");
		const refused = await post("/api/runs", { item: item.ref });
		expect(refused.status).toBe(503);
		expect(((await refused.json()) as { error: string }).error).toContain("No computer is online");
		expect((await post(`/api/trackers/${tracker}/refresh`)).status).toBe(503);
		expect(await get("/api/git")).toEqual([]);
		// The tracker that was read as it was made says why it has no reading.
		expect((await get<{ error: string }>(`/api/trackers/${tracker}`)).error).toContain("No computer is online");
	}, 60e3);

	let a: Awaited<ReturnType<typeof startHelper>>;
	test("a helper connects; command trackers read on it, by themselves", async () => {
		a = await startHelper("Computer A");
		// Its first tick reads what's due: the tracker that couldn't read while no computer was online.
		const t = await until("the tracker's reading", async () => {
			const t = await get<{ reading: unknown; error: string }>(`/api/trackers/${tracker}`);
			return t.reading ? t : null;
		});
		expect(t.error).toBe("");
		expect(JSON.stringify(t.reading)).toContain("7");
		const again = await json<{ error: string; reading: unknown }>(post(`/api/trackers/${tracker}/refresh`));
		expect(again.error).toBe("");
	}, 60e3);

	const previewUsage = () => json<{ generated: number; refreshIn?: number }>(api("/api/usage?fresh=1", { headers: { "x-wb-preview": "1" } }));
	test("Usage previews the last report and a fresh read waits for the computer", async () => {
		const first = await previewUsage();
		expect(first.generated).toBeGreaterThan(0);
		const preview = await previewUsage();
		expect(preview.generated).toBe(first.generated);
		expect(preview.refreshIn).toBeGreaterThan(0);
		expect(preview.refreshIn).toBeLessThanOrEqual(60e3);
		const fresh = await get<{ generated: number }>("/api/usage?fresh=1");
		expect(fresh.generated).toBeGreaterThan(first.generated);
		expect(fresh).not.toHaveProperty("refreshIn");
	});

	test("git state, commits that name an item, and the project's logo come from the computer", async () => {
		const repos = await until("git state", async () => {
			const r = await get<{ project: string; ok: boolean; branch: string }[]>("/api/git?project=repo");
			return r.length ? r : null;
		});
		expect(repos[0]).toMatchObject({ project: "repo", ok: true, branch: "main" });
		const code = await until("commits", async () => {
			const c = await get<Record<string, { commits: { subject: string }[] }>>("/api/code?project=repo");
			return c[item.ref] ? c : null;
		});
		expect(code[item.ref].commits[0].subject).toContain(`wb-${item.ref}`);
		// The reader asks for the open item's alone, from the same read.
		const one = await get<Record<string, { commits: { subject: string }[]; prs: unknown[] }>>(`/api/code?item=wb-${item.ref}`);
		expect(Object.keys(one)).toEqual([item.ref]);
		expect(one[item.ref].commits).toEqual(code[item.ref].commits);
		expect((await api("/api/code")).status).toBe(404);
		const logo = await until("the logo", async () => {
			const r = await api("/api/projects/repo/logo");
			return r.status === 200 ? r : null;
		});
		expect(logo.headers.get("content-type")).toBe("image/svg+xml");
		expect(await logo.text()).toContain("<rect");
		// Settings → Projects sees the folder as the computer does.
		const tab = await get<{ slug: string; folder: { exists: boolean; git: boolean } }[]>("/api/settings/projects");
		expect(tab.find((p) => p.slug === "repo")?.folder).toEqual({ exists: true, git: true });
	}, 60e3);

	test("the landing desk: what landed, what's lost and what a branch changes come from the computer", async () => {
		const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: repo });
		const done = async (title: string, branch: string) => {
			const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title, owner: "agent", branch }))).id;
			await api(`/api/items/${id}`, { method: "PATCH", body: JSON.stringify({ status: "done" }) });
			return { id, ref: (await get<{ ref: string }>(`/api/items/${id}`)).ref };
		};
		const landed = await done("Landed elsewhere", "gone-branch");
		const lost = await done("Lost one", "never-pushed");
		const ready = await done("Ready one", "feat-ready");
		writeFileSync(join(repo, "landed.txt"), "x");
		git("add", "landed.txt");
		git("commit", "-q", "-m", `Merge: landed elsewhere (wb-${landed.ref})`);
		const revision = git("rev-parse", "HEAD").stdout.toString().trim();
		expect((await api(`/api/items/${landed.id}`, { method: "PATCH", body: JSON.stringify({ revision, merge_target: "main" }) })).status).toBe(200);
		git("checkout", "-q", "-b", "feat-ready");
		writeFileSync(join(repo, "ready.txt"), "a\nb\n");
		git("add", "ready.txt");
		git("commit", "-q", "-m", `ready work (wb-${ready.ref})`);
		git("checkout", "-q", "main");
		type View = { ready: { item: { id: number }; diff: { files: number; clean: boolean | null } | null }[]; lost: { item: { id: number } }[] };
		const v = await until("the landing pass", async () => {
			const v = await get<View>("/api/agents?project=repo");
			return v.lost.some((x) => x.item.id === lost.id) ? v : null;
		});
		expect(v.ready.map((x) => x.item.id)).toEqual([ready.id]);
		expect(v.ready[0].diff).toMatchObject({ files: 1, clean: true });
		const notes = (await get<{ notes: { text: string; author: string }[] }>(`/api/items/${landed.id}`)).notes;
		expect(notes.find((n) => n.text.startsWith("Landed: found in main as "))?.author).toBe("workbench");
		const diff = await get<{ files: { path: string }[]; base: string }>(`/api/items/${ready.id}/diff`);
		expect(diff).toMatchObject({ base: "main", files: [{ path: "ready.txt" }] });
		for (const x of [landed, lost, ready]) await api(`/api/items/${x.id}`, { method: "PATCH", body: JSON.stringify({ status: "dropped" }) });
	}, 60e3);

	test("GitHub runs come from the computer's gh, for the projects whose origin is on GitHub, with the jobs", async () => {
		const gh = join(dir, "helper-widgets");
		mkdirSync(gh, { recursive: true });
		Bun.spawnSync(["git", "init", "-q"], { cwd: gh });
		Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: gh });
		expect((await post("/api/projects", { slug: "widgets", name: "Widgets", path: gh })).status).toBe(201);
		const id = (await json<{ id: number }>(post("/api/items", { project: "widgets", title: "Ship the release" }))).id;
		const ref = (await get<{ ref: string }>(`/api/items/${id}`)).ref;
		const at = (minutes: number) => new Date(Date.now() - minutes * 60e3).toISOString();
		const run = (n: number, o: Record<string, unknown>) => ({
			databaseId: n, workflowName: "Release", displayTitle: "Release", headBranch: "main", headSha: "d4382d37a3ac", event: "push", number: n, url: `https://github.com/acme/widgets/actions/runs/${n}`, ...o,
		});
		writeFileSync(join(dir, "gh-runs.json"), JSON.stringify([
			run(2, { displayTitle: `Release (wb-${ref})`, status: "in_progress", conclusion: "", createdAt: at(3), startedAt: at(3), updatedAt: at(1) }),
			run(1, { status: "completed", conclusion: "success", createdAt: at(60), startedAt: at(60), updatedAt: at(50) }),
		]));
		writeFileSync(join(dir, "gh-jobs.json"), JSON.stringify({ jobs: [{ name: "Build", status: "in_progress", steps: [{ name: "Set up", status: "completed" }, { name: "Make", status: "in_progress" }] }] }));
		type Github = { projects: { project: string; repo: string; running: Record<string, unknown>[]; recent: Record<string, unknown>[] }[]; counts: { running: number }; limits: string[] };
		const v = await until("the runs", async () => {
			const v = await get<{ devices: unknown[]; github: Github }>("/api/jobs");
			return v.github.projects.length ? v : null;
		});
		expect(v.devices).toBeDefined();
		expect(v.github.counts).toEqual({ running: 1 });
		expect(v.github.limits).toEqual([]);
		expect(v.github.projects).toEqual([
			expect.objectContaining({
				project: "widgets",
				repo: "acme/widgets",
				url: "https://github.com/acme/widgets/actions",
				running: [expect.objectContaining({ id: 2, status: "running", progress: 0.5, step: "Build · Make", eta_from: "history", item: { id, ref, title: "Ship the release" } })],
				recent: [expect.objectContaining({ id: 1, status: "done", ended_at: expect.any(String) })],
			}),
		]);
		// Out of the way of the tests after this one.
		await api("/api/projects/widgets", { method: "PATCH", body: JSON.stringify({ archived: true }) });
	}, 60e3);

	test("Run starts the agent on the computer; its output comes back, and how it ended", async () => {
		const panel = await get<{ allowed: boolean; folders: string[]; computers: string[] }>("/api/runs");
		expect(panel.allowed).toBe(true);
		expect(panel.folders).toContain("repo");
		expect(panel.computers).toEqual(["Computer A"]);
		const res = await post("/api/runs", { item: item.ref });
		expect(res.status).toBe(201);
		const { run } = (await res.json()) as { run: RunRow };
		expect(run.status).toBe("running");
		expect(run.pid).toBeGreaterThan(0);
		const done = await until("the run's end", async () => {
			const r = await get<RunRow>(`/api/runs/${run.id}`);
			return r.ended_at ? r : null;
		});
		expect(done).toMatchObject({ status: "done", cost: 0.25, result: "All done." });
		expect(done.tail).toContain(`Reading wb-${item.ref}`);
		const notes = (await get<{ notes: { text: string }[] }>(`/api/items/${item.ref}`)).notes.map((n) => n.text);
		expect(notes.some((n) => n.startsWith(`Agent run #${run.id} finished`))).toBe(true);
		expect(a.log()).toContain(`run #${run.id} started`);
	}, 60e3);

	test("what the agent did comes back as events; Continue goes on with its session on the computer it ran on", async () => {
		type Events = { run: RunRow & { session: string; desktop: string; continues: number | null; cwd: string }; events: { n: number; kind: string; text: string; tool?: string }[]; next: number };
		const res = await post("/api/runs", { item: item.ref });
		expect(res.status).toBe(201);
		const { run } = (await res.json()) as { run: RunRow };
		await until("the run's end", async () => (await get<RunRow>(`/api/runs/${run.id}`)).ended_at);
		const first = await get<Events>(`/api/runs/${run.id}/events`);
		expect(first.events.map((e) => e.kind)).toEqual(["start", "text", "tool", "result"]);
		expect(first.events[2]).toMatchObject({ text: "Bash: git status", tool: "Bash" });
		expect(first.next).toBe(4);
		sessionRun = run.id;
		expect(first.run.cwd).toBe(repo);
		expect(first.run.desktop).toBe(`claude://resume?session=${first.run.session}`);
		expect((await get<Events>(`/api/runs/${run.id}/events?after=2`)).events.map((e) => e.n)).toEqual([3, 4]);
		// The continue command is made from the start command, which this computer allowed: no new OK.
		const c = await post(`/api/runs/${run.id}/continue`, { message: "One more thing" });
		expect(c.status).toBe(201);
		const next = ((await c.json()) as { run: Events["run"] }).run;
		expect(next.continues).toBe(run.id);
		expect(next.session).toBe(first.run.session);
		await until("the continuation's end", async () => (await get<RunRow>(`/api/runs/${next.id}`)).ended_at);
		const done = await get<Events>(`/api/runs/${next.id}/events`);
		expect(done.run.status).toBe("done");
		expect(done.events[0]).toMatchObject({ n: 0, kind: "message", text: "One more thing" });
		expect(done.events.at(-1)!.kind).toBe("result");
		expect(a.log()).toContain(`run #${next.id} continues a session`);
		const notes = (await get<{ notes: { text: string }[] }>(`/api/items/${item.ref}`)).notes.map((n) => n.text);
		expect(notes).toContain("One more thing");
		expect(notes.some((n) => n.startsWith(`Agent continued (run #${next.id}`))).toBe(true);
		// An empty message is refused.
		expect((await post(`/api/runs/${run.id}/continue`, { message: "" })).status).toBe(400);
	}, 60e3);

	test("Answer & send and Stop: the output streams while it runs, and Stop ends it on the computer", async () => {
		const res = await post("/api/runs", { item: slow.ref });
		expect(res.status).toBe(201);
		const { run } = (await res.json()) as { run: RunRow };
		const live = await until("output while it runs", async () => {
			const r = await get<RunRow>(`/api/runs/${run.id}`);
			return r.tail.includes(`Reading wb-${slow.ref}`) ? r : null;
		});
		expect(live.ended_at).toBeNull();
		const stopped = await json<RunRow>(post(`/api/runs/${run.id}/stop`));
		expect(stopped.status).toBe("stopped");
		expect(stopped.ended_at).not.toBeNull();
		expect(() => process.kill(run.pid, 0)).toThrow();
	}, 60e3);

	test("a command changed from the board waits for an OK on the computer", async () => {
		await api("/api/settings", { method: "PATCH", body: JSON.stringify({ "agents.command": `${command} --something-new` }) });
		const res = await post("/api/runs", { item: slow.ref });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("waits for an OK on Computer A");
		expect(readFileSync(join(dir, "computer-Computer-A", "workbench.db.helper.json"), "utf8")).toContain("--something-new");
		await api("/api/settings", { method: "PATCH", body: JSON.stringify({ "agents.command": command }) });
	}, 60e3);

	test("an item's model, effort and safe mode need no new OK on the computer; Bypass permissions does", async () => {
		const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Choose", owner: "agent" }))).id;
		const put = (body: unknown) => api(`/api/items/${id}/agent`, { method: "PUT", body: JSON.stringify(body) });
		expect((await put({ model: "opus", effort: "high", mode: "plan" })).status).toBe(200);
		const res = await post("/api/runs", { item: String(id) });
		expect(res.status).toBe(201);
		const { run } = (await res.json()) as { run: RunRow & { command: string; uses: string } };
		expect(run.uses).toBe("Opus · high · Plan only");
		const done = await until("the run's end", async () => {
			const r = await get<RunRow>(`/api/runs/${run.id}`);
			return r.ended_at ? r : null;
		});
		expect(done.status).toBe("done");
		// Bypass permissions: its own command, which waits for a yes on the computer.
		expect((await put({ mode: "bypassPermissions" })).status).toBe(200);
		const no = await post("/api/runs", { item: String(id) });
		expect(no.status).toBe(400);
		expect(((await no.json()) as { error: string }).error).toContain("waits for an OK on Computer A");
		expect(readFileSync(join(dir, "computer-Computer-A", "workbench.db.helper.json"), "utf8")).toContain("--permission-mode bypassPermissions");
		expect((await put({ model: null, effort: null, mode: null })).status).toBe(200);
	}, 60e3);

	test("Move to Claude Desktop: the run stops on its computer, marked moved, with its link", async () => {
		const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Another slow one", owner: "agent" }))).id;
		const { run } = (await (await post("/api/runs", { item: String(id) })).json()) as { run: RunRow };
		await until("output while it runs", async () => {
			const r = await get<RunRow & { session: string }>(`/api/runs/${run.id}`);
			return r.tail.includes("Reading") && r.session ? r : null;
		});
		const moved = await json<RunRow & { moved: number; desktop: string; session: string }>(post(`/api/runs/${run.id}/move`));
		expect(moved).toMatchObject({ status: "stopped", moved: 1 });
		expect(moved.ended_at).not.toBeNull();
		expect(moved.desktop).toBe(`claude://resume?session=${moved.session}`);
		expect(() => process.kill(run.pid, 0)).toThrow();
		const notes = (await get<{ notes: { text: string }[] }>(`/api/items/${id}`)).notes.map((n) => n.text);
		expect(notes.some((n) => n.startsWith(`Agent run #${run.id} moved to Claude Desktop`))).toBe(true);
		expect((await post(`/api/runs/${run.id}/move`)).status).toBe(400);
	}, 60e3);

	test("autopilot: turned on, the project's first Next up item starts on the computer; its state says what goes", async () => {
		type State = { slug: string; on: boolean; why: string; run?: { id: number; ref: string } };
		const put = (on: boolean) => api("/api/projects/repo/autopilot", { method: "PUT", body: JSON.stringify({ on }) });
		expect(await get<State[]>("/api/autopilot")).toEqual([]);
		// Earlier mock agents exited without completing work. Only a fresh task is eligible.
		const { id } = await json<{ id: number }>(post("/api/items", { project: "repo", title: "Next eligible task", owner: "agent" }));
		const fresh = await get<{ ref: string }>(`/api/items/${id}`);
		const res = await put(true);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { project: { autopilot: number }; autopilot: State };
		expect(body.project.autopilot).toBe(1);
		expect(body.autopilot.run?.ref).toBe(fresh.ref);
		expect(body.autopilot.run?.ref).not.toBe(item.ref);
		const run = body.autopilot.run!;
		expect((await put(false)).status).toBe(200);
		expect(await get<State[]>("/api/autopilot")).toEqual([]);
		const done = await until("the autopilot run's end", async () => {
			const r = await get<RunRow>(`/api/runs/${run.id}`);
			return r.ended_at ? r : null;
		});
		expect(done).toMatchObject({ status: "done", started_from: "autopilot" });
		expect(a.log()).toContain(`run #${run.id} started`);
		const notes = (await get<{ notes: { text: string }[] }>(`/api/items/${id}`)).notes.map((n) => n.text);
		expect(notes).toContain(`Agent started by autopilot (run #${run.id})`);
	}, 60e3);

	test("while it runs: a message reaches it on the computer, a permission is answered through the relay, and the computer needs no new OK", async () => {
		type Live = { run: RunRow & { live: string; command: string; continues: number | null }; events: { kind: string; text: string }[] };
		// The same command (so the same OK on the computer), with a fake that reads its stdin as Claude Code's
		// --input-format stream-json does: each message is echoed back, the first is the prompt. "Talk" in the title
		// holds its first turn until a message comes (10 s at most).
		const before = readFileSync(fake, "utf8");
		writeFileSync(fake, `#!/usr/bin/env bash
sid="\${WB_RESUME:-$WB_SESSION}"
echo '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"fake-model","cwd":"'"$PWD"'"}'
replay() { printf '%s\\n' "$1" | sed 's/^{"type":"user",/{"type":"user","isReplay":true,/'; }
first=1
while IFS= read -r line; do
  replay "$line"
  if [ $first = 1 ]; then
    first=0
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"On it"}]}}'
    case "$WB_TITLE" in *Talk*) IFS= read -r -t 10 more && replay "$more";; esac
  fi
  echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"total_cost_usd":0.1,"result":"Done.","session_id":"'"$sid"'"}'
done
# "Background": its stdin closed, a background task keeps it going a while longer, then another turn ends it.
case "$WB_TITLE" in *Background*) sleep 8; echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"Background done.","session_id":"'"$sid"'"}';; esac
`);
		try {
			const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Talk to it", owner: "agent" }))).id;
			const res = await post("/api/runs", { item: String(id) });
			expect(res.status).toBe(201);
			const { run } = (await res.json()) as Live;
			// No mcp__wb in this command: messages only. The computer ran it as the command it allowed, with those flags.
			expect(run.live).toBe("tell");
			expect(run.command).toBe(`${command} --input-format stream-json --replay-user-messages`);
			await until("its first words", async () => (await get<Live>(`/api/runs/${run.id}/events`)).events.some((e) => e.text === "On it"));
			const told = await post(`/api/runs/${run.id}/tell`, { message: "Use the other folder." });
			expect(told.status).toBe(200);
			expect(((await told.json()) as { continued: boolean }).continued).toBe(false);
			await until("the run's end", async () => (await get<RunRow>(`/api/runs/${run.id}`)).ended_at);
			const done = await get<Live>(`/api/runs/${run.id}/events`);
			expect(done.run.status).toBe("done");
			expect(done.events.filter((e) => e.kind === "message").map((e) => e.text)).toEqual(["Use the other folder."]);
			const notes = (await get<{ notes: { text: string }[] }>(`/api/items/${id}`)).notes.map((n) => n.text);
			expect(notes).toContain("Use the other folder.");
			// Once it has ended, the same box continues its session.
			const more = await post(`/api/runs/${run.id}/tell`, { message: "And one more." });
			expect(more.status).toBe(201);
			const next = ((await more.json()) as Live).run;
			expect(next.continues).toBe(run.id);
			// Its first turn waits 10 s for a message that doesn't come, and its stdin closes 3 s after the turn ends
			// (WB_INPUT_IDLE_MS): more than the usual 30 s leaves room on a busy computer.
			await until("the continuation's end", async () => (await get<RunRow>(`/api/runs/${next.id}`)).ended_at, 75e3);

			// A permission: the run's `wb mcp` (here its relay's call) files it in the cloud and waits; it's answered on the board.
			const id2 = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Talk, and ask", owner: "agent" }))).id;
			const { run: run2 } = (await (await post("/api/runs", { item: String(id2) })).json()) as Live;
			const cfg: SyncConfig = { url: BASE, token, device: "", since: "" };
			const asking = permissionHere(cfg, run2.id, { tool_name: "Bash", input: { command: "npm publish" }, tool_use_id: "toolu_1" });
			const p = await until("the permission", async () => (await get<{ id: number; run_id: number; what: string }[]>("/api/permissions")).find((x) => x.run_id === run2.id));
			expect(p.what).toBe("Bash: npm publish");
			expect((await get<{ permissions: { id: number }[] }>("/api/runs")).permissions.map((x) => x.id)).toContain(p.id);
			expect((await post(`/api/permissions/${p.id}`, { answer: "allow" })).status).toBe(200);
			expect(JSON.parse((await asking).text)).toEqual({ behavior: "allow", updatedInput: { command: "npm publish" } });
			expect((await post(`/api/permissions/${p.id}`, { answer: "deny" })).status).toBe(400);
			expect((await post(`/api/runs/${run2.id}/tell`, { message: "Thanks." })).status).toBe(200);
			await until("the second run's end", async () => (await get<RunRow>(`/api/runs/${run2.id}`)).ended_at);
			expect(a.log()).not.toContain("waits for an OK");

			// Its stdin closed (3 s after its turn's result, WB_INPUT_IDLE_MS), but a background task keeps it going: the message is
			// queued on the cloud board, and continues its session on the computer when it ends.
			const id3 = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Background work", owner: "agent" }))).id;
			const { run: run3 } = (await (await post("/api/runs", { item: String(id3) })).json()) as Live;
			const tag = (await get<{ tag: string }>(`/api/runs/${run3.id}`)).tag;
			await until("its stdin closed", async () => existsSync(join(dir, "computer-Computer-A", "run", "workbench-runs", `${tag}.in.closed`)), 40e3);
			const queued = await post(`/api/runs/${run3.id}/tell`, { message: "Then tidy up." });
			expect(queued.status).toBe(202);
			expect(((await queued.json()) as { queued: boolean }).queued).toBe(true);
			expect(JSON.parse((await get<{ queued: string }>(`/api/runs/${run3.id}`)).queued)).toMatchObject([{ text: "Then tidy up." }]);
			await until("the run's end", async () => (await get<RunRow>(`/api/runs/${run3.id}`)).ended_at);
			const after = await until("the continuation", async () => (await get<(RunRow & { continues: number | null })[]>(`/api/runs?item=${id3}`)).find((x) => x.continues === run3.id));
			const cont = await get<Live>(`/api/runs/${after.id}/events`);
			expect(cont.events[0]).toMatchObject({ kind: "message", text: "Then tidy up." });
			await until("the continuation's end", async () => (await get<RunRow>(`/api/runs/${after.id}`)).ended_at, 40e3);
		} finally {
			writeFileSync(fake, before);
		}
	}, 240e3);

	test("with two computers online, each job goes to one of them", async () => {
		const b = await startHelper("Computer B");
		expect((await get<{ computers: string[] }>("/api/runs")).computers.sort()).toEqual(["Computer A", "Computer B"]);
		const ids: number[] = [];
		for (const title of ["One", "Two", "Three"]) {
			const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title, owner: "agent" }))).id;
			const res = await post("/api/runs", { item: String(id) });
			expect(res.status).toBe(201);
			const { run } = (await res.json()) as { run: RunRow };
			ids.push(run.id);
			await until("the run's end", async () => (await get<RunRow>(`/api/runs/${run.id}`)).ended_at);
		}
		for (const id of ids) {
			const where = [a.log(), b.log()].filter((l) => l.includes(`run #${id} started`));
			expect(where).toHaveLength(1);
		}
		b.proc.kill();
		await until("B gone", async () => !(await get<{ computers: { name: string }[] }>("/api/helper")).computers.some((c) => c.name === "Computer B"), 10e3).catch(() => {});
	}, 60e3);

	test("a member's run goes to their own computer, within their own limits; their computer does nothing else", async () => {
		// Eva sees the repo's organization, and has a computer of her own with its folder.
		expect((await api("/api/orgs", { method: "POST", body: JSON.stringify({ name: "Repo Org" }) })).status).toBe(201);
		expect((await api("/api/projects/repo", { method: "PATCH", body: JSON.stringify({ org: "repo-org" }) })).status).toBe(200);
		const made = await json<{ pairing: { code: string } }>(api("/api/devices/pairing", { method: "POST", body: JSON.stringify({ name: "Eva", orgs: ["repo-org"] }) }));
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code, name: "Eva's laptop" }) }, "");
		const eva = /wb_device=([^;]+)/.exec(paired.headers.get("set-cookie") ?? "")![1];
		const hers = (path: string, body?: unknown) => api(path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }, eva);
		type People = { you: { person: string }; people: { id: string; devices: { id: string; name: string }[] }[] };
		const info = await json<People>(hers("/api/devices"));
		const evaId = info.you.person;
		const laptop = info.people.find((p) => p.id === evaId)!.devices[0].id;

		// Before her computer is online, she's told so: the owner's computer never runs hers.
		const task = async (title: string) => (await json<{ id: number }>(post("/api/items", { project: "repo", title, owner: "agent" }))).id;
		const first = await task("Eva's first");
		const early = await hers("/api/runs", { item: String(first) });
		expect(early.status).toBe(503);
		expect(((await early.json()) as { error: string }).error).toContain("None of your computers");

		// She keeps her copy under her own home, where the folder she's shown (no account name in it) says it is.
		const evaHome = join(dir, "eva-home");
		const copy = join(evaHome, maskedPath(repo).slice(2));
		mkdirSync(dirname(copy), { recursive: true });
		if (!existsSync(copy)) symlinkSync(repo, copy);
		const e = await startHelper("Eva's laptop", "ws", { HOME: evaHome, WB_HELPER_ASK: "yes" }, { token: eva, device: { id: laptop } });
		// Her computer isn't one of the board's: the owner's list doesn't name it, and nothing of the owner's goes to it.
		expect((await get<{ computers: { name: string }[] }>("/api/helper")).computers.map((c) => c.name)).not.toContain("Eva's laptop");
		expect((await api("/api/helper/vault-log", { method: "POST", body: "{}" }, eva)).status).toBe(403);

		// One a day for her; the board's own (50) is the owner's.
		expect((await api(`/api/people/${evaId}/agents`, { method: "PUT", body: JSON.stringify({ perDay: 1 }) })).status).toBe(200);
		const res = await hers("/api/runs", { item: String(first) });
		expect([res.status, res.status === 201 ? "" : await res.clone().text()]).toEqual([201, ""]);
		const { run } = (await res.json()) as { run: RunRow };
		await until("her run's end", async () => (await get<RunRow>(`/api/runs/${run.id}`)).ended_at);
		expect(e.log()).toContain(`run #${run.id} started`);
		expect(a.log()).not.toContain(`run #${run.id} started`);
		// Starting it took it for her, and its history says whose computer ran it.
		const it = await get<{ taken_name: string; notes: { text: string }[] }>(`/api/items/${first}`);
		expect(it.taken_name).toBe("Eva");
		expect(it.notes.map((n) => n.text)).toContain(`Agent started (run #${run.id}, from Eva's laptop)`);

		// Her limit is hers: a second is refused to her, and the owner's run starts all the same.
		const second = await task("Eva's second");
		const over = await hers("/api/runs", { item: String(second) });
		expect(over.status).toBe(400);
		expect(((await over.json()) as { error: string }).error).toContain("Daily run limit reached");
		// Someone else has it now? No: a refused run takes nothing, so the owner starts it.
		const mine = await post("/api/runs", { item: String(second) });
		expect(mine.status).toBe(201);
		const { run: ownerRun } = (await mine.json()) as { run: RunRow };
		await until("the owner's run's end", async () => (await get<RunRow>(`/api/runs/${ownerRun.id}`)).ended_at);
		expect(e.log()).not.toContain(`run #${ownerRun.id} started`);
		e.proc.kill();
		expect((await api("/api/projects/repo", { method: "PATCH", body: JSON.stringify({ org: "" }) })).status).toBe(200);
	}, 90e3);

	test("vault_get through wb mcp's relay: the window and the .env file on this computer, the vault in the cloud", async () => {
		const PW = "correct horse battery";
		const info = { salt: btoa("0123456789abcdef0123"), iterations: 100_000 };
		const { key, auth } = await deriveVault(PW, info);
		expect((await post("/api/vault", { ...info, auth })).status).toBe(201);
		const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(Array.from(new Uint8Array(bytes), (x) => String.fromCharCode(x)).join(""));
		const seal = async (data: unknown) => {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			return `${b64(iv)}.${b64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(data))))}`;
		};
		const added = await api("/api/secrets", {
			method: "POST",
			headers: { "x-vault-auth": auth },
			body: JSON.stringify({ project: "repo", meta: await seal({ name: "CF_TOKEN", note: "deploys" }), value: await seal({ value: "cf-123" }) }),
		});
		expect(added.status).toBe(201);
		await api("/api/settings", { method: "PATCH", body: JSON.stringify({ "vault.agents": true }) });
		resetCooldown();
		const asked: string[] = [];
		const answers = ["wrong one", PW];
		dialog.ask = async (q) => {
			asked.push(q.text);
			return answers.shift() ?? null;
		};
		const cfg: SyncConfig = { url: BASE, token, device: "", since: "" };
		const r = await vaultHere(cfg, "vault_get", { names: ["CF_TOKEN"], reason: "to deploy the worker" }, "repo");
		if ("error" in r) throw new Error(r.error);
		expect(asked[0]).toContain("An agent working on Repo");
		expect(asked[1]).toContain("Wrong password");
		const file = (r.data as { file: string }).file;
		expect(readFileSync(file, "utf8")).toContain("CF_TOKEN=cf-123");
		expect(r.text).not.toContain("cf-123");
		const log = await json<{ what: string; outcome: string; project: string }[]>(api("/api/vault/access", { headers: { "x-vault-auth": auth } }));
		expect(log[0]).toMatchObject({ what: "values", outcome: "given", project: "repo" });
		const listed = await vaultHere(cfg, "vault_list", { reason: "names" }, "repo");
		expect("error" in listed && listed.error).toContain("Konstantinos said no");
	}, 60e3);

	test("a computer that can't keep a WebSocket polls, and gets its jobs all the same", async () => {
		a.proc.kill();
		// Its window says yes to a new command, as Kostas would.
		const c = await startHelper("Computer C", "poll", { WB_HELPER_ASK: "yes" });
		polled = c.cfg.device;
		await until("A gone", async () => {
			const list = (await get<{ computers: { name: string }[] }>("/api/helper")).computers.map((x) => x.name);
			return list.length === 1 && list[0] === "Computer C";
		}, 100e3);
		const id = (await json<{ id: number }>(post("/api/items", { project: "repo", title: "Polled", owner: "agent" }))).id;
		const res = await post("/api/runs", { item: String(id) });
		expect(res.status).toBe(201);
		const { run } = (await res.json()) as { run: RunRow };
		const done = await until("the run's end", async () => {
			const r = await get<RunRow>(`/api/runs/${run.id}`);
			return r.ended_at ? r : null;
		});
		expect(done.status).toBe("done");
		expect(c.log()).toContain(`run #${run.id} started`);
		// Bypass permissions is a new command here: the run waits for the window's yes and starts, rather than failing.
		expect((await api(`/api/items/${id}/agent`, { method: "PUT", body: JSON.stringify({ mode: "bypassPermissions" }) })).status).toBe(200);
		const bypass = await post("/api/runs", { item: String(id) });
		expect(bypass.status).toBe(201);
		const { run: run2 } = (await bypass.json()) as { run: RunRow };
		expect((await until("the bypass run's end", async () => {
			const r = await get<RunRow>(`/api/runs/${run2.id}`);
			return r.ended_at ? r : null;
		})).status).toBe("done");
		expect(c.log()).toContain("allowed: the command that starts agents");
		c.proc.kill();
	}, 150e3);

	test("Continue keeps the original computer even when another checkout comes online", async () => {
		// Computer C was killed, but a polling computer counts as online for 90 s after its last poll: removing its device
		// takes it off the list at once, as Remove does for a computer that's gone for good.
		expect((await api(`/api/devices/${polled}`, { method: "DELETE", body: "{}" })).status).toBe(200);
		await until("C gone", async () => !(await get<{ computers: unknown[] }>("/api/helper")).computers.length, 100e3);
		// With no computer, keep the last Usage report without asking the page to retry immediately.
		const offline = await previewUsage();
		expect(offline.generated).toBeGreaterThan(0);
		expect(offline).not.toHaveProperty("refreshIn");
		expect(await get("/api/usage?fresh=1")).toEqual(offline);
		// A helper as the 0.4.1 app has it: no "continue" in what it says it can do.
		const claimed = await json<{ token: string; device: { id: string } }>(api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name: "Old laptop" }) }, ""));
		const hello = { name: "Old laptop", version: "0.4.1", folders: [repo] };
		const poll = () => fetch(`${BASE}/api/helper/poll`, { method: "POST", headers: { authorization: `Bearer ${claimed.token}`, "content-type": "application/json" }, body: JSON.stringify({ hello, wait: 0 }) });
		expect((await poll()).status).toBe(200);
		const res = await post(`/api/runs/${sessionRun}/continue`, { message: "One more" });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("original computer");
		// A fresh run still goes to it, as before.
		const panel = await get<{ allowed: boolean }>("/api/runs");
		expect(panel.allowed).toBe(true);
		expect((await api(`/api/devices/${claimed.device.id}`, { method: "DELETE", body: "{}" })).status).toBe(200);
	}, 150e3);
});

// `wb` itself, as a real process, while this computer syncs: the commands run on the cloud board by the board's own
// command code (src/cli.ts), and nothing lands on this computer's database.
describe("wb over the network", () => {
	const proj = join(dir, "proj");
	const png = Buffer.from(
		"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082",
		"hex",
	);
	const wbBin = join(import.meta.dir, "..", "..", "src", "wb.ts");
	const wb = async (args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
		const p = Bun.spawn(["bun", wbBin, ...args], {
			cwd: opts.cwd ?? join(proj, "sub"),
			env: { ...process.env, WB_AUTHOR: "kostas", CLAUDECODE: "", ...opts.env },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { out, err, code };
	};
	let cfgToken = "";

	beforeAll(async () => {
		mkdirSync(join(proj, "sub"), { recursive: true });
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "cli", name: "CLI", path: proj }) })).status).toBe(201);
		cfgToken = (await syncOn(BASE, { key: KEY, name: "wb commands" })).cfg.token;
	});
	afterAll(async () => {
		await syncOff({ keepLocal: true });
	});

	test("add, ls (with its filters), start, note, show, done and drop, with the project of the current folder", async () => {
		const added = await wb(["add", "From the phone-side wb", "--kind", "check", "--body", "line one\\nline two", "--p", "1"]);
		expect(added).toMatchObject({ code: 0, err: "" });
		const ref = added.out.trim();
		expect(ref).toMatch(/^wb-[a-z0-9]{4}$/);
		// The cloud board has it, in the project of the folder wb ran in.
		const item = (await (await api(`/api/items/${ref.slice(3)}`)).json()) as { project: string; owner: string; body: string; author?: string };
		expect(item).toMatchObject({ project: "cli", owner: "kostas", body: "line one\nline two" });

		const mine = await wb(["ls", "--mine"]);
		expect(mine.out).toContain(`${ref} P1 K CHECK  From the phone-side wb`);
		expect((await wb(["ls", "--agents"])).out).toBe("nothing open\n");
		expect((await wb(["ls", "-q", "phone-side", "--kind", "check"])).out).toContain(ref);
		expect((await wb(["ls", "--project", "demo"])).out).not.toContain("phone-side");

		const t = await wb(["add", "A task for an agent"]);
		const tref = t.out.trim();
		const started = await wb(["start", tref, "--session", "s-1", "--branch", "b-1"]);
		expect(started.out).toContain(`${tref} P2 A task   cli          [doing] A task for an agent  ⎇ b-1  @ s-1\n`);
		const attempt = started.out.match(/Attempt ([a-f0-9-]+)/)?.[1];
		expect(attempt).toBeTruthy();
		expect(started.out).toContain('"objective": "A task for an agent"');
		expect((await wb(["done", tref, "--session", "other"])).code).toBe(1);
		expect((await wb(["note", tref, "found", "it"])).code).toBe(0);
		const shown = await wb(["show", tref]);
		expect(shown.out).toContain("cli · task · for an agent · doing · P2");
		expect(shown.out).toContain("kostas: found it");
		expect((await wb(["done", tref, "fixed", "in abc", "--attempt", attempt!])).out).toContain("[done] A task for an agent");
		expect((await wb(["ls"])).out).not.toContain(tref);
		expect((await wb(["ls", "--all"])).out).toContain(`${tref} P2 A task   [done] A task for an agent`);

		const d = (await wb(["add", "Not wanted"])).out.trim();
		expect((await wb(["drop", d, "no", "longer"])).out).toContain("[dropped] Not wanted");
		// What's wrong still says so, with the same words and an exit code.
		const bad = await wb(["show", "zzzz"]);
		expect(bad).toMatchObject({ out: "", err: 'wb: no item "zzzz"\n', code: 1 });
		expect((await wb(["add"])).err).toBe('wb: usage: wb add "title" [options]\n');
		expect((await wb(["ls"], { cwd: dir })).out).toContain(ref);
		expect((await wb(["add", "Nowhere"], { cwd: dir })).err).toBe("wb: not inside a known project; pass --project (wb projects)\n");
		expect((await wb(["nonsense"])).err).toBe('wb: unknown command "nonsense" (wb help)\n');
	});

	test("a decision: options, the answer and what's recorded", async () => {
		const ref = (await wb(["add", "Which one?", "--option", "Red", "--option", "Blue", "--recommend", "Blue", "--default", "Blue", "--decide-by", "in 3 days"])).out.trim();
		expect((await wb(["show", ref])).out).toContain("2. Blue  (recommended)");
		const answered = await wb(["answer", ref, "1"]);
		expect(answered.out).toContain("→ Red");
		expect((await wb(["ls", "--mine"])).out).not.toContain(ref);
		// A notice is seen, a review objected to.
		const n = (await wb(["add", "Changed things", "--kind", "notice"])).out.trim();
		expect((await wb(["ls", "--mine"])).out).toContain("and 1 notice to see");
		expect((await wb(["seen", n])).code).toBe(0);
		const r = (await wb(["add", "Wording", "--kind", "review"])).out.trim();
		expect((await wb(["object", r, "too", "long"])).out).toContain("Wording");
	});

	test("wb report publishes the file's page, again as a new version, with its icon; wb reports lists it", async () => {
		const page = join(dir, "page.html");
		writeFileSync(page, "<!doctype html><title>Page</title><h1>Ελληνικά from a file</h1>");
		const first = await wb(["report", page, "--name", "page", "--icon", "📄"]);
		expect(first.code).toBe(0);
		const m = first.out.match(/^report #(\d+) v1  (.*)\/#report\/\1\n$/);
		expect(m).not.toBeNull();
		expect(m![2]).toBe(BASE);
		expect(await (await api(`/r/${m![1]}`)).text()).toContain("Ελληνικά from a file");
		expect((await wb(["report", page, "--name", "page"])).out).toContain("v1 (unchanged)");
		writeFileSync(page, "<!doctype html><title>Page</title><h1>Second</h1>");
		expect((await wb(["report", page, "--name", "page", "--title", "The page"])).out).toContain("v2");
		expect((await wb(["reports"])).out).toMatch(/#\d+\s+cli\s+-\s+v2\s+\S+ \S+  page  The page/);
		// An agent's report needs its own icon, an .svg file is read here and sent.
		const agent = { env: { WB_AUTHOR: "agent" } };
		expect((await wb(["report", page, "--name", "other"], agent)).err).toContain("every report needs its own icon");
		const svg = join(dir, "icon.svg");
		writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>');
		expect((await wb(["report", page, "--name", "other", "--icon", svg], agent)).code).toBe(0);
		const other = ((await (await api("/api/reports?project=cli")).json()) as { id: number; name: string; icon: string }[]).find((x) => x.name === "other")!;
		expect(other.icon).toContain("<circle");
		expect((await wb(["report-icon", String(other.id), "🧪"])).out).toBe(`report #${other.id}: icon set\n`);
		expect((await wb(["report-icon", String(other.id), svg])).code).toBe(0);
		expect((await wb(["report", join(dir, "missing.html")])).err).toBe(`wb: no file ${join(dir, "missing.html")}\n`);
		expect((await wb(["unreport", String(other.id)])).code).toBe(0);
	});

	test("pictures: added from a file, listed, saved back to a file, removed", async () => {
		const file = join(dir, "shot.png");
		writeFileSync(file, png);
		const ref = (await wb(["add", "With a picture", "--image", file, "--caption", "one pixel"])).out.trim();
		const shown = (await wb(["show", ref])).out;
		expect(shown).toMatch(/image \d+: one pixel \(/);
		const second = await wb(["image", "add", ref, file, "again"]);
		expect(second.out).toMatch(/^image \d+ on wb-/);
		const id = shown.match(/image (\d+):/)![1];
		const saved = join(dir, "saved.png");
		expect((await wb(["image", "save", id, saved])).out).toBe(`${saved} (image/png)\n`);
		expect(new Uint8Array(readFileSync(saved))).toEqual(new Uint8Array(png));
		expect((await wb(["image", "rm", id])).out).toBe(`removed from ${ref}\n`);
		// What isn't a picture, and what isn't there, are refused as they are here.
		const text = join(dir, "notes.txt");
		writeFileSync(text, "not a picture");
		expect((await wb(["image", "add", ref, text, "x"])).err).toBe(`wb: ${text} isn't a PNG, JPEG, WebP or GIF image\n`);
		expect((await wb(["image", "add", ref, join(dir, "gone.png"), "x"])).err).toBe(`wb: no file at ${join(dir, "gone.png")}\n`);
		expect((await wb(["add", "x", "--image", file])).err).toContain("each --image needs its --caption");
	});

	test("goals, rulings, links, trackers, projects, import and export", async () => {
		expect((await wb(["goal", "add", "Ship it", "--due", "2026-12-31"])).out).toContain("Ship it");
		expect((await wb(["goals"])).out).toContain("Ship it");
		const goaled = await wb(["add", "Serves a goal", "--goal", "Ship it"]);
		expect(goaled.code).toBe(0);
		expect((await wb(["show", goaled.out.trim()])).out).toContain("Ship it");
		expect((await wb(["rule", "Always", "ask", "once"])).out).toMatch(/^#\d+\n$/);
		expect((await wb(["rulings"])).out).toContain("Always ask once");
		expect((await wb(["link", "Docs", "https://example.com/docs"])).out).toMatch(/^#\d+\n$/);
		expect((await wb(["links"])).out).toContain("https://example.com/docs");
		expect((await wb(["tracker", "add", "builds", "Builds"])).out).toContain("tracker cli/builds added");
		expect((await wb(["track", "builds", "3/5"])).out).toContain("3/5");
		expect((await wb(["trackers"])).out).toContain("cli/builds");
		expect((await wb(["projects"])).out).toContain(proj);
		expect((await wb(["project", "second", join(dir, "second"), "Second"])).out).toBe(`project second → ${join(dir, "second")}\n`);
		const file = join(dir, "import.json");
		writeFileSync(file, JSON.stringify([{ title: "Imported one" }, { title: "Imported two", kind: "idea" }]));
		expect((await wb(["import", file])).out).toBe("imported 2 items into cli\n");
		const exported = await wb(["export"]);
		expect(exported.code).toBe(0);
		const exportLines = exported.out.trimEnd().split("\n");
		expect(JSON.parse(exportLines[0])).toMatchObject({ workbench: "export", format: 2 });
		expect(exported.out).toContain("Imported two");
		expect(exportLines.at(-1)).toMatch(/^\{"end":/);
		// The helper's tests above may have made a vault on this board: either way it's the board's own line.
		expect((await wb(["vault"])).out).toMatch(/^(no vault yet|vault set up)/);
		expect((await wb(["devices"])).out).toContain("wb commands");
		expect((await wb(["guide"])).out).toContain("Konstantinos");
	});

	test("wb help is the board's, with what needs a computer; those commands say so", async () => {
		const help = await wb(["help"]);
		expect(help.out).toContain(`The board is in the cloud: ${BASE}`);
		expect(help.out).toContain("wb ls [--mine | --agents]");
		expect(help.out).toContain("wb sync on <url>");
		expect(help.out).not.toContain("wb day ");
		expect(help.out).not.toContain("--day-pages");
		expect(help.out).toMatch(/need this computer/);
		expect((await wb(["ls", "--help"])).out).toContain("wb ls [--mine");
		// run, runs, stop and serve go to the computer helper (its tests above).
		for (const cmd of ["backup", "backups"]) {
			const r = await wb([cmd, "x"]);
			expect(r.code).toBe(1);
			expect(r.err).toContain(`the board is in the cloud (${BASE})`);
		}
		// integrate reads the folder here, and the projects and your name from the cloud board.
		const outside = join(dir, "not-on-the-board");
		mkdirSync(join(outside, ".git"), { recursive: true });
		const guide = await wb(["integrate", outside]);
		expect(guide.code).toBe(0);
		expect(guide.out).toContain(`- Folder: ${outside}`);
		expect(guide.out).toContain("- On the board: no");
		expect(guide.out).toContain("<!-- workbench rules v");
	});

	test("jobs: wb job run runs here and reports to the cloud board, under this computer's device; the API takes the token's", async () => {
		type J = { id: number; title: string; status: string; exit_code: number | null; note: string; device: string };
		const ran = await wb(["job", "run", "Cloud build", "--", "sh", "-c", "echo 2/4; exit 3"]);
		expect(ran).toMatchObject({ code: 3, out: "2/4\n", err: "" });
		const made = await api("/api/jobs", { method: "POST", body: JSON.stringify({ title: "Posted with the token" }) }, cfgToken);
		expect(made.status).toBe(201);
		const posted = (await made.json()) as J;
		expect(posted.device).toBe("wb commands");
		const v = (await (await api("/api/jobs")).json()) as { devices: { device: string; running: J[]; recent: J[] }[]; counts: { running: number } };
		const mine = v.devices.find((d) => d.device === "wb commands")!;
		expect(mine.running.map((j) => j.title)).toEqual(["Posted with the token"]);
		expect(mine.recent.find((j) => j.title === "Cloud build")).toMatchObject({ status: "failed", exit_code: 3, note: "2/4" });
		const listed = await wb(["jobs"]);
		expect(listed.out).toContain("wb commands — 1 running");
		expect((await wb(["job", "done", String(posted.id)])).code).toBe(0);
		expect(((await (await api(`/api/jobs/${posted.id}`)).json()) as J).status).toBe("done");
	});

	test("a project this computer keeps in another folder: wb project folder sets it, wb finds the project there, other computers say theirs", async () => {
		// The board's folder is another computer's (the PC's home); this one keeps its copy elsewhere.
		const board = "/home/someone-else/Projects/far-proj";
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "far", name: "Far", path: board }) })).status).toBe(201);
		const here = join(dir, "laptop", "far-proj");
		mkdirSync(join(here, "src"), { recursive: true });
		// Before anything is set: the list, and one project, without a project called "folder" made on the way.
		const list = await wb(["project", "folder"]);
		expect(list).toMatchObject({ code: 0, err: "" });
		expect(list.out).toContain("far ");
		expect(list.out).toContain("wb project folder <slug> <path> sets one by hand");
		const one = await wb(["project", "folder", "far"]);
		expect(one).toMatchObject({ code: 0, err: "" });
		expect(one.out).toContain("far on this computer: not found here yet");
		expect(one.out).toContain(`the board's folder: ${board}`);
		const unknown = await wb(["project", "folder", "akolouthies-nowhere"]);
		expect(unknown.code).toBe(1);
		expect(unknown.err).toContain('unknown project "akolouthies-nowhere"');
		const slugs = async () => ((await (await api("/api/projects")).json()) as { slug: string }[]).map((p) => p.slug);
		expect(await slugs()).not.toContain("folder");
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "folder", name: "Folder", path: "/x" }) })).status).toBe(400);
		expect(await slugs()).not.toContain("folder");
		const notYet = await wb(["add", "Before its folder is known"], { cwd: join(here, "src") });
		expect(notYet.code).toBe(1);
		expect(notYet.err).toContain("not inside a known project");

		const set = await wb(["project", "folder", "far", "far-proj"], { cwd: join(dir, "laptop") });
		expect(set).toMatchObject({ code: 0, err: "", out: `far is in ${here} on this computer\n` });
		const device = readSync()!.device;
		const mine = (await (await api("/api/projects", {}, cfgToken)).json()) as { slug: string; here: string }[];
		expect(mine.find((p) => p.slug === "far")?.here).toBe(here);
		// Another device asks: it has no folder set for it.
		expect(((await (await api("/api/projects")).json()) as { slug: string; here: string }[]).find((p) => p.slug === "far")?.here).toBe("");

		const added = await wb(["add", "From this computer's copy"], { cwd: join(here, "src") });
		expect(added).toMatchObject({ code: 0, err: "" });
		const item = (await (await api(`/api/items/${added.out.trim().slice(3)}`)).json()) as { project: string };
		expect(item.project).toBe("far");

		// Another computer's helper says where it found it (and its remote, which the board keeps).
		const other = (await (await api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name: "The PC" }) }, "")).json()) as { token: string; device: { id: string } };
		const hello = { name: "The PC", version: "0.8.0", folders: [board], found: [{ slug: "far", folder: board, how: "same" }], remotes: { far: "git@github.com:me/far.git" } };
		const polled = await fetch(`${BASE}/api/helper/poll`, { method: "POST", headers: { authorization: `Bearer ${other.token}`, "content-type": "application/json" }, body: JSON.stringify({ hello, wait: 0 }) });
		expect(polled.status).toBe(200);
		expect(((await (await api("/api/projects")).json()) as { slug: string; remote: string }[]).find((p) => p.slug === "far")?.remote).toBe("github.com/me/far");
		const shown = await wb(["project", "folder", "far"]);
		expect(shown.out).toContain(`far on this computer: ${here}  (set by hand)`);
		expect(shown.out).toContain(`on The PC: ${board}  (the board's folder)`);

		// Set from the board's page for this computer, by its device: taken away, it finds its own again.
		const cleared = await api("/api/projects/far/folder", { method: "PUT", body: JSON.stringify({ device, path: "" }) });
		expect(cleared.status).toBe(200);
		expect(((await (await api("/api/projects", {}, cfgToken)).json()) as { slug: string; here: string }[]).find((p) => p.slug === "far")?.here).toBe("");
		expect((await api("/api/projects/far/folder", { method: "PUT", body: JSON.stringify({ device: "nope", path: "/x" }) })).status).toBe(400);
		expect((await wb(["project", "folder", "far", "--clear"])).out).toBe("far: this computer finds its own folder again\n");
		await api(`/api/devices/${other.device.id}`, { method: "DELETE", body: "{}" });
	});

	test("a cloud board whose code doesn't know wb project folder yet is never sent it", async () => {
		// An older Worker (or one inside the minutes a busy board keeps its old code after a deploy): its ping says no
		// "cli" commands. It would read `wb project folder x` as a project called "folder".
		const sent: string[] = [];
		const old = Bun.serve({
			port: 0,
			fetch: (req) => {
				const path = new URL(req.url).pathname;
				sent.push(path);
				if (path === "/api/ping") return Response.json({ app: "workbench", version: "0.7.3", cloud: true, sync: 1, claimed: true });
				return Response.json({ lines: [["out", "project folder → x"]], code: 0, writes: {} });
			},
		});
		const db = join(dir, "old-cloud", "workbench.db");
		mkdirSync(join(dir, "old-cloud"), { recursive: true });
		writeFileSync(`${db}.sync.json`, JSON.stringify({ url: `http://127.0.0.1:${old.port}`, token: "t", device: "d", since: new Date().toISOString() }));
		try {
			for (const args of [["project", "folder"], ["project", "folder", "akolouthies"], ["project", "folder", "far", "/x"]]) {
				const r = await wb(args, { env: { WB_DB: db } });
				expect(r.code).toBe(1);
				expect(r.err).toContain("the cloud board doesn't know wb project folder yet");
			}
			expect(sent.filter((p) => p !== "/api/ping")).toEqual([]);
		} finally {
			old.stop(true);
		}
		// The real one knows it.
		expect(((await (await api("/api/ping")).json()) as { cli: string[] }).cli).toContain("project folder");
	});

	test("everything went to the cloud board, nothing to this computer's", async () => {
		const local = open(DB_PATH);
		expect(listItems(local, { status: [] }).map((i) => i.title).filter((t) => /phone-side|Imported|picture|Serves a goal/.test(t))).toEqual([]);
		local.close();
		const titles = ((await (await api("/api/items?project=cli&status=todo,doing,waiting,done,dropped")).json()) as { title: string }[]).map((i) => i.title);
		expect(titles).toContain("Imported two");
	});

	test("the call takes only a device token in a header, never from a page, and not too much", async () => {
		const body = JSON.stringify({ args: ["ls"], options: {}, cwd: proj, author: "kostas", tty: false, port: 4400, files: {} });
		const ok = await api("/api/sync/cli", { method: "POST", body }, cfgToken);
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as { code: number }).code).toBe(0);
		expect((await api("/api/sync/cli", { method: "POST", body, headers: { origin: BASE } }, cfgToken)).status).toBe(403);
		expect((await api("/api/sync/cli", { method: "POST", body }, "")).status).toBe(401);
		expect((await api("/api/sync/cli", { method: "POST", body: "{}" }, cfgToken)).status).toBe(400);
		const huge = JSON.stringify({ args: ["ls"], options: {}, files: { x: { b64: "A".repeat(17 * 1024 * 1024) } } });
		expect((await api("/api/sync/cli", { method: "POST", body: huge }, cfgToken)).status).toBe(413);
		// What needs a computer isn't run by the board even if asked straight.
		const run = await api("/api/sync/cli", { method: "POST", body: JSON.stringify({ args: ["run", "x"], options: {} }) }, cfgToken);
		expect(((await run.json()) as { code: number; lines: string[][] }).code).toBe(1);
	});

	test("wb run by Codex signs as the agent, wb tidy --authors re-signs what one wrote as the owner, and a job says which agent", async () => {
		// Codex: nothing says WB_AUTHOR there, only its own variable.
		const codex = { env: { WB_AUTHOR: "", CODEX_THREAD_ID: "01a2" } };
		const signed = async (ref: string) => {
			const { notes } = (await (await api(`/api/items/${ref.slice(3)}`)).json()) as { notes: { author: string }[] };
			return notes.map((n) => n.author);
		};
		const now = (await wb(["add", "By Codex, known"], codex)).out.trim();
		expect(await signed(now)).toEqual(["agent"]);
		expect((await wb(["run", now], codex)).err).toContain("agents don't start agents");
		// As it was before: the same agent, taken for the owner.
		const then = (await wb(["add", "By Codex, taken for the owner"])).out.trim();
		await wb(["start", then, "--branch", "codex/old-work"]);
		expect(await signed(then)).toEqual(["kostas", "kostas"]);
		expect((await wb(["tidy", "--authors"])).out).toContain(`${then}  status: todo → doing · branch: — → codex/old-work`);
		expect(await signed(then)).toEqual(["kostas", "kostas"]);
		expect((await wb(["tidy", "--authors", "--yes"])).out).toContain('Now signed "agent"');
		expect(await signed(then)).toEqual(["agent", "agent"]);

		expect((await wb(["job", "run", "Codex builds", "--", "true"], codex)).code).toBe(0);
		expect((await wb(["job", "start", "Codex watches"], codex)).code).toBe(0);
		const { devices } = (await (await api("/api/jobs")).json()) as { devices: { running: { title: string; by: string }[]; recent: { title: string; by: string }[] }[] };
		const by = Object.fromEntries(devices.flatMap((d) => [...d.running, ...d.recent]).map((j) => [j.title, j.by]));
		expect(by).toMatchObject({ "Codex builds": "Codex", "Codex watches": "Codex" });
	});
});

describe("data sources (live data in reports)", () => {
	// An API that wants a secret header, standing in for the one a report reads.
	const seen: (string | null)[] = [];
	const apiServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) => {
			seen.push(req.headers.get("authorization") ?? req.headers.get("x-key"));
			return Response.json({ path: new URL(req.url).pathname });
		},
	});
	const base = `http://127.0.0.1:${apiServer.port}/v1`;
	afterAll(() => apiServer.stop(true));
	const call = (id: number, auth: string, name = "feed") =>
		api(`/api/reports/${id}/fetch`, { method: "POST", body: JSON.stringify({ name, path: "/things" }) }, auth).then((r) => r.json()) as Promise<{ ok: boolean; json?: unknown; error?: string }>;

	test("a source added on this computer goes up sealed again with the cloud board's key, works there, and comes back down working", async () => {
		const db = open();
		upsertProject(db, { slug: "live", name: "Live", path: join(dir, "live") });
		addSource(db, { project: "live", name: "feed", base_url: base, write: false, headers: { Authorization: "Bearer from-this-computer" } });
		const report = publishReport(db, { project: "live", name: "live", html: "<title>Live</title>" });
		db.close();

		const { cfg } = await syncOn(BASE, { key: KEY, name: "Sources", replace: true });
		const rows = (await (await api("/api/sync/rows?table=sources", {}, cfg.token)).json()) as { rows: unknown[][] };
		expect(JSON.stringify(rows)).toContain('"c1.');
		expect(await call(report.id, cfg.token)).toMatchObject({ ok: true, json: { path: "/v1/things" } });
		expect(seen.at(-1)).toBe("Bearer from-this-computer");
		// Already sealed for the cloud board: nothing is left to do.
		expect((await (await api("/api/sync/sources/reseal", { method: "POST", body: JSON.stringify({ key: Buffer.alloc(32).toString("base64") }) }, cfg.token)).json()) as object).toEqual({ resealed: [], failed: [] });
		// Never from a page.
		expect((await api("/api/sync/sources/export", { method: "POST", body: "{}", headers: { origin: BASE } }, cfg.token)).status).toBe(403);

		await syncOff();
		const back = open(DB_PATH);
		expect(await sourceFetch(back, report.id, "feed", "/again")).toMatchObject({ ok: true, json: { path: "/v1/again" } });
		back.close();
		expect(seen.at(-1)).toBe("Bearer from-this-computer");
	});

	test("wb source add while syncing: its {env:…} is filled in here, the cloud board seals it", async () => {
		const { cfg } = await syncOn(BASE, { key: KEY, name: "Add" });
		mkdirSync(join(dir, "live"), { recursive: true });
		const p = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "src", "wb.ts"), "source", "add", "other", base, "--header", "X-Key: {env:TEST_KEY}"], {
			cwd: join(dir, "live"),
			env: { ...process.env, WB_AUTHOR: "kostas", CLAUDECODE: "", TEST_KEY: "typed-nowhere" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		expect({ code, err }).toEqual({ code: 0, err: "" });
		expect(out).toContain("source other added in live");
		expect(out).not.toContain("typed-nowhere");
		const reports = (await (await api("/api/reports?project=live", {}, cfg.token)).json()) as { id: number }[];
		expect(await call(reports[0].id, cfg.token, "other")).toMatchObject({ ok: true });
		expect(seen.at(-1)).toBe("typed-nowhere");
		await syncOff({ keepLocal: true });
	});
});

describe("the export, streamed from the cloud board", () => {
	const proj = join(dir, "exp");
	const wbBin = join(import.meta.dir, "..", "..", "src", "wb.ts");
	const wb = async (args: string[], stdout?: string) => {
		const p = Bun.spawn(["bun", wbBin, ...args], {
			cwd: proj,
			env: { ...process.env, WB_AUTHOR: "kostas", CLAUDECODE: "" },
			stdout: stdout ? Bun.file(stdout) : "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([stdout ? Promise.resolve("") : new Response(p.stdout as ReadableStream).text(), new Response(p.stderr).text(), p.exited]);
		return { out, err, code };
	};
	const sha = (s: string) => createHash("sha256").update(s).digest("hex");
	const cloudCounts = async (t: string) => Object.fromEntries(((await (await api("/api/sync/tables", {}, t)).json()) as { name: string; rows: number }[]).map((x) => [x.name, x.rows]));
	let cfgToken = "";
	// Five versions of a page over a million characters each (with their report_parts), and 1100 items: more than one
	// page of rows holds (2 MB, or 1000 rows), so the Durable Object reads them a page at a time as the body goes out.
	const pages = [1, 2, 3, 4, 5].map((n) => `<!doctype html><title>Big</title><p>version ${n}</p>${String(n).repeat(1_300_000)}`);

	beforeAll(async () => {
		mkdirSync(proj, { recursive: true });
		cfgToken = (await syncOn(BASE, { key: KEY, name: "Export" })).cfg.token;
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "exp", name: "Exp", path: proj }) }, cfgToken)).status).toBe(201);
	});
	afterAll(async () => {
		await syncOff({ keepLocal: true });
	});

	test("wb export pages through a board bigger than a page, and it imports whole; wb import puts it back up", async () => {
		const items = join(dir, "many.json");
		writeFileSync(items, JSON.stringify(Array.from({ length: 1100 }, (_, i) => ({ title: `Many ${i}` }))));
		expect((await wb(["import", items])).out).toBe("imported 1100 items into exp\n");
		const page = join(dir, "big.html");
		for (const html of pages) {
			writeFileSync(page, html);
			expect((await wb(["report", page, "--name", "big", "--icon", "📦"])).code).toBe(0);
		}
		const file = join(dir, "board.jsonl");
		const done = await wb(["export"], file);
		expect({ code: done.code, err: done.err }).toEqual({ code: 0, err: "" });
		const text = readFileSync(file, "utf8");
		const lines = text.trimEnd().split("\n");
		const end = JSON.parse(lines.at(-1)!).end.rows as Record<string, number>;
		const before = await cloudCounts(cfgToken);
		for (const [t, n] of Object.entries(end)) expect([t, n]).toEqual([t, before[t]]);
		expect(end.items).toBeGreaterThan(1100);
		expect(end.report_parts).toBeGreaterThanOrEqual(5);

		// Into a new board on this computer, read line by line: the same rows, the same pages.
		const into = open(join(dir, "imported.db"));
		const r = await importExport(text.trimEnd().split("\n"), localTarget(into), { schema: into });
		expect(r.left).toEqual([]);
		for (const [t, n] of Object.entries(end)) expect([t, r.rows[t] ?? 0]).toEqual([t, n]);
		const big = (into.query("SELECT id FROM reports WHERE project = 'exp' AND name = 'big'").get() as { id: number }).id;
		expect([1, 2, 3, 4, 5].map((n) => sha(reportHtml(into, big, n)!.html))).toEqual(pages.map(sha));
		into.close();

		// Back up to the cloud board: it has items, so only with --replace.
		const refused = await wb(["import", file]);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("wb import --replace");
		const back = await wb(["import", file, "--replace"]);
		expect({ code: back.code, err: back.err }).toEqual({ code: 0, err: "" });
		expect(back.out).toContain(`${end.items} items`);
		const after = await cloudCounts(cfgToken);
		for (const [t, n] of Object.entries(end)) expect([t, after[t]]).toEqual([t, n]);
		expect(await (await api(`/r/${big}`, {}, cfgToken)).text()).toContain("version 5");
	}, 60e3);
});

// A `wb mcp` session, and the local server, that were already running when `wb sync on` (or off) ran: the session
// follows the board at its next call, without a new initialize; the server exits so its launcher starts it again.
describe("processes started before the board moved", () => {
	const ROOT = join(import.meta.dir, "..", "..");
	const env = { ...process.env, WB_PORT: "0", WB_RUNS_SCOPE: "0", WB_HELPER_ASK: "0", CLAUDE_CONFIG_DIR: join(dir, "follows-claude"), CLAUDECODE: "" };
	const lines = (stream: ReadableStream<Uint8Array>, into: string[]) =>
		(async () => {
			let buf = "";
			for await (const chunk of stream) {
				buf += new TextDecoder().decode(chunk);
				for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
					into.push(buf.slice(0, nl));
					buf = buf.slice(nl + 1);
				}
			}
		})();
	const until = async (what: string, f: () => boolean, ms = 10e3) => {
		for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (f()) return;
		throw new Error(`timed out waiting for ${what}`);
	};
	const server = async (says: string) => {
		const out: string[] = [];
		const p = Bun.spawn(["bun", join(ROOT, "src", "server.ts")], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
		helpers.push(p);
		lines(p.stdout as ReadableStream<Uint8Array>, out);
		await until(`the server to say "${says}"`, () => out.some((l) => l.includes(says)), 15e3);
		return { p, out };
	};
	/** The process exits with the board-moved code, within about 5 s (it looks every 2 s). */
	const exitsMoved = async (p: ReturnType<typeof Bun.spawn>) => {
		const t = Date.now();
		const code = await Promise.race([p.exited, Bun.sleep(6000).then(() => "still running")]);
		expect(code).toBe(75);
		expect(Date.now() - t).toBeLessThan(6000);
	};

	test("wb mcp answers from the board where it is now, call by call, and the server restarts for it", async () => {
		expect(readSync()).toBeNull();
		const db = open();
		upsertProject(db, { slug: "follows", name: "Follows", path: join(dir, "follows") });
		addItem(db, { project: "follows", title: "switchboard on this computer" }, "kostas");
		db.close();
		// The cloud board has an item of its own (so this computer's board doesn't go up when sync goes on).
		const own = ((await (await api("/api/sync/claim", { method: "POST", body: JSON.stringify({ key: KEY, name: "Follows setup" }) }, "")).json()) as { token: string }).token;
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "follows", name: "Follows", path: join(dir, "follows") }) }, own)).status).toBeLessThan(500);
		expect((await api("/api/items", { method: "POST", body: JSON.stringify({ project: "follows", title: "switchboard in the cloud" }) }, own)).status).toBe(201);

		const mcp = Bun.spawn(["bun", join(ROOT, "src", "wb.ts"), "mcp"], { cwd: dir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		helpers.push(mcp);
		const out: string[] = [];
		const err: string[] = [];
		lines(mcp.stdout as ReadableStream<Uint8Array>, out);
		lines(mcp.stderr as ReadableStream<Uint8Array>, err);
		let next = 1;
		const rpc = async (method: string, params: Record<string, unknown>) => {
			const id = next++;
			mcp.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			mcp.stdin!.flush();
			let reply: { result?: { protocolVersion?: string; content?: { text: string }[] }; error?: unknown } | undefined;
			await until(`the answer to ${method} #${id}`, () => {
				const line = out.find((l) => l.includes(`"id":${id},`) || l.endsWith(`"id":${id}}`));
				if (line) reply = JSON.parse(line);
				return !!reply;
			}, 20e3);
			return reply!;
		};
		const board = async () => {
			const r = await rpc("tools/call", { name: "list_items", arguments: { project: "*", q: "switchboard", status: "all" } });
			expect(r.error).toBeUndefined();
			const text = JSON.stringify(r.result);
			return text.includes("switchboard in the cloud") ? (text.includes("on this computer") ? "both" : "cloud") : text.includes("on this computer") ? "here" : "neither";
		};

		expect((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result?.protocolVersion).toBe("2025-06-18");
		mcp.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		expect(await board()).toBe("here");
		const local = await server("workbench on http");

		// wb sync on: the next call reaches the cloud board, as the revision initialize agreed.
		expect((await syncOn(BASE, { key: KEY, name: "Follows" })).uploaded).toBe(false);
		expect(await board()).toBe("cloud");
		expect(err.join("\n")).toContain(`the board is in the cloud now (${BASE})`);
		await exitsMoved(local.p);
		expect(local.out.join("\n")).toContain("the board moved to the cloud");

		// wb sync off: this computer's board answers again, and the server that said the board moved restarts too.
		const moved = await server("the board is in the cloud");
		await syncOff({ keepLocal: true });
		expect(await board()).toBe("here");
		expect(err.join("\n")).toContain("the board is back on this computer");
		await exitsMoved(moved.p);

		mcp.stdin!.end();
		expect(await mcp.exited).toBe(0);
	}, 90e3);
});

/* ---------- Live updates (src/pulse.ts) on the cloud board ---------- */

describe("live updates", () => {
	/** A page's socket with a device's token (a browser sends its cookie; a tool its token). */
	function page(auth: string) {
		const got: any[] = [];
		const waiters: { want: (m: any) => boolean; done: (m: any) => void }[] = [];
		const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/live`, { headers: { authorization: `Bearer ${auth}` } } as unknown as string[]);
		ws.onmessage = (e) => {
			if (e.data === "pong") return;
			const m = JSON.parse(String(e.data));
			got.push(m);
			for (const w of [...waiters]) if (w.want(m)) { waiters.splice(waiters.indexOf(w), 1); w.done(m); }
		};
		const opened = new Promise<boolean>((ok) => { ws.onopen = () => ok(true); ws.onclose = () => ok(false); ws.onerror = () => ok(false); });
		const next = (want: (m: any) => boolean, ms = 3000) =>
			new Promise<any>((ok, no) => {
				waiters.push({ want, done: ok });
				setTimeout(() => no(new Error(`nothing matching within ${ms} ms; got ${JSON.stringify(got)}`)), ms);
			});
		return { ws, got, opened, next };
	}

	test("an answer on one device shows on another's page within a second or two; who has it open", async () => {
		expect((await api("/api/orgs", { method: "POST", body: JSON.stringify({ name: "Live Press" }) })).status).toBe(201);
		expect((await api("/api/projects", { method: "POST", body: JSON.stringify({ slug: "livep", name: "Live", path: "" }) })).status).toBe(201);
		expect((await api("/api/projects/livep", { method: "PATCH", body: JSON.stringify({ org: "live-press" }) })).status).toBe(200);
		const made = (await (await api("/api/devices/pairing", { method: "POST", body: JSON.stringify({ name: "Ana", orgs: ["live-press"] }) })).json()) as { pairing: { code: string } };
		const paired = await api("/api/pair", { method: "POST", body: JSON.stringify({ code: made.pairing.code, name: "Ana's phone" }) }, "");
		const ana = /wb_device=([\w-]+)/.exec(paired.headers.get("set-cookie") ?? "")![1];
		const item = (await (await api("/api/items", { method: "POST", body: JSON.stringify({ project: "livep", title: "Pick one", kind: "decision", owner: "kostas", options: ["A", "B"] }) })).json()) as { id: number };

		const mine = page(token);
		const hers = page(ana);
		expect([await mine.opened, await hers.opened]).toEqual([true, true]);
		// Ana opens the decision: the owner's page is told.
		const seen = mine.next((m) => m.t === "presence" && m.open[item.id]);
		hers.ws.send(JSON.stringify({ t: "open", item: item.id }));
		expect((await seen).open[item.id]).toEqual(["Ana"]);
		// She answers it on her phone: the owner's page hears at once.
		const t0 = Date.now();
		const changed = mine.next((m) => m.t === "changed", 2000);
		expect((await api(`/api/items/${item.id}/answer`, { method: "POST", body: JSON.stringify({ answer: "A" }) }, ana)).status).toBe(200);
		await changed;
		expect(Date.now() - t0).toBeLessThan(2000);
		// She closes it: gone from the owner's page.
		const left = mine.next((m) => m.t === "presence" && !m.open[item.id]);
		hers.ws.close();
		await left;
		mine.ws.close();
	});
});

// Exercise workerd's real binding limit. One common completion time forces
// every page to use id as its tiebreaker, including across batch boundaries.
test("large-board Agents, Today and Catch up retain order, pictures and member scope", async () => {
	const post = async (path: string, value: unknown, auth = token) => {
		const r = await api(path, { method: "POST", body: JSON.stringify(value) }, auth);
		if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
		return r;
	};
	token = ((await (await post("/api/sync/claim", { key: KEY, name: "Scale test" }, "")).json()) as { token: string }).token;
	const rows = (table: string, columns: string[], rows: unknown[][]) => post("/api/sync/rows", { table, columns, rows });
	await post("/api/orgs", { name: "Scale team" });
	const slugs = Array.from({ length: 6 }, (_, i) => `scale-${i}`);
	await rows("projects", ["slug", "name", "path", "org"], slugs.map((s, i) => [s, s, "/tmp/" + s, i < 3 ? "scale-team" : ""]));
	const made = await (await post("/api/devices/pairing", { name: "Taylor", orgs: ["scale-team"] })).json() as { pairing: { code: string } };
	const pair = await post("/api/pair", { code: made.pairing.code, name: "Test phone" }, "");
	const member = /wb_device=([\w-]+)/.exec(pair.headers.get("set-cookie") ?? "")![1];
	const at = new Date().toISOString().slice(0, 19).replace("T", " ");
	const base = 1_000_000;
	const project = (n: number) => slugs[(n - base) % 6];
	const all: number[] = [];
	for (const size of [100, 101, 500, 767, 820]) {
		const ids = Array.from({ length: size - all.length }, (_, i) => base + all.length + i);
		await rows("items", ["id", "project", "title", "ref", "status", "done_at"],
			ids.map((n) => [n, project(n), "Item " + n, "scale" + n, "done", at]));
		await rows("notes", ["item_id", "author", "text", "at"], ids.map((n) => [n, "agent", "Finished " + n, at]));
		await rows("images", ["item_id", "caption", "type", "size", "data"], ids.map((n) => [n, "Image " + n, "image/png", 1, { b64: "AA==" }]));
		all.push(...ids);
		for (const auth of [token, member]) {
			const expected = all.filter((n) => auth === token || slugs.indexOf(project(n)) < 3).reverse();
			for (const path of ["/api/agents?project=*", "/api/today", "/api/catchup"]) {
				const response = await api(path, {}, auth);
				if (!response.ok) throw new Error(`${path} at ${size}: ${response.status} ${await response.text()}`);
				type Entry = { item?: { id: number }; id?: number; pics: { caption: string }[]; note: string };
				const data = await response.json() as { finished?: Entry[]; counts?: { finished: number }; done: Entry[] };
				const entries = data.finished ?? data.done;
				if (data.counts) expect(data.counts.finished).toBe(entries.length);
				const matched = entries.filter((x) => (x.item?.id ?? x.id!) >= base);
				expect(matched.map((x) => [x.item?.id ?? x.id, x.note, x.pics.map((p) => p.caption)])).toEqual(
					expected.map((n) => [n, "Finished " + n, ["Image " + n]]));
			}
		}
	}
	await rows("items", ["id", "project", "title", "ref", "owner", "status", "updated_at", "alive_at"],
		[1, 6, 23 * 60, 25 * 60].map((minutes, i) => {
			const seen = new Date(Date.now() - minutes * 60e3).toISOString().slice(0, 19).replace("T", " ");
			return [base + 1000 + i, slugs[0], String(minutes), "activity" + i, "agent", "doing", seen, seen];
		}));
	for (const auth of [token, member]) {
		const view = await (await api("/api/agents?project=" + slugs[0], {}, auth)).json() as { counts: Record<string, number> };
		expect(view.counts).toMatchObject({ running: 1, quiet: 2, stuck: 1 });
	}
	const overview = await (await post("/mcp", { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "project_overview", arguments: { project: slugs[0] } } })).text();
	expect(overview).toContain("## Git");
	expect(overview).not.toContain("Bun is not defined");
	expect(overview).toContain("No computer is online");
}, 60e3);
