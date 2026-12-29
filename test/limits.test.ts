// Agent limits per person (dispatch.ts personLimits): each person's runs are counted apart, a member's own limits
// never go above the board's, and `wb people limits` sets them.
import { describe, expect, test } from "bun:test";
import { addItem } from "../src/db";
import { addPerson, agentLimitsOf, OWNER_ID, setAgentLimits } from "../src/people";
import { costs, personLimits, spentToday, startRefusal, type From } from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { freshDb } from "./helpers";

const board = () => {
	const db = freshDb();
	updateSettings(db, { name: "Konstantinos", "agents.on": true, "agents.at-once": 3, "agents.per-day": 5, "agents.day-dollars": 0 });
	return { db, maria: addPerson(db, "Maria").id, ana: addPerson(db, "Ana").id };
};
/** A run row, as if it had started: `ended` or still going. */
const run = (db: ReturnType<typeof freshDb>, person: string, ended = true) => {
	const item = addItem(db, { title: "x", project: "demo", owner: "agent" });
	db.query("INSERT INTO runs (item_id, project, person, ended_at, status) VALUES (?, 'demo', ?, ?, ?)").run(item, person, ended ? new Date().toISOString().slice(0, 19).replace("T", " ") : null, ended ? "done" : "running");
};
const as = (person: string): From => ({ where: "local", label: "x", person });

describe("agent limits per person", () => {
	test("a member's own limits, never above the board's; empty is the board's", () => {
		const { db, maria } = board();
		expect(personLimits(db, maria)).toMatchObject({ atOnce: 3, perDay: 5, cap: 0 });
		setAgentLimits(db, maria, { atOnce: 1, perDay: 50, cap: 2 });
		expect(personLimits(db, maria)).toMatchObject({ atOnce: 1, perDay: 5, cap: 2 });
		setAgentLimits(db, maria, { perDay: null });
		expect(agentLimitsOf(db, maria).perDay).toBeNull();
		expect(() => setAgentLimits(db, maria, { atOnce: -1 })).toThrow("0 or more");
		expect(() => setAgentLimits(db, OWNER_ID, { atOnce: 1 })).toThrow("the board's");
	});

	test("one person's day doesn't use up another's", async () => {
		const { db, maria, ana } = board();
		setAgentLimits(db, maria, { perDay: 2 });
		run(db, maria);
		run(db, maria);
		expect((await startRefusal(db, as(maria)))?.why).toContain("2 of Maria's agents started today. Daily run limit reached");
		expect(await startRefusal(db, as(ana))).toBeUndefined();
		expect(await startRefusal(db, as(OWNER_ID))).toBeUndefined();
		// The owner's own count is theirs too: five of theirs stop them, not Maria.
		for (let n = 0; n < 5; n++) run(db, OWNER_ID);
		expect((await startRefusal(db, as(OWNER_ID)))?.why).toContain("Daily run limit reached (Settings → Agents)");
		expect(await startRefusal(db, as(ana))).toBeUndefined();
	});

	test("at once, counted per person", async () => {
		const { db, maria, ana } = board();
		setAgentLimits(db, maria, { atOnce: 1 });
		run(db, maria, false);
		expect((await startRefusal(db, as(maria)))?.why).toContain("Concurrent run limit reached (Settings → People → Agent limits)");
		expect(await startRefusal(db, as(ana))).toBeUndefined();
	});

	test("wb people limits", async () => {
		const { db } = board();
		const wb = async (argv: string[]) => {
			const { values: o, positionals: args } = parseWb(argv);
			const lines: string[] = [];
			const code = await runCli({ db, args, o, cwd: "/tmp", author: "kostas", tty: false, base: "", port: 0, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), read: async () => "", write: async () => {} } as never);
			return { code, text: lines.join("\n") };
		};
		expect((await wb(["people", "limits", "Maria", "--per-day", "4", "--cost", "1.5"])).text).toBe("Maria: the board's at once, 4 per day, $1.5 a day");
		expect((await wb(["people", "limits", "maria", "--per-day", "board"])).text).toBe("Maria: the board's at once, the board's per day, $1.5 a day");
	});
});

describe("the day's dollars", () => {
	test("a member's own cap of 0 allows nothing, even under a board cap", async () => {
		const { db, maria } = board();
		updateSettings(db, { "agents.day-dollars": 5 });
		setAgentLimits(db, maria, { cap: 0 });
		expect((await startRefusal(db, as(maria)))?.limit).toBe(true);
	});
	test("a continued session counts once, however many runs it had today", async () => {
		const { db } = board();
		const item = addItem(db, { title: "x", project: "demo", owner: "agent" });
		const S = "11111111-2222-3333-4444-555555555555";
		for (let n = 0; n < 3; n++)
			db.query("INSERT INTO runs (item_id, project, session, status, ended_at) VALUES (?, 'demo', ?, 'done', datetime('now'))").run(item, S);
		db.query("INSERT INTO runs (item_id, project, session, status, ended_at, cost) VALUES (?, 'demo', '', 'done', datetime('now'), 0.5)").run(item);
		const real = costs.of;
		costs.of = async (sessions) => new Map(sessions.map((s) => [s, 3]));
		try {
			expect(await spentToday(db)).toBe(3.5);
		} finally {
			costs.of = real;
		}
	});
});
