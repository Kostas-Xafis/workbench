// `wb tidy --authors` (src/authorfix.ts): what an agent wrote that is signed as the owner, told from what is his. The
// history here is made with the board's own functions, as the page and `wb` call them, so a line the page starts to
// write in another way shows up as a failure.
import { describe, expect, test } from "bun:test";
import { resolveAsk, reopenAsk } from "../src/asks";
import { authorPlan, relabelAuthors } from "../src/authorfix";
import { finishRun, saveStep } from "../src/checkruns";
import { runCli, type CliCtx } from "../src/cli";
import { addItem, addNote, getItem, updateItem, type Db } from "../src/db";
import { addImage } from "../src/images";
import { agentTask } from "../src/integrate";
import { deferItem, giveBack } from "../src/queue";
import { takeFor } from "../src/take";
import { freshDb } from "./helpers";

const ME = "kostas";
const PNG = { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: "image/png", width: 1, height: 1 };
const LONG = "The list keeps its place when you come back to it, and the count at the top follows the filter you chose.";

/** Runs `what` and dates every line it writes `minutes` after noon: the rule goes by when things were written. */
function at(db: Db, minutes: number, what: () => unknown) {
	const last = (db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notes").get() as { id: number }).id;
	const r = what();
	const time = `2026-12-01 ${String(12 + Math.floor(minutes / 60)).padStart(2, "0")}:${String(Math.floor(minutes % 60)).padStart(2, "0")}:00`;
	db.query("UPDATE notes SET at = ? WHERE id > ?").run(time, last);
	db.query("UPDATE images SET at = ? WHERE at > ?").run(time, "2026-12-02");
	return r as number;
}
const add = (db: Db, title: string, more: Partial<Parameters<typeof addItem>[1]> = {}, by = ME) => addItem(db, { title, project: "demo", ...more }, by);
const texts = (l: { text: string }[]) => l.map((x) => x.text);

describe("wb tidy --authors", () => {
	test("what only wb writes, with an agent at work: created, started, a picture, waiting, done with its note", () => {
		const db = freshDb();
		at(db, 0, () => {
			const a = add(db, "Sort the list");
			updateItem(db, a, { status: "doing", branch: "sort-list" }, ME);
			addImage(db, a, PNG, "The list, sorted by date", ME);
			updateItem(db, a, { title: "Sort the list by date", body: "More." }, ME);
			const b = add(db, "Pick an order", { kind: "decision" });
			updateItem(db, a, { status: "waiting" }, ME);
			addNote(db, a, `Waits on wb-${getItem(db, b)!.ref} (Pick an order)`, ME);
			addNote(db, a, "needs the order first", ME);
			updateItem(db, a, { status: "done" }, ME, "sort-list: sorted");
		});
		const plan = authorPlan(db);
		expect(plan.unsure).toEqual([]);
		expect(plan.his).toBe(0);
		expect(plan.relabel).toHaveLength((db.query("SELECT COUNT(*) AS n FROM notes WHERE author = 'kostas'").get() as { n: number }).n);
	});

	test("nothing the page writes in the owner's name, even seconds from an agent's lines", () => {
		const db = freshDb();
		const ask = (kind: "decision" | "review" | "notice", more = {}) => add(db, `A ${kind}`, { kind, owner: "kostas", ...(kind === "decision" ? { options: ["Red", "Blue"] } : {}), ...more }, "agent");
		at(db, 0, () => {
			// An agent at work all along, signed as him.
			const busy = add(db, "Busy");
			updateItem(db, busy, { status: "doing", branch: "busy-branch" }, ME);
			const answered = ask("decision");
			resolveAsk(db, answered, { answer: "Red" });
			reopenAsk(db, answered);
			resolveAsk(db, ask("notice"), { ack: true });
			resolveAsk(db, ask("review"), { ack: true });
			resolveAsk(db, ask("review"), { object: "The old one was easier to read" });
			giveBack(db, ask("decision", { approval: "routine" }), "You choose");
			deferItem(db, ask("decision"), "tomorrow");
			takeFor(db, add(db, "Mine to do", {}, "agent"), ME, ME);
			addImage(db, busy, PNG, "", ME);
			agentTask(db, "demo");
			// Filed on the page, with a picture that has its caption from the start.
			addImage(db, add(db, "From the page", {}, "web"), PNG, "What I see", ME);
			const check = ask("notice", { kind: "check", body: "1. Open the list\n2. Close it\n\n**Right:** it opens." });
			saveStep(db, check, 0, { result: "pass" });
			saveStep(db, check, 1, { result: "fail", words: "It stays open" });
			finishRun(db, check);
			const good = ask("notice", { kind: "check", body: "1. Open the list\n\n**Right:** it opens." });
			saveStep(db, good, 0, { result: "pass" });
			finishRun(db, good);
		});
		const plan = authorPlan(db);
		expect(texts(plan.relabel)).toEqual(["created", "status: todo → doing · branch: — → busy-branch"]);
		expect(plan.unsure).toEqual([]);
		expect(plan.his).toBeGreaterThan(20);
	});

	test("a note is an agent's only when it reports: a commit, a branch or a pull request with an agent at work, or a series", () => {
		const db = freshDb();
		const other = add(db, "Other", { branch: "claude/next-list" }, "agent");
		const third = add(db, "Third", {}, "agent");
		at(db, 0, () => updateItem(db, add(db, "Work"), { status: "doing", branch: "list-place" }, ME));
		const yes = [
			[1, other, `Merged as 3f9c2ab. ${LONG}`],
			[1, other, `On claude/next-list now. ${LONG}`],
			[1, other, `Part of PR #12. ${LONG}`],
		] as const;
		for (const [m, id, text] of yes) at(db, m, () => addNote(db, id, text, ME));
		// The same minute, two items: nobody types these.
		at(db, 200, () => (addNote(db, other, `One. ${LONG}`, ME), addNote(db, third, `Two. ${LONG}`, ME)));
		const no = [
			[1, other, "Merge PR 12 first"], // too short to be a report
			[1, other, `I like it. ${LONG}`], // names nothing, however near the agent
			[90, other, `Look at claude/next-list again. ${LONG}`], // no agent at work then
			[91, other, `See 3f9c2ab. ${LONG}`],
		] as const;
		for (const [m, id, text] of no) at(db, m, () => addNote(db, id, text, ME));
		const plan = authorPlan(db);
		expect(texts(plan.relabel).slice(2).sort()).toEqual([...yes.map((x) => x[2]), `One. ${LONG}`, `Two. ${LONG}`].sort());
		expect(texts(plan.unsure).sort()).toEqual(no.map((x) => x[2]).sort());
	});

	test("typed with wb and no agent at work near it: left, and listed", () => {
		const db = freshDb();
		at(db, 0, () => add(db, "Buy a cable"));
		// On an item an agent has in hand, however long ago it started: the agent's.
		const id = add(db, "Long work", {}, "agent");
		at(db, 60, () => updateItem(db, id, { status: "doing" }, "agent"));
		at(db, 400, () => updateItem(db, id, { status: "done" }, ME, "Finished"));
		const plan = authorPlan(db);
		expect(texts(plan.unsure)).toEqual(["created"]);
		expect(texts(plan.relabel)).toEqual(["status: doing → done", "Finished"]);
	});

	test("the command: lists by itself, signs with --yes, once; the words, the dates and the item stay", async () => {
		const db = freshDb();
		const id = at(db, 0, () => {
			const a = add(db, "Sort the list");
			updateItem(db, a, { status: "doing", branch: "sort-list" }, ME);
			addImage(db, a, PNG, "Sorted", ME);
			return a;
		});
		at(db, 1, () => addNote(db, id, "Thanks, it works", ME));
		const all = () => db.query("SELECT id, at, author, text FROM notes ORDER BY id").all() as { author: string }[];
		const run = async (o: CliCtx["o"]) => {
			const out: string[] = [];
			await runCli({ db, args: ["tidy"], o, cwd: "/tmp", author: ME, tty: false, base: "", port: 1, out: (l) => out.push(l), err: (l) => out.push(l), read: async () => ({ bytes: new Uint8Array(), label: "" }), write: async () => {} });
			return out.join("\n");
		};
		const [before, touched] = [all(), getItem(db, id)!.updated_at];
		const said = await run({ authors: true });
		expect(said).toContain("written by an agent with wb (3 lines)");
		expect(said).toContain("Thanks, it works");
		expect(said).toContain("Nothing is changed");
		expect(all()).toEqual(before);
		expect(await run({ authors: true, yes: true })).toContain('Now signed "agent" (3 lines)');
		expect(all()).toEqual(before.map((n, k) => ({ ...n, author: k < 3 ? "agent" : ME })));
		expect((db.query("SELECT author FROM images").all() as { author: string }[]).map((x) => x.author)).toEqual(["agent"]);
		expect(getItem(db, id)!.updated_at).toBe(touched);
		expect(authorPlan(db).relabel).toEqual([]);
		expect(relabelAuthors(db, authorPlan(db))).toBe(0);
	});
});
