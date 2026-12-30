import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Use the reader's actual windowing and scroll decisions. Simulate a fixed-height
// viewport and synchronously lay out each new event, just as a browser would.
const js = readFileSync(join(import.meta.dir, "../ui/dispatch.js"), "utf8");
const functions = ["runPanel", "drawRunFeed", "runContent", "wireRunPanel"]
	.map((name) => js.match(new RegExp(`function ${name}\\([^]*?\\n}`))![0]).join("\n");
function fixture() {
	const run = { id: 2, ended_at: "", status: "running" };
	const events = Array.from({ length: 20 }, (_, i) => ({ n: i, text: String(i) }));
	const rows: number[] = [];
	const view = { ev: new Map([[2, { events }]]), all: new Set<number>() };
	const feed = {
		classList: { toggle() {} }, scrollHeight: 0, clientHeight: 50, position: 0,
		get scrollTop() { return this.position; },
		set scrollTop(value: number) { this.position = Math.min(value, this.scrollHeight - this.clientHeight); },
	};
	const keyedList = (el: typeof feed, list: (typeof events[number] | null)[], key: (event: unknown) => string | number) => {
		rows.length = 0;
		for (const entry of list) if (entry) rows.push(Number(key(entry)));
		el.scrollHeight = list.length * 20;
	};
	const runs = { panel: null, timer: 0 };
	const helpers = new Function("runs", "runView", "runOf", "keyedList", `
		const esc = String, RUN_SHOWN = 12, rvFor = () => ({list: []}), runLive = () => true;
		let polls = 0;
		const runPanelPoll = () => polls++, runPanelDraw = () => {};
		${functions}
		return { drawRunFeed, runContent, runPanel, wireRunPanel, polls: () => polls };
	`)(runs, view, () => run, keyedList);
	return { helpers, run, events, feed, rows, view, draw: () => helpers.drawRunFeed(feed, run) };
}

test("new events retain the earlier rows and scroll offset until the reader returns to the bottom", () => {
	const { feed, draw, rows, events, run } = fixture();
	draw();
	expect(rows[0]).toBe(8);
	expect(feed.scrollTop).toBe(feed.scrollHeight - feed.clientHeight);
	feed.scrollTop -= 12;
	const reading = feed.scrollTop;
	events.push({ n: 20, text: "new" });
	draw();
	expect(rows[0]).toBe(8);
	expect(rows.at(-1)).toBe(20);
	expect(feed.scrollTop).toBe(reading);
	feed.scrollTop = feed.scrollHeight;
	events.push({ n: 21, text: "newer" });
	draw();
	expect(rows[0]).toBe(10);
	expect(feed.scrollTop).toBe(feed.scrollHeight - feed.clientHeight);
	feed.scrollTop = 40;
	run.status = "done";
	run.ended_at = "2026-12-30 12:00:00";
	draw();
	expect(feed.scrollTop).toBe(40);
});

test("show all keeps the full run visible as events arrive", () => {
	const { view, feed, events, rows, draw } = fixture();
	view.all.add(2);
	draw();
	feed.scrollTop = 25;
	events.push({ n: 20, text: "next" });
	draw();
	expect(rows).toEqual(events.map((e) => e.n));
	expect(feed.scrollTop).toBe(25);
});

test("reader refresh reuses the panel, its listeners and the current poll", async () => {
	const { helpers, run } = fixture();
	const item = { id: 9 };
	const html = helpers.runPanel(item);
	const el = { onclick: null, onchange: null };
	helpers.wireRunPanel(el, item);
	const { onclick, onchange } = el;
	run.status = "done";
	expect(helpers.runPanel(item)).toBe(html);
	expect(helpers.runPanel({ id: 10 })).not.toBe(html);
	helpers.wireRunPanel(el, { ...item });
	await Promise.resolve();
	expect(el.onclick).toBe(onclick);
	expect(el.onchange).toBe(onchange);
	expect(helpers.polls()).toBe(1);
});

test("changing picker options or legacy output leaves the keyed container intact", () => {
	const { helpers } = fixture();
	let writes = 0;
	const el = { _html: "<select></select>", set innerHTML(_html: string) { writes++; } };
	helpers.runContent(el, "<option>Run #1</option>");
	helpers.runContent(el, "<option>Run #1</option>");
	expect(writes).toBe(1);
	expect(el._html).toBe("<select></select>");
});

test("the selected coding run gets the reply even after an explanation, and drafts never change recipient", async () => {
	const picked = { id: 8, ended_at: "earlier", session: crypto.randomUUID(), kind: "run" };
	const later = { ...picked, id: 9, kind: "explain" };
	const calls: string[] = [];
	const { send, view } = new Function("calls", "list", `
		const runs = {info:{on:true,allowed:true,folders:["demo"]},byItem:new Map()};
		const touched = () => {}, runActive = () => false, stoppingRun = () => false;
		const api = async path => { calls.push(path); throw new Error("intercepted"); };
		${js.slice(js.indexOf("const RUN_UUID"), js.indexOf("/** A run that's going takes messages"))}
		Object.assign(runView,{item:1, list, sel:8});
		return {send: continueAgent, view:runView};
	`)(calls, [later, picked]);
	const item = { id: 1, project: "demo" };
	await expect(send(item, "Show me the changes", picked.id)).rejects.toThrow("intercepted");
	expect(calls).toEqual(["/api/runs/8/continue"]);
	view.sel = later.id;
	await expect(send(item, "Show me the changes", picked.id)).rejects.toThrow("selected run changed");
	view.sel = picked.id;
	later.ended_at = "";
	await expect(send(item, "Show me the changes", picked.id)).rejects.toThrow("Select the running agent");
	expect(calls).toHaveLength(1);
});
