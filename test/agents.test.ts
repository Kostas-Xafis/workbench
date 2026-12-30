// The Agents place (agents.ts) and what it stands on: signs of life (alive.ts), the stalled rule (stale.ts) and Merge
// it (dispatch.ts startLand). Agents run with a fake runner, as in dispatch.test.ts: nothing here runs the real claude.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addNote, addProject, answerItem, getItem, listItems, resolveItem, updateItem, type Db } from "../src/db";
import { forgetAlive, noteAlive } from "../src/alive";
import { agentGit, agentsView, branchState, firstLine, forgetGit, landItem, type GitRead } from "../src/agents";
import { getRun, landPrompt, latestRun, pollRuns, startRun, stopRun, type From, type Run } from "../src/dispatch";
import { repoState, type RepoState } from "../src/git";
import { addImage } from "../src/images";
import { landingGit } from "../src/landing";
import { waitOn } from "../src/links";
import { mcpHttp } from "../src/mcp";
import { parseWb } from "../src/cliargs";
import { runCli } from "../src/cli";
import { updateSettings } from "../src/settings";
import { askerOf } from "../src/people";
import { freshDb } from "./helpers";

const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "agents-"));
const folder = join(dir, "repo");
mkdirSync(folder);
const fake = join(dir, "fake-claude");
writeFileSync(
	fake,
	`#!/usr/bin/env bash
sid="\${WB_SESSION:-fake-session}"
[ -n "$FAKE_OUT" ] && printf '%s' "$WB_PROMPT" > "$FAKE_OUT"
echo '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"fake-model","cwd":"'"$PWD"'"}'
sleep "\${FAKE_SLEEP:-0}"
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"duration_ms":10,"total_cost_usd":0.01,"result":"Landed.","session_id":"'"$sid"'"}'
exit "\${FAKE_EXIT:-0}"
`,
);
chmodSync(fake, 0o755);
const cmd = (env = "") => `${env} ${fake} -p "$WB_PROMPT" --output-format stream-json --verbose --session-id "$WB_SESSION"`.trim();
const here: From = { where: "local", label: "this computer" };

const ago = (db: Db, id: number, col: "alive_at" | "updated_at" | "done_at", spec: string) =>
	db.query(`UPDATE items SET ${col} = datetime('now', ?) WHERE id = ?`).run(spec, id);
const notesAgo = (db: Db, id: number, spec: string) => db.query("UPDATE notes SET at = datetime('now', ?) WHERE item_id = ?").run(spec, id);

async function ended(db: Db, id: number): Promise<Run> {
	for (let n = 0; n < 200; n++) {
		pollRuns(db);
		const r = getRun(db, id)!;
		if (r.ended_at) return r;
		await Bun.sleep(50);
	}
	throw new Error(`run #${id} didn't end`);
}

/** Git as a test says it is, instead of reading a folder. */
const realGit = agentGit.read;
function fakeGit(repos: Partial<RepoState>[], code: GitRead["code"] = {}, limits: string[] = []) {
	agentGit.read = async () => ({
		// The branches git has: the unmerged ones and the merged ones the tests name.
		repos: repos.map((r) => ({
			project: "repo", ok: true, branch: "master", base: "master", dirty: [], ahead: 0, behind: 0, unmerged: [], worktrees: [], lastCommit: "",
			branches: ["master", "feature-m", "feature-merged", ...(r.unmerged ?? []).map((b) => b.name)],
			...r,
		})),
		code,
		limits,
	});
}
afterAll(() => {
	agentGit.read = realGit;
});

describe("signs of life", () => {
	test("an item gets alive_at from a call about it, at most once a minute; alive while it's under five minutes old", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Work", project: "demo", owner: "agent" });
		expect(getItem(db, id)!.alive).toBe(false);
		expect(getItem(db, id)!.alive_at).toBeNull();
		noteAlive(db, { ids: [id] });
		const first = getItem(db, id)!.alive_at;
		expect(first).toBeTruthy();
		expect(getItem(db, id)!.alive).toBe(true);
		expect(listItems(db).find((i) => i.id === id)!.alive).toBe(true);
		// Six minutes on: no longer alive. Another call within the same minute (by this process's clock) writes nothing.
		ago(db, id, "alive_at", "-6 minutes");
		const old = getItem(db, id)!.alive_at;
		noteAlive(db, { ids: [id] });
		expect(getItem(db, id)!.alive_at).toBe(old);
		expect(getItem(db, id)!.alive).toBe(false);
		// A minute later it's written again.
		noteAlive(db, { ids: [id] }, Date.now() + 61_000);
		expect(getItem(db, id)!.alive).toBe(true);
		// Another process (forgetAlive) can't write it twice in a minute either: the database says so.
		forgetAlive(db);
		db.query("UPDATE items SET alive_at = datetime('now', '-30 seconds') WHERE id = ?").run(id);
		const recent = getItem(db, id)!.alive_at;
		noteAlive(db, { ids: [id] });
		expect(getItem(db, id)!.alive_at).toBe(recent);
	});

	test("a call from the session an open item records counts for it; a done one's doesn't", () => {
		const db = freshDb();
		const a = addItem(db, { title: "A", project: "demo", owner: "agent", status: "doing", session: "local_0d6e5b8a-1111-4222-8333-444455556666" });
		const b = addItem(db, { title: "B", project: "demo", owner: "agent", status: "done", session: "local_0d6e5b8a-1111-4222-8333-444455556666" });
		noteAlive(db, { session: "local_0d6e5b8a-1111-4222-8333-444455556666" });
		expect(getItem(db, a)!.alive).toBe(true);
		expect(getItem(db, b)!.alive).toBe(false);
		noteAlive(db, { session: "bad session; DROP TABLE items" });
		expect(getItem(db, a)).toBeDefined();
	});

	test("MCP tool calls naming the item, and from the relay's session header, are signs of life", async () => {
		const db = freshDb();
		const named = addItem(db, { title: "Named", project: "demo", owner: "agent" });
		const bySession = addItem(db, { title: "By session", project: "demo", owner: "agent", status: "doing", session: "abc-session-1" });
		const call = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) => {
			const req = new Request("http://localhost:4401/mcp?project=demo", {
				method: "POST",
				headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18", ...headers },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
			});
			return ((await (await mcpHttp(req, db, { loopback: true })).json()) as any).result;
		};
		// Reading it isn't a sign of life; acting on it is.
		await call("get_item", { ref: `wb-${getItem(db, named)!.ref}` });
		await call("search", { q: "Named" });
		expect(getItem(db, named)!.alive).toBe(false);
		await call("add_note", { ref: `wb-${getItem(db, named)!.ref}`, text: "on it" });
		expect(getItem(db, named)!.alive).toBe(true);
		expect(getItem(db, bySession)!.alive).toBe(false);
		await call("list_items", {}, { "x-wb-session": "abc-session-1" });
		expect(getItem(db, bySession)!.alive).toBe(true);
		// start_item over HTTP links the relay's session, as a stdio server links its own.
		const fresh = addItem(db, { title: "Fresh", project: "demo", owner: "agent" });
		await call("start_item", { ref: getItem(db, fresh)!.ref }, { "x-wb-session": "relay-session-2" });
		expect(getItem(db, fresh)!.session).toBe("relay-session-2");
		expect(getItem(db, fresh)!.alive).toBe(true);
	});

	test("an agent's wb command about an item is one; Kostas's isn't", async () => {
		const db = freshDb();
		const id = addItem(db, { title: "Via wb", project: "demo", owner: "agent" });
		const ref = getItem(db, id)!.ref;
		const wb = async (argv: string[], author: string) => {
			const { values: o, positionals: args } = parseWb(argv);
			return runCli({ db, args, o: { ...o, project: "demo" }, cwd: "/tmp/demo", author, tty: false, base: "", port: 0, out: () => {}, err: () => {}, read: async () => { throw new Error("no files"); }, write: async () => {} });
		};
		expect(await wb(["show", ref], "kostas")).toBe(0);
		expect(getItem(db, id)!.alive).toBe(false);
		// An agent reading it isn't one either
		expect(await wb(["show", ref], "agent")).toBe(0);
		expect(getItem(db, id)!.alive).toBe(false);
		expect(await wb(["note", ref, "on it"], "agent")).toBe(0);
		expect(getItem(db, id)!.alive).toBe(true);
	});

	test("a live run makes an item alive, and it isn't stalled meanwhile", async () => {
		const db = freshDb();
		addProject(db, { slug: "repo", name: "Repo", path: folder });
		updateSettings(db, { "agents.kind": "claude", "agents.on": true, "agents.command": cmd("FAKE_SLEEP=20"), "agents.per-day": 50 });
		const id = addItem(db, { title: "Run me", project: "repo", owner: "agent" });
		const run = await startRun(db, id, here);
		updateItem(db, id, { status: "doing" }, "agent");
		ago(db, id, "updated_at", "-3 days");
		notesAgo(db, id, "-3 days");
		expect(getItem(db, id)!.alive).toBe(true);
		expect(getItem(db, id)!.stale).toBeNull();
		// The same quiet without the run: stalled.
		db.query("UPDATE runs SET ended_at = datetime('now') WHERE id = ?").run(run.id);
		expect(getItem(db, id)!.alive).toBe(false);
		expect(getItem(db, id)!.stale?.why).toBe("stalled");
		db.query("UPDATE runs SET ended_at = NULL WHERE id = ?").run(run.id);
		await stopRun(db, run.id);
	});
});

describe("stalled means no sign of life for a day", () => {
	test("doing with no note and no call for a day is stalled; a call is news", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Quiet", project: "demo", owner: "agent", status: "doing" });
		ago(db, id, "updated_at", "-25 hours");
		notesAgo(db, id, "-25 hours");
		expect(getItem(db, id)!.stale?.why).toBe("stalled");
		noteAlive(db, { ids: [id] });
		expect(getItem(db, id)!.stale).toBeNull();
		ago(db, id, "alive_at", "-23 hours");
		expect(getItem(db, id)!.stale).toBeNull();
		ago(db, id, "alive_at", "-30 hours");
		expect(getItem(db, id)!.stale?.why).toBe("stalled");
		// A newer note is news too; a bare updated_at (an edit with no note) isn't.
		ago(db, id, "updated_at", "-1 minutes");
		expect(getItem(db, id)!.stale?.why).toBe("stalled");
		addNote(db, id, "still here", "agent");
		expect(getItem(db, id)!.stale).toBeNull();
	});
	test("waiting stays as it was: a week", () => {
		const db = freshDb();
		const id = addItem(db, { title: "Waits", project: "demo", owner: "agent", status: "waiting" });
		ago(db, id, "updated_at", "-3 days");
		notesAgo(db, id, "-3 days");
		expect(getItem(db, id)!.stale).toBeNull();
		ago(db, id, "updated_at", "-8 days");
		notesAgo(db, id, "-8 days");
		expect(getItem(db, id)!.stale?.why).toBe("waiting");
	});
});

describe("git: the main branch and how far each branch is ahead", () => {
	test("repoState says the base and counts each unmerged branch's commits", async () => {
		const repo = join(dir, "git-repo");
		mkdirSync(repo);
		const git = (...args: string[]) => {
			const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
			if (p.exitCode !== 0) throw new Error(p.stderr.toString());
		};
		git("init", "-q");
		writeFileSync(join(repo, "a"), "1");
		git("add", "a");
		git("commit", "-qm", "one");
		git("checkout", "-qb", "feature");
		for (const n of [2, 3]) {
			writeFileSync(join(repo, "a"), String(n));
			git("commit", "-qam", `wb-k3f9 step ${n}`);
		}
		git("checkout", "-qb", "done-branch", "master");
		git("checkout", "-q", "master");
		const s = await repoState({ slug: "g", name: "G", path: repo, icon: "", sort: 0, archived_at: null, report_order: "[]" });
		expect(s.ok).toBe(true);
		expect(s.base).toBe("master");
		expect(s.unmerged).toEqual([expect.objectContaining({ name: "feature", ahead: 2 })]);
		expect(branchState({ ref: "k3f9", branch: "feature", project: "g" }, s, {})).toMatchObject({ known: true, merged: false, ahead: 2, base: "master" });
		expect(branchState({ ref: "k3f9", branch: "done-branch", project: "g" }, s, {})).toMatchObject({ known: true, merged: true });
		// A mention in a merged pull request cannot hide unmerged work.
		const merged = { "k3f9": { commits: [], prs: [{ number: 4, title: "x", state: "MERGED", draft: false, review: "", checks: "" as const, url: "" }] } };
		expect(branchState({ ref: "k3f9", branch: "feature", project: "g" }, s, merged).merged).toBe(false);
		expect(branchState({ ref: "k3f9", branch: "feature", project: "g" }, { ...s, ok: false, error: "no such folder" }, {})).toMatchObject({ known: false, why: "no such folder" });
		// Checking out an arbitrary integration branch cannot change the delivery target.
		git("checkout", "-qb", "overnight");
		git("merge", "-q", "--no-edit", "feature");
		git("checkout", "-qb", "later", "master");
		writeFileSync(join(repo, "b"), "x");
		git("add", "b");
		git("commit", "-qm", "later");
		git("checkout", "-q", "overnight");
		const o = await repoState({ slug: "g", name: "G", path: repo, icon: "", sort: 0, archived_at: null, report_order: "[]" });
		expect(o.branch).toBe("overnight");
		expect(branchState({ ref: "k3f9", branch: "feature", project: "g" }, o, {})).toMatchObject({ known: true, merged: false, ahead: 2 });
		expect(branchState({ ref: "k3f9", branch: "later", project: "g" }, o, {})).toMatchObject({ known: true, merged: false, ahead: 1 });
		// ...unless an agent item calls the checked-out branch its own: then it's a feature branch, nothing landed there.
		expect(branchState({ ref: "k3f9", branch: "feature", project: "g" }, o, {}, new Set(["overnight"]))).toMatchObject({ known: true, merged: false, ahead: 2 });
	});

	test("a branch git doesn't have is not known, never merged; one only on origin is found there", async () => {
		const run = (cwd: string, ...args: string[]) => {
			const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", "-c", "commit.gpgsign=false", ...args], { cwd });
			if (p.exitCode !== 0) throw new Error(p.stderr.toString());
		};
		const origin = join(dir, "origin-repo");
		mkdirSync(origin);
		run(origin, "init", "-q");
		writeFileSync(join(origin, "a"), "1");
		run(origin, "add", "a");
		run(origin, "commit", "-qm", "one");
		run(dir, "clone", "-q", origin, "clone-repo");
		const clone = join(dir, "clone-repo");
		// Pushed to origin from elsewhere, fetched here but never checked out: unmerged, from the remote-tracking ref.
		run(origin, "checkout", "-qb", "pushed");
		writeFileSync(join(origin, "a"), "2");
		run(origin, "commit", "-qam", "pushed work");
		run(origin, "checkout", "-qb", "pushed-merged", "master");
		run(origin, "checkout", "-q", "master");
		run(clone, "fetch", "-q");
		const p = { slug: "c", name: "C", path: clone, icon: "", sort: 0, archived_at: null, report_order: "[]" };
		const s = await repoState(p);
		expect(s.remoteUnmerged).toEqual([expect.objectContaining({ name: "pushed", ahead: 1 })]);
		expect(branchState({ ref: "k3f9", branch: "pushed", project: "c" }, s, {})).toMatchObject({ known: true, merged: false, ahead: 1 });
		expect(branchState({ ref: "k3f9", branch: "pushed-merged", project: "c" }, s, {})).toMatchObject({ known: true, merged: true });
		expect(branchState({ ref: "k3f9", branch: "never-was", project: "c" }, s, {})).toMatchObject({ known: false, missing: true, why: "branch not found on this computer" });
		// An older helper's git state, without the branch lists: not known either.
		const { branches: _, remoteBranches: __, remoteUnmerged: ___, ...older } = s;
		expect(branchState({ ref: "k3f9", branch: "pushed", project: "c" }, older, {}).known).toBe(false);

		// In the Agents place: finished says "not known" (null), and ready to land shows it with why.
		const db = freshDb();
		addProject(db, { slug: "c", name: "C", path: clone });
		const gone = addItem(db, { title: "Gone", project: "c", owner: "agent", branch: "never-was" });
		updateItem(db, gone, { status: "done" }, "agent", "done on never-was");
		const pushed = addItem(db, { title: "Pushed", project: "c", owner: "agent", branch: "pushed" });
		updateItem(db, pushed, { status: "done" }, "agent", "done on pushed");
		agentGit.read = realGit;
		forgetGit();
		const v = await agentsView(db, { project: "c" }, here);
		const fin = Object.fromEntries(v.finished.map((f) => [f.item.id, f]));
		expect(fin[gone].merged).toBeNull();
		expect(fin[pushed].merged).toBe(false);
		const ready = Object.fromEntries(v.ready.map((r) => [r.item.id, r]));
		// The landing pass (landing.ts) found nothing naming it on master either: lost, in a group of its own.
		expect(ready[gone]).toBeUndefined();
		expect(v.lost.find((r) => r.item.id === gone)).toMatchObject({ merged: null, unknown: "branch gone, delivery unverified", ahead: null });
		expect(ready[pushed]).toMatchObject({ merged: false, unknown: "", ahead: 1 });
	});
});

describe("Running now", () => {
	test("an answered dependency does not count as another delivery", async () => {
		const db = freshDb();
		const ask = addItem(db, { project: "demo", title: "Which format?", kind: "decision", owner: "kostas", options: ["A", "B"] });
		const task = addItem(db, { project: "demo", title: "Export", owner: "agent" });
		waitOn(db, task, [ask]);
		answerItem(db, ask, "A");
		updateItem(db, task, { status: "done" }, "agent", "Exported");
		const v = await agentsView(db);
		expect(v.finished.map((x) => x.item.id)).toEqual([task]);
		expect(v.ready).toEqual([]);
	});

	test("every assignment stays visible at one and six minutes, then 23 and 25 hours", async () => {
		const db = freshDb();
		for (const age of ["-1 minute", "-6 minutes", "-23 hours", "-25 hours"]) {
			const id = addItem(db, { project: "demo", title: age, owner: "agent", status: "doing" });
			addNote(db, id, "Testing imports", "agent");
			ago(db, id, "updated_at", age);
			ago(db, id, "alive_at", age);
			notesAgo(db, id, age);
		}
		const waiting = addItem(db, { project: "demo", title: "Blocked", status: "waiting", owner: "agent" });
		const v = await agentsView(db);
		expect(v.running.map((x) => x.item.title)).toEqual(["-1 minute"]);
		expect(v.quiet.map((x) => x.item.title).sort()).toEqual(["-23 hours", "-6 minutes"]);
		expect(v.quiet.every((x) => x.note === "Testing imports" && !x.again.allowed)).toBe(true);
		expect(v.stuck.map((x) => x.item.title)).toEqual(["-25 hours"]);
		expect(v.blocked.map((x) => x.item.id)).toEqual([waiting]);
	});

	test("lists what's alive and in doing; a waiting item an agent touched waits on you, not running", async () => {
		const db = freshDb();
		addProject(db, { slug: "run", name: "Run", path: "" });
		const doing = addItem(db, { title: "Doing", project: "run", owner: "agent", status: "doing" });
		const waits = addItem(db, { title: "Waits", project: "run", owner: "agent" });
		const ask = addItem(db, { title: "Pick one", project: "run", kind: "decision", owner: "kostas", options: ["A", "B"] });
		waitOn(db, waits, [ask], "agent");
		noteAlive(db, { ids: [doing, waits] });
		expect(getItem(db, waits)!.alive).toBe(true);
		const v = await agentsView(db, { project: "run" }, here);
		expect(v.running.map((r) => r.item.id)).toEqual([doing]);
		expect(v.waits_on_you.map((s) => s.item.id)).toEqual([waits]);
	});

	test("a session's calls count only for a doing item it started", () => {
		const db = freshDb();
		const s = "local_0d6e5b8a-1111-4222-8333-777788889999";
		const doing = addItem(db, { title: "Doing", project: "demo", owner: "agent", status: "doing", session: s });
		const waiting = addItem(db, { title: "Waiting", project: "demo", owner: "agent", status: "waiting", session: s });
		noteAlive(db, { session: s });
		expect(getItem(db, doing)!.alive).toBe(true);
		expect(getItem(db, waiting)!.alive).toBe(false);
	});
});

describe("GET /api/agents", () => {
	const db = freshDb();
	addProject(db, { slug: "repo", name: "Repo", path: folder });
	updateSettings(db, { "agents.kind": "claude", "agents.on": true, "agents.command": cmd(), "agents.per-day": 50 });
	const task = (title: string, more: Record<string, unknown> = {}) => addItem(db, { title, project: "repo", owner: "agent", ...more });

	test("running, ready to land, stuck and finished, with counts", async () => {
		forgetGit();
		// Running: alive now.
		const live = task("Live one", { status: "doing", branch: "live-b" });
		addNote(db, live, "Halfway: the parser works\nmore detail", "agent");
		noteAlive(db, { ids: [live] });
		// Stuck: doing, quiet for 3 days.
		const quiet = task("Quiet one", { status: "doing" });
		ago(db, quiet, "updated_at", "-3 days");
		notesAgo(db, quiet, "-3 days");
		// Not stuck: it waits on an answer, which is in the Inbox already.
		const waits = task("Waits one");
		const ask = addItem(db, { title: "Pick a name", project: "repo", kind: "decision", owner: "kostas", options: ["A", "B"] });
		waitOn(db, waits, [ask], "agent");
		// Stuck: waiting 8 days on nothing.
		const long = task("Long wait", { status: "waiting" });
		ago(db, long, "updated_at", "-8 days");
		notesAgo(db, long, "-8 days");
		// Stuck: its run failed.
		updateSettings(db, { "agents.command": cmd("FAKE_EXIT=2") });
		const broke = task("Broke one");
		await ended(db, (await startRun(db, broke, here)).id);
		updateSettings(db, { "agents.command": cmd() });
		// Done, unmerged: ready. Done, merged: finished only. Done 20 days ago: neither.
		const ready = task("Ready one", { branch: "feature-r" });
		updateItem(db, ready, { status: "done" }, "agent", "a1b2c3d on feature-r: the thing\nand more");
		const merged = task("Merged one", { branch: "feature-m" });
		updateItem(db, merged, { status: "done" }, "agent", "merged into master");
		const old = task("Old one", { branch: "feature-o" });
		updateItem(db, old, { status: "done" }, "agent", "old");
		ago(db, old, "done_at", "-70 days");
		const readyRef = getItem(db, ready)!.ref;
		fakeGit([{ unmerged: [{ name: "feature-r", date: "", ahead: 3 }, { name: "feature-o", date: "", ahead: 1 }], worktrees: [{ path: "/w/r", branch: "feature-r" }] }], {
			[readyRef]: { commits: [{ hash: "a", short: "a", date: "", subject: "", url: "" }], prs: [{ number: 7, title: "PR", state: "OPEN", draft: false, review: "", checks: "passing", url: "u" }] },
		});

		const v = await agentsView(db, { project: "repo" }, here);
		const refs = (list: { item: { id: number } }[]) => list.map((x) => x.item.id);
		expect(refs(v.running)).toEqual([live]);
		expect(v.running[0]).toMatchObject({ note: "Halfway: the parser works", branch: "live-b", run: null });
		expect(v.running[0].alive_at).toBeTruthy();
		const why = Object.fromEntries(v.stuck.map((s) => [s.item.id, s]));
		expect(why[quiet]).toMatchObject({ why: "no sign of life for 3 days", reason: "no-sign-of-life", again: { kind: "run", allowed: true } });
		expect(why[waits]).toBeUndefined();
		expect(v.waits_on_you).toHaveLength(1);
		expect(v.waits_on_you[0]).toMatchObject({ item: { id: waits }, why: "waits on you: Pick a name", reason: "waits-on-you", again: { allowed: false } });
		expect(why[long]).toMatchObject({ why: "waiting 8 days", reason: "waiting" });
		expect(why[broke].why).toStartWith("its run failed: exit 2");
		expect(why[broke].again).toMatchObject({ kind: "run", allowed: true });
		expect(v.ready).toHaveLength(1);
		expect(v.ready[0]).toMatchObject({
			branch: "feature-r",
			base: "master",
			ahead: 3,
			commits: 1,
			worktree: "/w/r",
			note: "a1b2c3d on feature-r: the thing",
			outcome: "The thing and more",
			also: [],
			land: { allowed: true, why: "" },
		});
		expect(v.ready[0].pr?.number).toBe(7);
		const fin = Object.fromEntries(v.finished.map((f) => [f.item.id, f]));
		expect(Object.keys(fin).map(Number).sort()).toEqual([ready, merged].sort());
		expect(fin[merged]).toMatchObject({ merged: true, note: "merged into master", branch: "feature-m" });
		expect(fin[ready]).toMatchObject({ merged: false, ahead: 3, commits: 1 });
		expect(v.counts).toEqual({ running: 1, ready: 1, lost: 0, stuck: 3, finished: 2, quiet: 0, blocked: 0, waits_on_you: 1 });
		expect(v.start).toEqual({ allowed: true, why: "" });
		expect(v.limits).toEqual([]);

		// since: further back brings the old one into finished; a bad date is refused; so is an unknown project.
		const all = await agentsView(db, { project: "*", since: new Date(Date.now() - 80 * 86400e3).toISOString() }, here);
		expect(all.finished.map((f) => f.item.id)).toContain(old);
		expect(all.ready.map((r) => r.item.id)).not.toContain(old);
		await expect(agentsView(db, { since: "yesterday-ish" })).rejects.toThrow("since must be");
		await expect(agentsView(db, { project: "nope" })).rejects.toThrow('no project "nope"');
		// Without someone who may start agents, nothing can be started from it.
		expect((await agentsView(db, { project: "repo" }, null)).start.allowed).toBe(false);
	});

	test("unknown git: what isn't known is said, not guessed", async () => {
		fakeGit([{ ok: false, error: "not a git repository" }], {}, ["No computer is online: git state is as a computer last sent it, 5 min ago."]);
		const v = await agentsView(db, { project: "repo" }, here);
		expect(v.ready).toEqual([]);
		expect(v.limits[0]).toContain("No computer is online");
		expect(v.limits.some((l) => l.includes("couldn’t verify the merge status") && l.includes("(not a git repository)"))).toBe(true);
		expect(v.finished.every((f) => f.merged === null || !f.branch)).toBe(true);
	});
});

describe("Waiting to be merged: one card per branch", () => {
	const setup = () => {
		const db = freshDb();
		addProject(db, { slug: "repo", name: "Repo", path: folder });
		addProject(db, { slug: "other", name: "Other", path: folder });
		updateSettings(db, { "agents.kind": "claude", "agents.on": true, "agents.command": cmd(), "agents.per-day": 50, "agents.at-once": 5 });
		fakeGit([
			{ unmerged: [{ name: "feature-x", date: "", ahead: 4 }, { name: "feature-y", date: "", ahead: 1 }] },
			{ project: "other", unmerged: [{ name: "feature-x", date: "", ahead: 2 }] },
		]);
		let n = 0;
		const done = (title: string, branch = "feature-x", project = "repo", note = `${branch} (a1b2c3d): ${title.toLowerCase()} works`) => {
			const id = addItem(db, { title, project, owner: "agent", branch });
			updateItem(db, id, { status: "done" }, "agent", note);
			// Each finished a minute after the one before.
			db.query("UPDATE items SET done_at = datetime('now', ?) WHERE id = ?").run(`${n - 60} minutes`, id);
			db.query("UPDATE notes SET at = datetime('now', ?) WHERE item_id = ?").run(`${n++ - 60} minutes`, id);
			return id;
		};
		return { db, done, view: (project = "*") => agentsView(db, { project }, here) };
	};
	const ids = (list: { id: number }[]) => list.map((i) => i.id);

	test("a stale helper cannot certify delivery or start a merge", async () => {
		const { db, done, view } = setup();
		const id = done("Earlier delivery", "feature-merged");
		const read = agentGit.read;
		agentGit.read = async (...args) => ({ ...(await read(...args)), stale: true, checkedAt: 123 });
		const v = await view();
		expect(v).toMatchObject({ git_checked_at: 123, git_stale: true });
		expect(v.finished[0].merged).toBeNull();
		await expect(landItem(db, id, here)).rejects.toThrow("Refresh Git");
	});

	test("a different requested target stays unverified and cannot be merged to the default", async () => {
		const { db, done, view } = setup();
		const id = done("For release", "feature-merged");
		db.query("UPDATE items SET merge_target = 'release' WHERE id = ?").run(id);
		expect((await view()).finished[0].merged).toBeNull();
		await expect(landItem(db, id, here)).rejects.toThrow("Verify the merge target release");
	});

	test("a squash merge does not cover subsequent commits on the branch", async () => {
		const { db, done, view } = setup();
		const id = done("Earlier delivery");
		const head = "c".repeat(40);
		const tips = { "feature-x": head };
		const pr = { number: 3, title: "", state: "MERGED", draft: false, review: "", checks: "" as const, url: "", branch: "feature-x", base: "master", head, merged_at: new Date().toISOString() };
		fakeGit([{ tips, unmerged: [{ name: "feature-x", date: "", ahead: 1 }] }], { [getItem(db, id)!.ref]: { prs: [pr], commits: [] } });
		expect((await view()).finished[0].merged).toBe(true);
		tips["feature-x"] = "d".repeat(40);
		expect((await view()).finished[0].merged).toBe(false);
	});

	test("the newest finished item's, with the others under it; the same name in another project is another branch", async () => {
		const { db, done, view } = setup();
		const [a, b, c] = ["One", "Two", "Three"].map((t) => done(t));
		const y = done("Else", "feature-y");
		const o = done("Other", "feature-x", "other");
		const refs = [a, c].map((id) => getItem(db, id)!.ref);
		const read = agentGit.read;
		const commit = (hash: string) => ({ hash, short: hash, date: "", subject: "", url: "" });
		const pr = (number: number, state: string) => ({ number, title: "", state, draft: false, review: "", checks: "" as const, url: "" });
		agentGit.read = async (...args) => ({
			...(await read(...args)),
			code: { [refs[0]]: { commits: [commit("a"), commit("b")], prs: [pr(3, "OPEN")] }, [refs[1]]: { commits: [commit("b"), commit("c")], prs: [pr(2, "CLOSED")] } },
		});
		const v = await view();
		expect(v.counts.ready).toBe(3);
		const x = v.ready.find((r) => r.item.id === c)!;
		expect(ids(x.also)).toEqual([b, a]);
		// Once for the branch: its commits, and the open pull request whichever item it names.
		expect(x).toMatchObject({ branch: "feature-x", ahead: 4, commits: 3, pr: { number: 3 }, outcome: "Three works", land: { allowed: true, why: "" } });
		expect(x.open).toBeUndefined();
		expect(v.ready.find((r) => r.item.id === y)!.also).toEqual([]);
		expect(v.ready.find((r) => r.item.id === o)).toMatchObject({ ahead: 2, also: [] });
	});

	test("something still open on it: on the card, and it isn't merged until that's finished", async () => {
		const { db, done, view } = setup();
		const a = done("One");
		const open = addItem(db, { title: "Half done", project: "repo", owner: "agent", branch: "feature-x", status: "doing" });
		const why = '"Half done" on this branch is still marked as in progress. Finish it before merging.';
		let x = (await view()).ready[0];
		expect(x).toMatchObject({ item: { id: a }, land: { allowed: false, why } });
		expect(x.also).toEqual([expect.objectContaining({ id: open, status: "doing" })]);
		await expect(landItem(db, a, here)).rejects.toThrow(why);
		const second = addItem(db, { title: "Not begun", project: "repo", owner: "agent", branch: "feature-x" });
		expect((await view()).ready[0].land.why).toBe("2 items on this branch are still open. Finish them before merging.");
		// Your own items (a check on that branch) don't hold it.
		addItem(db, { title: "Try it", project: "repo", kind: "check", owner: "kostas", branch: "feature-x", body: "1. Try it" });
		updateItem(db, open, { status: "done" }, "agent", "done");
		updateItem(db, second, { status: "dropped" });
		x = (await view()).ready[0];
		expect(x).toMatchObject({ item: { id: open }, land: { allowed: true, why: "" } });
		expect(ids(x.also)).toEqual([a]);
	});

	test("one merge run for the branch: while it goes the card is under Running, and a second is refused", async () => {
		const { db, done, view } = setup();
		const [a, b] = ["One", "Two"].map((t) => done(t));
		updateSettings(db, { "agents.command": cmd(`FAKE_SLEEP=20 FAKE_OUT=${join(dir, "branch-prompt.txt")}`) });
		const run = await landItem(db, b, here);
		await expect(landItem(db, a, here)).rejects.toThrow(`an agent is merging feature-x already (run #${run.id}`);
		const v = await view();
		expect(ids(v.running.map((r) => r.item))).toEqual([b]);
		expect(v.ready).toEqual([]);
		await stopRun(db, run.id);
		// It's told what else is on the branch, so the merge names it all.
		const [ra, rb] = [a, b].map((id) => `wb-${getItem(db, id)!.ref}`);
		const prompt = landPrompt(db, getItem(db, b)!, "master");
		expect(prompt).toContain(`The same branch holds the finished work of ${ra} (One)`);
		expect(prompt).toContain(`name ${rb}, ${ra} in the merge commit or the pull request`);
		// Stopped: the branch is stuck, once, with everything on it.
		const after = await view();
		expect(after.ready).toEqual([]);
		expect(after.stuck).toEqual([expect.objectContaining({ reason: "land-stopped", item: expect.objectContaining({ id: b }), again: { kind: "land", allowed: true, why: "" } })]);
		expect(ids(after.stuck[0].also!)).toEqual([a]);
	});

	test("a merged pull request from the branch lands what was finished by then, though it names one", async () => {
		const { db, done, view } = setup();
		const [a, b] = ["One", "Two"].map((t) => done(t));
		const read = agentGit.read;
		const head = "b".repeat(40);
		db.query("UPDATE items SET revision = ?").run(head);
		const pr = { number: 3, title: "", state: "MERGED", draft: false, review: "", checks: "" as const, url: "", branch: "feature-x", base: "master", head, merged_at: new Date(Date.now() - 50 * 60e3).toISOString() };
		agentGit.read = async (...args) => ({ ...(await read(...args)), code: { [getItem(db, a)!.ref]: { commits: [], prs: [pr] } } });
		const v = await view();
		expect(v.ready).toEqual([]);
		expect(v.finished.map((f) => f.merged)).toEqual([true, true]);
		pr.branch = "unrelated";
		expect((await view()).finished.map((f) => f.merged)).toEqual([false, false]);
		pr.branch = "feature-x";
		pr.base = "staging";
		expect((await view()).finished.map((f) => f.merged)).toEqual([false, false]);
		pr.base = "master";
		pr.head = "c".repeat(40);
		expect((await view()).finished.map((f) => f.merged)).toEqual([false, false]);
		pr.head = head;
		// Finished long after it: still to merge.
		pr.merged_at = new Date(Date.now() - 5 * 3600e3).toISOString();
		expect((await view()).ready.map((r) => r.item.id)).toEqual([b]);
	});

	test("lost: one card for the branch too", async () => {
		const { done, view } = setup();
		const [a, b] = ["One", "Two"].map((t) => done(t, "feature-gone"));
		const real = landingGit.facts;
		landingGit.facts = async (asks) => ({
			facts: asks.map((k) => ({ project: k.project.slug, ok: true, base: "master", items: k.want.map((w) => ({ ...w, where: "gone" as const, landed: null })) })),
			limits: [],
		});
		try {
			const v = await view("repo");
			expect(v.counts).toMatchObject({ ready: 0, lost: 1 });
			expect(v.lost[0]).toMatchObject({ item: { id: b }, branch: "feature-gone" });
			expect(ids(v.lost[0].also)).toEqual([a]);
		} finally {
			landingGit.facts = real;
		}
	});
});

describe("Finished: what was done, and its pictures", () => {
	test("the finishing note in plain words, whatever came after; the pictures without their bytes", async () => {
		const db = freshDb();
		fakeGit([]);
		const a = addItem(db, { title: "Player", project: "demo", owner: "agent", branch: "fix-player" });
		addNote(db, a, "Halfway there", "agent");
		notesAgo(db, a, "-1 hours");
		const pic = addImage(db, a, { data: new Uint8Array([1]), type: "image/png", width: 30, height: 20 }, "The player", "agent");
		updateItem(db, a, { status: "done" }, "agent", "fix-player (a1b2c3d), pushed: plays both sides. Tested.");
		db.query("INSERT INTO notes (item_id, text, author, at) VALUES (?, 'Oh, and one more thing', 'kostas', datetime('now', '+1 minutes'))").run(a);
		const b = addItem(db, { title: "Quiet", project: "demo", owner: "agent" });
		updateItem(db, b, { status: "done" }, "agent");
		const fin = Object.fromEntries((await agentsView(db, {}, null)).finished.map((f) => [f.item.id, f]));
		expect(fin[a]).toMatchObject({
			note: "fix-player (a1b2c3d), pushed: plays both sides. Tested.",
			outcome: "Plays both sides. Tested.",
			pics: [{ id: pic, caption: "The player", width: 30, height: 20 }],
		});
		expect(fin[b]).toMatchObject({ note: "", outcome: "", pics: [] });
	});
});

describe("what polling /api/agents costs", () => {
	test("since is taken to the minute, so polls within a minute get the same answer (and a 304)", async () => {
		const db = freshDb();
		const id = addItem(db, { title: "Done", project: "demo", owner: "agent" });
		updateItem(db, id, { status: "done" }, "agent", "did it");
		const t = Date.parse("2026-11-25T10:00:05Z");
		const now = Date.now();
		const a = await agentsView(db, { since: new Date(t).toISOString() }, null, now);
		const b = await agentsView(db, { since: new Date(t + 40e3).toISOString() }, null, now + 40e3);
		expect(a.since).toBe("2026-11-25 10:00:00");
		expect(JSON.stringify(b)).toBe(JSON.stringify(a));
		// No since: a day back, to the minute as well.
		const m = Math.floor(now / 60e3) * 60e3;
		expect(JSON.stringify(await agentsView(db, {}, null, m + 1e3))).toBe(JSON.stringify(await agentsView(db, {}, null, m + 50e3)));
		// Through the ETag: the second poll is a 304.
		const { withEtag } = await import("../src/fresh");
		const first = await withEtag(new Request("http://x/api/agents"), Response.json(a));
		const tag = first.headers.get("etag")!;
		expect((await withEtag(new Request("http://x/api/agents", { headers: { "if-none-match": tag } }), Response.json(b))).status).toBe(304);
	});

	test("git is read only for the projects with work on a branch, finished or open, and shares what /api/git read", async () => {
		const db = freshDb();
		addProject(db, { slug: "quiet", name: "Quiet", path: "/tmp/quiet" });
		addProject(db, { slug: "busy", name: "Busy", path: "/tmp/busy" });
		addItem(db, { title: "Open, no branch", project: "quiet", owner: "agent" });
		const d = addItem(db, { title: "Done", project: "busy", owner: "agent", branch: "b" });
		updateItem(db, d, { status: "done" }, "agent");
		const asked: string[][] = [];
		agentGit.read = async (list) => {
			asked.push(list.map((p) => p.slug));
			return { repos: [], code: {}, limits: [] };
		};
		try {
			await agentsView(db, { project: "*" }, null);
			expect(asked).toEqual([["busy"]]);
			// An open item with a branch may be finished in all but name: its project is read too.
			addItem(db, { title: "Open", project: "quiet", owner: "agent", branch: "q" });
			await agentsView(db, { project: "*" }, null);
			expect(asked.at(-1)).toEqual(["quiet", "busy"]);
		} finally {
			agentGit.read = realGit;
		}
		// The git state GET /api/git reads now is what the Agents place takes for 30 s.
		const { repoStateOf } = await import("../src/git");
		const p = { slug: "g2", name: "G", path: join(dir, "git-repo"), icon: "", sort: 0, archived_at: null, report_order: "[]" };
		forgetGit();
		const fresh = repoStateOf(p, 0);
		expect(repoStateOf(p, 30e3)).toBe(fresh);
		expect(repoStateOf(p, 0)).not.toBe(fresh);
		await fresh;
	});
});

describe("Merge it: a run that lands a done item's branch", () => {
	const db = freshDb();
	addProject(db, { slug: "repo", name: "Repo", path: folder });
	updateSettings(db, { "agents.kind": "claude", "agents.on": true, "agents.command": cmd(`FAKE_OUT=${join(dir, "land-prompt.txt")}`), "agents.per-day": 50 });
	const doneTask = (branch = "feature-x") => {
		const id = addItem(db, { title: "Landable", project: "repo", owner: "agent", branch });
		updateItem(db, id, { status: "done" }, "agent", "done on " + branch);
		return id;
	};

	test("refused unless it's a done agent item with a branch that isn't merged", async () => {
		fakeGit([{ unmerged: [{ name: "feature-x", date: "", ahead: 2 }] }]);
		const open = addItem(db, { title: "Open", project: "repo", owner: "agent", branch: "feature-x" });
		await expect(landItem(db, open, here)).rejects.toThrow("isn't done");
		const nob = doneTask("");
		await expect(landItem(db, nob, here)).rejects.toThrow("names no branch");
		const merged = doneTask("feature-merged");
		await expect(landItem(db, merged, here)).rejects.toThrow("is merged into master already");
		expect(latestRun(db, merged)).toBeUndefined();
		updateSettings(db, { "agents.on": false });
		await expect(landItem(db, doneTask(), here)).rejects.toThrow("Agent runs are off");
		updateSettings(db, { "agents.on": true });
		// Finished work isn't merged under something still open on its branch.
		await expect(landItem(db, doneTask(), here)).rejects.toThrow('"Open" on this branch is still queued. Finish it before merging.');
		updateItem(db, open, { status: "dropped" });
	});

	test("a run of kind land, told how to land it; recorded on the item; its failure is stuck with Merge it again", async () => {
		fakeGit([{ unmerged: [{ name: "feature-x", date: "", ahead: 2 }] }]);
		const id = doneTask();
		const ref = getItem(db, id)!.ref;
		const run = await landItem(db, id, here);
		expect(run.kind).toBe("land");
		expect(getItem(db, id)!.notes.at(-1)!.text).toBe(`Agent merging feature-x into master (run #${run.id}, from this computer)`);
		// While it runs, a second one (or a Run) is refused, and the Agents place shows it running.
		await expect(landItem(db, id, here)).rejects.toThrow("already");
		const during = await agentsView(db, { project: "repo" }, here);
		expect(during.running.find((r) => r.item.id === id)?.run?.kind).toBe("land");
		const r = await ended(db, run.id);
		expect(r.status).toBe("done");
		expect(getItem(db, id)!.status).toBe("done"); // a done item stays done
		const prompt = readFileSync(join(dir, "land-prompt.txt"), "utf8");
		expect(prompt).toContain(`Land wb-${ref} (Landable)`);
		expect(prompt).toContain("Merge feature-x into master the way this project's own rules say");
		expect(prompt).toContain("Never force-push");
		expect(prompt).toContain(`add_note to wb-${ref} saying what landed where`);
		expect(prompt).toContain("file what you need from");
		expect(prompt).not.toContain("start_item");

		// It failed: stuck, with Merge it again (not in ready meanwhile).
		updateSettings(db, { "agents.command": cmd("FAKE_EXIT=1") });
		const failed = await ended(db, (await landItem(db, id, here)).id);
		expect(failed.status).toBe("failed");
		const v = await agentsView(db, { project: "repo" }, here);
		const s = v.stuck.find((x) => x.item.id === id)!;
		expect(s.why).toStartWith("its merge run failed: exit 1");
		expect(s.again).toEqual({ kind: "land", allowed: true, why: "" });
		expect(v.ready.find((x) => x.item.id === id)).toBeUndefined();
		updateSettings(db, { "agents.command": cmd() });
	});

	test("the prompt names the project's folder for a worktree run", () => {
		const p = landPrompt(db, { ref: "k3f9", title: "T", branch: "b", project: "repo" }, "main", "claude -p x -w");
		expect(p).toContain(`project's own checkout, ${folder}`);
		expect(p).toContain("Merge b into main");
	});

	test("the route and wb land", async () => {
		fakeGit([{ unmerged: [{ name: "feature-x", date: "", ahead: 2 }] }]);
		const { boardRoutes } = await import("../src/routes");
		const routes = boardRoutes({
			db,
			cloud: false,
			port: 0,
			lan: false,
			compiled: false,
			loopback: () => true,
			localRead: () => true,
			boardOnly: () => true,
			gate: { check: () => null, device: () => null, who: () => askerOf(db, null), token: () => "" } as any,
			pairing: { current: () => null } as any,
			pairUrls: () => [],
			cookie: () => "",
			sleep: async () => {},
			file: () => null,
			uiFile: () => new Response(""),
			uiVersions: async () => ({}),
			ping: () => ({}),
		}) as any;
		const id = doneTask();
		const ref = getItem(db, id)!.ref;
		const post = new Request(`http://localhost/api/items/${ref}/land`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		const res = await routes["/api/items/:id/land"].POST(Object.assign(post, { params: { id: ref } }), {});
		expect(res.status).toBe(201);
		const body = (await res.json()) as { run: Run };
		expect(body.run.kind).toBe("land");
		await ended(db, body.run.id);
		const get = new Request("http://localhost/api/agents?project=repo", { headers: { "content-type": "application/json" } });
		const view = await (await routes["/api/agents"](get, {})).json();
		expect(view.counts).toBeDefined();
		expect(view.ready.some((r: { item: { id: number } }) => r.item.id === id)).toBe(true);
		expect(resolveItem(db, ref)).toBe(id);
	});
});

describe("firstLine", () => {
	test("the first line that says something, without its markdown", () => {
		expect(firstLine("\n- a1b2c3d on main: it\nmore")).toBe("a1b2c3d on main: it");
		expect(firstLine("## Done\nx")).toBe("Done");
		expect(firstLine("x".repeat(300)).length).toBe(200);
	});
});

describe("an explanation isn't the item's run", () => {
	test("a failed run stays stuck after an Explain this, and a failed explanation doesn't make work stuck", async () => {
		const db = freshDb();
		updateSettings(db, { "agents.on": true, "agents.at-once": 5, "agents.per-day": 50, "agents.day-dollars": 0 });
		const a = addItem(db, { title: "Broken work", project: "demo", owner: "agent" });
		db.query("INSERT INTO runs (item_id, project, status, ended_at, error, kind) VALUES (?, 'demo', 'failed', datetime('now'), 'exit 1', 'run')").run(a);
		db.query("INSERT INTO runs (item_id, project, status, ended_at, kind) VALUES (?, 'demo', 'done', datetime('now'), 'explain')").run(a);
		const b = addItem(db, { title: "Doing fine", project: "demo", owner: "agent" });
		updateItem(db, b, { status: "doing" }, "agent");
		db.query("INSERT INTO runs (item_id, project, status, ended_at, error, kind) VALUES (?, 'demo', 'failed', datetime('now'), 'Failed to authenticate', 'explain')").run(b);
		const v = await agentsView(db, {}, { where: "local", label: "this computer" });
		expect(v.stuck.some((s) => s.item.id === a)).toBe(true);
		expect(v.stuck.some((s) => s.item.id === b && s.reason === "failed")).toBe(false);
	});
});
