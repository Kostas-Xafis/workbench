/**
 * GitHub runs (docs/agents.md, "GitHub runs"): each project's GitHub Actions runs, read by the board itself, so the
 * Agents page shows with the jobs which project has a CI run or a build going on GitHub. Nobody reports them, and the
 * board only ever reads (`gh run list`, `gh run view`): it never starts, cancels or reruns anything.
 *
 * - **Which projects:** the ones with a folder whose origin is on GitHub (git.ts githubWeb). The others are skipped
 *   without a word: most boards have projects that aren't on GitHub.
 * - **How often:** a project is read again after 30 s while one of its runs is queued or going, after 5 minutes
 *   otherwise, so an idle board doesn't ask GitHub every poll. A page asks with what was read last while a new read
 *   goes behind it; only a project's first read is waited for (a little).
 * - **Where:** `ghRuns.read` runs gh here; the cloud board has no gh and replaces `ghRuns.all` with its computer
 *   helper (worker/src/helper.ts, the "ghruns" job), which sends back what gh said and the board works out the rest.
 * - **What it works out** is pure (runOf, githubView, stepsOf), from gh's own JSON, so it's tested without gh.
 * - gh missing, signed out, or a repository it can't read: no runs, and one quiet line in `limits`, never an error.
 */
import type { Db, Project } from "./db";
import { projects } from "./db";
import { githubWeb, refsIn } from "./git";
import { toLocal } from "./folders";
import { dbTime, msOf, sinceMs, thisComputer, took } from "./jobs";
import { shellPath } from "./trackers";

export const RUN_STATUSES = ["queued", "running", "done", "failed", "cancelled", "skipped"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** A project with a run going is read again after this long, */
export const BUSY_MS = 30e3;
/** and one with nothing going after this long. */
export const IDLE_MS = 5 * 60e3;
/** How many runs gh is asked for, per project. */
export const LIST_LIMIT = 30;
/** At most this many finished runs per project in the answer. */
export const RECENT_PER_PROJECT = 10;
/** Only this many running runs per project get their steps read (one gh call each). */
export const STEPS_PER_PROJECT = 6;
/** The end time from history is the median of this many past `done` runs of the same workflow. */
const HISTORY_RUNS = 5;
/** Progress below this says too little to work out an end time from. */
const PROGRESS_MIN = 0.05;
/** Projects read at once. */
const AT_ONCE = 4;
/** gh is killed after this long. */
const GH_TIMEOUT_MS = 12e3;
/** How long a page waits for a project's very first read before it's answered without it. */
const FIRST_WAIT_MS = 5e3;

/** One run as `gh run list --json …` gives it. */
export type GhRun = {
	databaseId: number;
	workflowName: string;
	displayTitle: string;
	headBranch: string;
	headSha: string;
	event: string;
	status: string;
	conclusion: string;
	createdAt: string;
	startedAt: string;
	updatedAt: string;
	url: string;
	number: number;
};
export const GH_FIELDS = "databaseId,workflowName,displayTitle,headBranch,headSha,event,status,conclusion,createdAt,startedAt,updatedAt,url,number";

/** `gh run view <id> --json jobs`, as far as the board reads it. */
export type GhJobs = { jobs?: { name?: string; status?: string; steps?: { name?: string; status?: string }[] }[] };
export type Steps = { progress: number | null; step: string };

/**
 * One project's runs as a computer read them: what goes from a computer helper to the cloud board. `error`: why there
 * are none ("no-gh" and "signed-out" are this computer's, anything else the project's). `steps`: the running runs'
 * progress, by run id. `at`: when it was read, which the end time from progress is worked out at (so it stays the same
 * between reads, and the poll gets 304s).
 */
export type RunsRead = { project: string; repo: string; at: number; runs: GhRun[]; steps: Record<string, Steps>; error?: string };

/** A run as the board shows it (GET /api/jobs `github`, the page, `wb jobs`). Times are the board's UTC "YYYY-MM-DD HH:MM:SS". */
export type Run = {
	id: number;
	project: string;
	workflow: string;
	title: string;
	branch: string;
	sha: string;
	event: string;
	number: number;
	status: RunStatus;
	started_at: string;
	ended_at: string | null;
	eta_at: string | null;
	eta_from: "history" | "progress" | "";
	/** Running ones only: steps done over all steps of its jobs, and the step it's on ("<job> · <step>"). */
	progress: number | null;
	step: string;
	url: string;
	item: { id: number; ref: string; title: string } | null;
};

export type GithubView = {
	projects: { project: string; repo: string; url: string; running: Run[]; recent: Run[] }[];
	counts: { running: number };
	limits: string[];
};

/* ---------- From gh's JSON to the board's ---------- */

/** GitHub's status and conclusion, as one of the board's six. */
export function statusOf(status: string, conclusion: string): RunStatus {
	const s = String(status ?? "").toLowerCase();
	const c = String(conclusion ?? "").toLowerCase();
	if (s === "in_progress") return "running";
	if (s !== "completed") return "queued";
	if (c === "success") return "done";
	if (["failure", "timed_out", "startup_failure", "action_required"].includes(c)) return "failed";
	if (c === "cancelled") return "cancelled";
	return "skipped";
}

const going = (s: RunStatus) => s === "queued" || s === "running";

/** An ISO time from GitHub as the board's, or null for none (gh's "0001-01-01T00:00:00Z" is none too). */
export function boardTime(iso: string | null | undefined): string | null {
	const ms = iso ? Date.parse(iso) : NaN;
	return Number.isNaN(ms) || ms <= 0 ? null : dbTime(ms);
}

/** How far a running run is: steps done over all steps of its jobs (null with none yet), and the step it's on. */
export function stepsOf(j: GhJobs | null | undefined): Steps {
	const jobs = Array.isArray(j?.jobs) ? j.jobs : [];
	let all = 0;
	let done = 0;
	let step = "";
	for (const job of jobs)
		for (const s of Array.isArray(job?.steps) ? job.steps : []) {
			all++;
			if (s?.status === "completed") done++;
			else if (!step && s?.status === "in_progress") step = `${job.name ?? ""} · ${s.name ?? ""}`.slice(0, 120);
		}
	return { progress: all ? done / all : null, step };
}

/** How long each workflow's last `done` runs took, newest first, by workflow name. */
function durations(runs: GhRun[]) {
	const by = new Map<string, number[]>();
	for (const r of [...runs].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))) {
		if (statusOf(r.status, r.conclusion) !== "done") continue;
		const d = Date.parse(r.updatedAt) - Date.parse(r.startedAt || r.createdAt);
		if (!(d >= 0)) continue;
		const list = by.get(r.workflowName) ?? (by.set(r.workflowName, []), by.get(r.workflowName)!);
		if (list.length < HISTORY_RUNS) list.push(d);
	}
	return by;
}

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

type ItemOf = (project: string, ref: string) => Run["item"];

/**
 * The board's runs from one read: each with its status, times, the item it names (by a ref in its title or branch)
 * and, while it runs, its progress and when it should end: the start plus the median of the last (up to 5) `done`
 * runs of its workflow among those read; else, past 5 %, from its progress at the time of the read.
 */
export function runsOf(read: RunsRead, itemOf: ItemOf): Run[] {
	const past = durations(read.runs);
	return read.runs.map((r) => {
		const status = statusOf(r.status, r.conclusion);
		const started = boardTime(r.startedAt) ?? boardTime(r.createdAt) ?? dbTime(read.at);
		const steps = status === "running" ? (read.steps[String(r.databaseId)] ?? { progress: null, step: "" }) : { progress: null, step: "" };
		let eta: Pick<Run, "eta_at" | "eta_from"> = { eta_at: null, eta_from: "" };
		if (status === "running") {
			const h = past.get(r.workflowName);
			const start = msOf(started);
			if (h?.length) eta = { eta_at: dbTime(start + median(h)), eta_from: "history" };
			else if (steps.progress !== null && steps.progress >= PROGRESS_MIN && read.at > start)
				eta = { eta_at: dbTime(start + (read.at - start) / steps.progress), eta_from: "progress" };
		}
		let item: Run["item"] = null;
		for (const ref of refsIn(`${r.displayTitle ?? ""}\n${String(r.headBranch ?? "").replaceAll("/", " ")}`)) {
			item = itemOf(read.project, ref);
			if (item) break;
		}
		return {
			id: Number(r.databaseId),
			project: read.project,
			workflow: String(r.workflowName ?? ""),
			title: String(r.displayTitle ?? ""),
			branch: String(r.headBranch ?? ""),
			sha: String(r.headSha ?? "").slice(0, 7),
			event: String(r.event ?? ""),
			number: Number(r.number) || 0,
			status,
			started_at: started,
			ended_at: going(status) ? null : (boardTime(r.updatedAt) ?? started),
			...eta,
			...steps,
			url: String(r.url ?? ""),
			item,
		};
	});
}

/** What the board says about reads that found no runs (`where`: the computer that read them). */
export function limitsOf(reads: RunsRead[], where: string): string[] {
	const out = new Set<string>();
	for (const r of reads)
		if (r.error === "no-gh") out.add(`gh isn't installed on ${where}, so GitHub runs aren't read`);
		else if (r.error === "signed-out") out.add(`gh isn't signed in on ${where} (gh auth login), so GitHub runs aren't read`);
		else if (r.error) out.add(`${r.project}: ${r.error}`);
	return [...out];
}

/**
 * The `github` part of GET /api/jobs, from the reads: per project, the queued and running runs (oldest first) and those
 * that finished since `since` (newest first, at most 10). Projects with something going first, then by name; projects
 * with neither left out.
 */
export function githubView(reads: RunsRead[], o: { itemOf: ItemOf; since: number; limits?: string[] }): GithubView {
	const out: GithubView["projects"] = [];
	let count = 0;
	for (const read of reads) {
		if (!read.repo || !read.runs.length) continue;
		const all = runsOf(read, o.itemOf);
		const running = all.filter((r) => going(r.status)).sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id);
		const recent = all
			// A skipped run did nothing (a workflow whose condition didn't hold): listing it only buries the ones that ran.
			.filter((r) => !going(r.status) && r.status !== "skipped" && r.ended_at && msOf(r.ended_at) >= o.since)
			.sort((a, b) => b.ended_at!.localeCompare(a.ended_at!) || b.id - a.id)
			.slice(0, RECENT_PER_PROJECT);
		if (!running.length && !recent.length) continue;
		count += running.length;
		out.push({ project: read.project, repo: read.repo, url: `https://github.com/${read.repo}/actions`, running, recent });
	}
	out.sort((a, b) => Number(!a.running.length) - Number(!b.running.length) || a.project.localeCompare(b.project));
	return { projects: out, counts: { running: count }, limits: o.limits ?? [] };
}

/* ---------- Reading them with gh ---------- */

/** Runs gh in `cwd`: what it printed, or why it couldn't. */
async function gh(cwd: string, args: string[]): Promise<{ out: string } | { error: string }> {
	let p: ReturnType<typeof Bun.spawn>;
	try {
		// WB_GH: another gh (tests). The terminal's PATH: under systemd the board's own may not reach gh.
		p = Bun.spawn([process.env.WB_GH || "gh", ...args], {
			cwd,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PATH: await shellPath(), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
		});
	} catch {
		return { error: "no-gh" };
	}
	let slow = false;
	const timer = setTimeout(() => ((slow = true), p.kill()), GH_TIMEOUT_MS);
	const [out, err, code] = await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text(), p.exited]);
	clearTimeout(timer);
	if (slow) return { error: "gh took too long to answer" };
	if (code === 0) return { out };
	// gh exits 4 when it isn't signed in.
	if (code === 4 || /gh auth login|not logged in/i.test(err)) return { error: "signed-out" };
	return { error: (err.trim().split("\n")[0] || `gh exited with ${code}`).slice(0, 200) };
}

async function origin(path: string) {
	const p = Bun.spawn(["git", "remote", "get-url", "origin"], { cwd: path, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
	return code === 0 ? out.trim() : "";
}

/** One project's runs, read with gh now (and the steps of its newest running ones). */
export async function readProject(p: Pick<Project, "slug" | "path">): Promise<RunsRead> {
	const at = Date.now();
	const none: RunsRead = { project: p.slug, repo: "", at, runs: [], steps: {} };
	if (!p.path) return none;
	const cwd = toLocal(p.path);
	let web = "";
	try {
		web = githubWeb(await origin(cwd));
	} catch {
		// No folder here.
		return none;
	}
	if (!web) return none;
	const repo = web.replace("https://github.com/", "");
	const list = await gh(cwd, ["run", "list", "-R", repo, "--limit", String(LIST_LIMIT), "--json", GH_FIELDS]);
	if ("error" in list) return { ...none, repo, error: list.error };
	let runs: GhRun[];
	try {
		runs = JSON.parse(list.out) as GhRun[];
		if (!Array.isArray(runs)) throw new Error();
	} catch {
		return { ...none, repo, error: "gh's answer wasn't a list of runs" };
	}
	const steps: Record<string, Steps> = {};
	const live = runs
		.filter((r) => statusOf(r.status, r.conclusion) === "running")
		.sort((a, b) => Date.parse(b.startedAt || b.createdAt) - Date.parse(a.startedAt || a.createdAt))
		.slice(0, STEPS_PER_PROJECT);
	await pool(live, 3, async (r) => {
		const v = await gh(cwd, ["run", "view", String(r.databaseId), "-R", repo, "--json", "jobs"]);
		if ("error" in v) return;
		try {
			steps[String(r.databaseId)] = stepsOf(JSON.parse(v.out) as GhJobs);
		} catch {}
	});
	return { project: p.slug, repo, at, runs, steps };
}

/** `f` over `list`, at most `n` at once; in order. */
async function pool<T, R>(list: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(list.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, list.length) }, async () => {
			while (next < list.length) {
				const i = next++;
				out[i] = await f(list[i]);
			}
		}),
	);
	return out;
}

/** Every project's runs read now, a few at a time (what a computer helper does for the cloud board). */
export const readProjects = (list: Pick<Project, "slug" | "path">[]) => pool(list, AT_ONCE, (p) => ghRuns.read(p));

/** How long a read is good for: 30 s while a run of it is queued or going, 5 minutes otherwise. */
export const maxAgeOf = (r: Pick<RunsRead, "runs">) => (r.runs.some((x) => going(statusOf(x.status, x.conclusion))) ? BUSY_MS : IDLE_MS);

/** At most AT_ONCE projects read with gh at a time, however many pages ask. */
let reading = 0;
const queue: (() => void)[] = [];
async function capped<T>(f: () => Promise<T>): Promise<T> {
	while (reading >= AT_ONCE) await new Promise<void>((r) => queue.push(r));
	reading++;
	try {
		return await f();
	} finally {
		reading--;
		queue.shift()?.();
	}
}

type Kept = { at: number; last: RunsRead | null; reading: Promise<RunsRead | null> | null };
const kept = new Map<string, Kept>();

/** One project's read: what was read last while it's young enough; older, that same one while a new read goes behind
 * it. Only a first read is waited for, up to FIRST_WAIT_MS. */
function keptRead(p: Pick<Project, "slug" | "path">, now: number): Promise<RunsRead | null> | RunsRead | null {
	const key = `${p.slug}:${p.path}`;
	const k = kept.get(key) ?? { at: 0, last: null, reading: null };
	kept.set(key, k);
	if (k.last && now - k.at < maxAgeOf(k.last)) return k.last;
	if (!k.reading) {
		k.at = now;
		const reading: Promise<RunsRead | null> = capped(() => ghRuns.read(p))
			.then(
				(r) => (k.last = r),
				() => k.last,
			)
			.finally(() => {
				if (k.reading === reading) k.reading = null;
			});
		k.reading = reading;
	}
	return k.last ?? Promise.race([k.reading, Bun.sleep(FIRST_WAIT_MS).then(() => null)]);
}

/** Forgets what was read (tests). */
export const forgetRuns = () => kept.clear();

export type RunsAll = { reads: RunsRead[]; limits: string[] };

/**
 * GitHub, here or from a computer. `read`: one project's runs with gh now (the tests swap it). `all`: every project's,
 * kept as maxAgeOf says, with what couldn't be read in words; the cloud board replaces it with its computer helper.
 */
export const ghRuns = {
	read: (p: Pick<Project, "slug" | "path">): Promise<RunsRead> => readProject(p),
	all: async (list: Pick<Project, "slug" | "path">[], now = Date.now()): Promise<RunsAll> => {
		const got = await Promise.all(list.map((p) => Promise.resolve(keptRead(p, now)).catch(() => null)));
		const reads = got.filter((r): r is RunsRead => !!r);
		return { reads, limits: limitsOf(reads, thisComputer()) };
	},
};

/** The `github` part of GET /api/jobs (and `wb jobs`). Never throws and never fails the jobs: GitHub's trouble is a line in `limits`. */
export async function githubRuns(db: Db, o: { since?: string | null; now?: number } = {}): Promise<GithubView> {
	const now = o.now ?? Date.now();
	try {
		const since = sinceMs(o.since, now);
		const list = projects(db)
			.filter((p) => !p.archived_at && p.path)
			.map((p) => ({ slug: p.slug, path: p.path }));
		const { reads, limits } = await ghRuns.all(list, now);
		const q = db.query("SELECT id, ref, title FROM items WHERE project = ? AND ref = ?");
		const itemOf: ItemOf = (project, ref) => (q.get(project, ref) as Run["item"]) ?? null;
		return githubView(reads, { itemOf, since, limits });
	} catch (e) {
		return { projects: [], counts: { running: 0 }, limits: [`GitHub runs couldn't be read: ${(e as Error).message}`] };
	}
}

/* ---------- Words (wb jobs) ---------- */

/** A board time as this computer's clock: "14:05", with the date when it isn't today. */
function clock(t: string, now: number): string {
	const d = new Date(msOf(t));
	const hm = d.toTimeString().slice(0, 5);
	return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toDateString().slice(4, 10)} ${hm}`;
}

const MARK: Record<RunStatus, string> = { queued: "○", running: "●", done: "✓", failed: "✗", cancelled: "■", skipped: "–" };
const ETA_WORD = { history: "from past runs", progress: "from its progress", "": "" } as const;

/** One run in `wb jobs`: two lines at most. */
export function runLines(r: Run, now = Date.now()): string[] {
	const named = r.item && !`${r.title} ${r.branch}`.toLowerCase().includes(`wb-${r.item.ref}`) ? `  (wb-${r.item.ref})` : "";
	const head = [r.workflow, r.title, r.branch].filter(Boolean).join(" · ") + named;
	const since = took((now - msOf(r.started_at)) / 1000);
	if (r.status === "running" || r.status === "queued") {
		const bits = [
			`${r.status} ${since}`,
			r.progress !== null ? `${Math.round(r.progress * 100)}%` : "",
			r.eta_at ? `ends ~${clock(r.eta_at, now)} (${ETA_WORD[r.eta_from]})` : "",
		].filter(Boolean);
		return [`  ${MARK[r.status]} ${head}  ${bits.join(" · ")}`, ...(r.step ? [`      ${r.step}`] : [])];
	}
	const ran = r.ended_at ? took((msOf(r.ended_at) - msOf(r.started_at)) / 1000) : "";
	return [`  ${MARK[r.status]} ${head}  ${r.status}${r.ended_at ? ` at ${clock(r.ended_at, now)}` : ""} after ${ran}`];
}

/** The GitHub part of `wb jobs`: per project, what runs and what finished. */
export function githubText(g: GithubView, now = Date.now()): string {
	const out = ["GitHub"];
	if (!g.projects.length && !g.limits.length) out.push("  no runs in the last day");
	for (const p of g.projects) {
		out.push(`${p.project} (${p.repo})${p.running.length ? ` — ${p.running.length} running` : ""}`);
		for (const r of p.running) out.push(...runLines(r, now));
		if (p.recent.length) out.push("  finished:");
		for (const r of p.recent) out.push(...runLines(r, now).map((l) => `  ${l}`));
	}
	for (const l of g.limits) out.push(`  (${l})`);
	return out.join("\n");
}
