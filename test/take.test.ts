// Taking an item (take.ts): a person's name on it, who has it in the lists, taking it over, letting go, lapsing when
// it's finished or quiet, and that an agent can't be started on it by someone else (itemRefusal).
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem, listItems, updateItem } from "../src/db";
import { addPerson, askerOf, OWNER_ID } from "../src/people";
import { holds, letGo, takeFor, TAKE_LAPSE_DAYS } from "../src/take";
import { itemRefusal } from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { freshDb } from "./helpers";

const folder = mkdtempSync(join(process.env.WB_TEST_DIR!, "take-"));
const board = () => {
	const db = freshDb();
	addProject(db, { slug: "repo", name: "Repo", path: folder });
	updateSettings(db, { name: "Konstantinos" });
	return { db, maria: addPerson(db, "Maria").id, task: () => addItem(db, { title: "Build it", project: "repo", owner: "agent" }) };
};

describe("taking an item", () => {
	test("take, shown in lists by name, and the history says who", () => {
		const { db, maria, task } = board();
		const t = task();
		takeFor(db, t, maria, "Maria");
		const i = getItem(db, t)!;
		expect(i.taken_by).toBe(maria);
		expect(i.taken_name).toBe("Maria");
		expect(i.notes.at(-1)!.text).toBe("Maria took it");
		// Taking changes nothing an agent reads: agents aren't held back for it.
		expect(i.member_touched).toBe("");
		expect(listItems(db, {}).find((x) => x.id === t)!.taken_name).toBe("Maria");
		// Taking it again changes nothing.
		takeFor(db, t, maria, "Maria");
		expect(getItem(db, t)!.notes.filter((n) => n.text.includes("took it")).length).toBe(1);
	});

	test("someone else has it: refused, unless taken over", () => {
		const { db, maria, task } = board();
		const t = task();
		takeFor(db, t, maria, "Maria");
		expect(() => takeFor(db, t, OWNER_ID, "kostas")).toThrow("Maria has wb-");
		takeFor(db, t, OWNER_ID, "kostas", { over: true });
		const i = getItem(db, t)!;
		expect(i.taken_name).toBe("Konstantinos");
		expect(i.notes.at(-1)!.text).toBe("Konstantinos took it over from Maria");
	});

	test("let go: only whoever has it, or the owner", () => {
		const { db, maria, task } = board();
		const ana = addPerson(db, "Ana").id;
		const t = task();
		takeFor(db, t, maria, "Maria");
		expect(() => letGo(db, t, ana, "Ana")).toThrow("only they can let it go");
		letGo(db, t, maria, "Maria");
		expect(getItem(db, t)!.taken_name).toBeUndefined();
		expect(getItem(db, t)!.taken_by).toBe("");
		takeFor(db, t, maria, "Maria");
		letGo(db, t, OWNER_ID, "kostas");
		expect(getItem(db, t)!.notes.at(-1)!.text).toBe("Konstantinos let go of it for Maria");
	});

	test("lets go by itself: finished, or quiet for days", () => {
		const { db, maria, task } = board();
		const t = task();
		takeFor(db, t, maria, "Maria");
		updateItem(db, t, { status: "done" }, "agent");
		expect(getItem(db, t)!.taken_name).toBeUndefined();
		const old = new Date(Date.now() - (TAKE_LAPSE_DAYS + 1) * 864e5).toISOString().slice(0, 19).replace("T", " ");
		const base = { status: "todo" as const, taken_by: maria, taken_at: old, updated_at: old, alive_at: null };
		expect(holds(base)).toBe(false);
		expect(holds({ ...base, alive_at: new Date().toISOString() })).toBe(true);
	});

	test("an agent isn't started on what someone else has", () => {
		const { db, maria, task } = board();
		const t = task();
		expect(itemRefusal(db, getItem(db, t)!, false, false, maria)).toBeUndefined();
		takeFor(db, t, maria, "Maria");
		expect(itemRefusal(db, getItem(db, t)!, false, false, maria)).toBeUndefined();
		expect(itemRefusal(db, getItem(db, t)!)).toMatch(/^Maria has wb-\w+: ask them, or take it over first$/);
	});

	test("wb take, --over and --let-go", async () => {
		const { db, maria, task } = board();
		const t = task();
		const ref = `wb-${getItem(db, t)!.ref}`;
		const wb = async (argv: string[], who = askerOf(db, null)) => {
			const { values: o, positionals: args } = parseWb(argv);
			const lines: string[] = [];
			const code = await runCli({ db, args, o, cwd: "/tmp", author: who.owner ? "kostas" : who.person.name, who, tty: false, base: "", port: 0, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), read: async () => "", write: async () => {} } as never);
			return { code, text: lines.join("\n") };
		};
		const asMaria = { ...askerOf(db, null), person: { id: maria, name: "Maria", role: "member" as const, created_at: "" }, owner: false };
		expect((await wb(["take", ref], asMaria)).text).toContain("(Maria has it)");
		expect((await wb(["take", ref])).code).not.toBe(0);
		expect((await wb(["take", ref, "--over"])).text).toContain("(Konstantinos has it)");
		expect((await wb(["take", ref, "--let-go"])).text).not.toContain("has it)");
	});
});
