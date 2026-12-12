// GitHub runs (ghruns.ts): each project's GitHub Actions runs, read by the board itself with gh, shown with the jobs.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem } from "../src/db";
import {
	boardTime,
	BUSY_MS,
	forgetRuns,
	ghRuns,
	githubRuns,
	githubText,
	githubView,
	IDLE_MS,
	maxAgeOf,
	readProject,
	runsOf,
	statusOf,
	stepsOf,
	type GhRun,
	type GithubView,
	type RunsRead,
} from "../src/ghruns";
import { runCli } from "../src/cli";
import { askerOf } from "../src/people";
import { freshDb } from "./helpers";

const T0 = Date.parse("2026-12-10T13:30:00Z");
const min = 60e3;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

let n = 1000;
/** A run as gh gives it: started `ago` minutes before T0, `took` minutes long (none: it hasn't ended). */
function run(o: Partial<GhRun> & { ago?: number; took?: number } = {}): GhRun {
	const { ago = 10, took, ...rest } = o;
	const start = T0 - ago * min;
	return {
		databaseId: ++n,
		workflowName: "CI",
		displayTitle: "A change",
		headBranch: "main",
		headSha: "d4382d37a3ac712c456a9b6e06bfcf0abad6bbbe",
		event: "push",
		status: took === undefined ? "in_progress" : "completed",
		conclusion: took === undefined ? "" : "success",
		createdAt: iso(start),
		startedAt: iso(start),
		updatedAt: iso(start + (took ?? 1) * min),
		url: `https://github.com/acme/widgets/actions/runs/${n}`,
		number: n,
		...rest,
	};
}
const read = (project: string, runs: GhRun[], more: Partial<RunsRead> = {}): RunsRead => ({ project, repo: `acme/${project}`, at: T0, runs, steps: {}, ...more });
const noItems = () => null;

const realRead = ghRuns.read;
const realAll = ghRuns.all;
afterEach(() => {
	ghRuns.read = realRead;
	ghRuns.all = realAll;
	forgetRuns();
});

describe("from gh's JSON to the board's", () => {
	test("each GitHub status and conclusion", () => {
		expect(statusOf("in_progress", "")).toBe("running");
		for (const s of ["queued", "waiting", "requested", "pending"]) expect(statusOf(s, "")).toBe("queued");
		expect(statusOf("completed", "success")).toBe("done");
		for (const c of ["failure", "timed_out", "startup_failure"]) expect(statusOf("completed", c)).toBe("failed");
		expect(statusOf("completed", "cancelled")).toBe("cancelled");
		expect(statusOf("completed", "skipped")).toBe("skipped");
		expect(statusOf("completed", "neutral")).toBe("skipped");
	});

	test("times: GitHub's ISO times as the board's UTC, none for gh's zero time", () => {
		expect(boardTime("2026-12-10T15:56:17Z")).toBe("2026-12-10 15:56:17");
		expect(boardTime("2026-12-10T17:56:17+02:00")).toBe("2026-12-10 15:56:17");
		expect(boardTime("0001-01-01T00:00:00Z")).toBeNull();
		expect(boardTime("")).toBeNull();
		expect(boardTime(undefined)).toBeNull();
	});

	test("a run: every field, started and ended, the sha short", () => {
		const r = run({ ago: 20, took: 4, displayTitle: "Release 0.7.0", headBranch: "v0.7.0", workflowName: "Release", conclusion: "failure" });
		expect(runsOf(read("widgets", [r]), noItems)[0]).toEqual({
			id: r.databaseId,
			project: "widgets",
			workflow: "Release",
			title: "Release 0.7.0",
			branch: "v0.7.0",
			sha: "d4382d3",
			event: "push",
			number: r.number,
			status: "failed",
			started_at: "2026-12-10 13:10:00",
			ended_at: "2026-12-10 13:14:00",
			eta_at: null,
			eta_from: "",
			progress: null,
			step: "",
			url: r.url,
			item: null,
		});
		// Queued: it hasn't started, so its start is when it was made; and it hasn't ended.
		const q = run({ status: "queued", startedAt: "", ago: 1 });
		expect(runsOf(read("widgets", [q]), noItems)[0]).toMatchObject({ status: "queued", started_at: "2026-12-10 13:29:00", ended_at: null });
	});

	test("the steps of a running run: done over all, across its jobs, and the one it's on", () => {
		const jobs = {
			jobs: [
				{ name: "Build", status: "completed", steps: [{ name: "Set up", status: "completed" }, { name: "Make", status: "completed" }] },
				{
					name: "Build and publish",
					status: "in_progress",
					steps: [
						{ name: "Set up job", status: "completed" },
						{ name: "Build the app", status: "in_progress" },
						{ name: "Publish", status: "pending" },
					],
				},
			],
		};
		expect(stepsOf(jobs)).toEqual({ progress: 3 / 5, step: "Build and publish · Build the app" });
		expect(stepsOf({ jobs: [{ name: "Queued", status: "queued", steps: [] }] })).toEqual({ progress: null, step: "" });
		expect(stepsOf(null)).toEqual({ progress: null, step: "" });
		expect(stepsOf({ jobs: [{ name: "x".repeat(100), steps: [{ name: "y".repeat(100), status: "in_progress" }] }] }).step).toHaveLength(120);
	});
});

describe("when a run should end", () => {
	test("its start plus the median of the last 5 done runs of its workflow", () => {
		const done = [10, 2, 4, 30, 6, 8].map((took, i) => run({ ago: 300 - i * 30, took }));
		// Not counted: another workflow, a failed one.
		const other = run({ workflowName: "Docs", ago: 100, took: 50 });
		const failed = run({ ago: 90, took: 90, conclusion: "failure" });
		const going = run({ ago: 3 });
		const runs = runsOf(read("w", [going, ...done, other, failed], { steps: { [going.databaseId]: { progress: 0.5, step: "x" } } }), noItems);
		// The newest five done ones: 2, 4, 30, 6, 8 minutes → 6. History wins over progress.
		expect(runs[0]).toMatchObject({ status: "running", started_at: "2026-12-10 13:27:00", eta_at: "2026-12-10 13:33:00", eta_from: "history", progress: 0.5, step: "x" });
		// An even count: the middle two's mean.
		const two = runsOf(read("w", [going, run({ ago: 60, took: 4 }), run({ ago: 50, took: 6 })]), noItems)[0];
		expect(two.eta_at).toBe("2026-12-10 13:32:00");
	});

	test("with no history, from its progress at the time of the read (from 5 %); else none", () => {
		const going = run({ ago: 10 });
		const at = (progress: number | null) => runsOf(read("w", [going], { steps: { [going.databaseId]: { progress, step: "" } } }), noItems)[0];
		// 10 minutes for 40 %: 25 minutes in all.
		expect(at(0.4)).toMatchObject({ eta_at: "2026-12-10 13:45:00", eta_from: "progress" });
		expect(at(0.04)).toMatchObject({ eta_at: null, eta_from: "" });
		expect(at(null)).toMatchObject({ eta_at: null, eta_from: "", progress: null });
		// Queued and finished ones have no progress, whatever was read.
		const q = run({ status: "queued" });
		const f = run({ took: 3 });
		const rs = runsOf(read("w", [q, f], { steps: { [q.databaseId]: { progress: 0.5, step: "a" }, [f.databaseId]: { progress: 1, step: "b" } } }), noItems);
		for (const r of rs) expect(r).toMatchObject({ progress: null, step: "", eta_at: null });
	});
});

describe("items, grouping and order", () => {
	test("an item named by its ref, in the title or the branch, among the project's items", () => {
		const db = freshDb();
		addProject(db, { slug: "widgets", name: "Widgets", path: "/tmp/widgets" });
		const a = getItem(db, addItem(db, { project: "widgets", title: "Fix the build" }))!;
		const b = getItem(db, addItem(db, { project: "widgets", title: "Ship it" }))!;
		const elsewhere = getItem(db, addItem(db, { project: "demo", title: "Not this project's" }))!;
		const q = db.query("SELECT id, ref, title FROM items WHERE project = ? AND ref = ?");
		const itemOf = (project: string, ref: string) => (q.get(project, ref) as { id: number; ref: string; title: string } | null) ?? null;
		const runs = runsOf(
			read("widgets", [
				run({ displayTitle: `Fix the build (wb-${a.ref})` }),
				run({ headBranch: `agent/wb-${b.ref}` }),
				run({ displayTitle: `wb-${elsewhere.ref}` }),
				run({ displayTitle: "wb-zzzz then a real one", headBranch: `wb-${a.ref}-again` }),
			]),
			itemOf,
		);
		expect(runs.map((r) => r.item)).toEqual([{ id: a.id, ref: a.ref, title: "Fix the build" }, { id: b.id, ref: b.ref, title: "Ship it" }, null, { id: a.id, ref: a.ref, title: "Fix the build" }]);
	});

	test("per project: queued and running oldest first, finished newest first (10 at most, since `since`); busy projects first; empty ones left out", () => {
		const since = T0 - 24 * 3600e3;
		const quiet = read("alpha", [run({ ago: 60, took: 2 }), run({ ago: 30, took: 2, conclusion: "failure" })]);
		const busyRuns = [run({ ago: 5 }), run({ ago: 1, status: "queued" }), run({ ago: 8 }), ...Array.from({ length: 12 }, (_, i) => run({ ago: 100 + i, took: 1 }))];
		const busy = read("zulu", busyRuns);
		const old = read("old", [run({ ago: 25 * 60, took: 3 })]);
		const notGithub = { project: "local", repo: "", at: T0, runs: [], steps: {} };
		const v = githubView([quiet, old, notGithub, busy], { itemOf: noItems, since, limits: ["a line"] });
		expect(v.projects.map((p) => p.project)).toEqual(["zulu", "alpha"]);
		expect(v.counts.running).toBe(3);
		expect(v.limits).toEqual(["a line"]);
		expect(v.projects[0]).toMatchObject({ repo: "acme/zulu", url: "https://github.com/acme/zulu/actions" });
		expect(v.projects[0].running.map((r) => r.started_at)).toEqual(["2026-12-10 13:22:00", "2026-12-10 13:25:00", "2026-12-10 13:29:00"]);
		expect(v.projects[0].running.map((r) => r.status)).toEqual(["running", "running", "queued"]);
		expect(v.projects[0].recent).toHaveLength(10);
		expect(v.projects[0].recent[0].ended_at! > v.projects[0].recent[9].ended_at!).toBe(true);
		expect(v.projects[1].recent.map((r) => r.status)).toEqual(["failed", "done"]);
		// The 24 hours: the run that ended 25 h ago is out, and with it its project. A `since` further back brings it in.
		expect(githubView([old], { itemOf: noItems, since: T0 - 48 * 3600e3 }).projects.map((p) => p.project)).toEqual(["old"]);
	});
});

describe("reading them with gh", () => {
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "ghruns-"));
	const repo = join(dir, "widgets");
	const fakeGh = join(dir, "gh");
	mkdirSync(repo);
	const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo });
	git("init", "-q");
	git("remote", "add", "origin", "git@github.com:acme/widgets.git");
	const local = join(dir, "local-only");
	mkdirSync(local);
	Bun.spawnSync(["git", "init", "-q"], { cwd: local });
	const before = process.env.WB_GH;
	afterAll(() => {
		if (before === undefined) delete process.env.WB_GH;
		else process.env.WB_GH = before;
	});
	/** A gh that answers as given, and writes what it was asked to a file. */
	const gh = (script: string) => {
		writeFileSync(fakeGh, `#!/usr/bin/env bash\necho "$*" >> ${join(dir, "asked")}\n${script}\n`);
		chmodSync(fakeGh, 0o755);
		process.env.WB_GH = fakeGh;
	};

	test("gh run list and, for running ones, gh run view: what the board reads, with the repository from origin", async () => {
		const list = [run({ ago: 3 }), run({ took: 2 })];
		const jobs = { jobs: [{ name: "Build", steps: [{ name: "Set up", status: "completed" }, { name: "Make", status: "in_progress" }] }] };
		gh(`case "$1 $2" in "run list") echo '${JSON.stringify(list)}';; "run view") echo '${JSON.stringify(jobs)}';; esac`);
		const r = await readProject({ slug: "widgets", path: repo });
		expect(r).toMatchObject({ project: "widgets", repo: "acme/widgets", runs: list, steps: { [list[0].databaseId]: { progress: 0.5, step: "Build · Make" } } });
		expect(r.error).toBeUndefined();
		const asked = await Bun.file(join(dir, "asked")).text();
		expect(asked).toContain("run list -R acme/widgets --limit 30 --json databaseId,workflowName,displayTitle,headBranch,headSha,event,status,conclusion,createdAt,startedAt,updatedAt,url,number");
		expect(asked).toContain(`run view ${list[0].databaseId} -R acme/widgets --json jobs`);
		// Only the running one's steps are read.
		expect(asked).not.toContain(`run view ${list[1].databaseId}`);
	});

	test("a project that isn't on GitHub, or has no folder here, is skipped without a word", async () => {
		gh("exit 1");
		expect(await readProject({ slug: "local", path: local })).toMatchObject({ repo: "", runs: [] });
		expect((await readProject({ slug: "local", path: local })).error).toBeUndefined();
		expect((await readProject({ slug: "gone", path: join(dir, "nope") })).error).toBeUndefined();
	});

	test("gh missing, signed out, or failing: no runs, and one quiet line in limits", async () => {
		const db = freshDb();
		addProject(db, { slug: "widgets", name: "Widgets", path: repo });
		addProject(db, { slug: "widgets2", name: "Widgets 2", path: repo });
		const lines = async () => {
			forgetRuns();
			const g = await githubRuns(db, { now: T0 });
			expect(g.projects).toEqual([]);
			expect(g.counts.running).toBe(0);
			return g.limits;
		};
		gh(`echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4`);
		// The computer's trouble, once for both projects.
		expect(await lines()).toEqual([expect.stringMatching(/^gh isn't signed in on .+ \(gh auth login\), so GitHub runs aren't read$/)]);
		process.env.WB_GH = join(dir, "no-such-gh");
		expect(await lines()).toEqual([expect.stringMatching(/^gh isn't installed on .+, so GitHub runs aren't read$/)]);
		gh(`echo "failed to get runs: HTTP 404: Not Found" >&2; exit 1`);
		expect(await lines()).toEqual(["widgets: failed to get runs: HTTP 404: Not Found", "widgets2: failed to get runs: HTTP 404: Not Found"]);
		gh("echo not json");
		expect(await lines()).toEqual(["widgets: gh's answer wasn't a list of runs", "widgets2: gh's answer wasn't a list of runs"]);
	});

	test("a reader that throws never breaks the answer", async () => {
		const db = freshDb();
		ghRuns.all = async () => {
			throw new Error("boom");
		};
		expect(await githubRuns(db)).toEqual({ projects: [], counts: { running: 0 }, limits: ["GitHub runs couldn't be read: boom"] });
	});
});

describe("how often GitHub is asked", () => {
	test("30 s while a run of the project is queued or going, 5 minutes otherwise; an old read answers while a new one goes", async () => {
		expect(maxAgeOf({ runs: [run({ took: 1 })] })).toBe(IDLE_MS);
		expect(maxAgeOf({ runs: [run({ took: 1 }), run({ status: "queued" })] })).toBe(BUSY_MS);
		expect(maxAgeOf({ runs: [] })).toBe(IDLE_MS);
		const asked: string[] = [];
		let busy = true;
		ghRuns.read = async (p) => {
			asked.push(p.slug);
			return read(p.slug, p.slug === "busy" && busy ? [run()] : [run({ took: 2 })]);
		};
		const list = [
			{ slug: "busy", path: "/b" },
			{ slug: "idle", path: "/i" },
		];
		await ghRuns.all(list, T0);
		expect(asked.sort()).toEqual(["busy", "idle"]);
		await ghRuns.all(list, T0 + 20e3);
		expect(asked).toHaveLength(2);
		busy = false;
		// Past 30 s: the busy one is asked again; the answer is still the old read (it was going) until the new one is in.
		const third = await ghRuns.all(list, T0 + 31e3);
		expect(asked.slice(2)).toEqual(["busy"]);
		expect(third.reads.find((r) => r.project === "busy")!.runs[0].status).toBe("in_progress");
		await Bun.sleep(5);
		expect((await ghRuns.all(list, T0 + 32e3)).reads.find((r) => r.project === "busy")!.runs[0].status).toBe("completed");
		// Now neither has anything going: nothing is asked until 5 minutes after their reads.
		await ghRuns.all(list, T0 + 4 * min);
		expect(asked).toHaveLength(3);
		await ghRuns.all(list, T0 + 5 * min + 1e3);
		expect(asked.slice(3).sort()).toEqual(["idle"]);
		await ghRuns.all(list, T0 + 5 * min + 32e3);
		expect(asked.slice(4)).toEqual(["busy"]);
	});
});

describe("GET /api/jobs and wb jobs", () => {
	const db = freshDb();
	addProject(db, { slug: "widgets", name: "Widgets", path: "/tmp/widgets" });
	const item = getItem(db, addItem(db, { project: "widgets", title: "Ship the release" }))!;
	const now = Date.now();
	const at = (ago: number) => new Date(now - ago * min).toISOString();
	const fake: GhRun[] = [
		run({ workflowName: "Release", displayTitle: `Release 0.7.0 (wb-${item.ref})`, headBranch: "v0.7.0", status: "in_progress", conclusion: "", startedAt: at(4), createdAt: at(4), updatedAt: at(1) }),
		run({ workflowName: "Release", displayTitle: "Release 0.6.9", headBranch: "v0.6.9", status: "completed", conclusion: "success", startedAt: at(120), createdAt: at(120), updatedAt: at(110) }),
		run({ workflowName: "Server", displayTitle: "A change", status: "completed", conclusion: "failure", startedAt: at(60), createdAt: at(60), updatedAt: at(58) }),
	];
	const fakeReader = async (p: { slug: string }) =>
		p.slug === "widgets" ? { project: "widgets", repo: "acme/widgets", at: now, runs: fake, steps: { [fake[0].databaseId]: { progress: 0.25, step: "Build · Make" } } } : { project: p.slug, repo: "", at: now, runs: [], steps: {} };

	test("the jobs as they were, and `github` beside them; the poll gets 304", async () => {
		ghRuns.read = fakeReader;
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
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
		try {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/jobs`);
			const v = (await res.json()) as { devices: unknown[]; counts: { running: number }; github: GithubView };
			expect(v.devices).toEqual([]);
			expect(v.counts).toEqual({ running: 0 });
			expect(v.github.counts).toEqual({ running: 1 });
			expect(v.github.limits).toEqual([]);
			expect(v.github.projects).toHaveLength(1);
			const p = v.github.projects[0];
			expect(p).toMatchObject({ project: "widgets", repo: "acme/widgets", url: "https://github.com/acme/widgets/actions" });
			// History says 10 minutes for Release.
			expect(p.running).toEqual([
				expect.objectContaining({
					workflow: "Release",
					status: "running",
					eta_from: "history",
					eta_at: boardTime(at(-6)),
					progress: 0.25,
					step: "Build · Make",
					item: { id: item.id, ref: item.ref, title: "Ship the release" },
				}),
			]);
			expect(p.recent.map((r) => [r.workflow, r.status])).toEqual([
				["Server", "failed"],
				["Release", "done"],
			]);
			// The answer doesn't change between reads, so the poll gets 304.
			const again = await fetch(`http://127.0.0.1:${server.port}/api/jobs`, { headers: { "if-none-match": res.headers.get("etag")! } });
			expect(again.status).toBe(304);
			// A `since` that leaves out the finished ones, and one that isn't a time.
			const later = (await (await fetch(`http://127.0.0.1:${server.port}/api/jobs?since=${encodeURIComponent(at(30))}`)).json()) as { github: GithubView };
			expect(later.github.projects[0].recent.map((r) => r.workflow)).toEqual([]);
			expect((await fetch(`http://127.0.0.1:${server.port}/api/jobs?since=soon`)).status).toBe(400);
			// GitHub's trouble is a line, never a failed answer.
			forgetRuns();
			ghRuns.read = async () => {
				throw new Error("down");
			};
			ghRuns.all = async () => {
				throw new Error("gh fell over");
			};
			const broken = await fetch(`http://127.0.0.1:${server.port}/api/jobs`);
			expect(broken.status).toBe(200);
			expect(((await broken.json()) as { github: GithubView }).github).toEqual({ projects: [], counts: { running: 0 }, limits: ["GitHub runs couldn't be read: gh fell over"] });
		} finally {
			server.stop(true);
		}
	});

	test("wb jobs: after the devices, per project, what runs (how long, how far, when it should end) and what finished", async () => {
		ghRuns.read = fakeReader;
		const out: string[] = [];
		const code = await runCli({ db, args: ["jobs"], o: {} as never, cwd: "/tmp", author: "kostas", tty: false, base: "", port: 0, out: (l) => out.push(l), err: () => {}, read: async () => { throw new Error("no files"); }, write: async () => {} });
		expect(code).toBe(0);
		const text = out.join("\n");
		expect(text.indexOf("no jobs in the last day")).toBeLessThan(text.indexOf("GitHub"));
		expect(text).toContain("widgets (acme/widgets) — 1 running");
		expect(text).toMatch(new RegExp(`● Release · Release 0\\.7\\.0 \\(wb-${item.ref}\\) · v0\\.7\\.0  running 4 min · 25% · ends ~\\S+ \\(from past runs\\)`));
		expect(text).toContain("      Build · Make");
		expect(text).toMatch(/✗ Server · A change · main {2}failed at (\w{3} \d+ )?\d\d:\d\d after 2 min/);
		expect(text).toMatch(/✓ Release · Release 0\.6\.9 · v0\.6\.9 {2}done at (\w{3} \d+ )?\d\d:\d\d after 10 min/);
	});

	test("the words with nothing to show, and with limits", () => {
		expect(githubText({ projects: [], counts: { running: 0 }, limits: [] })).toBe("GitHub\n  no runs in the last day");
		expect(githubText({ projects: [], counts: { running: 0 }, limits: ["gh isn't signed in on x"] })).toBe("GitHub\n  (gh isn't signed in on x)");
	});
});
