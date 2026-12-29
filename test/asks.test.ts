// Asks that don't block (asks.ts): notices, defaults with a deadline, several picks, the cap on open asks.
import { describe, expect, test } from "bun:test";
import { addItem, answerItem, getItem, open, projectsWithCounts, resolveItem, updateItem } from "../src/db";
import { applyDue, capRefusal, deadlineText, needsKostas, parseDecideBy, reopenAsk, resolveAsk, sqlTime } from "../src/asks";
import { answerRuling, backfillRulings } from "../src/rulings";
import { mcpHttp } from "../src/mcp";
import { updateSettings } from "../src/settings";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { fileItem } from "../src/filing";
import { giveBack } from "../src/queue";
import { freshDb } from "./helpers";

const BRIEF = "This is what changed on the board, and why: say if you'd rather it stayed as it was before.";
const past = (db: ReturnType<typeof freshDb>, id: number, hours = 1) =>
	db.query("UPDATE items SET decide_by = ? WHERE id = ?").run(sqlTime(new Date(Date.now() - hours * 3600e3)), id);
const notes = (db: ReturnType<typeof freshDb>, id: number) => getItem(db, id)!.notes.map((n) => n.text);

describe("notices", () => {
	test("a notice is Kostas's by default but doesn't count as waiting on them", () => {
		const db = freshDb();
		const n = addItem(db, { title: "Renamed Export to Download", project: "demo", kind: "notice", body: BRIEF }, "agent");
		addItem(db, { title: "Pick a colour", project: "demo", kind: "decision", body: BRIEF }, "agent");
		const i = getItem(db, n)!;
		expect(i.owner).toBe("kostas");
		expect(needsKostas(i)).toBe(false);
		const p = projectsWithCounts(db).find((p) => p.slug === "demo")!;
		expect(p.mine).toBe(1);
		expect(p.notices).toBe(1);
	});
	test("Got it closes it; an objection hands it back to the agent with the words", () => {
		const db = freshDb();
		const a = addItem(db, { title: "Seen this", project: "demo", kind: "notice", body: BRIEF }, "agent");
		resolveAsk(db, a, { ack: true }, "kostas");
		expect(getItem(db, a)!.status).toBe("done");
		expect(notes(db, a)).toContain("Got it");
		const b = addItem(db, { title: "Object to this", project: "demo", kind: "notice", body: BRIEF }, "agent");
		resolveAsk(db, b, { object: "Keep the old name, people know it" }, "kostas");
		const i = getItem(db, b)!;
		expect(i.owner).toBe("agent");
		expect(i.status).toBe("todo");
		expect(i.decide_by).toBeNull();
		expect(notes(db, b)).toContain("Objection: Keep the old name, people know it");
		expect(() => resolveAsk(db, b, { object: "  " })).toThrow();
	});
	test("a new notice gets the board's deadline and closes as seen when it passes", () => {
		const db = freshDb();
		const id = addItem(db, { title: "FYI", project: "demo", kind: "notice", body: BRIEF }, "agent");
		const by = getItem(db, id)!.decide_by!;
		const days = (Date.parse(by.replace(" ", "T") + "Z") - Date.now()) / 86400e3;
		expect(days).toBeGreaterThan(2.9);
		expect(days).toBeLessThan(3.1);
		past(db, id);
		applyDue(db);
		expect(getItem(db, id)!.status).toBe("done");
		expect(notes(db, id).some((t) => /^No answer by .+: closed as seen$/.test(t))).toBe(true);
	});
});

describe("defaults and deadlines", () => {
	test("decide_by takes a date, in N days, or none, and never the past", () => {
		const now = new Date(2026, 10, 12, 10, 0, 0);
		expect(parseDecideBy("in 3 days", now)).toBe(sqlTime(new Date(now.getTime() + 3 * 86400e3)));
		expect(parseDecideBy("2026-11-14", now)).toBe(sqlTime(new Date(2026, 10, 14, 23, 59, 59)));
		expect(parseDecideBy("none", now)).toBeNull();
		expect(() => parseDecideBy("2026-11-01", now)).toThrow(/passed/);
		expect(() => parseDecideBy("soonish", now)).toThrow();
		// The board's own form is UTC, as get_item shows it; a time typed by hand is this computer's.
		expect(parseDecideBy("2026-11-20 12:00:00", now)).toBe("2026-11-20 12:00:00");
		expect(parseDecideBy("2026-11-20 12:00", now)).toBe(sqlTime(new Date(2026, 10, 20, 12, 0, 0)));
	});
	test("a decision's default has to be one of its options", () => {
		const db = freshDb();
		expect(() => addItem(db, { title: "Pick", project: "demo", kind: "decision", approval: "routine", options: ["Red", "Blue"], default_answer: "Green" })).toThrow(/options/);
		const id = addItem(db, { title: "Pick", project: "demo", kind: "decision", approval: "routine", options: ["Red", "Blue"], default_answer: "2" });
		expect(getItem(db, id)!.default_answer).toBe("Blue");
		expect(() => addItem(db, { title: "Fix it", project: "demo", kind: "bug", default_answer: "ok" })).toThrow(/default/);
	});
	test("past its deadline the default is the answer, back with the agent; the history says so", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Pick", project: "demo", kind: "decision", approval: "routine", options: ["Red", "Blue"], default_answer: "Blue", body: BRIEF }, "agent");
		expect(deadlineText(getItem(db, id)!)).toMatch(/^goes ahead with Blue on \w{3} \d+ \w{3}$/);
		expect(applyDue(db)).toEqual([]);
		past(db, id);
		expect(applyDue(db)).toEqual([getItem(db, id)!.ref]);
		const i = getItem(db, id)!;
		expect(i.answer).toBe("Blue");
		expect(i.owner).toBe("agent");
		expect(i.decide_by).toBeNull();
		expect(notes(db, id).some((t) => /^No answer by .+: went ahead with Blue$/.test(t))).toBe(true);
		// Once answered it never goes ahead again.
		expect(applyDue(db)).toEqual([]);
	});
	test("a review's default closes it; one without a default never goes ahead", () => {
		const db = freshDb();
		const r = addItem(db, { title: "Wording", project: "demo", kind: "review", default_answer: "ships as written", body: BRIEF }, "agent");
		const plain = addItem(db, { title: "Wording 2", project: "demo", kind: "review", body: BRIEF }, "agent");
		expect(getItem(db, plain)!.decide_by).toBeNull();
		past(db, r);
		past(db, plain);
		applyDue(db);
		expect(getItem(db, r)!.status).toBe("done");
		expect(notes(db, r).some((t) => t.endsWith("went ahead with ships as written"))).toBe(true);
		expect(getItem(db, plain)!.status).toBe("todo");
	});
	test("answering before the deadline ends it; a deadline can be changed or removed", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Pick", project: "demo", kind: "decision", approval: "routine", options: ["Red", "Blue"], default_answer: "Blue" });
		updateItem(db, id, { decide_by: "none" }, "kostas");
		expect(getItem(db, id)!.decide_by).toBeNull();
		expect(notes(db, id).at(-1)).toBe("deadline: none");
		updateItem(db, id, { decide_by: "in 2 days" }, "kostas");
		expect(getItem(db, id)!.decide_by).not.toBeNull();
		answerItem(db, id, "Red");
		expect(getItem(db, id)!.decide_by).toBeNull();
		expect(getItem(db, id)!.answer).toBe("Red");
	});
	test("the lazy path: wb applies the default when it opens the board, with no server running", async () => {
		const db = freshDb();
		const id = addItem(db, { title: "Pick", project: "demo", kind: "decision", approval: "routine", options: ["Red", "Blue"], default_answer: "Red", body: BRIEF }, "agent");
		past(db, id);
		const file = (db.query("PRAGMA database_list").get() as { file: string }).file;
		const run = Bun.spawnSync(["bun", `${import.meta.dir}/../src/wb.ts`, "show", `wb-${getItem(db, id)!.ref}`], {
			env: { ...process.env, WB_DB: file, CLAUDECODE: "" },
		});
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toContain("answer: Red");
		expect(getItem(open(file), id)!.answer).toBe("Red");
	});
});

describe("pick several", () => {
	const many = (db: ReturnType<typeof freshDb>, more = {}) =>
		addItem(db, { title: "Which extras to build", project: "demo", kind: "decision", pick: "many", options: ["Change password", "Signed-out message", "Dark mode"], ...more });
	test("the answer stays readable text, with the picks kept as a list", () => {
		const db = freshDb();
		const id = many(db, { recommended: ["Change password", "Signed-out message"] });
		expect(JSON.parse(getItem(db, id)!.recommended)).toEqual(["Change password", "Signed-out message"]);
		answerItem(db, id, ["Change password", "3"]);
		const i = getItem(db, id)!;
		expect(i.answer).toBe("Change password; Dark mode");
		expect(JSON.parse(i.picks)).toEqual(["Change password", "Dark mode"]);
		expect(i.owner).toBe("agent");
	});
	test('"1, 3" and none work too; a pick that isn\'t an option is refused', () => {
		const db = freshDb();
		const a = many(db);
		answerItem(db, a, "1, 3");
		expect(getItem(db, a)!.answer).toBe("Change password; Dark mode");
		const b = many(db);
		answerItem(db, b, []);
		expect(getItem(db, b)!.answer).toBe("None of them");
		expect(getItem(db, b)!.picks).toBe("[]");
		expect(() => answerItem(db, many(db), ["Change password", "Rockets"])).toThrow(/options/);
	});
	test("a pick-many default goes ahead as its list, [] meaning none of them", () => {
		const db = freshDb();
		const id = many(db, { approval: "routine", options: ["Help", "Dark mode"], default_answer: [], body: BRIEF });
		expect(deadlineText(getItem(db, id)!)).toContain("none of them");
		past(db, id);
		applyDue(db);
		expect(getItem(db, id)!.answer).toBe("None of them");
		expect(() => addItem(db, { title: "One", project: "demo", kind: "decision", approval: "routine", options: ["A", "B"], recommended: ["A", "B"] })).toThrow(/many/);
	});
	test('an option with its own ";" stays whole: recommended, default and answer', () => {
		const db = freshDb();
		const keys = "Editing: Home and End jump; double-click selects a word";
		const options = [keys, "Undo", "Undo; redo"];
		const id = addItem(db, { title: "Editor extras", project: "demo", kind: "decision", pick: "many", options, recommended: [keys, "Undo"], body: BRIEF }, "agent");
		expect(JSON.parse(getItem(db, id)!.recommended)).toEqual([keys, "Undo"]);
		// One joined text: cut only between options, the longest first.
		const a = addItem(db, { title: "Editor extras", project: "demo", kind: "decision", approval: "routine", pick: "many", options, default_answer: `${keys}; Undo;redo` }, "kostas");
		expect(JSON.parse(getItem(db, a)!.default_answer)).toEqual([keys, "Undo; redo"]);
		answerItem(db, a, `${keys};Undo`);
		expect(JSON.parse(getItem(db, a)!.picks)).toEqual([keys, "Undo"]);
		answerItem(db, id, "Undo; redo");
		expect(JSON.parse(getItem(db, id)!.picks)).toEqual(["Undo; redo"]);
	});
});

describe("the cap on open asks", () => {
	test("past the cap an agent's ask is refused; notices, priority 1 and Kostas's own get through", () => {
		const db = freshDb();
		updateSettings(db, { "asks.cap": 2 });
		const ask = { project: "demo", kind: "decision", owner: "kostas" };
		addItem(db, { title: "One", project: "demo", kind: "decision" }, "agent");
		expect(capRefusal(db, ask)).toBeUndefined();
		addItem(db, { title: "Two", project: "demo", kind: "review" }, "agent");
		// Kostas's own items don't count.
		addItem(db, { title: "Mine", project: "demo", kind: "check" }, "kostas");
		expect(capRefusal(db, ask)).toMatch(/at most 2.*pick "many".*notice/s);
		expect(capRefusal(db, { ...ask, kind: "notice" })).toBeUndefined();
		expect(capRefusal(db, { ...ask, priority: 1 })).toBeUndefined();
		updateSettings(db, { "asks.cap": 0 });
		expect(capRefusal(db, ask)).toBeUndefined();
	});
	test("add_item refuses past the cap and teaches what to do instead", async () => {
		const db = freshDb();
		updateSettings(db, { "asks.cap": 1 });
		const call = async (name: string, args: Record<string, unknown>) => {
			const req = new Request("http://localhost:4401/mcp?project=demo", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
			});
			const r = ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result;
			return { text: r.content[0].text as string, data: r.structuredContent, error: r.isError as boolean };
		};
		const first = await call("add_item", { title: "Pick a name", kind: "decision", approval: "routine", options: ["A", "B"], default: "A", decide_by: "in 2 days", body: BRIEF });
		expect(first.error).toBe(false);
		expect(first.data.item.default).toBe("A");
		expect(first.data.item.waits_on_kostas).toBe(true);
		const second = await call("add_item", { title: "Pick a colour", kind: "decision", approval: "routine", options: ["Red", "Blue"], body: BRIEF });
		expect(second.error).toBe(true);
		expect(second.text).toContain("Nothing was filed");
		const notice = await call("add_item", { title: "Renamed a button", kind: "notice", body: BRIEF });
		expect(notice.error).toBe(false);
		expect(notice.data.item.waits_on_kostas).toBe(false);
		const listed = await call("list_projects", {});
		const p = listed.data.projects.find((p: any) => p.slug === "demo");
		expect(p.open_for_kostas).toBe(1);
		expect(p.notices_for_kostas).toBe(1);
		// The tool descriptions agents read stay under Claude Code's 2048-character cut.
		const req = new Request("http://localhost:4401/mcp", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
		});
		const tools = ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result.tools;
		for (const t of tools) expect(t.description.length).toBeLessThanOrEqual(2048);
	});
});

describe("every ask has a way out", () => {
	type DB = ReturnType<typeof freshDb>;
	const mcp = (db: DB) => async (name: string, args: Record<string, unknown>) => {
		const req = new Request("http://localhost:4401/mcp?project=demo", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		});
		const r = ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result;
		return { text: r.content[0].text as string, data: r.structuredContent, error: r.isError as boolean };
	};
	const wb = async (db: DB, argv: string[], author = "agent") => {
		const { values: o, positionals: args } = parseWb(argv);
		const lines: string[] = [];
		const code = await runCli({
			db,
			args,
			o: { ...o, project: "demo" },
			cwd: "/tmp/demo",
			author,
			tty: false,
			base: "",
			port: 0,
			out: (l) => lines.push(l),
			err: (l) => lines.push(l),
			read: async () => {
				throw new Error("no files here");
			},
			write: async () => {},
		});
		return { code, text: lines.join("\n") };
	};
	const idOf = (db: DB, ref: string) => resolveItem(db, ref)!;

	test("priority and a stale deadline never convert a protected recommendation into consent", async () => {
		const db = freshDb();
		const call = mcp(db);
		for (const title of ["Pay €20", "Transfer the account", "Publish to Google Play", "Delete all drafts", "Unclear risk"]) {
			const result = await call("add_item", {
				title, kind: "decision", priority: 1, approval: "routine", options: ["Yes", "No"],
				recommended: "Yes", default: "Yes", decide_by: "in 2 days", body: BRIEF,
			});
			expect(result.error).toBe(false);
			const id = idOf(db, result.data.item.ref);
			expect(getItem(db, id)).toMatchObject({ approval: "explicit", recommended: '["Yes"]', default_answer: "", decide_by: null });
			db.query("UPDATE items SET default_answer='Yes', decide_by='2000-01-01' WHERE id=?").run(id);
			expect(applyDue(db)).toEqual([]);
			expect(resolveAsk(db, id, { lapsed: true }, "board")).toBeUndefined();
			expect(() => resolveAsk(db, id, { answer: "Yes", shortcut: true })).toThrow(/choose an answer/);
			expect(() => updateItem(db, id, { status: "done" }, "agent")).toThrow(/needs an answer/);
			expect(() => updateItem(db, id, { approval: "routine" }, "agent")).toThrow(/board owner/);
			expect(getItem(db, id)).toMatchObject({ status: "todo", answer: "", answer_source: "" });
			expect(answerRuling(db, id)).toBeUndefined();
		}
	});

	test("only an explicit human answer can draft a ruling, including after backfill", async () => {
		const db = freshDb();
		const call = mcp(db);
		const ask = { title: "Pick a colour", options: ["Red", "Blue"], recommended: "Blue", body: BRIEF };
		const { ref } = (await call("add_item", ask)).data.item;
		const id = idOf(db, ref);
		expect(getItem(db, id)).toMatchObject({ approval: "explicit", decide_by: null });
		expect((await wb(db, ["show", ref])).text).toContain("explicit answer");
		const reported = await call("answer_decision", { ref, answer: "Red" });
		expect(reported.data.item).toMatchObject({ answer: "Red", answer_source: "reported" });
		expect(answerRuling(db, id)).toBeUndefined();
		const added = await wb(db, ["add", "Which shade?", "--option", "Red", "--option", "Blue", "--recommend", "Blue", "--approval", "routine", "--body", BRIEF]);
		expect(added.code).toBe(0);
		const routine = (db.query("SELECT id FROM items WHERE title='Which shade?'").get() as {id:number}).id;
		past(db, routine);
		expect(applyDue(db)).toHaveLength(1);
		expect(getItem(db, routine)).toMatchObject({ answer: "Blue", answer_source: "default" });
		expect(backfillRulings(db)).toBe(0);
		expect(answerRuling(db, routine)).toBeUndefined();
		expect(reopenAsk(db, id).answer_source).toBe("");
		expect(resolveAsk(db, id, { answer: "Red" })!.answer_source).toBe("human");
		expect(answerRuling(db, id)?.drafted).toBe(1);
	});

	test("answering a closed task or cancelled decision cannot reopen it", async () => {
		const db = freshDb();
		for (const kind of ["task", "decision"] as const) {
			const status = kind === "task" ? "done" : "dropped";
			const id = addItem(db, { project: "demo", title: "Closed", kind, status });
			const ref = "wb-" + getItem(db, id)!.ref;
			expect((await mcp(db)("answer_decision", { ref, answer: "Yes" })).error).toBe(true);
			expect((await wb(db, ["answer", ref, "Yes"])).code).not.toBe(0);
			expect(getItem(db, id)).toMatchObject({ status, answer: "", answer_source: "" });
		}
	});

	test("an agent's review without a default closes with no objections at the usual wait, and says so", async () => {
		const db = freshDb();
		const r = await mcp(db)("add_item", { title: "Check the new wording", kind: "review", body: BRIEF });
		expect(r.error).toBe(false);
		expect(r.data.item.default).toBe("No objections");
		expect(r.text).toMatch(/no default, so the board gave it one: it closes with no objections on/);
		const id = idOf(db, r.data.item.ref);
		const days = (new Date(getItem(db, id)!.decide_by!.replace(" ", "T") + "Z").getTime() - Date.now()) / 86400e3;
		expect(Math.round(days)).toBe(3);
		past(db, id);
		applyDue(db);
		expect(getItem(db, id)!.status).toBe("done");
		expect(notes(db, id).some((t) => t.endsWith("closed with no objections"))).toBe(true);
		// A notice closes as seen, as it did; the reply says when.
		const n = await mcp(db)("add_item", { title: "Renamed the button", kind: "notice", body: BRIEF });
		expect(n.text).toMatch(/It closes as seen on .* unless Konstantinos says otherwise/);
	});
	test("routine decisions use recommendations as defaults while unclassified choices wait", async () => {
		const db = freshDb();
		const call = mcp(db);
		const one = await call("add_item", { title: "Pick a name", approval: "routine", options: ["A", "B"], recommended: "B", body: `${BRIEF} I recommend B.` });
		expect(one.data.item.default).toBe("B");
		expect(one.text).toContain("goes ahead with B on");
		const many = await call("add_item", { title: "Pick extras", approval: "routine", options: ["X", "Y", "Z"], pick: "many", recommended: ["X", "Z"], body: `${BRIEF} I recommend X and Z.` });
		expect(many.data.item.default).toBe("X; Z");
		// Its own default wins.
		const own = await call("add_item", { title: "Pick a size", approval: "routine", options: ["S", "M"], recommended: "M", default: "S", body: `${BRIEF} I recommend M.` });
		expect(own.data.item.default).toBe("S");
		const none = await call("add_item", { title: "Pick a colour", approval: "routine", options: ["Red", "Blue"], body: BRIEF });
		expect(none.error).toBe(true);
		expect(none.text).toMatch(/routine decision needs recommended.*Nothing was filed/s);
		const urgent = await call("add_item", { title: "Pick a colour", options: ["Red", "Blue"], priority: 1, body: BRIEF });
		expect(urgent.error).toBe(false);
		expect(urgent.data.item.default).toBeUndefined();
		// Checks and setup are things Kostas does: no default.
		const check = await call("add_item", { title: "Try it on the phone", kind: "check", body: "1. Open the app on the phone and tap Start.\n2. It should open the list." });
		expect(check.error).toBe(false);
		expect(check.data.item.default).toBeUndefined();
	});
	test("the same when update_item or wb edit makes an item an ask; items already asks don't change", async () => {
		const db = freshDb();
		const call = mcp(db);
		const task = addItem(db, { title: "Task", project: "demo", body: BRIEF }, "agent");
		const ref = `wb-${getItem(db, task)!.ref}`;
		const refused = await call("update_item", { ref, kind: "decision", approval: "routine", owner: "kostas", options: ["A", "B"] });
		expect(refused.error).toBe(true);
		expect(refused.text).toContain("Nothing was changed");
		expect(getItem(db, task)!.kind).toBe("task");
		const ok = await call("update_item", { ref, kind: "review", owner: "kostas" });
		expect(ok.data.item.default).toBe("No objections");
		expect(ok.text).toContain("closes with no objections");
		// Already a review for Kostas, filed before: left as it is.
		const old = addItem(db, { title: "Old review", project: "demo", kind: "review", body: BRIEF }, "agent");
		await call("update_item", { ref: `wb-${getItem(db, old)!.ref}`, body: `${BRIEF} More.` });
		expect(getItem(db, old)!.default_answer).toBe("");
		// wb edit, by an agent.
		const t2 = addItem(db, { title: "Task 2", project: "demo", body: BRIEF }, "agent");
		const r2 = `wb-${getItem(db, t2)!.ref}`;
		const e1 = await wb(db, ["edit", r2, "--kind", "decision", "--approval", "routine", "--owner", "kostas", "--option", "A", "--option", "B"]);
		expect(e1.code).toBe(1);
		expect(e1.text).toContain("Nothing was changed");
		const e2 = await wb(db, ["edit", r2, "--kind", "decision", "--approval", "routine", "--owner", "kostas", "--option", "A", "--option", "B", "--recommend", "A"]);
		expect(e2.code).toBe(0);
		expect(getItem(db, t2)!.default_answer).toBe("A");
	});
	test("wb add follows the same rules for agents; Kostas's own items, there or on the page, are never changed", async () => {
		const db = freshDb();
		const refused = await wb(db, ["add", "Pick a colour", "--approval", "routine", "--option", "Red", "--option", "Blue", "--body", BRIEF]);
		expect(refused.code).toBe(1);
		expect(refused.text).toContain("Nothing was filed");
		const ok = await wb(db, ["add", "Check the wording", "--kind", "review", "--body", BRIEF]);
		expect(ok.code).toBe(0);
		expect(ok.text).toContain("closes with no objections");
		expect((await wb(db, ["add", "Pick a colour", "--option", "Red", "--option", "Blue"], "kostas")).code).toBe(0);
		expect((await wb(db, ["add", "My review", "--kind", "review"], "kostas")).code).toBe(0);
		const mine = db.query("SELECT default_answer FROM items WHERE title = 'My review'").get() as { default_answer: string };
		expect(mine.default_answer).toBe("");
		const web = await fileItem(db, { item: { title: "From the page", project: "demo", kind: "review" }, author: "web", byAgent: false });
		expect(getItem(db, web.id)!.default_answer).toBe("");
		expect(web.goesAhead).toBe("");
	});
	test("a review made a decision leaves No objections behind: the recommendation, or a refusal", async () => {
		const db = freshDb();
		const call = mcp(db);
		const r = await call("add_item", { title: "Check the wording", kind: "review", body: BRIEF });
		const ref = r.data.item.ref;
		const id = idOf(db, ref);
		const refused = await call("update_item", { ref, kind: "decision", approval: "routine", options: ["X", "Y"] });
		expect(refused.error).toBe(true);
		expect(refused.text).toContain("Nothing was changed");
		expect(getItem(db, id)!.kind).toBe("review");
		const ok = await call("update_item", { ref, kind: "decision", approval: "routine", options: ["X", "Y"], recommended: "Y" });
		expect(ok.error).toBe(false);
		expect(getItem(db, id)!.default_answer).toBe("Y");
		expect(getItem(db, id)!.decide_by).toBeTruthy();
		past(db, id);
		applyDue(db);
		expect(getItem(db, id)!.answer).toBe("Y");
		// Anyone's change (here Kostas's): a review's default never carries into a decision.
		const mine = addItem(db, { title: "Mine", project: "demo", kind: "review", default_answer: "No objections", body: BRIEF }, "kostas");
		updateItem(db, mine, { kind: "decision", approval: "routine", options: ["X", "Y"] }, "kostas");
		expect(getItem(db, mine)!.default_answer).toBe("");
	});
	test("new options drop a default or recommendation that isn't among them, then work the way out again", async () => {
		const db = freshDb();
		const call = mcp(db);
		const d = await call("add_item", { title: "Pick a name", approval: "routine", options: ["A", "B"], recommended: "B", body: `${BRIEF} I recommend B.` });
		const ref = d.data.item.ref;
		const id = idOf(db, ref);
		expect(getItem(db, id)!.default_answer).toBe("B");
		// Still among them: kept.
		await call("update_item", { ref, options: ["A", "B", "C"] });
		expect(getItem(db, id)!.default_answer).toBe("B");
		const refused = await call("update_item", { ref, options: ["A", "C"] });
		expect(refused.error).toBe(true);
		expect(refused.text).toContain("Nothing was changed");
		const ok = await call("update_item", { ref, options: ["A", "C"], recommended: "C" });
		expect(ok.error).toBe(false);
		expect(getItem(db, id)!).toMatchObject({ default_answer: "C", recommended: JSON.stringify(["C"]) });
		// Kostas's own edit: what no longer fits is dropped.
		updateItem(db, id, { options: ["D", "E"] }, "kostas");
		expect(getItem(db, id)!).toMatchObject({ default_answer: "", recommended: "" });
		// Pick many: one pick gone drops the default.
		const m = addItem(db, { title: "Extras", project: "demo", kind: "decision", approval: "routine", options: ["X", "Y"], pick: "many", default_answer: ["X", "Y"], body: BRIEF }, "kostas");
		updateItem(db, m, { options: ["X", "Z"] }, "kostas");
		expect(getItem(db, m)!.default_answer).toBe("");
	});
	test("a decision without options takes default; the refusal says so", async () => {
		const db = freshDb();
		const call = mcp(db);
		const none = await call("add_item", { title: "When to launch", kind: "decision", approval: "routine", body: BRIEF });
		expect(none.error).toBe(true);
		expect(none.text).toContain("or default if it has no options");
		const ok = await call("add_item", { title: "When to launch", kind: "decision", approval: "routine", default: "Friday", body: `${BRIEF} I recommend Friday.` });
		expect(ok.error).toBe(false);
		expect(ok.data.item.default).toBe("Friday");
		expect(ok.text).toContain("goes ahead with Friday on");
	});
});

describe("asked again", () => {
	test("a review given back and handed to Kostas again gets a deadline again", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Look at the header", project: "demo", kind: "review", owner: "kostas", body: BRIEF, default_answer: "No objections" }, "agent");
		expect(getItem(db, id)!.decide_by).toBeTruthy();
		giveBack(db, id, "Try the logo on the right");
		expect(getItem(db, id)!.decide_by).toBeNull();
		updateItem(db, id, { owner: "kostas" }, "agent");
		expect(getItem(db, id)!.decide_by).toBeTruthy();
		expect(applyDue(db, new Date(Date.now() + 365 * 86400e3))).toHaveLength(1);
	});
	test("an answered decision asked again is open again", () => {
		const db = freshDb();
		const d = addItem(db, { title: "Which sync?", project: "demo", kind: "decision", owner: "kostas", body: BRIEF, options: ["CRDT", "LWW"], recommended: "CRDT" }, "agent");
		answerItem(db, d, "CRDT");
		expect(getItem(db, d)!.owner).toBe("agent");
		updateItem(db, d, { owner: "kostas", options: ["LWW", "OT"], recommended: "LWW" }, "agent");
		const i = getItem(db, d)!;
		expect(i.answer).toBe("");
		expect(notes(db, d).some((n) => n.includes("answer: CRDT"))).toBe(true);
	});
});

describe("an answer taken back", () => {
	const decision = (db: ReturnType<typeof freshDb>) =>
		addItem(db, { title: "Which sync?", project: "demo", kind: "decision", owner: "kostas", body: BRIEF, options: ["CRDT", "LWW"], recommended: "CRDT" }, "agent");
	test("the decision is open again, Kostas's, with no answer, and its ruling retired", () => {
		const db = freshDb();
		const d = decision(db);
		answerItem(db, d, "CRDT");
		expect(answerRuling(db, d)!.retired_at).toBeNull();
		const i = reopenAsk(db, d);
		expect(i.owner).toBe("kostas");
		expect(i.status).toBe("todo");
		expect(i.answer).toBe("");
		expect(needsKostas(i)).toBe(true);
		expect(notes(db, d)).toContain("Answer taken back: CRDT");
		expect(answerRuling(db, d)!.retired_at).toBeTruthy();
	});
	test("answering again, the same or another, drafts the ruling afresh", () => {
		const db = freshDb();
		const d = decision(db);
		answerItem(db, d, "CRDT");
		reopenAsk(db, d);
		answerItem(db, d, "CRDT");
		expect(answerRuling(db, d)!.retired_at).toBeNull();
		reopenAsk(db, d);
		answerItem(db, d, "LWW");
		const r = answerRuling(db, d)!;
		expect(r.retired_at).toBeNull();
		expect(r.from_answer).toBe("LWW");
		expect(getItem(db, d)!.answer).toBe("LWW");
	});
	test("a pick-many answer and one an agent already started on come back too", () => {
		const db = freshDb();
		const d = addItem(db, { title: "Which?", project: "demo", kind: "decision", owner: "kostas", body: BRIEF, options: ["A", "B", "C"], pick: "many" }, "agent");
		answerItem(db, d, ["A", "C"]);
		updateItem(db, d, { status: "doing" }, "agent");
		const i = reopenAsk(db, d);
		expect(i.status).toBe("todo");
		expect(i.owner).toBe("kostas");
		expect(i.picks).toBe("");
	});
	test("only an answered decision; an open one stays as it is", () => {
		const db = freshDb();
		const d = decision(db);
		expect(reopenAsk(db, d).owner).toBe("kostas");
		expect(notes(db, d).some((n) => n.startsWith("Answer taken back"))).toBe(false);
		const n = addItem(db, { title: "Seen", project: "demo", kind: "notice", body: BRIEF }, "agent");
		resolveAsk(db, n, { ack: true });
		expect(() => reopenAsk(db, n)).toThrow("only a decision");
	});
});
