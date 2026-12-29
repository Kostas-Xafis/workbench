// The landing desk (landing.ts): finished agent work settles by itself against a real git repo in a temp folder: a
// branch merged, one merged under another name (a commit naming the item), one lost, one clean, one that conflicts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem, updateItem, type Db } from "../src/db";
import { agentsView, forgetGit } from "../src/agents";
import { diffstat, forgetLanding, itemDiff, landingFacts, landingGit, landingNightly, NIGHT_MS, settleLanding } from "../src/landing";
import type { From } from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { freshDb } from "./helpers";

const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "landing-"));
const repo = join(dir, "repo");
mkdirSync(repo);
const git = (...args: string[]) => {
	const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
	if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
	return p.stdout.toString().trim();
};
const commit = (file: string, text: string, msg: string) => {
	writeFileSync(join(repo, file), text);
	git("add", file);
	git("commit", "-q", "-m", msg);
};
/** Every object file git keeps loose, so a test can see the pass wrote none. */
const looseObjects = () =>
	readdirSync(join(repo, ".git", "objects"))
		.filter((d) => /^[0-9a-f]{2}$/.test(d))
		.flatMap((d) => readdirSync(join(repo, ".git", "objects", d)))
		.sort();

const here: From = { where: "local", label: "this computer" };
let db: Db;
const ids: Record<string, number> = {};
const ref = (k: string) => getItem(db, ids[k])!.ref;

beforeAll(() => {
	db = freshDb();
	addProject(db, { slug: "repo", name: "Repo", path: repo });
	updateSettings(db, { "agents.on": true, "agents.per-day": 50 });
	const done = (k: string, branch: string) => {
		ids[k] = addItem(db, { title: `Work ${k}`, project: "repo", owner: "agent", branch });
		updateItem(db, ids[k], { status: "done" }, "agent", `done on ${branch}`);
	};
	done("merged", "feat-merged");
	done("renamed", "feat-old-name");
	done("lost", "feat-lost");
	done("clean", "feat-clean");
	done("conflict", "feat-conflict");
	done("shared", "feat-clean");

	git("init", "-q");
	commit("a.txt", "one\ntwo\nthree\n", "start");
	// Merged with its branch kept.
	git("checkout", "-q", "-b", "feat-merged");
	commit("m.txt", "m\n", `merged work (wb-${ref("merged")})`);
	git("checkout", "-q", "master");
	git("merge", "-q", "--no-ff", "-m", "Merge feat-merged", "feat-merged");
	// Landed under another name: the branch the item names is gone, a commit on master names the item.
	git("checkout", "-q", "-b", "feat-new-name");
	commit("r.txt", "r\n", `renamed work (wb-${ref("renamed")})`);
	git("checkout", "-q", "master");
	git("merge", "-q", "--no-ff", "-m", `Merge: renamed work (wb-${ref("renamed")})`, "feat-new-name");
	db.query("UPDATE items SET revision = ? WHERE id = ?").run(git("rev-parse", "master"), ids.renamed);
	git("branch", "-q", "-D", "feat-new-name");
	// A body that mentions the lost item doesn't land it.
	commit("x.txt", "x\n", `unrelated\n\nfollows up wb-${ref("lost")}`);
	// Clean: a new file. Conflicting: the line master changes too.
	git("checkout", "-q", "-b", "feat-clean");
	commit("c.txt", "c1\nc2\n", `clean work (wb-${ref("clean")})`);
	git("checkout", "-q", "master");
	git("checkout", "-q", "-b", "feat-conflict");
	commit("a.txt", "one\nTWO on the branch\nthree\n", `conflicting work (wb-${ref("conflict")})`);
	git("checkout", "-q", "master");
	commit("a.txt", "one\nTWO on master\nthree\n", "master moves on");
});
afterAll(() => {
	forgetLanding();
	forgetGit();
});

describe("the pass on the computer", () => {
	test("merged, landed by its ref, lost, clean and conflicting; nothing written to the repo", async () => {
		const before = looseObjects();
		const want = ["merged", "renamed", "lost", "clean", "conflict"].map((k) => ({ ref: ref(k), branch: getItem(db, ids[k])!.branch, revision: getItem(db, ids[k])!.revision }));
		const f = await landingFacts({ slug: "repo", path: repo }, want);
		expect(f.ok).toBe(true);
		expect(f.base).toBe("master");
		const by = Object.fromEntries(f.items.map((x) => [x.ref, x]));
		expect(by[ref("merged")]).toMatchObject({ where: "local", landed: { by: "branch", into: "master" } });
		expect(by[ref("merged")].landed?.subject).toBe(`merged work (wb-${ref("merged")})`);
		expect(by[ref("renamed")]).toMatchObject({ where: "gone", landed: { by: "ref", into: "master", subject: `Merge: renamed work (wb-${ref("renamed")})` } });
		expect(by[ref("lost")]).toMatchObject({ where: "gone", landed: null });
		expect(by[ref("clean")]).toMatchObject({ where: "local", landed: null, ahead: 1, files: 1, added: 2, removed: 0, last: `clean work (wb-${ref("clean")})`, clean: true });
		expect(by[ref("conflict")]).toMatchObject({ where: "local", landed: null, ahead: 1, files: 1, added: 1, removed: 1, clean: false });
		// merge-tree's trial merges went to a folder of their own.
		expect(looseObjects()).toEqual(before);
	});

	test("a branch name that would be an option is never handed to git", async () => {
		const f = await landingFacts({ slug: "repo", path: repo }, [{ ref: "zzzz", branch: "--output=/tmp/x" }]);
		expect(f.items[0]).toMatchObject({ where: "gone", landed: null });
		await expect(diffstat({ slug: "repo", path: repo }, "--output=/tmp/x")).rejects.toThrow("isn't on this computer");
	});

	test("what a branch changes: its commits and every file", async () => {
		const d = await diffstat({ slug: "repo", path: repo }, "feat-clean");
		expect(d).toMatchObject({ branch: "feat-clean", base: "master", added: 2, removed: 0 });
		expect(d.files).toEqual([{ path: "c.txt", added: 2, removed: 0 }]);
		expect(d.commits.map((c) => c.subject)).toEqual([`clean work (wb-${ref("clean")})`]);
		const viaItem = await itemDiff(db, ids.clean);
		expect(viaItem.files).toHaveLength(1);
		await expect(itemDiff(db, ids.lost)).rejects.toThrow("isn't on this computer");
	});
});

describe("on the board", () => {
	test("the Agents place: landed leaves (with its note once), lost apart, ready with what it changes", async () => {
		forgetLanding();
		forgetGit();
		const v = await agentsView(db, { project: "repo" }, here);
		const at = (list: { item: { id: number } }[]) => list.map((x) => x.item.id).sort();
		// Two items on feat-clean: one card, the newest's.
		expect(at(v.ready)).toEqual([ids.conflict, ids.shared].sort());
		expect(at(v.lost)).toEqual([ids.lost]);
		expect(v.lost[0].unknown).toContain("branch gone");
		expect(v.counts).toMatchObject({ ready: 2, lost: 1 });
		const clean = v.ready.find((x) => x.item.id === ids.shared)!;
		expect(clean.also.map((i) => i.id)).toEqual([ids.clean]);
		expect(clean.diff).toMatchObject({ ahead: 1, files: 1, added: 2, removed: 0, clean: true });
		expect(v.ready.find((x) => x.item.id === ids.conflict)!.diff?.clean).toBe(false);
		// The one found by its ref gets its note; the merged one needs none (git says so while the branch is there).
		const notes = (k: string) => getItem(db, ids[k])!.notes.filter((n) => n.text.startsWith("Landed: "));
		expect(notes("renamed").map((n) => n.text)).toEqual([`Landed: found in master as ${git("log", "-1", "--format=%h", `--grep=Merge: renamed`)} Merge: renamed work (wb-${ref("renamed")})`]);
		expect(notes("renamed")[0].author).toBe("workbench");
		expect(notes("merged")).toEqual([]);
		// Finished says merged for both.
		const fin = Object.fromEntries(v.finished.map((f) => [f.item.id, f.merged]));
		expect(fin[ids.renamed]).toBe(true);
		expect(fin[ids.merged]).toBe(true);
		// Once: a second look (and a fresh pass) writes nothing more.
		forgetLanding();
		await agentsView(db, { project: "repo" }, here);
		expect(notes("renamed")).toHaveLength(1);
	});

	test("a past Landed note is history, never proof when git can't say any more", async () => {
		const real = landingGit.facts;
		landingGit.facts = async () => ({ facts: [], limits: ["the computer is away"] });
		try {
			const v = await agentsView(db, { project: "repo" }, here);
			expect(v.finished.find((x) => x.item.id === ids.renamed)?.merged).toBeNull();
			expect(v.limits).toContain("the computer is away");
		} finally {
			landingGit.facts = real;
		}
	});

	test("asked about once per item and project in one pass; kept for a while", async () => {
		forgetLanding();
		const real = landingGit.facts;
		const asked: { slug: string; refs: string[]; own: string[] }[] = [];
		landingGit.facts = async (asks, maxAge, fresh) => {
			for (const a of asks) asked.push({ slug: a.project.slug, refs: a.want.map((w) => w.ref), own: a.own });
			return real(asks, maxAge, fresh);
		};
		try {
			const items = [ids.clean, ids.lost, ids.renamed].map((id) => getItem(db, id)!);
			const p = { slug: "repo", name: "Repo", path: repo, icon: "", sort: 0, archived_at: null, report_order: "[]" };
			const out = await settleLanding(db, [p], items);
			// The previous note does not suppress revalidation.
			expect(asked).toHaveLength(1);
			expect(asked[0].refs.sort()).toEqual([ref("clean"), ref("lost"), ref("renamed")].sort());
			expect(asked[0].own).toContain("feat-clean");
			expect(out.by.get(ids.lost)?.where).toBe("gone");
		} finally {
			landingGit.facts = real;
		}
	});

	test("the daily pass: once a day, over every project's finished work with a branch", async () => {
		const id = addItem(db, { title: "Later", project: "repo", owner: "agent", branch: "feat-later" });
		updateItem(db, id, { status: "done" }, "agent", "done");
		git("checkout", "-q", "-b", "feat-later-renamed");
		commit("l.txt", "l\n", `later (wb-${getItem(db, id)!.ref})`);
		git("checkout", "-q", "master");
		git("merge", "-q", "--no-ff", "-m", `Merge: later (wb-${getItem(db, id)!.ref})`, "feat-later-renamed");
		db.query("UPDATE items SET revision = ? WHERE id = ?").run(git("rev-parse", "master"), id);
		let last = 0;
		const keep = { get: () => last, set: (ms: number) => (last = ms) };
		const now = Date.now();
		expect(await landingNightly(db, keep, now)).toBe(1);
		expect(last).toBe(now);
		expect(getItem(db, id)!.notes.at(-1)!.text).toStartWith("Landed: found in master as ");
		// Not again within the day.
		expect(await landingNightly(db, keep, now + NIGHT_MS - 1)).toBeNull();
		expect(await landingNightly(db, keep, now + NIGHT_MS)).toBe(0);
	});
});

describe("open items whose work is on a branch", () => {
	test("nobody on it and commits main hasn't, or a commit in main that names it: under waiting to be merged, as what it is", async () => {
		const open = (k: string, branch: string, status: "todo" | "doing" | "waiting" = "todo") => {
			ids[k] = addItem(db, { title: `Open ${k}`, project: "repo", owner: "agent", branch });
			if (status !== "todo") updateItem(db, ids[k], { status }, "agent");
		};
		const old = (k: string) => {
			db.query("UPDATE items SET updated_at = datetime('now', '-3 days') WHERE id = ?").run(ids[k]);
			db.query("UPDATE notes SET at = datetime('now', '-3 days') WHERE item_id = ?").run(ids[k]);
		};
		const work = (k: string, branch: string) => {
			git("checkout", "-q", "-b", branch, "master");
			commit(`${k}.txt`, `${k}\n`, `${k} work (wb-${ref(k)})`);
			git("checkout", "-q", "master");
		};
		open("left", "feat-left", "doing"); // finished on its branch three days ago, and left in doing
		open("fresh", "feat-fresh", "doing"); // written to today: someone is still on it
		open("parked", "feat-parked", "waiting"); // "waiting for the merge"
		open("named", "feat-named"); // in master already, under its name
		open("empty", "feat-empty"); // a branch with nothing on it yet
		open("broke", "feat-broke"); // its run failed after the work was committed
		for (const k of ["left", "fresh", "parked", "broke"]) work(k, `feat-${k}`);
		commit("named.txt", "n\n", `named work (wb-${ref("named")})`);
		git("branch", "feat-named");
		git("branch", "feat-empty");
		old("left");
		db.query("INSERT INTO runs (item_id, project, status, ended_at, error) VALUES (?, 'repo', 'failed', datetime('now'), 'exit 1')").run(ids.broke);
		forgetLanding();
		forgetGit();
		const v = await agentsView(db, { project: "repo" }, here);
		const card = (k: string) => v.ready.find((x) => x.item.id === ids[k]);
		expect(card("left")).toMatchObject({ branch: "feat-left", ahead: 1, open: { status: "doing", state: "unmerged" }, land: { allowed: false } });
		expect(card("left")!.diff).toMatchObject({ ahead: 1, files: 1, last: `left work (wb-${ref("left")})` });
		expect(card("parked")).toMatchObject({ open: { status: "waiting", state: "unmerged" } });
		expect(card("named")).toMatchObject({ ahead: 0, open: { status: "todo", state: "in-main" } });
		expect(card("named")!.open!.found).toContain(`named work (wb-${ref("named")})`);
		expect(card("fresh")).toBeUndefined();
		expect(card("empty")).toBeUndefined();
		// Not under Stuck as "no sign of life" any more: it says what there is of it instead.
		expect(v.stuck.some((x) => x.item.id === ids.left)).toBe(false);
		// A run that failed keeps its card under Stuck, with the work that's there already.
		const broke = v.stuck.find((x) => x.item.id === ids.broke)!;
		expect(broke.why).toBe("its run failed: exit 1 · 1 commit on feat-broke isn't merged");
		// Nothing is written on an open item: "Landed" is for finished work.
		expect(getItem(db, ids.named)!.notes.some((n) => n.text.startsWith("Landed: "))).toBe(false);
		// Marked finished, it's an ordinary card: Merge it applies.
		updateItem(db, ids.left, { status: "done" }, "kostas");
		forgetLanding();
		const after = (await agentsView(db, { project: "repo" }, here)).ready.find((x) => x.item.id === ids.left)!;
		expect(after.open).toBeUndefined();
		expect(after.land.allowed).toBe(true);
	});

	test("lost looks back two weeks only: an older branch that's gone was more likely deleted after its merge", async () => {
		forgetLanding();
		expect((await agentsView(db, { project: "repo" }, here)).lost.map((x) => x.item.id)).toEqual([ids.lost]);
		db.query("UPDATE items SET done_at = datetime('now', '-20 days') WHERE id = ?").run(ids.lost);
		// An unmerged branch that's still there stays in sight that long, and longer.
		db.query("UPDATE items SET done_at = datetime('now', '-20 days') WHERE id = ?").run(ids.clean);
		forgetLanding();
		const v = await agentsView(db, { project: "repo" }, here);
		expect(v.lost).toEqual([]);
		expect(v.ready.some((x) => [x.item, ...x.also].some((i) => i.id === ids.clean))).toBe(true);
	});
});

describe("a branch with several items lands whole", () => {
	// A commit on `branch` for each item, named in its subject or not; then what `land` does with it.
	const work = (branch: string, names: string[], say: (k: string) => string) => {
		git("checkout", "-q", "-b", branch, "master");
		for (const k of names) {
			ids[k] = addItem(db, { title: `Work ${k}`, project: "repo", owner: "agent", branch });
			commit(`${k}.txt`, `${k}\n`, say(k));
			updateItem(db, ids[k], { status: "done" }, "agent", "done");
		}
		git("checkout", "-q", "master");
	};
	const view = async () => {
		forgetLanding();
		forgetGit();
		const v = await agentsView(db, { project: "repo" }, here);
		const on = (list: typeof v.ready) => list.flatMap((x) => [x.item, ...x.also]).map((i) => i.id);
		return { v, ready: on(v.ready), lost: on(v.lost), merged: (k: string) => v.finished.find((f) => f.item.id === ids[k])?.merged };
	};
	const landed = (k: string) => getItem(db, ids[k])!.notes.filter((n) => n.author === "workbench" && n.text.startsWith("Landed: found in master as "));

	test("merged with the branch kept: every item leaves the lane, whatever the commits name", async () => {
		work("feat-kept", ["kept1", "kept2", "kept3"], (k) => `${k} without a name`);
		let s = await view();
		expect(s.v.ready.find((x) => x.branch === "feat-kept")).toMatchObject({ item: { id: ids.kept3 }, ahead: 3, land: { allowed: true } });
		expect(s.v.ready.find((x) => x.branch === "feat-kept")!.also.map((i) => i.id)).toEqual([ids.kept2, ids.kept1]);
		git("merge", "-q", "--no-ff", "-m", "Merge feat-kept", "feat-kept");
		s = await view();
		for (const k of ["kept1", "kept2", "kept3"]) expect([k, s.ready.includes(ids[k]), s.lost.includes(ids[k]), s.merged(k)]).toEqual([k, false, false, true]);
	});

	test("merged and deleted, each item needs evidence for its own revision", async () => {
		work("feat-gone", ["gone1", "gone2", "gone3"], (k) => `${k} without a name`);
		git("merge", "-q", "--no-ff", "-m", `Merge feat-gone (wb-${ref("gone2")})`, "feat-gone");
		db.query("UPDATE items SET revision = ? WHERE branch = ?").run(git("rev-parse", "master"), "feat-gone");
		git("branch", "-q", "-D", "feat-gone");
		// Finished on a branch of that name long after it landed: not in that merge.
		ids.after = addItem(db, { title: "After", project: "repo", owner: "agent", branch: "feat-gone" });
		updateItem(db, ids.after, { status: "done" }, "agent", "done");
		db.query("UPDATE items SET done_at = datetime('now', '+2 hours') WHERE id = ?").run(ids.after);
		const s = await view();
		for (const k of ["gone1", "gone2", "gone3"]) {
			expect([k, s.lost.includes(ids[k]), s.merged(k)]).toEqual([k, false, true]);
			expect(landed(k).map((n) => n.text)).toEqual([expect.stringContaining(`Merge feat-gone (wb-${ref("gone2")})`)]);
		}
		expect(s.lost).toEqual([ids.after]);
		// Once.
		await view();
		expect(landed("gone1")).toHaveLength(1);
		// One the pass hadn't seen, after the others have their note: the note says where the branch landed.
		db.query("DELETE FROM notes WHERE item_id = ? AND author = 'workbench'").run(ids.gone3);
		expect((await view()).lost).toEqual([ids.after]);
		expect(landed("gone3")).toHaveLength(1);
		updateItem(db, ids.after, { status: "dropped" });
	});

	test("picked into the main branch under one item's name, the branch still there: all of it landed", async () => {
		work("feat-picked", ["picked1", "picked2"], (k) => (k === "picked1" ? `picked (wb-${ref(k)})` : "the rest"));
		commit("between.txt", "b\n", "master moves on");
		git("cherry-pick", "master..feat-picked");
		const s = await view();
		for (const k of ["picked1", "picked2"]) expect([k, s.ready.includes(ids[k]), s.merged(k)]).toEqual([k, false, true]);
		// Picked in part: what's left on the branch still waits.
		work("feat-part", ["part1", "part2"], (k) => `part (wb-${ref(k)})`);
		commit("between2.txt", "b\n", "master moves on again");
		git("cherry-pick", "feat-part~1");
		expect((await view()).ready).toEqual(expect.arrayContaining([ids.part1, ids.part2]));
	});

	test("finished and open work on one branch: one card, with what Mark finished closes", async () => {
		work("feat-mixed", ["mixed1", "mixed2"], (k) => `mixed (wb-${ref(k)})`);
		updateItem(db, ids.mixed2, { status: "todo" }, "kostas");
		let card = (await view()).v.ready.find((x) => x.branch === "feat-mixed")!;
		expect(card).toMatchObject({ item: { id: ids.mixed1 }, ahead: 2, land: { allowed: false, why: '"Work mixed2" on this branch is still queued. Finish it before merging.' } });
		expect(card.open).toBeUndefined();
		expect(card.also).toEqual([expect.objectContaining({ id: ids.mixed2, open: { status: "todo", state: "unmerged", found: "" } })]);
		// All of it open: a card of open work, the newest one's.
		updateItem(db, ids.mixed1, { status: "todo" }, "kostas");
		card = (await view()).v.ready.find((x) => x.branch === "feat-mixed")!;
		expect(card).toMatchObject({ ahead: 2, open: { state: "unmerged" }, land: { allowed: false, why: "Mark them finished first" } });
		expect(card.also).toHaveLength(1);
		for (const k of ["mixed1", "mixed2"]) updateItem(db, ids[k], { status: "done" }, "kostas");
		card = (await view()).v.ready.find((x) => x.branch === "feat-mixed")!;
		expect(card).toMatchObject({ land: { allowed: true, why: "" } });
	});
});
