/** Run via test:native-ui under Xvfb. No network, server, credentials or application database. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "workbench-gtk-"));
const child = Bun.spawn([join(import.meta.dir, "../dist/workbench-native"), "--live"], {
	env: {
		DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, HOME: home, GDK_BACKEND: "x11",
		G_DEBUG: "fatal-criticals", LANG: "C.UTF-8", PATH: process.env.PATH,
	},
	stdin: "pipe", stdout: "pipe", stderr: "inherit",
});
type Message = Record<string, unknown>;
const messages: Message[] = [];
const read = (async () => {
	let buf = "";
	for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) {
		const lines = (buf + part).split("\n");
		buf = lines.pop()!;
		for (const line of lines) if (line) messages.push(JSON.parse(line));
	}
})();
function send(msg: Message) {
	child.stdin.write(JSON.stringify(msg) + "\n");
	void child.stdin.flush();
}
const item = (id: number, title: string) => ({
	id, ref: `aa0${id}`, project: "demo", title, body: "Tools & <work>", kind: "task", status: "todo", priority: 2, owner: "agent",
});
const first = item(1, "First"), second = item(2, "Second");
function board(...items: Message[]) {
	send({ type: "board", items, projects: [{ slug: "demo", name: "Demo" }], goals: [], people: [], person: "tester" });
}
function x(...args: string[]) {
	const r = Bun.spawnSync(["xdotool", ...args], { stderr: "pipe" });
	return r.exitCode === 0 ? r.stdout.toString().trim() : "";
}
async function until<T>(what: string, test: () => T) {
	for (let i = 0; i < 100; i++) {
		const result = test();
		if (result) return result;
		if (child.exitCode != null || child.signalCode) break;
		await Bun.sleep(40);
	}
	throw new Error(`Missing ${what}. Received ${JSON.stringify(messages)}`);
}
async function focus(title: string) {
	const id = await until(title, () => x("search", "--all", "--onlyvisible", "--pid", String(child.pid), "--name", "^" + title + "$"));
	x("windowfocus", "--sync", id);
}
async function selected(id: number) {
	await until("selection " + id, () => messages.some(msg => msg.path === "/api/items/" + id));
	messages.length = 0;
}
async function inbox(items: Message[]) {
	const queue = await until("refreshed inbox", () => messages.find(m => m.path === "/api/queue"));
	messages.length = 0;
	send({ type: "reply", tag: queue.tag, ok: true, data: { items } });
	await until("updated reader", () => messages.some(m => String(m.tag).startsWith("inbox:item:")));
	messages.length = 0;
}
function drag(dx: number, dy = 0) {
	// Target the middle of the list in the default desktop window. The
	// receiving row may vary with theme metrics, so each has a unique answer.
	x("mousemove", "372", "420", "mousedown", "1", "sleep", "0.05",
		"mousemove", String(372 + dx), String(420 + dy), "sleep", "0.05", "mouseup", "1");
}
try {
	board(first, second);
	await focus("Workbench");
	// The live app starts on Inbox. A hidden work list must not request an
	// unrelated item or its runs. Exercise one decision and a page round trip.
	const queue = await until("inbox", () => messages.find(m => m.path === "/api/queue"));
	assert.equal(messages.some(m => m.path === "/api/items/1"), false);
	const ask = { ...first, kind: "decision", owner: "tester", options: ["Morning", "Evening"], recommended: ["Morning"], pick: "one" };
	send({ type: "reply", tag: queue.tag, ok: true, data: { items: [ask] } });
	const details = await until("inbox selection", () => messages.find(m => m.path === "/api/items/1"));
	send({ type: "reply", tag: details.tag, ok: true, data: ask });
	await Bun.sleep(200);
	x("key", "Return");
	await Bun.sleep(100);
	assert.equal(messages.some(m => m.method === "POST"), false);
	x("key", "2");
	const answer = await until("inbox answer", () => messages.find(m => m.path === "/api/items/1/answer"));
	assert.deepEqual(answer.body, { answer: "Evening" });
	messages.length = 0;
	send({ type: "reply", tag: answer.tag, ok: true, data: {} });
	const decisions = Array.from({ length: 10 }, (_, n) => ({
		...ask, approval: "routine", id: n + 2, title: "Time " + n, options: ["Pick " + (n + 2), "Other"], recommended: ["Pick " + (n + 2)],
	}));
	await inbox(decisions);
	// The draft must survive both a live change and a rejected submission.
	x("key", "o", "type", "After lunch");
	board(first, second);
	decisions.pop();
	await inbox(decisions);
	for (const ok of [false, true]) {
		x("key", "Return");
		const written = await until("written reply", () => messages.find(m => m.method === "POST"));
		assert.equal(written.path, "/api/items/2/answer");
		assert.deepEqual(written.body, { answer: "After lunch" });
		messages.length = 0;
		send({ type: "reply", tag: written.tag, ok, data: {}, error: "Try again" });
		if (ok) decisions.shift();
		await inbox(decisions);
	}
	drag(45);
	drag(120, 110);
	await Bun.sleep(100);
	assert.equal(messages.some(m => m.method === "POST"), false);
	drag(120);
	const swipe = await until("swipe recommendation", () => messages.find(m => m.method === "POST"));
	const id = /^\/api\/items\/(\d+)\/answer$/.exec(String(swipe.path))?.[1];
	assert.ok(id && Number(id) > decisions[0]!.id);
	assert.deepEqual(swipe.body, { answer: "Pick " + id, shortcut: true });
	messages.length = 0;
	send({ type: "reply", tag: swipe.tag, ok: true, data: {} });
	await inbox(decisions.filter(d => d.id !== Number(id)));
	drag(-120);
	const later = await until("swipe defer", () => messages.find(m => m.method === "POST"));
	assert.match(String(later.path), /^\/api\/items\/\d+\/defer$/);
	assert.deepEqual(later.body, { until: "tomorrow" });
	messages.length = 0;
	send({ type: "reply", tag: later.tag, ok: true, data: {} });
	await inbox([ask]);
	x("key", "ctrl+g");
	const agents = await until("agent lanes", () => messages.find(m => String(m.tag).startsWith("agents:list:")));
	send({ type: "reply", tag: agents.tag, ok: true, data: { running: [], ready: [], finished: [], stuck: [] } });
	messages.length = 0;
	x("key", "alt+Left");
	await until("back to inbox", () => messages.find(m => m.path === "/api/queue"));
	messages.length = 0;
	x("key", "ctrl+k", "type", "Second");
	await selected(2);
	board(second, first);
	await selected(2);
	x("key", "ctrl+n");
	await focus("New item");
	x("type", "Third");
	board(first, second); // Another client updates the board during editing.
	x("key", "Return");
	const create = await until("create", () => messages.find(m => m.method === "POST"));
	assert.equal(create.path, "/api/items");
	assert.equal((create.body as Message).title, "Third");
	send({ type: "reply", tag: create.tag, ok: false, error: "Try again" });
	messages.length = 0;
	await Bun.sleep(120);
	x("key", "Return");
	const retry = await until("retry", () => messages.find(m => m.method === "POST"));
	assert.deepEqual(retry.body, create.body);
	send({ type: "reply", tag: retry.tag, ok: true, data: { id: 3 } });
	board(first, second, item(3, "Third"));
	await selected(3);
	const conflict = { type: "reply", tag: "edit:save", ok: false, error: "No computer selected.", data: {
		computers: [{ device: "a", name: "Laptop" }, { device: "b", name: "Office" }], run: { item: 3 },
	} };
	send(conflict);
	await focus("Choose a computer");
	x("key", "Escape");
	await Bun.sleep(120);
	assert.equal(messages.some(m => m.path === "/api/runs"), false);
	send(conflict);
	await focus("Choose a computer");
	x("key", "Down", "Tab", "Tab", "Return");
	const start = await until("run on selected computer", () => messages.find(m => m.path === "/api/runs"));
	assert.deepEqual(start.body, { item: 3, computer: "b" });
	await focus("Workbench");
	x("key", "ctrl+q");
	await until("quit", () => child.exitCode !== null);
	await read;
	assert.equal(child.exitCode, 0);
	console.log("GTK inbox replies, swipes, agent navigation, search, refresh, draft recovery, creation, selection and computer choice passed.");
} finally {
	if (child.exitCode === null) child.kill();
	await child.exited;
	rmSync(home, { recursive: true, force: true });
}
