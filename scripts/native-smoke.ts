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
try {
	board(first, second);
	await focus("Workbench");
	await selected(1);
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
	console.log("GTK search, refresh, draft recovery, creation, selection and computer choice passed.");
} finally {
	if (child.exitCode === null) child.kill();
	await child.exited;
	rmSync(home, { recursive: true, force: true });
}
