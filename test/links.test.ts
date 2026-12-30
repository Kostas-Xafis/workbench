import { expect, test } from "bun:test";
import { addItem, addNote, notesByItem, createSchema, getItem, updateItem } from "../src/db";
import { claim, guardWrite } from "../src/claims";
import { reopenAsk, resolveAsk } from "../src/asks";
import { writeRows } from "../src/sync";
import { mcpHttp } from "../src/mcp";
import { freshDb } from "./helpers";

test("upgrading releases only linked work and cancels launches without answering or deleting anything", () => {
	const db = freshDb();
	const task = addItem(db, { project: "demo", title: "Export", status: "waiting" });
	const hold = addItem(db, { project: "demo", title: "On hold", status: "waiting" });
	const running = addItem(db, { project: "demo", title: "Edit" });
	const attempt = claim(db, running, { session: "test" }).attempt;
	const ask = addItem(db, { project: "demo", kind: "decision", title: "Format?", options: ["PDF", "PNG"] });
	const other = addItem(db, { project: "demo", kind: "check", title: "Check export" });
	for (const pair of [[task, ask], [task, other], [running, ask]]) db.query("INSERT INTO item_links(item_id,blocker_id) VALUES (?,?)").run(...pair);
	db.query("UPDATE items SET needs_review=1 WHERE id=?").run(running);
	db.query("INSERT INTO item_resolutions(id,item_id,blocker_id,outcome,answer) VALUES (1,?,?,'answered','PDF')").run(task, ask);
	db.query("INSERT INTO resume_requests(item_id,resolution,auto) VALUES (?,1,1)").run(task);
	createSchema(db);
	expect(getItem(db, hold)!.status).toBe("waiting");
	expect(getItem(db, task)!.status).toBe("todo");
	expect(getItem(db, ask)!.answer).toBe("");
	expect(getItem(db, other)!.status).toBe("todo");
	expect(guardWrite(db, running, { attempt }, "done").status).toBe("doing");
	expect(db.query("SELECT * FROM item_links").all()).toEqual([]);
	expect(db.query("SELECT state FROM resume_requests").all()).toEqual([{ state: "cancelled" }]);
	const before = getItem(db, task);
	createSchema(db);
	resolveAsk(db, ask, { answer: "PDF" });
	reopenAsk(db, ask);
	updateItem(db, other, { status: "dropped" });
	expect(getItem(db, task)).toEqual(before);
	expect(db.query("SELECT * FROM runs").all()).toEqual([]);
});

test("retired dependency notices stay in the archive and out of the brief", () => {
	const db = freshDb();
	const task = addItem(db, { project: "demo", title: "Export" });
	const ask = addItem(db, { project: "demo", title: "Format?" });
	const ref = "wb-" + getItem(db, ask)!.ref;
	addNote(db, task, "Waits on " + ref + " (Format?)", "agent");
	addNote(db, task, "Unblocked: " + ref + " was answered: PDF", "workbench");
	addNote(db, task, "Waits on the export process", "agent");
	const texts = getItem(db, task)!.notes.map(n => n.text);
	expect(texts).toEqual(["created", "Waits on the export process"]);
	expect(notesByItem(db, [task]).get(task)!.map(n => n.text)).toEqual(texts);
	expect(db.query("SELECT id FROM notes WHERE item_id = ?").all(task)).toHaveLength(4);
});

test("old imports cannot recreate a hold", () => {
	const db = freshDb();
	const a = addItem(db, { title: "First", project: "demo", status: "waiting" });
	const b = addItem(db, { title: "Second", project: "demo" });
	writeRows(db, "item_links", ["item_id", "blocker_id"], [[a, b]]);
	expect(getItem(db, a)!.status).toBe("todo");
	expect(db.query("SELECT * FROM item_links").all()).toEqual([]);
});

test("MCP rejects dependency fields before any write, while manual holds remain available", async () => {
	const db = freshDb();
	const id = addItem(db, { title: "Original", project: "demo" });
	const ref = "wb-" + getItem(db, id)!.ref;
	async function call(name: string, args: object) {
		const req = new Request("http://localhost:4401/mcp?project=demo", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		});
		return ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result;
	}
	expect((await call("add_item", { title: "New", blocks: ref })).isError).toBe(true);
	expect((await call("update_item", { ref, title: "Changed", waits_on: [ref] })).isError).toBe(true);
	expect((await call("wait_item", { ref, reason: "Pause", on: [ref] })).isError).toBe(true);
	expect(db.query("SELECT title,status FROM items").all()).toEqual([{ title: "Original", status: "todo" }]);
	expect((await call("wait_item", { ref, reason: "Pause" })).structuredContent.item.status).toBe("waiting");
});
