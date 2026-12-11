// Project folders per computer (src/folders.ts): finding this computer's folder for a project, the paths turned
// into this computer's and back, folders set by hand, what a helper found, and `wb project folder`.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, type CliCtx } from "../src/cli";
import { addProject, getProject, projectForPath, removeProject, type Db } from "../src/db";
import { launchCwd, places } from "../src/dispatch";
import {
	computerFolders,
	folderRows,
	normRemote,
	noteFound,
	originOf,
	placesFor,
	setHere,
	setProjectFolder,
	toBoard,
	toLocal,
	underHome,
	useFolders,
	useLocalFolders,
} from "../src/folders";
import { folderState } from "../src/health";
import { freshDb } from "./helpers";

const tmp = (name: string) => mkdtempSync(join(process.env.WB_TEST_DIR!, `${name}-`));
/** A git checkout at `dir` whose origin is `url` (only its config: nothing here runs git). */
function repo(dir: string, url: string) {
	mkdirSync(join(dir, ".git"), { recursive: true });
	writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`);
	return dir;
}

afterEach(() => useFolders([]));

describe("finding a project's folder on this computer", () => {
	test("remotes match however they're written", () => {
		const want = "github.com/kostas/workbench";
		for (const url of ["git@github.com:kostas/workbench.git", "https://github.com/Kostas/workbench", "ssh://git@github.com/kostas/workbench/", "https://user@github.com/kostas/workbench.git"])
			expect(normRemote(url)).toBe(want);
		expect(normRemote("")).toBe("");
		expect(normRemote("/home/kostas/Projects/x")).toBe("/home/kostas/projects/x");
	});

	test("a checkout's origin is read from its git config, a worktree's from its common folder", () => {
		const dir = repo(join(tmp("origin"), "app"), "git@github.com:me/app.git");
		expect(originOf(dir)).toBe("github.com/me/app");
		const wt = join(tmp("wt"), "app-wt");
		mkdirSync(join(dir, ".git", "worktrees", "app-wt"), { recursive: true });
		writeFileSync(join(dir, ".git", "worktrees", "app-wt", "commondir"), "../..\n");
		mkdirSync(wt, { recursive: true });
		writeFileSync(join(wt, ".git"), `gitdir: ${join(dir, ".git", "worktrees", "app-wt")}\n`);
		expect(originOf(wt)).toBe("github.com/me/app");
		expect(originOf(tmp("none"))).toBe("");
	});

	test("the same path under this home, in another letter case when only one folder matches", () => {
		const home = tmp("home");
		mkdirSync(join(home, "Projects", "ByzantineDocs"), { recursive: true });
		mkdirSync(join(home, "Projects", "akolouthies"), { recursive: true });
		expect(underHome("/home/kostas/Projects/akolouthies", home)).toBe(join(home, "Projects", "akolouthies"));
		expect(underHome("/home/kostas/Projects/byzantinedocs", home)).toBe(join(home, "Projects", "ByzantineDocs"));
		expect(underHome("/Users/kostas/Projects/akolouthies", home)).toBe(join(home, "Projects", "akolouthies"));
		expect(underHome("/home/kostas/Projects/missing", home)).toBe("");
		expect(underHome("/srv/akolouthies", home)).toBe("");
		// Two folders that differ only in case: neither is guessed.
		mkdirSync(join(home, "Projects", "Twin"), { recursive: true });
		mkdirSync(join(home, "Projects", "TWIN"), { recursive: true });
		expect(underHome("/home/kostas/Projects/twin", home)).toBe("");
	});

	test("set by hand, then the board's own, then under this home, then by the git remote", () => {
		const home = tmp("home");
		const own = tmp("own");
		mkdirSync(join(home, "Projects", "near"), { recursive: true });
		const byRemote = repo(join(home, "Projects", "Expo", "ExpoDemo"), "https://github.com/me/expo-demo.git");
		repo(join(home, "Projects", "other-clone"), "https://github.com/me/elsewhere.git");
		const handSet = tmp("hand");
		const got = placesFor(
			[
				{ slug: "own", path: own },
				{ slug: "near", path: "/home/kostas/Projects/near" },
				{ slug: "expo", path: "/home/kostas/Projects/ExpoDemo", remote: "git@github.com:me/expo-demo.git" },
				{ slug: "hand", path: "/home/kostas/Projects/hand", here: handSet },
				{ slug: "gone", path: "/home/kostas/Projects/gone", remote: "github.com/me/nowhere" },
				{ slug: "set-missing", path: own, here: "/nowhere/at/all" },
			],
			{ home },
		);
		const by = Object.fromEntries(got.map((p) => [p.slug, p]));
		expect(by.own).toMatchObject({ folder: own, how: "same", exists: true });
		expect(by.near).toMatchObject({ folder: join(home, "Projects", "near"), how: "home" });
		expect(by.expo).toMatchObject({ folder: byRemote, how: "remote" });
		expect(by.hand).toMatchObject({ folder: handSet, how: "set", exists: true });
		expect(by["set-missing"]).toMatchObject({ how: "set", exists: false });
		expect(by.gone).toBeUndefined();
	});

	test("one checkout isn't given to two projects by its remote", () => {
		const home = tmp("home");
		const a = repo(join(home, "Projects", "site"), "github.com/me/site");
		const got = placesFor(
			[
				{ slug: "site", path: "/home/kostas/Projects/website", remote: "github.com/me/site" },
				{ slug: "site-copy", path: "/home/kostas/Projects/website-copy", remote: "github.com/me/site" },
			],
			{ home },
		);
		expect(got).toEqual([{ slug: "site", path: "/home/kostas/Projects/website", folder: a, how: "remote", exists: true }]);
	});
});

describe("board paths and this computer's", () => {
	test("toLocal and toBoard turn a project's folder and what's inside it into the other", () => {
		useFolders([
			{ path: "/home/kostas/Projects/workbench", folder: "/home/kx/Projects/workbench" },
			{ path: "/home/kostas/Projects/same", folder: "/home/kostas/Projects/same" },
		]);
		expect(toLocal("/home/kostas/Projects/workbench")).toBe("/home/kx/Projects/workbench");
		expect(toLocal("/home/kostas/Projects/workbench/.claude/worktrees/x")).toBe("/home/kx/Projects/workbench/.claude/worktrees/x");
		expect(toLocal("/home/kostas/Projects/workbench-old")).toBe("/home/kostas/Projects/workbench-old");
		expect(toLocal("/home/kostas/Projects/same/src")).toBe("/home/kostas/Projects/same/src");
		expect(toBoard("/home/kx/Projects/workbench/src")).toBe("/home/kostas/Projects/workbench/src");
		expect(toBoard("/home/kx/elsewhere")).toBe("/home/kx/elsewhere");
		expect(toLocal("")).toBe("");
	});

	test("a run starts in this computer's folder, and says the board's", () => {
		const here = tmp("laptop");
		const wt = join(here, ".claude", "worktrees", "w1");
		mkdirSync(wt, { recursive: true });
		useFolders([{ path: "/home/kostas/Projects/app", folder: here }]);
		expect(launchCwd({ cwd: "/home/kostas/Projects/app", folder: "" })).toBe(here);
		expect(launchCwd({ cwd: "/home/kostas/Projects/app/.claude/worktrees/w1", folder: "/home/kostas/Projects/app" })).toBe(wt);
		// A worktree that's gone here: the project's folder.
		expect(launchCwd({ cwd: "/home/kostas/Projects/app/.claude/worktrees/gone", folder: "/home/kostas/Projects/app" })).toBe(here);
		expect(places.has("/home/kostas/Projects/app")).toBe(true);
		expect(folderState("/home/kostas/Projects/app").exists).toBe(true);
	});
});

describe("folders on the board", () => {
	let db: Db;

	test("a folder set by hand is per computer, and goes with its project", () => {
		db = freshDb();
		expect(setProjectFolder(db, "demo", "lap1", "/home/kx/Projects/demo/")).toBe("/home/kx/Projects/demo");
		setProjectFolder(db, "demo", "", "/home/me/demo");
		expect(setHere(db, "lap1").get("demo")).toBe("/home/kx/Projects/demo");
		expect(setHere(db, "").get("demo")).toBe("/home/me/demo");
		expect(setHere(db, "pc").size).toBe(0);
		expect(() => setProjectFolder(db, "demo", "lap1", "Projects/demo")).toThrow(/full path/);
		expect(() => setProjectFolder(db, "nope", "lap1", "/x")).toThrow(/no project/);
		expect(setProjectFolder(db, "demo", "lap1", "")).toBe("");
		expect(setHere(db, "lap1").size).toBe(0);
		addProject(db, { slug: "temp", name: "Temp", path: "/tmp/temp" });
		setProjectFolder(db, "temp", "lap1", "/x/temp");
		removeProject(db, "temp");
		expect(folderRows(db).map((r) => r.project)).toEqual(["demo"]);
	});

	test("what a helper found replaces what it found before, never what was set by hand, and records remotes", () => {
		db = freshDb();
		addProject(db, { slug: "app", name: "App", path: "/home/kostas/Projects/app" });
		setProjectFolder(db, "demo", "lap1", "/hand/demo");
		const found = [
			{ slug: "app", folder: "/home/kx/Projects/app", how: "home" as const },
			{ slug: "demo", folder: "/home/kx/demo", how: "home" as const },
			{ slug: "ghost", folder: "/x", how: "home" as const },
		];
		expect(noteFound(db, "lap1", found, { app: "git@github.com:me/app.git" })).toBe(true);
		expect(folderRows(db).map((r) => [r.project, r.device, r.path, r.how])).toEqual([
			["app", "lap1", "/home/kx/Projects/app", "home"],
			["demo", "lap1", "/hand/demo", "set"],
		]);
		// No remote was known yet: one found under the home counts.
		expect(getProject(db, "app")!.remote).toBe("github.com/me/app");
		// The same again changes nothing.
		expect(noteFound(db, "lap1", found, { app: "github.com/me/app" })).toBe(false);
		// A computer that has the board's folder knows the remote better than one that found a look-alike.
		expect(noteFound(db, "lap1", found, { app: "github.com/someone/app" })).toBe(false);
		expect(noteFound(db, "pc", [{ slug: "app", folder: "/home/kostas/Projects/app", how: "same" }], { app: "github.com/me/app-renamed" })).toBe(true);
		expect(getProject(db, "app")!.remote).toBe("github.com/me/app-renamed");
		expect(noteFound(db, "lap1", [], {})).toBe(true);
		expect(folderRows(db).filter((r) => r.device === "lap1").map((r) => r.how)).toEqual(["set"]);
	});

	test("Settings lists each computer's folder under its device's name; a board on a computer, its own", () => {
		db = freshDb();
		db.query("INSERT INTO devices (id, name, token_hash) VALUES ('lap1', 'Laptop', 'h1')").run();
		noteFound(db, "lap1", [{ slug: "demo", folder: "/home/kx/demo", how: "home" }], {});
		noteFound(db, "gone-device", [{ slug: "demo", folder: "/old", how: "home" }], {});
		expect(computerFolders(db, true).get("demo")).toEqual([{ device: "lap1", name: "Laptop", path: "/home/kx/demo", how: "home" }]);
		const own = tmp("own");
		addProject(db, { slug: "here", name: "Here", path: own });
		expect(computerFolders(db, false).get("here")).toEqual([{ device: "", name: "This computer", path: own, how: "same" }]);
	});

	test("on a board on this computer, a folder set by hand is where its runs and git go", () => {
		db = freshDb();
		const there = tmp("moved");
		addProject(db, { slug: "moved", name: "Moved", path: "/home/someone-else/Projects/moved" });
		setProjectFolder(db, "moved", "", there);
		useLocalFolders(db);
		expect(toLocal("/home/someone-else/Projects/moved/src")).toBe(`${there}/src`);
		expect(projectForPath(db, toBoard(`${there}/src`))?.slug).toBe("moved");
	});
});

describe("wb project folder", () => {
	const cli = async (db: Db, args: string[], o: Record<string, unknown> = {}, extra: Partial<CliCtx> = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli({
			db,
			args,
			o: o as never,
			cwd: "/tmp",
			author: "kostas",
			tty: false,
			base: "",
			port: 0,
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			read: async () => {
				throw new Error("no files");
			},
			write: async () => {},
			...extra,
		});
		return { code, out: out.join("\n"), err: err.join("\n") };
	};

	test("sets this computer's folder (relative to where wb runs), shows it, and lets it go", async () => {
		const db = freshDb();
		const base = tmp("cwd");
		mkdirSync(join(base, "demo"));
		let r = await cli(db, ["project", "folder", "demo", "demo"], {}, { cwd: base });
		expect(r.code).toBe(0);
		expect(r.out).toBe(`demo is in ${join(base, "demo")} on this computer`);
		expect(setHere(db, "").get("demo")).toBe(join(base, "demo"));
		r = await cli(db, ["project", "folder", "demo"]);
		expect(r.out).toContain(`demo on this computer: ${join(base, "demo")}  (set by hand)`);
		expect(r.out).toContain("the board's folder: /tmp/demo");
		r = await cli(db, ["project", "folder", "demo"], { clear: true });
		expect(r.out).toBe("demo: this computer finds its own folder again");
		expect(folderRows(db)).toEqual([]);
		r = await cli(db, ["project", "folder", "nope", "/x"]);
		expect(r.code).toBe(1);
	});

	test("on the cloud board it's the device's that runs it, and lists the other computers", async () => {
		const db = freshDb();
		db.query("INSERT INTO devices (id, name, token_hash) VALUES ('lap1', 'Laptop', 'h1'), ('pc1', 'PC', 'h2')").run();
		noteFound(db, "pc1", [{ slug: "demo", folder: "/tmp/demo", how: "same" }], {});
		let r = await cli(db, ["project", "folder", "demo", "/home/kx/demo"], {}, { device: "lap1" });
		expect(r.code).toBe(0);
		expect(setHere(db, "lap1").get("demo")).toBe("/home/kx/demo");
		r = await cli(db, ["project", "folder", "demo"], {}, { device: "lap1" });
		expect(r.out).toContain("demo on this computer: /home/kx/demo  (set by hand)");
		expect(r.out).toContain("on PC: /tmp/demo  (the board's folder)");
		r = await cli(db, ["project", "folder"], {}, { device: "pc1" });
		expect(r.out).toContain("/tmp/demo  (the board's folder)");
	});

	test("no project can be called folder, so wb project folder never makes one", async () => {
		const db = freshDb();
		expect(() => addProject(db, { slug: "folder", name: "Folder", path: "/x" })).toThrow(/wb project uses for itself/);
		const r = await cli(db, ["project", "folder", "akolouthies"]);
		expect(r.code).toBe(1);
		expect(r.err).toContain('unknown project "akolouthies"');
		expect((await cli(db, ["project", "folder"])).code).toBe(0);
		expect(getProject(db, "folder")).toBeUndefined();
	});

	test("wb finds the project by the folder as the board names it", async () => {
		const db = freshDb();
		addProject(db, { slug: "app", name: "App", path: "/home/kostas/Projects/app" });
		const r = await cli(db, ["ls"], {}, { cwd: "/home/kx/Projects/app/src", folder: "/home/kostas/Projects/app/src" });
		expect(r.err).not.toContain("not inside a known project");
		expect(r.code).toBe(0);
	});
});
