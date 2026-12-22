// What finished work did, in plain words (outcome.ts): which note says it, and the sentence without the branch, commits
// and pull requests it opens with.
import { describe, expect, test } from "bun:test";
import { addItem, addNote, getItem, updateItem } from "../src/db";
import { addImage } from "../src/images";
import { finishingNote, isChange, outcome, picsOf } from "../src/outcome";
import { todayData } from "../src/today";
import { freshDb } from "./helpers";

describe("outcome: the sentence after where the work is", () => {
	const cases: [note: string, says: string, branch?: string][] = [
		["codex/pr-queue (ef028dbd), pushed for integration. Agents queue drafts in PR order and…", "Agents queue drafts in PR order and…"],
		["5d829cf3: centered dialog close icons, added…", "Centered dialog close icons, added…"],
		["native/cover-jpeg • 852f44c • Drawing took 74%…", "Drawing took 74%…"],
		["master 4e71033 pushed. Settings → Library…", "Settings → Library…"],
		["claude/compression (PR #292): new @byz/codec compresses…", "New @byz/codec compresses…"],
		["main (PR 285, merge of 02e8aea), deployed: promotional site at…", "Promotional site at…"],
		["PR #303 merged to main as c0963f66. Published v0.6.5…", "Published v0.6.5…"],
		["codex/visual-reviews (38daeed) — Inbox now shows…", "Inbox now shows…"],
		// A branch with no folder: known by the item, by "branch", or as a label.
		["fix-menus (a1b2c3d), not merged: menus close on Escape", "Menus close on Escape", "fix-menus"],
		["menus: they close on Escape", "They close on Escape", "menus"],
		["Branch fix-menus. Menus close on Escape", "Menus close on Escape"],
		["On branch fix-menus (3 commits on next, a1b2c3d..b2c3d4e), not merged yet.\n\nMenus close on Escape", "Menus close on Escape"],
		["wide-phone-list (2 commits): rows wrap", "Rows wrap"],
		// Several places, dates, versions and words about a release.
		["a1b2c3d, b2c3d4e on main; menus close on Escape", "Menus close on Escape"],
		["a1b2c3d + b2c3d4e on fix/menus (merged with the other three, checks green): menus close", "Menus close"],
		["Merged to main in pull request 25 (merge e5f6a7b). Every icon is new.", "Every icon is new."],
		["main c3d4e5f, live 2026-12-09: dates are flat fields", "Dates are flat fields"],
		["master a7b8c9d (branches one, two, merged), released as 0.7.0 and deployed: a new page", "A new page"],
		["Fixed by f6a7b8c (main): menus stay open. Checked.", "Menus stay open. Checked."],
		["`fix/menus` @ `a1b2c3d` (pushed, no PR yet): **menus** close", "Menus close"],
		["## What changed\n- menus close on Escape\n- dialogs too", "Menus close on Escape; dialogs too"],
		// Greek.
		["main d4e5f6a: μαζικά μηνύματα στη διαχείριση", "Μαζικά μηνύματα στη διαχείριση"],
		["main d4e5f6a: «Μηνύματα» στη διαχείριση", "«Μηνύματα» στη διαχείριση"],
	];
	for (const [note, says, branch] of cases) test(note.split("\n")[0].slice(0, 60), () => expect(outcome(note, branch ?? "")).toBe(says));

	test("a sentence is left alone, whatever it's about", () => {
		for (const s of [
			"Nothing to build: no font added.",
			"Menus is a page with columns",
			"Copy/Paste is in the menu",
			"Kept as built on fix/menus (merged). Ruling rewritten.",
			"In-app purchases work",
			"Master pages have a menu",
			"No change needed (branch fix/menus has no commits). The backup works.",
			"main's history was kept",
			"Merged. Then the menus close",
		])
			expect(outcome(s, "")).toBe(s);
		// The item's branch as a word of the sentence.
		expect(outcome("menus close on Escape", "menus")).toBe("Menus close on Escape");
	});

	test("names and commands keep their small letter", () => {
		expect(outcome("main a1b2c3d: sendEmail is async", "")).toBe("sendEmail is async");
		expect(outcome("main a1b2c3d: iPhone layout", "")).toBe("iPhone layout");
		expect(outcome("main a1b2c3d: wb done takes a note", "")).toBe("wb done takes a note");
		expect(outcome("main a1b2c3d: .csv files open", "")).toBe(".csv files open");
		expect(outcome("main a1b2c3d: https://example.com answers", "")).toBe("https://example.com answers");
	});

	test("nothing left: the note as it was; nothing at all: nothing", () => {
		expect(outcome("master a1b2c3d", "")).toBe("master a1b2c3d");
		expect(outcome("fix-menus (a1b2c3d), pushed.", "fix-menus")).toBe("fix-menus (a1b2c3d), pushed.");
		expect(outcome("fix-menus", "fix-menus")).toBe("fix-menus");
		expect(outcome("  ", "x")).toBe("");
		expect(outcome("", "")).toBe("");
	});

	test("brackets that name another item stay: a member may not see that item", () => {
		expect(outcome("main a1b2c3d (answers wb-k3f9): menus close", "")).toBe("main a1b2c3d (answers wb-k3f9): menus close");
	});

	test("a short first line goes on with the next; a long one is cut at a sentence, else at a word", () => {
		expect(outcome("fix: x\n", "")).toBe("Fix: x");
		expect(outcome("main a1b2c3d: the menus had two faults.\n1. They closed late.\n2. They opened twice.", "")).toBe("The menus had two faults. They closed late. They opened twice.");
		const two = `${"word ".repeat(40).trim()}. ${"More ".repeat(40).trim()}.`;
		expect(outcome(two, "")).toBe(`W${"word ".repeat(40).trim().slice(1)}.`);
		const long = outcome("word ".repeat(100), "");
		expect(long.length).toBeLessThanOrEqual(280);
		expect(long).toEndWith("word…");
	});
});

describe("finishingNote: the note that says what was done", () => {
	const note = (at: string, author: string, text: string) => ({ at: `2026-12-01 ${at}`, author, text });
	const DONE = "status: doing → done";

	test("the one written with the finish, not what came before or after", () => {
		const notes = [
			note("09:00:00", "agent", "created"),
			note("09:10:00", "agent", "Halfway there"),
			note("10:00:00", "agent", "Written just before"),
			note("10:00:00", "agent", DONE),
			note("10:00:00", "agent", "master · Built the player"),
			note("10:00:01", "agent", "And one more thing"),
			note("11:00:00", "kostas", "Oh. And I forgot to mention that…"),
			note("11:30:00", "agent", "Answered that too"),
		];
		expect(finishingNote(notes, "2026-12-01 10:00:00")).toBe("master · Built the player");
		// The clock ticked between the two writes.
		expect(finishingNote(notes, "2026-12-01 09:59:59")).toBe("master · Built the player");
	});

	test("whoever wrote it; pictures and the board's own lines never are", () => {
		const notes = [
			note("09:00:00", "agent", "Halfway there"),
			note("10:00:00", "kostas", "status: waiting → done · branch: — → x"),
			note("10:00:00", "workbench", "Unblocked: the ask was answered"),
			note("10:00:00", "kostas", "image added: The new page"),
			note("10:00:00", "kostas", "Tried it: works"),
		];
		expect(finishingNote(notes, "2026-12-01 10:00:00")).toBe("Tried it: works");
	});

	test("finished without a word: the agent's last note before it", () => {
		const notes = [
			note("09:00:00", "agent", "Started"),
			note("09:30:00", "agent", "a1b2c3d: menus close"),
			note("09:40:00", "agent", "image added: The menu"),
			note("09:50:00", "kostas", "Looks fine"),
			note("10:00:00", "kostas", "Marked finished on the board: its work is on fix-menus, waiting to be merged."),
			note("10:00:00", "kostas", DONE),
			note("12:00:00", "agent", "Later"),
		];
		expect(finishingNote(notes, "2026-12-01 10:00:00")).toBe("a1b2c3d: menus close");
		// Nothing before it: the first thing the agent said after.
		expect(finishingNote(notes.slice(5), "2026-12-01 10:00:00")).toBe("Later");
	});

	test("no agent's note: the last thing said; none at all: nothing", () => {
		expect(finishingNote([note("09:00:00", "import", "From the old list"), note("10:00:00", "web", DONE)], "2026-12-01 10:00:00")).toBe("From the old list");
		expect(finishingNote([note("09:00:00", "agent", "created"), note("10:00:00", "agent", DONE)], "2026-12-01 10:00:00")).toBe("");
		expect(finishingNote([], null)).toBe("");
		expect(finishingNote([note("09:00:00", "agent", "One"), note("09:10:00", "agent", "Two")], null)).toBe("Two");
	});

	test("a change line is a field's; a sentence with an arrow isn't one", () => {
		expect(isChange("status: todo → doing · owner: kostas → agent")).toBe(true);
		expect(isChange("body edited · options: A | B")).toBe(true);
		expect(isChange("main: Settings → Library has a limit")).toBe(false);
	});

	test("as updateItem writes it", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Menus", project: "demo", owner: "agent" });
		updateItem(db, id, { status: "done" }, "agent", "a1b2c3d: menus close\nand more");
		addNote(db, id, "And I forgot to mention…", "kostas");
		const i = getItem(db, id)!;
		expect(finishingNote(i.notes, i.done_at)).toBe("a1b2c3d: menus close\nand more");
	});
});

describe("pictures", () => {
	const png = { data: new Uint8Array([1, 2, 3]), type: "image/png", width: 30, height: 20 };

	test("by item, oldest first, without their bytes, for a long list too", () => {
		const db = freshDb();
		const [a, b, c] = ["A", "B", "C"].map((title) => addItem(db, { title, project: "demo", owner: "agent" }));
		const one = addImage(db, a, png, "Before", "agent");
		addImage(db, b, png, "Other", "agent");
		const two = addImage(db, a, { ...png, width: 40 }, "After", "agent");
		const pics = picsOf(db, [a, b, c, ...Array.from({ length: 1200 }, (_, n) => 10_000 + n)]);
		expect(pics.get(a)).toEqual([
			{ id: one, caption: "Before", width: 30, height: 20 },
			{ id: two, caption: "After", width: 40, height: 20 },
		]);
		expect(pics.get(b)).toHaveLength(1);
		expect(pics.has(c)).toBe(false);
		expect(picsOf(db, []).size).toBe(0);
	});

	test("GET /api/today's finished work has them, with what was done", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Menus", project: "demo", owner: "agent", branch: "fix-menus" });
		const pic = addImage(db, id, png, "The menu", "agent");
		updateItem(db, id, { status: "done" }, "agent", "fix-menus (a1b2c3d): menus close");
		addNote(db, id, "Thanks", "kostas");
		expect(todayData(db, "demo").done).toEqual([
			expect.objectContaining({ id, branch: "fix-menus", note: "Thanks", outcome: "Menus close", pics: [{ id: pic, caption: "The menu", width: 30, height: 20 }] }),
		]);
	});
});
