import { afterEach, describe, expect, test } from "bun:test";
import { freshDb } from "./helpers";
import { addItem, addNote, getItem, open, updateItem, type Db } from "../src/db";
import { claim, guardWrite, nextTask } from "../src/claims";
import { resolveAsk, reopenAsk } from "../src/asks";
import { waitOn, removeLinks } from "../src/links";
import { launcher, sendUnblocked, startRun, type Launch } from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { sessionIdentity } from "../src/session";
import { takeFor } from "../src/take";
import { OWNER_ID } from "../src/people";
import { buildQueue } from "../src/queue";

const who = { provider: "codex", session: "test-123", device: "Laptop" };
const here = { where: "local", label: "Computer" } as const;
const task = (db: Db, title = "Publish offline mode") =>
	addItem(db, { project: "demo", title, acceptance: "Edit once, reconnect and check for duplicates." });
const ask = (db: Db) => addItem(db, { project: "demo", kind: "decision", title: "Which storage?", options: ["Disk", "Cloud"] });
const launch = launcher.launch;
const calls: Launch[] = [];
afterEach(() => {
	launcher.launch = launch;
	calls.length = 0;
});
function board() {
	const db = freshDb();
	db.query("UPDATE projects SET path = ? WHERE slug = 'demo'").run(process.env.WB_TEST_DIR!);
	updateSettings(db, { "agents.on": true, "agents.unblocked": "send", "agents.command": 'fake -p "$WB_PROMPT"', "agents.at-once": 4 });
	launcher.launch = async spec => { calls.push(spec); return { pid: 0, unit: "" }; };
	const id = task(db), question = ask(db);
	waitOn(db, id, [question]);
	return { db, id, question };
}

describe("one agent per assignment", () => {
	test("an external session gets the same assignment on retry and another writer cannot replace it", () => {
		const db = freshDb(), id = task(db);
		addNote(db, id, "The remaining check is on the phone.", "agent");
		task(db, "Second task");
		const first = claim(db, "demo", { ...who, version: 1 }, {branch: "offline"});
		expect(first.brief).toMatchObject({objective: "Publish offline mode", acceptance: "Edit once, reconnect and check for duplicates.", branch:"offline"});
		expect(db.query("SELECT folder FROM work_attempts WHERE attempt=?").get(first.attempt)).toMatchObject({folder:"/tmp/demo"});
		expect(first.brief.latest[0].text).toContain("remaining check");
		expect(claim(db, "demo", { ...who, version: 1 }, {branch:"offline"})).toEqual(first);
		expect(() => claim(db, id, { ...who, session: "other" })).toThrow("held");
		expect(() => guardWrite(db, id, { ...who, provider:"claude" }, "done")).toThrow("held");
		expect(getItem(db, id)).toMatchObject({ session_provider:"codex", session_device:"Laptop" });
		expect(getItem(db, id)!.desktop).toBeUndefined();
		updateItem(db, id, {title:"Edited by the owner"});
		expect(() => guardWrite(db, id, { ...who, version:first.brief.version }, "done")).toThrow("changed");
		takeFor(db, id, OWNER_ID, OWNER_ID, {over:true});
		expect(() => guardWrite(db, id, { attempt:first.attempt }, "done")).toThrow("ended");
		expect(() => guardWrite(db, id, who, "done")).toThrow("ended");
		const second = claim(db, id, {session:"new"});
		expect(second.attempt).not.toBe(first.attempt);
		expect(() => guardWrite(db, id, who, "done")).toThrow("held");
		updateItem(db, id, {status:"done"});
		expect(() => claim(db, id, who)).toThrow("done");
	});
	test("two independent command processes race for one database row", async () => {
		const db = freshDb(), id = task(db);
		const path = db.filename;
		const code = `import { open } from "./src/db"; import { claim } from "./src/claims";
			const db = open(process.env.WB_DB); db.run("PRAGMA busy_timeout = 5000");
			try { console.log(claim(db, ${id}, { session: process.argv.at(-1) }).attempt); }
			catch(e) { console.log(e.message); } db.close();`;
		const results = await Promise.all(["a", "b"].map(async s => {
			const p = Bun.spawn([process.execPath, "-e", code, s], {env:{...process.env, WB_DB:path}, stdout:"pipe"});
			const output = await new Response(p.stdout).text();
			expect(await p.exited).toBe(0);
			return output;
		}));
		expect(results.filter(r => r.includes("held"))).toHaveLength(1);
		expect(db.query("SELECT * FROM work_attempts WHERE ended_at IS NULL").all()).toHaveLength(1);
	});
	test("Codex and Claude have different session identities", () => {
		expect(sessionIdentity({ CODEX_THREAD_ID:"123" })).toMatchObject({provider:"codex",session:"123"});
		expect(sessionIdentity({ CLAUDE_CODE_SESSION_ID:"123", WB_RUN:"123" })).toEqual({provider:"claude",session:"123",run:123});
	});
	test("a linked question cannot be bypassed by claiming or finishing", () => {
		const { db, id, question } = board();
		expect(() => claim(db,id,who)).toThrow("waits");
		expect(() => guardWrite(db,id,who,"done")).toThrow("waits");
		expect(nextTask(db, "demo")).toBeUndefined();
		expect(getItem(db,id)!.waits_on[0].id).toBe(question);
	});
});

describe("a durable return to the original task", () => {
	test("a double send launches one task and records the decision as evidence", async () => {
		const {db,id,question} = board();
		const sends = await Promise.allSettled([1, 2].map(() => startRun(db, question, here, {answer:"Disk"})));
		expect(sends.filter(s => s.status === "fulfilled")).toHaveLength(1);
		expect(calls).toHaveLength(1);
		expect(calls[0].vars.WB_ITEM).toBe("wb-" + getItem(db,id)!.ref);
		expect(getItem(db,question)).toMatchObject({status:"done",answer:"Disk"});
		expect(await sendUnblocked(db)).toHaveLength(0);
		expect(db.query("SELECT state FROM resume_requests").all()).toEqual([{state:"claimed"}]);
	});
	test("the final dependency creates one request which survives restart and simultaneous delivery", async () => {
		const {db,id,question} = board(), second = ask(db);
		waitOn(db,id,[second]);
		resolveAsk(db,question,{answer:"Cloud"});
		expect(getItem(db,id)!.waiting_on).toBe(1);
		expect(await sendUnblocked(db)).toHaveLength(0);
		resolveAsk(db,second,{answer:"Disk"});
		const reopened = open(db.filename);
		try {
			await Promise.all([sendUnblocked(db),sendUnblocked(reopened)]);
			expect(calls).toHaveLength(1);
			expect(getItem(db,id)!.notes.some(n => n.text.includes("Disk"))).toBe(true);
		} finally { reopened.close(); }
	});
	test("undo before reservation restores the edge and cancels pending delivery", async () => {
		const { db, id, question } = board();
		resolveAsk(db, question, {answer:"Cloud"});
		reopenAsk(db, question);
		expect(getItem(db, id)).toMatchObject({ status:"waiting", waiting_on:1 });
		expect(await sendUnblocked(db)).toHaveLength(0);
		resolveAsk(db, question, {answer:"Disk"});
		expect(await sendUnblocked(db)).toHaveLength(1);
	});
	test("a late launch acknowledgement cannot swallow undo or cause a second launch", async () => {
		const {db,id,question} = board();
		const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
		launcher.launch = async spec => { calls.push(spec); started.resolve(); await gate.promise; return {pid:0,unit:""}; };
		const pending = startRun(db,question,here,{answer:"Disk"});
		await started.promise;
		reopenAsk(db,question);
		gate.resolve();
		const run = await pending;
		expect(getItem(db,id)!.needs_review).toBe(1);
		expect(() => removeLinks(db,id,[question])).toThrow("replacement answer");
		expect(() => guardWrite(db,id,{run:run.id},"done")).toThrow("withdrawn");
		resolveAsk(db,question,{answer:"Cloud"});
		expect(getItem(db,question)!.status).toBe("done");
		expect(getItem(db,id)!.needs_review).toBe(0);
		guardWrite(db,id,{run:run.id},"done");
		expect(await sendUnblocked(db)).toHaveLength(0);
		expect(calls).toHaveLength(1);
	});
	test("a failed launch preserves the answer and waits for manual retry", async () => {
		const {db,id,question} = board();
		const success = launcher.launch;
		launcher.launch = async () => { throw Error("offline"); };
		await expect(startRun(db,question,here,{answer:"Disk"})).rejects.toThrow("Answer saved");
		expect(getItem(db,question)!.answer).toBe("Disk");
		expect(await sendUnblocked(db)).toHaveLength(0);
		launcher.launch = success;
		expect((await startRun(db,id,here)).item_id).toBe(id);
	});
	test("a replacement session still receives the decision after a busy handoff", () => {
		const { db, id, question } = board();
		resolveAsk(db,question,{answer:"Disk"});
		for (let n = 0; n < 6; n++) addNote(db, id, "Build progress " + n);
		const result = claim(db, id, who);
		expect(result.brief.decisions[0]).toContain("Disk");
		expect(result.brief.latest).toHaveLength(3);
	});
	test("note text alone cannot schedule work", async () => {
		const {db} = board();
		addNote(db,task(db), "Unblocked: an ordinary note", "workbench");
		expect(await sendUnblocked(db)).toHaveLength(0);
	});
});
test("the release check outranks a decision, thirteen notices do not count as actions", () => {
	const db = freshDb();
	const d = ask(db);
	const check = addItem(db,{project:"demo",kind:"check",title:"Check offline changes",priority:1});
	waitOn(db,task(db),[check]);
	for (let n=0;n<13;n++) addItem(db,{project:"demo",kind:"notice",title:"Update "+n});
	const q = buildQueue(db);
	expect(q.asks).toBe(2);
	expect(q.items[0].unblocks_title).toBe("Publish offline mode");
	expect(q.notices).toBe(13);
	expect(q.items.slice(0,2).map(i=>i.id)).toEqual([check,d]);
});
