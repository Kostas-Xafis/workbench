// The board's HTTP side, on a real server: a subprocess on port 4401 with its own throwaway database and home folder
// (so it never reads the real board or real usage transcripts), stopped when the tests end.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.WB_PORT); // from the preload (WB_TEST_PORT, default 4401)
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "server-"));
let proc: ReturnType<typeof Bun.spawn>;

beforeAll(async () => {
	mkdirSync(join(dir, "home"));
	mkdirSync(join(dir, "run"));
	proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "server.ts")], {
		cwd: dir,
		env: {
			...process.env,
			WB_DB: join(dir, "workbench.db"),
			WB_BACKUPS: join(dir, "backups"),
			WB_PORT: String(PORT),
			HOME: join(dir, "home"),
			CODEX_HOME: join(dir, "codex"),
			CLAUDE_CONFIG_DIR: join(dir, "claude"),
			XDG_RUNTIME_DIR: join(dir, "run"),
			XDG_CONFIG_HOME: join(dir, "config"),
		},
		stdout: "ignore",
		stderr: "ignore",
	});
	for (let i = 0; i < 100; i++) {
		try {
			if ((await fetch(`${BASE}/api/ping`)).ok) return;
		} catch {}
		await Bun.sleep(100);
	}
	throw new Error("the test server didn't start");
}, 15_000);

afterAll(() => {
	proc?.kill();
});

const post = (path: string, body: string, type?: string) =>
	fetch(BASE + path, { method: "POST", headers: type ? { "content-type": type } : {}, body });

describe("server", () => {
	test("ping says which database it uses", async () => {
		const r = (await (await fetch(`${BASE}/api/ping`)).json()) as { app: string; db: string };
		expect(r.app).toBe("workbench");
		expect(r.db).toBe(join(dir, "workbench.db"));
	});

	test("a write as JSON works, and the item shows in the list", async () => {
		const made = await post("/api/projects", JSON.stringify({ slug: "demo", name: "Demo", path: dir }), "application/json");
		expect(made.status).toBe(201);
		const res = await post("/api/items", JSON.stringify({ title: "From a test", project: "demo" }), "application/json");
		expect(res.status).toBe(201);
		const items = (await (await fetch(`${BASE}/api/items?project=demo`)).json()) as { title: string }[];
		expect(items.map((i) => i.title)).toEqual(["From a test"]);
	});

	test("Usage combines Claude and Codex, including archived subagents, indexed titles and incremental reads", async () => {
		const usage = async () => {
			const res = await fetch(BASE + "/api/usage?fresh=1");
			expect(res.status).toBe(200);
			return await res.json() as Awaited<ReturnType<typeof import("../src/usage").usageData>>;
		};
		const project = { slug: "usage", name: "Usage test", path: join(dir, "src") };
		mkdirSync(project.path);
		expect((await post("/api/projects", JSON.stringify(project), "application/json")).status).toBe(201);
		const timestamp = "2026-10-12T10:00:00Z";
		const line = (type: string, payload: object, time = timestamp) => JSON.stringify({ type, timestamp: time, payload }) + "\n";
		const meta = line("session_meta", { id: "main", cwd: dir, git: { branch: "feature" } });
		const turn = line("turn_context", { model: "gpt-6.3-astra", cwd: join(project.path, "lib") });
		const counts = { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 50, total_tokens: 1100 };
		const tokens = (info: object | null, time = timestamp) => line("event_msg", { type: "token_count", info }, time);
		const first = tokens({ total_token_usage: counts, last_token_usage: counts });
		const sessions = join(dir, "codex/sessions/2026/10/12");
		const archive = join(dir, "codex/archived_sessions");
		const file = join(sessions, "rollout-main.jsonl");
		mkdirSync(sessions, { recursive: true });
		mkdirSync(archive);
		mkdirSync(join(dir, "claude/projects"), { recursive: true });
		writeFileSync(join(dir, "claude/projects/chat.jsonl"), JSON.stringify({
			type: "assistant", cwd: dir, timestamp, sessionId: "chat", entrypoint: "cli", gitBranch: "feature/δοκιμή",
			message: { id: "one", model: "claude-sonnet-4", usage: { input_tokens: 100, output_tokens: 20 } },
		}) + "\n");
		writeFileSync(join(dir, "codex/session_index.jsonl"), JSON.stringify({ id: "main", thread_name: "Release prep" }) + "\n");
		writeFileSync(file, meta + turn + line("response_item", { text: "private message" }) + tokens(null) + first + first);
		writeFileSync(join(archive, "copy.jsonl"), meta + turn + first);
		writeFileSync(join(archive, "child.jsonl"),
			line("session_meta", { id: "child", parent_thread_id: "main", cwd: dir }) + meta + turn +
			tokens({ total_token_usage: counts }, "2026-10-12T09:00:00Z") +
			tokens({ total_token_usage: { input_tokens: 1100, cached_input_tokens: 800, output_tokens: 110 } }));
		const d = await usage();
		expect(d.codexFiles).toBe(3);
		expect(d.rows).toHaveLength(3);
		expect(d.sessions).toHaveLength(2);
		expect(JSON.stringify(d)).not.toContain("private message");
		const main = d.rows.find((r) => d.apps[r[4]] === "codex" && !r[5])!;
		expect(d.sessions[main[3]]).toMatchObject({ id: "main", title: "Release prep", branch: "feature" });
		expect(d.projects[main[2]].key).toBe(project.slug);
		expect(d.sessions.find((s) => s.id === "chat")?.branch).toBe("feature/δοκιμή");
		const branch = (gitBranch: string) => JSON.stringify({ sessionId: "chat", gitBranch }) + "\n";
		appendFileSync(join(dir, "claude/projects/chat.jsonl"), branch("feature/δοκιμή") + branch("next") + branch("HEAD"));
		expect((await usage()).sessions.find((s) => s.id === "chat")?.branch).toBe("next");
		expect(main.slice(6, 13)).toEqual([1, 200, 0, 0, 800, 100, 0.00592]);
		expect(d.rows.find((r) => r[5])!.slice(3, 12)).toEqual([main[3], main[4], 1, 1, 100, 0, 0, 0, 10]);
		expect(d.rows.find((r) => d.apps[r[4]] === "cli")!.slice(6, 13)).toEqual([1, 100, 0, 0, 0, 20, 0.0006]);

		// Incomplete lines wait for the next scan. A repeated cumulative count isn't another request.
		const second = tokens({ total_token_usage: { total_tokens: 2200 }, last_token_usage: counts });
		appendFileSync(file, first + "{bad token_count}\n" + line("turn_context", { model: "gpt-6-luna" }) + second.trimEnd());
		expect((await usage()).rows).toEqual(d.rows);
		appendFileSync(file, "\n");
		const changed = await usage();
		expect(changed.rows).toHaveLength(4);
		expect(changed.rows.find((r) => changed.models[r[1]].id === "gpt-6-luna")!.slice(6, 13)).toEqual([1, 200, 0, 0, 800, 100, 0.000078]);

		// Long-context prices apply per response, before grouping the hour. The starting total includes earlier work.
		const large = { input_tokens: 300000, cached_input_tokens: 200000, output_tokens: 1000 };
		writeFileSync(file, meta + turn + tokens({ total_token_usage: { total_tokens: 501000 }, last_token_usage: large }));
		const long = (await usage()).rows.find((r) => r[14])!;
		expect(long.slice(6, 13)).toEqual([1, 100000, 0, 0, 200000, 1000, 1.82]);

		writeFileSync(file, meta + tokens({ total_token_usage: { total_tokens: 321 } }));
		const summary = await usage();
		expect(summary.unpriced).toContain("Codex total only");
		expect(summary.rows.find((r) => r[13])!.slice(6, 14)).toEqual([0, 0, 0, 0, 0, 0, 0, 321]);
		expect(summary.models.some((m) => m.id === "gpt-6-luna")).toBe(false);
	});

	test("Export downloads the board as JSON Lines, streamed, not held for an ETag", async () => {
		const res = await fetch(`${BASE}/api/data/export`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
		expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="workbench-export-\d{4}-\d\d-\d\d\.jsonl"$/);
		expect(res.headers.get("etag")).toBeNull();
		const lines = (await res.text()).trimEnd().split("\n");
		expect(JSON.parse(lines[0])).toMatchObject({ workbench: "export", format: 2 });
		expect(lines.some((l) => l.startsWith('{"t":"items"') && l.includes("From a test"))).toBe(true);
		expect(JSON.parse(lines.at(-1)!).end.rows.items).toBe(1);
	});

	test("Analytics serves the view and accepts daily figures only from the owner's board", async () => {
		const page = await (await fetch(BASE)).text();
		expect(page).toContain("/ui/analytics.js");
		for (const ext of ["js", "css"]) expect((await fetch(BASE + "/ui/analytics." + ext)).status).toBe(200);
		const path = "/api/analytics", url = BASE + path;
		const date = new Date().toISOString().slice(0, 10);
		const body = JSON.stringify({ project: "demo", rows: [{ date, visits: 50 }] });
		expect((await post(path, body, "text/plain")).status).toBe(415);
		expect((await fetch(url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
		expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: "https://other.invalid" }, body })).status).toBe(403);
		expect((await post(path, body, "application/json")).status).toBe(200);
		expect(await (await fetch(url)).json()).toMatchObject({ rows: [{ project: "demo", visits: 50, date }] });
		expect(await (await post(path + "/refresh", "{}", "application/json")).json()).toMatchObject({ errors: [] });
	});

	test("a poll that finds nothing new gets 304 and no body; a change gets the new answer", async () => {
		const first = await fetch(`${BASE}/api/items?project=demo`);
		const tag = first.headers.get("etag")!;
		expect(tag).toMatch(/^"[\w-]+"$/);
		expect(first.headers.get("cache-control")).toBe("no-store");
		const same = await fetch(`${BASE}/api/items?project=demo`, { headers: { "if-none-match": tag } });
		expect(same.status).toBe(304);
		expect(await same.text()).toBe("");
		await post("/api/items", JSON.stringify({ title: "Another", project: "demo" }), "application/json");
		const changed = await fetch(`${BASE}/api/items?project=demo`, { headers: { "if-none-match": tag } });
		expect(changed.status).toBe(200);
		expect(changed.headers.get("etag")).not.toBe(tag);
		expect(((await changed.json()) as unknown[]).length).toBe(2);
	});

	test("bodies=open leaves out the details of closed items only", async () => {
		const [a, b] = (await (await fetch(`${BASE}/api/items?project=demo`)).json()) as { id: number }[];
		const patch = (id: number, p: object) => fetch(`${BASE}/api/items/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(p) });
		await patch(a.id, { body: "open details" });
		await patch(b.id, { body: "closed details", status: "done" });
		const items = (await (await fetch(`${BASE}/api/items?project=demo&bodies=open`)).json()) as { id: number; body?: string }[];
		expect(items.find((i) => i.id === a.id)!.body).toBe("open details");
		expect("body" in items.find((i) => i.id === b.id)!).toBe(false);
		expect(((await (await fetch(`${BASE}/api/items/${b.id}`)).json()) as { body: string }).body).toBe("closed details");
	});

	test("the board keeps open items intact and fetches closed details only on demand", async () => {
		const project = "summaries";
		const created = await post("/api/projects", JSON.stringify({ slug: project, name: "Summaries", path: mkdtempSync(join(dir, "summaries-")) }), "application/json");
		expect(created.status).toBe(201);
		for (const status of ["todo", "done", "dropped"]) {
			const made = await post("/api/items", JSON.stringify({ project, title: status, body: "details", area: "Library", sources: "source" }), "application/json");
			expect(made.status).toBe(201);
			const { id } = await made.json() as { id: number };
			if (status !== "todo") expect((await fetch(BASE + "/api/items/" + id, {
				method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status }),
			})).ok).toBe(true);
		}
		const read = async (query: string) => (await (await fetch(BASE + "/api/items?project=" + project + query)).json()) as Record<string, unknown>[];
		const full = await read("");
		const board = await read("&bodies=open&view=board");
		expect(board).toHaveLength(3);
		expect(board.map((i) => i.id)).toEqual(full.map((i) => i.id));
		expect(board[0]).toEqual(full[0]);
		for (const item of board.slice(1)) {
			expect(item).toMatchObject({ title: item.status, area: "Library", project, goal_id: null, owner: "agent" });
			expect(item.version).toBe(full.find((i) => i.id === item.id)!.version);
			for (const key of ["body", "session", "desktop", "sources", "options", "answer"]) expect(item).not.toHaveProperty(key);
			const detail = await fetch(BASE + "/api/items/" + item.ref);
			expect(await detail.json()).toMatchObject({ body: "details", sources: "source", status: item.status });
		}
	});

	test("the page names its files by version, and a versioned file is kept for good", async () => {
		const page = await fetch(`${BASE}/`);
		expect(page.headers.get("cache-control")).toBe("no-cache");
		const html = await page.text();
		const m = html.match(/src="\/ui\/router\.js\?v=([\w-]+)"/);
		expect(m).not.toBeNull();
		expect(html).not.toMatch(/(?:href|src)="\/ui\/[^"?]+"/);
		const again = await fetch(`${BASE}/`, { headers: { "if-none-match": page.headers.get("etag")! } });
		expect(again.status).toBe(304);
		const kept = await fetch(`${BASE}/ui/router.js?v=${m![1]}`);
		expect(kept.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
		expect(await kept.text()).toContain("function defineView");
		expect((await fetch(`${BASE}/ui/router.js`)).headers.get("cache-control")).toBe("no-cache");
	});

	test("the write guard: a write that isn't JSON gets 415 and changes nothing", async () => {
		const body = JSON.stringify({ title: "Sneaky", project: "demo" });
		for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
			const res = await post("/api/items", body, type);
			expect(res.status).toBe(415);
			expect(((await res.json()) as { error: string }).error).toContain("JSON");
		}
		const items = (await (await fetch(`${BASE}/api/items?project=demo`)).json()) as { title: string }[];
		expect(items.map((i) => i.title)).not.toContain("Sneaky");
		const patch = await fetch(`${BASE}/api/settings`, { method: "PATCH", headers: { "content-type": "text/plain" }, body: "{}" });
		expect(patch.status).toBe(415);
	});

	test("a localhost-only route answers localhost and refuses another Host", async () => {
		const ok = await fetch(`${BASE}/api/settings/folders`);
		expect(ok.status).toBe(200);
		// A page on another name that points at this computer (DNS rebinding) sends its own Host.
		const evil = await fetch(`${BASE}/api/settings/folders`, { headers: { host: "evil.example.com" } });
		expect(evil.status).toBe(403);
		expect(((await evil.json()) as { error: string }).error).toContain("localhost");
		expect((await fetch(`${BASE}/api/settings/health`, { headers: { host: `evil.example.com:${PORT}` } })).status).toBe(403);
		// and one that says it's another site's request
		expect((await fetch(`${BASE}/api/settings/folders`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
	});

	test("Join a shared board: this computer's page only, and it wants a pairing link", async () => {
		expect(await (await fetch(`${BASE}/api/sync/join`)).json()).toEqual({ joined: "" });
		const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${BASE}/api/sync/join`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
		const empty = await post({});
		expect(empty.status).toBe(400);
		expect(((await empty.json()) as { error: string }).error).toContain("paste the pairing link");
		// An address with no code in it, and no other way in: nothing to join with.
		const bare = await post({ link: "https://board.example" });
		expect(bare.status).toBe(400);
		expect(((await bare.json()) as { error: string }).error).toContain("no pairing code in it");
		// Another site's page can't make this computer join a board.
		expect((await post({ link: "https://board.example/pair?code=AAAA-CCCC" }, { origin: "https://elsewhere.example" })).status).toBe(403);
		expect(await (await fetch(`${BASE}/api/sync/join`)).json()).toEqual({ joined: "" });
	});

	test("queue mode: the queue, deferring and giving back, as JSON only", async () => {
		const add = async (title: string) =>
			((await (await post("/api/items", JSON.stringify({ title, project: "demo", kind: "review", owner: "kostas" }), "application/json")).json()) as { id: number }).id;
		const a = await add("Queue: first"), b = await add("Queue: second");
		const queue = async () => (await (await fetch(`${BASE}/api/queue?project=demo`)).json()) as { items: { id: number }[]; deferred: { id: number }[]; next: { project: string }[] };
		expect((await queue()).items.map((i) => i.id)).toEqual(expect.arrayContaining([a, b]));
		// The morning plan's "Start next" comes with it (plan.ts), for that project only.
		expect((await queue()).next.every((i) => i.project === "demo")).toBe(true);
		expect((await post(`/api/items/${a}/defer`, JSON.stringify({ until: "tomorrow" }), "text/plain")).status).toBe(415);
		const d = await post(`/api/items/${a}/defer`, JSON.stringify({ until: "tomorrow" }), "application/json");
		expect(((await d.json()) as { deferred_until: string }).deferred_until).toBeTruthy();
		const g = await post(`/api/items/${b}/give-back`, JSON.stringify({ text: "" }), "application/json");
		expect(((await g.json()) as { owner: string }).owner).toBe("agent");
		const q = await queue();
		expect(q.items.map((i) => i.id)).not.toContain(a);
		expect(q.items.map((i) => i.id)).not.toContain(b);
		expect(q.deferred.map((i) => i.id)).toEqual([a]);
		expect((await post(`/api/items/${a}/defer`, JSON.stringify({ until: "someday" }), "application/json")).status).toBe(400);
	});

	test("a run's events, and Continue, over HTTP (a fake agent: nothing runs the real claude)", async () => {
		const fake = join(dir, "fake-agent");
		const { writeFileSync, chmodSync } = await import("node:fs");
		writeFileSync(
			fake,
			`#!/usr/bin/env bash
sid="\${WB_RESUME:-$WB_SESSION}"
echo '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"m","cwd":"'"$PWD"'"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"'"$PWD"'/a.ts"}}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.1,"duration_ms":10,"result":"ok","session_id":"'"$sid"'"}'
`,
		);
		chmodSync(fake, 0o755);
		const json = (b: unknown) => JSON.stringify(b);
		const patch = await fetch(`${BASE}/api/settings`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: json({ "agents.kind": "claude", "agents.on": true, "agents.command": `${fake} -p "$WB_PROMPT" --session-id "$WB_SESSION"` }),
		});
		expect(patch.status).toBe(200);
		const item = (await (await post("/api/items", json({ title: "Run me", project: "demo", owner: "agent" }), "application/json")).json()) as { id: number };
		type Run = { id: number; ended_at: string | null; session: string; desktop: string; continues: number | null; cwd: string };
		type Events = { run: Run; events: { n: number; kind: string; text: string }[]; next: number };
		const started = await post("/api/runs", json({ item: String(item.id) }), "application/json");
		expect(started.status).toBe(201);
		const { run } = (await started.json()) as { run: Run };
		let got: Events | undefined;
		for (let n = 0; n < 100 && !got?.run.ended_at; n++) {
			await Bun.sleep(100);
			got = (await (await fetch(`${BASE}/api/runs/${run.id}/events`)).json()) as Events;
		}
		expect(got!.events.map((e) => [e.kind, e.text])).toEqual([
			["start", `Started with m in ${dir}`],
			["tool", "Edit a.ts"],
			["result", "ok"],
		]);
		expect(got!.next).toBe(3);
		expect(got!.run.desktop).toBe(`claude://resume?session=${run.session}`);
		expect(((await (await fetch(`${BASE}/api/runs/${run.id}/events?after=3`)).json()) as Events).events).toEqual([]);
		expect((await fetch(`${BASE}/api/runs/99999/events`)).status).toBe(404);
		// Continue: JSON only, a message needed, then a new run on the same session.
		expect((await post(`/api/runs/${run.id}/continue`, json({ message: "more" }), "text/plain")).status).toBe(415);
		expect((await post(`/api/runs/${run.id}/continue`, json({ message: "" }), "application/json")).status).toBe(400);
		const c = await post(`/api/runs/${run.id}/continue`, json({ message: "And the docs." }), "application/json");
		expect(c.status).toBe(201);
		const next = ((await c.json()) as { run: Run }).run;
		expect(next).toMatchObject({ continues: run.id, session: run.session });
		let after: Events | undefined;
		for (let n = 0; n < 100 && !after?.run.ended_at; n++) {
			await Bun.sleep(100);
			after = (await (await fetch(`${BASE}/api/runs/${next.id}/events`)).json()) as Events;
		}
		expect(after!.events.map((e) => e.kind)).toEqual(["message", "start", "tool", "result"]);
		expect(after!.events[0].text).toBe("And the docs.");
		// An item whose session is a Claude Code session carries its Desktop link.
		expect((await fetch(`${BASE}/api/items/${item.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: json({ session: run.session }) })).status).toBe(200);
		const i = (await (await fetch(`${BASE}/api/items/${item.id}`)).json()) as { session: string; desktop?: string };
		expect(i.desktop).toBe(`claude://resume?session=${run.session}`);
	});

	test("/mcp answers a JSON-RPC call on localhost and refuses another Host", async () => {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
		const ok = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", host: `localhost:${PORT}` }, body });
		expect(ok.status).toBe(200);
		const evil = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", host: "evil.example.com" }, body });
		expect(evil.status).toBe(403);
	});
});

describe("the order of a project's agent work", () => {
	const put = (path: string, body: unknown) =>
		fetch(BASE + path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	test("PUT /api/projects/:slug/order sets it, and /api/items lists in it", async () => {
		await post("/api/projects", JSON.stringify({ slug: "ord", name: "Ord", path: dir }), "application/json");
		const refs: string[] = [];
		for (const t of ["first", "second", "third"]) {
			const r = await post("/api/items", JSON.stringify({ title: t, project: "ord", kind: "task", owner: "agent" }), "application/json");
			const id = ((await r.json()) as { id: number }).id;
			refs.push("wb-" + ((await (await fetch(`${BASE}/api/items/${id}`)).json()) as { ref: string }).ref);
		}
		const r = await put("/api/projects/ord/order", { refs: [refs[2], refs[0]] });
		expect(r.status).toBe(200);
		expect(((await r.json()) as { refs: string[] }).refs).toEqual([refs[2], refs[0], refs[1]]);
		const items = (await (await fetch(`${BASE}/api/items?project=ord&owner=agent`)).json()) as { title: string }[];
		expect(items.map((i) => i.title)).toEqual(["third", "first", "second"]);
		expect((await put("/api/projects/ord/order", { refs: ["wb-nope"] })).status).toBe(400);
		expect((await put("/api/projects/nowhere/order", { refs: [] })).status).toBe(404);
		expect((await fetch(BASE + "/api/projects/ord/order", { method: "PUT", body: "{}" })).status).toBe(415);
	});
});

describe("organizations over HTTP", () => {
	const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
		fetch(BASE + path, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const orgs = async () => (await (await fetch(`${BASE}/api/orgs`)).json()) as { slug: string; name: string; projects: string[] }[];
	test("make, rename, order, move a project in and out, remove; refused from another site, and when wrong", async () => {
		await post("/api/projects", JSON.stringify({ slug: "orgp", name: "Org project", path: dir }), "application/json");
		const made = await send("POST", "/api/orgs", { name: "Acme Press" });
		expect([made.status, await made.json()]).toEqual([201, { slug: "acme-press", name: "Acme Press", sort: 1 }]);
		expect((await send("POST", "/api/orgs", { name: "Beta Works" })).status).toBe(201);
		const dup = await send("POST", "/api/orgs", { name: "acme press" });
		expect([dup.status, ((await dup.json()) as { error: string }).error]).toEqual([400, 'there is already an organization "Acme Press"']);
		expect((await send("POST", "/api/orgs", { name: "" })).status).toBe(400);
		expect((await send("PATCH", "/api/orgs/acme-press", { name: "Acme Ltd" })).status).toBe(200);
		expect((await send("PATCH", "/api/orgs/nope", { name: "X" })).status).toBe(400);
		expect((await send("PUT", "/api/org-order", { slugs: ["beta-works"] })).status).toBe(200);
		expect((await orgs()).map((o) => o.name)).toEqual(["Beta Works", "Acme Ltd"]);
		// A project goes in, and every project listing says where it is.
		const moved = await send("PATCH", "/api/projects/orgp", { org: "acme-press" });
		expect([moved.status, ((await moved.json()) as { org: string }).org]).toEqual([200, "acme-press"]);
		const listed = (await (await fetch(`${BASE}/api/projects`)).json()) as { slug: string; org: string }[];
		expect(listed.find((p) => p.slug === "orgp")!.org).toBe("acme-press");
		const inSettings = (await (await fetch(`${BASE}/api/settings/projects`)).json()) as { slug: string; org: string }[];
		expect(inSettings.find((p) => p.slug === "orgp")!.org).toBe("acme-press");
		expect((await orgs()).find((o) => o.slug === "acme-press")!.projects).toEqual(["orgp"]);
		const unknown = await send("PATCH", "/api/projects/orgp", { org: "nope" });
		expect([unknown.status, ((await unknown.json()) as { error: string }).error]).toEqual([400, 'no organization "nope" (wb org lists them)']);
		// Another site's page can't change them.
		expect((await send("POST", "/api/orgs", { name: "Evil" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
		expect((await send("DELETE", "/api/orgs/acme-press", {}, { origin: "https://evil.example" })).status).toBe(403);
		expect((await send("PATCH", "/api/projects/orgp", { org: "" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
		expect((await fetch(`${BASE}/api/orgs`, { method: "POST", body: JSON.stringify({ name: "Plain" }) })).status).toBe(415);
		// Removed: its project is back in Personal.
		const gone = await send("DELETE", "/api/orgs/acme-press", {});
		expect([gone.status, await gone.json()]).toEqual([200, { moved: 1 }]);
		expect((await orgs()).map((o) => o.slug)).toEqual(["beta-works"]);
		const back = (await (await fetch(`${BASE}/api/projects`)).json()) as { slug: string; org: string }[];
		expect(back.find((p) => p.slug === "orgp")!.org).toBe("");
		expect((await send("DELETE", "/api/orgs/beta-works", {})).status).toBe(200);
	});
});

/* ---------- Live updates (pulse.ts) ---------- */

/** A page's live socket: the messages it got, and a wait for the next one that matches. */
function liveSocket(headers: Record<string, string> = {}) {
	const got: unknown[] = [];
	const waiters: { want: (m: any) => boolean; done: (m: unknown) => void }[] = [];
	const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/live`, { headers } as unknown as string[]);
	ws.onmessage = (e) => {
		const m = JSON.parse(String(e.data));
		got.push(m);
		for (const w of [...waiters]) if (w.want(m)) { waiters.splice(waiters.indexOf(w), 1); w.done(m); }
	};
	const opened = new Promise<boolean>((ok) => { ws.onopen = () => ok(true); ws.onclose = () => ok(false); ws.onerror = () => ok(false); });
	const next = (want: (m: any) => boolean, ms = 2000) =>
		new Promise<any>((ok, no) => {
			waiters.push({ want, done: ok });
			setTimeout(() => no(new Error(`nothing matching within ${ms} ms; got ${JSON.stringify(got)}`)), ms);
		});
	return { ws, got, opened, next };
}

describe("live updates", () => {
	test("an open page hears of a write through the board within a second", async () => {
		const page = liveSocket();
		expect(await page.opened).toBe(true);
		const t0 = Date.now();
		const changed = page.next((m) => m.t === "changed", 1500);
		await post("/api/items", JSON.stringify({ title: "Live one", project: "demo" }), "application/json");
		await changed;
		expect(Date.now() - t0).toBeLessThan(1500);
		page.ws.close();
	});

	test("and of one wb makes from its own process", async () => {
		const page = liveSocket();
		expect(await page.opened).toBe(true);
		await Bun.sleep(100);
		const changed = page.next((m) => m.t === "changed", 3000);
		const wb = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "wb.ts"), "add", "From wb, live", "--project", "demo"], {
			cwd: dir,
			env: { ...process.env, WB_DB: join(dir, "workbench.db"), HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config") },
			stdout: "ignore",
			stderr: "ignore",
		});
		expect(await wb.exited).toBe(0);
		await changed;
		page.ws.close();
	});

	test("a read says nothing, so loading what changed can't start another round", async () => {
		const page = liveSocket();
		expect(await page.opened).toBe(true);
		await Bun.sleep(600);
		page.got.length = 0;
		await fetch(`${BASE}/api/items?project=demo`);
		await fetch(`${BASE}/api/projects`);
		await Bun.sleep(900);
		expect(page.got.filter((m: any) => m.t === "changed")).toEqual([]);
		page.ws.close();
	});

	test("another site's page gets no socket", async () => {
		const evil = liveSocket({ origin: "https://evil.example" });
		expect(await evil.opened).toBe(false);
		expect((await fetch(`${BASE}/api/live`)).status).toBe(426);
	});
});

describe("Usage, a place of the board's page", () => {
	test("the page loads it, and serves its files", async () => {
		const page = await (await fetch(`${BASE}/`)).text();
		expect(page).toMatch(/\/ui\/usage\.js/);
		expect(page).toMatch(/\/ui\/usage\.css/);
		expect(page).toContain('href="#usage" data-nav="usage"');
		expect((await fetch(`${BASE}/ui/usage.js`)).status).toBe(200);
	});
	test("the old page's address sends you to it, with the project and choices it named", async () => {
		const go = async (path: string) => {
			const r = await fetch(`${BASE}${path}`, { redirect: "manual" });
			return [r.status, r.headers.get("location")];
		};
		expect(await go("/usage")).toEqual([302, `${BASE}/#usage`]);
		expect(await go("/usage?project=demo&range=7d&metric=tokens&other=x")).toEqual([302, `${BASE}/#usage/demo?range=7d&metric=tokens`]);
		expect(await go("/usage?project=~%2Fhome%2Fme%2Fscratch&table=day")).toEqual([302, `${BASE}/#usage/~%2Fhome%2Fme%2Fscratch?table=day`]);
	});
});
