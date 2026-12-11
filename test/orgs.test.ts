// Organizations (orgs.ts): the table, moving projects in and out, the old one-name setting made one, `wb org`, and
// that the table and the column travel with sync and the export.
import { describe, expect, test } from "bun:test";
import { addProject, createSchema, getProject, projects, projectsWithCounts, updateProject } from "../src/db";
import { addOrg, checkOrg, findOrg, listOrgs, orgsWithProjects, pairOrgName, removeOrg, renameOrg, setOrgOrder } from "../src/orgs";
import { getSettings, updateSettings } from "../src/settings";
import { columnsOf, readRows, tableNames, writeRows } from "../src/sync";
import { exportLines } from "../src/export";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { freshDb } from "./helpers";

type DB = ReturnType<typeof freshDb>;

const board = () => {
	const db = freshDb();
	addProject(db, { slug: "site", name: "Site", path: "/tmp/site" });
	addProject(db, { slug: "app", name: "App", path: "/tmp/app" });
	return db;
};

const wb = async (db: DB, argv: string[]) => {
	const { values: o, positionals: args } = parseWb(argv);
	const lines: string[] = [];
	const code = await runCli({
		db,
		args,
		o,
		cwd: "/tmp",
		author: "kostas",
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

describe("organizations", () => {
	test("a new one gets a slug from its name, at the end of the order; names are checked", () => {
		const db = board();
		expect(addOrg(db, "  Acme   Press ")).toEqual({ slug: "acme-press", name: "Acme Press", sort: 1 });
		expect(addOrg(db, "Ελληνικά & Co. 2")).toMatchObject({ slug: "co-2", sort: 2 });
		expect(() => addOrg(db, "acme press")).toThrow('already an organization "Acme Press"');
		expect(() => addOrg(db, "")).toThrow("needs a name");
		expect(() => addOrg(db, "x".repeat(61))).toThrow("at most 60");
		expect(() => addOrg(db, "!!!")).toThrow("a letter or a digit");
		expect(() => addOrg(db, "Personal")).toThrow("pick another name");
		expect(addOrg(db, "y".repeat(60)).name).toHaveLength(60);
		expect(findOrg(db, "ACME PRESS")?.slug).toBe("acme-press");
		expect(findOrg(db, "acme-press")?.name).toBe("Acme Press");
		expect(findOrg(db, "nope")).toBeUndefined();
	});

	test("projects move in and back to Personal; an unknown organization is refused", () => {
		const db = board();
		addOrg(db, "Acme Press");
		expect(getProject(db, "site")!.org).toBe("");
		expect(updateProject(db, "site", { org: "acme-press" }).org).toBe("acme-press");
		updateProject(db, "app", { org: "Acme-Press" });
		expect(() => updateProject(db, "demo", { org: "nope" })).toThrow('no organization "nope"');
		// Other changes leave it where it is.
		expect(updateProject(db, "site", { name: "Site 2" }).org).toBe("acme-press");
		expect(projects(db).map((p) => [p.slug, p.org])).toEqual([["demo", ""], ["site", "acme-press"], ["app", "acme-press"]]);
		expect(projectsWithCounts(db).find((p) => p.slug === "app")!.org).toBe("acme-press");
		expect(orgsWithProjects(db)).toEqual([{ slug: "acme-press", name: "Acme Press", sort: 1, projects: ["site", "app"] }]);
		expect(updateProject(db, "site", { org: "personal" }).org).toBe("");
		expect(updateProject(db, "app", { org: "" }).org).toBe("");
		expect(checkOrg(db, "PERSONAL")).toBe("");
	});

	test("rename keeps the slug; order; remove puts its projects back in Personal and deletes nothing else", () => {
		const db = board();
		addOrg(db, "Acme Press");
		addOrg(db, "Beta Works");
		updateProject(db, "site", { org: "acme-press" });
		expect(renameOrg(db, "acme-press", "Acme Ltd")).toEqual({ slug: "acme-press", name: "Acme Ltd", sort: 1 });
		expect(() => renameOrg(db, "acme-press", "beta works")).toThrow("already an organization");
		expect(() => renameOrg(db, "nope", "X")).toThrow('no organization "nope"');
		setOrgOrder(db, ["beta-works", "unknown"]);
		expect(listOrgs(db).map((o) => o.slug)).toEqual(["beta-works", "acme-press"]);
		expect(removeOrg(db, "acme-press")).toBe(1);
		expect(listOrgs(db).map((o) => o.slug)).toEqual(["beta-works"]);
		expect(projects(db).map((p) => p.slug).sort()).toEqual(["app", "demo", "site"]);
		expect(getProject(db, "site")!.org).toBe("");
		expect(() => removeOrg(db, "acme-press")).toThrow("no organization");
	});

	test("the pairing page names the organization only on a board that is one organization's alone", () => {
		const db = board();
		expect(pairOrgName(db)).toBe("");
		addOrg(db, "Acme Press");
		expect(pairOrgName(db)).toBe("");
		for (const p of ["demo", "site"]) updateProject(db, p, { org: "acme-press" });
		expect(pairOrgName(db)).toBe("");
		// An archived project outside it doesn't count.
		updateProject(db, "app", { archived: true });
		expect(pairOrgName(db)).toBe("Acme Press");
		addOrg(db, "Beta Works");
		expect(pairOrgName(db)).toBe("");
	});

	test("the old organization setting becomes an organization, with no projects in it, and is cleared", () => {
		const db = board();
		db.run(`INSERT INTO settings (key, value) VALUES ('org', '"Acme Press"')`);
		createSchema(db);
		expect(orgsWithProjects(db)).toEqual([{ slug: "acme-press", name: "Acme Press", sort: 1, projects: [] }]);
		expect(getSettings(db).org).toBe("");
		expect(db.query("SELECT COUNT(*) AS n FROM settings WHERE key = 'org'").get()).toEqual({ n: 0 });
		// Opened again: nothing more happens.
		createSchema(db);
		expect(listOrgs(db)).toHaveLength(1);
		// An older app that saves the setting again on a board with organizations: cleared, no second one.
		updateSettings(db, { org: "Other Co" });
		createSchema(db);
		expect(listOrgs(db).map((o) => o.name)).toEqual(["Acme Press"]);
		expect(getSettings(db).org).toBe("");
	});

	test("an empty setting makes nothing", () => {
		const db = board();
		db.run(`INSERT INTO settings (key, value) VALUES ('org', '""')`);
		createSchema(db);
		expect(listOrgs(db)).toEqual([]);
	});

	test("wb org lists, adds, renames, moves and removes", async () => {
		const db = board();
		expect((await wb(db, ["org"])).text).toContain("no organizations");
		expect(await wb(db, ["org", "add", "Acme Press"])).toMatchObject({ code: 0, text: expect.stringContaining("acme-press") });
		expect((await wb(db, ["org", "add", "Acme Press"])).code).toBe(1);
		expect((await wb(db, ["org", "move", "site", "acme-press"])).text).toBe("project site → Acme Press");
		expect((await wb(db, ["org", "move", "app", "Acme Press"])).code).toBe(0);
		expect((await wb(db, ["org", "move", "nope", "acme-press"])).text).toContain('unknown project "nope"');
		expect((await wb(db, ["org", "move", "demo", "nope"])).text).toContain('no organization "nope"');
		const list = (await wb(db, ["org"])).text;
		expect(list).toContain("Acme Press (acme-press) · 2 projects");
		expect(list.indexOf("site")).toBeLessThan(list.indexOf("Personal · 1 project"));
		expect(list.slice(list.indexOf("Personal"))).toContain("demo");
		expect((await wb(db, ["org", "rename", "acme-press", "Acme Ltd"])).text).toBe("organization acme-press → Acme Ltd");
		expect((await wb(db, ["org", "move", "app", "personal"])).text).toBe("project app → Personal");
		expect((await wb(db, ["org", "remove", "acme ltd"])).text).toBe("organization Acme Ltd removed; 1 project back in Personal");
		expect(listOrgs(db)).toEqual([]);
		expect((await wb(db, ["org", "frob"])).code).toBe(1);
	});

	test("the table and the column move with sync and are in the export", () => {
		const db = board();
		addOrg(db, "Acme Press");
		updateProject(db, "site", { org: "acme-press" });
		expect(tableNames(db)).toContain("orgs");
		expect(columnsOf(db, "projects")).toContain("org");
		// Rows go from one board to another as sync moves them.
		const other = freshDb();
		other.run("DELETE FROM projects");
		for (const t of ["projects", "orgs"]) {
			const cols = columnsOf(db, t);
			writeRows(other, t, cols, readRows(db, t, cols, 0).rows);
		}
		expect(orgsWithProjects(other)).toEqual(orgsWithProjects(db));
		const lines = [...exportLines(db)];
		const header = JSON.parse(lines[0]);
		expect(header.tables.find((t: { name: string }) => t.name === "orgs").columns).toEqual(["slug", "name", "sort"]);
		expect(header.tables.find((t: { name: string }) => t.name === "projects").columns).toContain("org");
		expect(lines.some((l) => l.includes('"t":"orgs"') && l.includes("Acme Press"))).toBe(true);
	});
});
