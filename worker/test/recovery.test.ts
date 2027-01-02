// Exercise the cloud queue without a network or a real agent. Each reconnect rebuilds the coordinator from SQLite.
import { afterAll, expect, test } from "bun:test";
import { addItem, addProject, open } from "../../src/db";
import { agentGit } from "../../src/agents";
import { continueRefusal, costs, desktop, getRun, launcher, newLive, places, startRun } from "../../src/dispatch";
import { ghRuns } from "../../src/ghruns";
import { landingGit } from "../../src/landing";
import { updateSettings } from "../../src/settings";
import { reader } from "../../src/trackers";
import { Helpers } from "../src/helper";

const hooks = [places, costs, desktop, launcher, agentGit, ghRuns, landingGit, reader];
const saved = hooks.map((h) => ({ ...h }));
const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocketRequestResponsePair");
Object.defineProperty(globalThis, "WebSocketRequestResponsePair", { configurable: true, value: class {} });
afterAll(() => {
	hooks.forEach((hook, index) => Object.assign(hook, saved[index]));
	if (original) Object.defineProperty(globalThis, "WebSocketRequestResponsePair", original);
	else Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
});

const ctx = { getWebSockets: () => [], setWebSocketAutoResponse() {} } as unknown as DurableObjectState;
function setup() {
	const db = open(":memory:");
	addProject(db, { slug: "demo", name: "Demo", path: "/demo" });
	const item = addItem(db, { project: "demo", title: "Test handoff", owner: "agent" });
	db.run("INSERT INTO devices (id, name, token_hash) VALUES ('original', 'Office', 'hash1'), ('other', 'Laptop', 'hash2')");
	updateSettings(db, { "agents.on": true, "agents.at-once": 2 });
	const cloud = new Helpers(ctx, db);
	const session = crypto.randomUUID();
	db.query("INSERT INTO runs (id, item_id, project, session, provider, computer, tag, pid) VALUES (7, ?, 'demo', ?, 'claude', 'Office', 'attempt-7', 987654)").run(item, session);
	db.run("INSERT INTO helper_runs VALUES (7, 'original')");
	db.run("INSERT INTO helper_ran VALUES (7, 'original')");
	return { db, cloud, item };
}
const hello = { t: "hello" as const, folders: ["/demo"], caps: ["continue"] };
const stop = (cloud: Helpers) => {
	const url = new URL("https://example.test/api/runs/7/stop");
	return cloud.route("/api/runs/:id/stop", new Request(url, { method: "POST" }), url, { device: null, boardOnly: true, localRead: true });
};

test("Stop during a disconnection survives restart, holds the slot and needs the original helper's final report", async () => {
	const { db, cloud, item } = setup();
	await cloud.handle("other", hello);
	expect((await stop(cloud))?.status).toBe(202);
	expect(getRun(db, 7)).toMatchObject({ status: "stopped", ended_at: null });
	await expect(startRun(db, item, { where: "local", label: "here" })).rejects.toThrow("confirmation");
	const next = new Helpers(ctx, db);
	const replies = await next.handle("original", hello);
	expect(replies[0]).toMatchObject({ t: "welcome", runs: [{ id: 7, status: "stopped" }] });
	expect(replies[1]).toMatchObject({ t: "stop", id: 7, tag: "attempt-7" });
	const ended = { t: "ended" as const, id: 7, tag: "attempt-7", code: null, live: newLive() };
	await next.handle("other", ended);
	await next.handle("original", { ...ended, tag: "expired" });
	expect(getRun(db, 7)?.ended_at).toBeNull();
	await next.handle("original", ended);
	await next.handle("original", ended);
	expect(getRun(db, 7)?.ended_at).toBeTruthy();
	expect(db.query("SELECT COUNT(*) AS n FROM notes WHERE text LIKE 'Agent run #7 was stopped%'").get()).toEqual({ n: 1 });
	db.close();
});

test("Continue refuses a different helper with an identical checkout", async () => {
	const { db, cloud } = setup();
	db.run("UPDATE runs SET status='done', ended_at=datetime('now')");
	await cloud.handle("other", hello);
	db.run("INSERT INTO runs (id, item_id, project, session, provider, computer, ended_at, status) SELECT 8, item_id, project, session, 'dsh', 'Laptop', ended_at, status FROM runs WHERE id=7");
	db.run("INSERT INTO helper_ran VALUES (8, 'other')");
	expect(continueRefusal(db, getRun(db, 7)!)).toContain("original computer");
	await cloud.handle("original", hello);
	expect(continueRefusal(db, getRun(db, 7)!)).toBeUndefined();
	db.close();
});

test("an older helper on the original device must support session continuation", async () => {
	const { db, cloud } = setup();
	db.run("UPDATE runs SET status='done', ended_at=datetime('now')");
	await cloud.handle("original", { ...hello, version: "0.4.1", caps: [] });
	expect(continueRefusal(db, getRun(db, 7)!)).toContain("Update the Workbench app");
	db.close();
});

test("a final report confirms a launch whose first reply never arrived", async () => {
	const { db, cloud } = setup();
	await cloud.handle("original", hello);
	db.run("UPDATE runs SET pid=0 WHERE id=7");
	const job = cloud.ask("run", { tag: "attempt-7" }, { device: "original", timeout: 1000 });
	db.run("UPDATE helper_jobs SET taken_at = 1");
	await cloud.handle("original", { t: "ended", id: 7, tag: "attempt-7", code: 0, live: newLive() });
	expect(await job).toEqual({ pid: 0, unit: "" });
	expect(getRun(db, 7)).toMatchObject({ status: "done", incomplete: 1 });
	db.close();
});

test("a dropped socket never replays an already collected launch or message", async () => {
	const { db, cloud } = setup();
	await cloud.handle("original", hello);
	const job = cloud.ask("run", { test: true }, { timeout: 1000 });
	const { id } = db.query("SELECT id FROM helper_jobs").get() as { id: number };
	db.run("UPDATE helper_jobs SET taken_at = 1");
	cloud.closed({ deserializeAttachment: () => ({ device: "original" }), close() {} } as unknown as WebSocket);
	expect(db.query("SELECT taken_at FROM helper_jobs").get()).toEqual({ taken_at: 1 });
	await cloud.handle("original", { t: "done", id, ok: "received" });
	expect(await job).toBe("received");
	const tell = cloud.ask("tell", {}, { timeout: 1000 });
	const other = db.query("SELECT id FROM helper_jobs").get() as { id: number };
	expect(other.id).not.toEqual(id);
	await cloud.handle("original", { t: "done", id, ok: "late" });
	await cloud.handle("other", { t: "done", id: other.id, ok: "different helper" });
	await cloud.handle("original", { t: "done", id: other.id, ok: "correct" });
	expect(await tell).toBe("correct");
	db.close();
});

test("Usage preview drops a corrupt cache row and caps a future cache timestamp", async () => {
	const { db, cloud } = setup();
	const preview = () => {
		const url = new URL("https://example.test/api/usage?fresh=1");
		return cloud.route("/api/usage", new Request(url, { headers: { "x-wb-preview": "1" } }), url, { device: null, boardOnly: true, localRead: true });
	};
	for (const value of ["not json", "null", "[]"]) {
		db.run("INSERT OR REPLACE INTO helper_cache (key, value, at) VALUES ('usage', ?, ?)", [value, Date.now()]);
		const response = await preview();
		expect(response?.status).toBe(503);
		expect(db.query("SELECT 1 FROM helper_cache WHERE key = 'usage'").get()).toBeNull();
	}
	await cloud.handle("original", hello);
	db.run("INSERT OR REPLACE INTO helper_cache (key, value, at) VALUES ('usage', ?, ?)", [JSON.stringify({ generated: 1 }), Date.now() + 120e3]);
	const response = await preview();
	expect(response?.status).toBe(200);
	expect(await response!.json()).toMatchObject({ generated: 1, refreshIn: 60e3 });
	db.close();
});
