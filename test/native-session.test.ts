import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopItems, NativeSession } from "../scripts/native-session";
import { addItem, addProject, open, type Item, type Project } from "../src/db";
import { syncFile } from "../src/sync";

const folder = () => mkdtempSync(join(process.env.WB_TEST_DIR!, "session-"));
type Message = Record<string, unknown>;

test("a live window starts its own board, edits a full item and notices another client's change", async () => {
	const home = folder();
	const path = join(home, "live.db");
	const db = open(path);
	addProject(db, { slug: "demo", name: "Demo", path: home });
	const id = addItem(db, { project: "demo", title: "Complete", body: "Closed details", status: "done" });
	db.close();
	const port = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const url = `http://127.0.0.1:${port.port}`;
	port.stop(true);
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), {
		WB_APP_DB: path, WB_DB: join(home, "unused.db"), WB_APP_URL: url,
		HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, XDG_RUNTIME_DIR: home, PATH: process.env.PATH,
	});
	try {
		await session.start();
		expect(out).toMatchObject([{ type: "board", cloud: false, person: expect.any(String),
			items: [{ id, status: "done" }], projects: [{ slug: "demo" }] }]);
		expect((out[0].items as object[])[0]).not.toHaveProperty("body");
		await session.dispatch({ op: "api", tag: "details", path: `/api/items/${id}`, method: "GET" });
		expect(out.at(-1)).toMatchObject({ type: "reply", tag: "details", data: { body: "Closed details" } });
		await session.dispatch({ op: "api", tag: "edit", path: `/api/items/${id}`, method: "PATCH", body: { title: "Edited" } });
		expect(out).toContainEqual(expect.objectContaining({ type: "reply", tag: "edit", ok: true }));
		expect(out.at(-1)).toMatchObject({ type: "board", items: [{ id, title: "Edited" }] });
		const res = await fetch(url + "/api/items/" + id, {
			method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Elsewhere" }),
		});
		expect(res.ok).toBe(true);
		for (let i = 0; i < 40 && !JSON.stringify(out.at(-1)).includes("Elsewhere"); i++) await Bun.sleep(50);
		expect(out.at(-1)).toMatchObject({ type: "board", items: [{ id, title: "Elsewhere" }] });
		expect(existsSync(join(home, "unused.db"))).toBe(false);
	} finally {
		session.close();
	}
}, 12000);

test("never writes to an unrelated localhost server or sends inherited cloud credentials to an override", async () => {
	const path = join(folder(), "isolated.db");
	let writes = 0;
	let auth = "";
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(req) {
			auth ||= req.headers.get("authorization") || "";
			if (req.method !== "GET") writes++;
			return Response.json({ app: "workbench", db: path + ".another" });
		},
	});
	writeFileSync(syncFile(path), JSON.stringify({ url: server.url.origin, token: "secret" }));
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), { WB_DB: path, WB_APP_URL: server.url.origin });
	try {
		await session.dispatch({ op: "api", tag: "create", method: "POST", path: "/api/items", body: {} });
		expect(out).toMatchObject([{ tag: "create", ok: false, error: expect.stringContaining("database") }]);
		expect(writes).toBe(0);
		expect(auth).toBe("");
		expect(() => new NativeSession(() => {}, { WB_DB: path, WB_APP_URL: "http://example.org" })).toThrow("local");
	} finally {
		session.close();
		server.stop(true);
	}
});

test("a paired session keeps device scope, handles images, coalesces refresh and recovers after failure", async () => {
	const path = join(folder(), "paired.db");
	let failed = false;
	let delta = false;
	let reads = 0;
	let conditional = 0;
	let pending = false;
	let overlap = false;
	let unexpected = false;
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/api/ping") return Response.json({ app: "workbench", moved: url.origin });
			if (req.headers.get("authorization") !== "Bearer test-only") return new Response(null, { status: 403 });
			if (failed) return Response.json({ error: "offline" }, { status: 503 });
			if (url.pathname === "/api/items") {
				if (pending) overlap = true;
				pending = true;
				reads++;
				await Bun.sleep(10);
				pending = false;
				if (delta && req.headers.get("x-wb-delta") === '"one"')
					return Response.json({ set: [[3, { id: 3 }]], del: [], order: [3, 2] }, { headers: { "x-wb-delta": "1", etag: '"two"' } });
				if (req.headers.get("if-none-match") === '"one"') {
					conditional++;
					return new Response(null, { status: 304 });
				}
				return Response.json([{ id: 2, title: "Εργασία", owner: "agent" }], { headers: { etag: '"one"' } });
			}
			if (url.pathname === "/api/devices") return Response.json({ you: { person: "member", owner: false }, pairing: { code: "private" } });
			if (url.pathname === "/api/goals") return Response.json([]);
			if (url.pathname === "/api/orgs") return Response.json([{ slug: "team", name: "Team" }]);
			if (url.pathname === "/api/projects") return Response.json([{ slug: "visible" }]);
			if (url.pathname === "/api/images/5" || url.pathname === "/api/projects/visible/logo") return new Response("abc", { headers: { "content-type": "image/png" } });
			if (url.pathname === "/api/redirect") return Response.redirect(url.origin + "/api/unexpected");
			unexpected = true;
			return Response.json({});
		},
	});
	const env = { WB_DB: path, WB_PORT: String(server.port) };
	writeFileSync(syncFile(path), JSON.stringify({ url: server.url.origin, token: "test-only" }));
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), env);
	try {
		await Promise.all([session.refresh(), session.refresh(), session.refresh()]);
		expect(overlap).toBe(false);
		expect(reads).toBe(2);
		expect(conditional).toBe(1);
		expect(out).toEqual([{ type: "board", items: [{ id: 2, title: "Εργασία", owner: "agent", deferred: false, mine: false }],
			projects: [{ slug: "visible" }], goals: [], orgs: [{ slug: "team", name: "Team" }], people: [], cloud: true, person: "member", member: true }]);
		await session.dispatch({ op: "logo", slug: "visible", tag: "nav:logo:1" });
		expect(out.at(-1)).toMatchObject({ ok: true, data: "YWJj" });
		await session.dispatch({ op: "logo", slug: "private", tag: "nav:logo:2" });
		expect(out.at(-1)).toMatchObject({ ok: false });
		expect(unexpected).toBe(false);
		delta = true;
		await session.refresh();
		expect(out.at(-1)).toMatchObject({ type: "board", items: [{ id: 3 }, { id: 2 }] });
		await session.dispatch({ op: "image", id: 5, tag: "thumb" });
		expect(out.at(-1)).toMatchObject({ tag: "thumb", ok: true, data: "YWJj" });
		for (const bad of ["/api/../elsewhere", "//example.org/api/items", "/api/redirect"]) {
			await session.dispatch({ op: "api", method: "GET", path: bad, tag: "bad" });
			expect(out.at(-1)).toMatchObject({ tag: "bad", ok: false });
		}
		expect(unexpected).toBe(false);
		failed = true;
		await session.refresh();
		expect(out.at(-1)).toEqual({ type: "status", message: "offline" });
		failed = false;
		await session.refresh();
		expect(out.at(-1)).toEqual({ type: "status", message: "" });
		writeFileSync(syncFile(path), "{");
		await session.dispatch({ op: "api", method: "DELETE", path: "/api/items/1", tag: "stale" });
		expect(out.at(-1)).toMatchObject({ tag: "stale", ok: false });
		expect(() => new NativeSession(() => {}, env)).toThrow("cloud connection");
		expect(JSON.stringify(out)).not.toContain("test-only");
		expect(existsSync(path)).toBe(false);
	} finally {
		session.close();
		server.stop(true);
	}
});

test("the inbox respects assignment, project archival and deferrals even without another board write", () => {
	const projects = [{ slug: "demo" }, { slug: "retired", archived_at: "2025-01-01" }] as Project[];
	const rows = [
		{}, { for_person: "*" }, { for_person: "member", project: "retired" },
		{ for_person: "member", deferred_until: "2026-03-04 10:00:00" },
		{ for_person: "member", status: "done", answer: "old details" },
	].map((fields, id) => ({ id, owner: "kostas", project: "demo", status: "todo", ...fields })) as Item[];
	const first = desktopItems(rows, projects, "member", new Date("2026-03-04T09:00:00Z"));
	expect(first.items.map(i => i.mine)).toEqual([false, true, false, false, false]);
	expect(first.items.at(-1)).not.toHaveProperty("answer");
	expect(first.wake).toBe("2026-03-04 10:00:00");
	const after = desktopItems(rows, projects, "member", new Date("2026-03-04T10:00:00Z"));
	expect(after.items[3].mine).toBe(true);
	expect(after.wake).toBe("");
});

test("vault authorization stays on vault requests and exports create private files without overwriting", async () => {
	const home = folder();
	const path = join(home, "board.db");
	const destination = join(home, "export.json");
	const vaultAuth = "ab".repeat(32);
	const seen: [string, string | null][] = [];
	const exported = "export\n".repeat(200000);
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(req) {
			const route = new URL(req.url).pathname;
			if (route === "/api/ping") return Response.json({ app: "workbench", db: path });
			seen.push([route, req.headers.get("x-vault-auth")]);
			if (route === "/api/data/export") return new Response(exported);
			return Response.json({});
		},
	});
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), { WB_APP_DB: path, WB_APP_URL: server.url.origin });
	try {
		const request = { op: "api", tag: "vault:read", method: "GET", path: "/api/secrets/1", vaultAuth };
		await session.dispatch(request);
		expect(out.at(-1)).toMatchObject({ ok: true });
		for (const change of [{ tag: "other" }, { path: "/api/projects" }, { vaultAuth: "bad" }]) {
			await session.dispatch({ ...request, ...change });
			expect(out.at(-1)).toMatchObject({ ok: false });
		}
		expect(seen).toEqual([[request.path, vaultAuth]]);
		const download = { op: "download", tag: "settings:export", path: "/api/data/export", destination };
		await session.dispatch(download);
		expect(out.at(-1)).toMatchObject({ ok: true, data: { saved: true } });
		expect(seen.at(-1)).toEqual([download.path, null]);
		expect((await Bun.file(destination).stat()).mode & 0o777).toBe(0o600);
		expect(await Bun.file(destination).text() === exported).toBe(true);
		writeFileSync(destination, "keep");
		for (const change of [{}, { path: "/api/data/backups/other.db" }, { destination: "relative" }]) {
			await session.dispatch({ ...download, ...change });
			expect(out.at(-1)).toMatchObject({ ok: false });
		}
		expect(await Bun.file(destination).text()).toBe("keep");
		expect(JSON.stringify(out)).not.toContain(vaultAuth);
	} finally {
		session.close();
		server.stop(true);
	}
});

test("desktop phone access cannot restart an independently managed local server", async () => {
	const path = join(folder(), "managed.db");
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch: () => Response.json({ app: "workbench", db: path, pid: process.pid, lan: false }),
	});
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), { WB_APP_DB: path, WB_APP_URL: server.url.origin });
	try {
		const desktop = { op: "desktop", tag: "desktop:1" };
		await session.dispatch({ ...desktop, action: "lan", lan: true });
		expect(out.at(-1)).toMatchObject({ ok: false, error: expect.stringContaining("started by this window") });
		await session.dispatch({ ...desktop, action: "info" });
		expect(out.at(-1)).toMatchObject({ ok: true, data: { canLan: false, lan: false } });
	} finally {
		session.close();
		server.stop(true);
	}
});

test("a run conflict offers eligible computers without starting or retrying automatically", async () => {
	const path = join(folder(), "picker.db");
	const computers = [{ device: "a", name: "Laptop" }, { device: "b", name: "Office" }];
	const attempts: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(req) {
			if (new URL(req.url).pathname === "/api/ping") return Response.json({ app: "workbench", db: path });
			attempts.push(await req.json());
			return Response.json({ error: "Choose a computer", computers }, { status: 409 });
		},
	});
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), { WB_APP_DB: path, WB_APP_URL: server.url.origin });
	try {
		const run = { item: 12, answer: "Option B" };
		const request = { op: "api", method: "POST", path: "/api/runs", tag: "edit:submit", body: run };
		await session.dispatch(request);
		expect(out.at(-1)).toMatchObject({ ok: false, data: { computers, run } });
		expect(attempts).toEqual([run]);
		const selected = { ...run, computer: "b" };
		await session.dispatch({ ...request, body: selected });
		expect(attempts).toEqual([run, selected]);
		expect(out.at(-1)).toMatchObject({ ok: false, error: "Choose a computer", data: null });
	} finally {
		session.close();
		server.stop(true);
	}
});

test("large-board Agents falls back only on the aggregate query limit, with no inferred merge privileges", async () => {
	const path = join(folder(), "board.db");
	const calls: string[] = [];
	const at = new Date().toISOString().slice(0, 19).replace("T", " ");
	const example = { project: "visible", owner: "agent", status: "done", branch: "feature", done_at: at };
	const items = [
		{ ...example, id: 1, title: "Complete", body: "private details" },
		{ ...example, id: 2, title: "Same branch" },
		{ ...example, id: 3, status: "doing", branch: "", alive: true },
		{ ...example, id: 4, status: "doing", branch: "", project: "retired", alive: true },
		{ ...example, id: 5, status: "doing", branch: "", stale: { why: "stalled", since: at } },
	];
	let fail = "too many SQL variables at offset 644: SQLITE_ERROR";
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(req) {
			const u = new URL(req.url);
			calls.push(u.pathname + u.search);
			if (req.method !== "GET") return new Response(null, { status: 405 });
			switch (u.pathname) {
				case "/api/ping": return Response.json({ app: "workbench", db: path });
				case "/api/items": return Response.json(items);
				case "/api/projects": return Response.json([{ slug: "visible" }, { slug: "retired", archived_at: at }]);
				case "/api/devices": return Response.json({ you: { person: "tester" } });
				case "/api/agents": return Response.json({ error: fail }, { status: 400 });
				case "/api/git": return Response.json([{ project: "visible", ok: true, base: "main", unmerged: [{ name: "feature" }], worktrees: [] }]);
				case "/api/today": return Response.json({ since: at, done: [{ id: 1, outcome: "Ready", pics: [{ id: 9 }] }] });
				case "/api/runs": return Response.json({ active: [{ id: 8, item_id: 3 }], runs: [] });
				case "/api/images/9": return new Response("abc", { headers: { "content-type": "image/png" } });
				case "/api/images/10": return new Response(new Uint8Array(20 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } });
				default: return Response.json([]);
			}
		},
	});
	const out: Message[] = [];
	const session = new NativeSession(msg => out.push(msg), { WB_APP_DB: path, WB_APP_URL: server.url.origin });
	const list = { op: "api", method: "GET", path: "/api/agents?project=*&since=2026-01-01" };
	try {
		await session.refresh();
		await session.dispatch({ ...list, tag: "nav:running" });
		expect(calls).not.toContain("/api/git");
		expect(out.at(-1)).toMatchObject({ ok: true, data: { running: [{ item: { id: 3 }, run: { id: 8 } }], stuck: [{ item: { id: 5 } }] } });
		await session.dispatch({ ...list, tag: "agents:list:1" });
		expect(calls).toContain("/api/today?since=2026-01-01");
		expect(out.at(-1)).toMatchObject({ ok: true, data: {
			ready: [{ item: { id: 1 }, also: [{ id: 2 }] }], finished: [{ item: { id: 1 }, pics: [{ id: 9 }], merged: false }],
		} });
		expect(JSON.stringify(out.at(-1))).not.toContain("private details");
		expect(JSON.stringify(out.at(-1))).not.toContain('"allowed":true');
		fail = "invalid request";
		calls.length = 0;
		await session.dispatch({ ...list, tag: "agents:list:2" });
		expect(out.at(-1)).toMatchObject({ ok: false, error: fail });
		expect(calls).not.toContain("/api/runs");
		await session.dispatch({ op: "image", id: 9, tag: "nav:preview:1" });
		expect(out.at(-1)).toMatchObject({ ok: true, data: "YWJj" });
		await session.dispatch({ op: "image", id: 10, tag: "nav:preview:2" });
		expect(out.at(-1)).toMatchObject({ ok: false, error: "Image too large." });
	} finally {
		session.close();
		server.stop(true);
	}
});

test("project history requests a date window and loads older summaries only as needed", async () => {
	const { ProjectHistory } = await import("../scripts/native-agents");
	const history = new ProjectHistory();
	const items = Array.from({ length: 296 }, (_, n) => ({
		id: n + 1, project: "visible", owner: "agent", status: "done", updated_at: "first", branch: "",
		done_at: new Date(Date.UTC(2026, 11, 26, 0, -n)).toISOString().slice(0, 19).replace("T", " "),
	})) as Item[];
	const calls: string[] = [];
	async function read(path: string) {
		calls.push(path);
		if (path.startsWith("/api/today?")) {
			const since = new URL(path, "http://localhost").searchParams.get("since")!;
			const done = items.filter(i => i.done_at! >= since);
			if (done.length > 100) throw new Error("too many SQL variables");
			return { done: done.map(i => ({ id: i.id, outcome: "Complete", pics: [] })) };
		}
		const id = Number(path.split("/").pop());
		return { ...items[id - 1], notes: [], images: [{ id: 8 }] };
	}
	const first = await history.load(items, "visible", 20, read);
	expect(first.total).toBe(296);
	expect(first.done.map(d => d.id)).toEqual(items.slice(0, 20).map(i => i.id));
	expect(calls).toHaveLength(1);
	const more = await history.load(items, "visible", 80, read);
	expect(more.done.at(-1)).toMatchObject({ id: 80, pics: [{ id: 8 }] });
	expect(calls.filter(p => p.startsWith("/api/items/"))).toHaveLength(20);
	calls.length = 0;
	await history.load(items, "visible", 80, read);
	expect(calls).toHaveLength(1);
	items[75].updated_at = "second";
	await history.load(items, "visible", 80, read);
	expect(calls.at(-1)).toBe("/api/items/76");
});
