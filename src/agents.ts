/**
 * The Agents place (docs/agents.md, "The Agents place"): what every project's agents are doing now, what finished but
 * isn't merged, what's stuck and what finished, in one answer (GET /api/agents), and Merge it (POST
 * /api/items/:id/land, `wb land`), which starts a run that lands a done item's branch (dispatch.ts startLand).
 *
 * Activity distinguishes live runs and recent signals from quiet assignments. Needs attention covers failed and
 * incomplete runs, extended silence, blockers and requests for review. Delivery groups finished work by project
 * and branch. Missing branches without verified revisions stay separate. Finished lists outcomes and checks
 * for the requested window regardless of delivery status.
 *
 * Git comes through `agentGit.read`, only for the projects with finished work on a branch: on a computer it's read here
 * (at most every 30 s for the state, 90 s for commits and pull requests, which ask `gh`, sharing what GET /api/git and
 * /api/code read); the cloud board hands it to its computer helper's cache (worker/src/helper.ts),
 * and says in `limits` what it couldn't know.
 */
import { getItem, itemsWithNotes, listItems, notesByItem, projects, type Db, type Item, type Note, type Project } from "./db";
import { codeLinksOf, forgetGitReads, refsIn, repoStateOf, type CodeLinks, type PullRequest, type RepoState } from "./git";
import { blockersOf, type LinkRef } from "./links";
import { getRun, itemRefusal, landRefusal, liveRuns, startLand, startRefusal, type From, type Run } from "./dispatch";
import { itemBranches, LOST_DAYS, READY_DAYS, settleLanding, wasOnIt, type ItemFacts } from "./landing";
import { finishingNote, isChange, outcome, picsOf, type Pic } from "./outcome";

/** How far back "waiting to be merged" looks (landing.ts, with the daily pass). */
export { READY_DAYS, itemBranches };
const OPEN = ["todo", "doing", "waiting"];

/* ---------- Git, here or from a computer ---------- */

export type GitRead = { repos: RepoState[]; code: CodeLinks; limits: string[]; checkedAt?: number | null; stale?: boolean };

/** Reads the git state of `list`, the projects whose finished work has a branch (`only`: the one slug asked for, or
 * null for every project). What GET /api/git and /api/code read lately is used again (git.ts repoStateOf,
 * codeLinksOf). The cloud board replaces it (worker/src/helper.ts). */
export const agentGit = {
	read: async (list: Project[], _only: string | null, withCode = true): Promise<GitRead> => {
		const [repos, code] = await Promise.all([Promise.all(list.map((p) => repoStateOf(p, 30e3))), Promise.all(withCode ? list.map((p) => codeLinksOf(p, 90e3)) : [])]);
		return { repos, code: Object.assign({}, ...code), limits: [] };
	},
};
/** Forgets what was read (tests). */
export const forgetGit = forgetGitReads;

/**
 * Where an item's branch stands: merged into the main branch or not, or unknown (`known: false`, with why). `missing`:
 * neither the local branches nor origin's remote-tracking ones have it ("branch not found on this computer"), so it may
 * be merged and deleted, or pushed from elsewhere and never fetched: not known, never taken as merged.
 *
 * The default branch is the integration target. A checkout can move independently of delivery.
 */
export type BranchState = {
	known: boolean;
	merged: boolean;
	base: string;
	ahead: number | null;
	worktree: string;
	why?: string;
	into?: string;
	missing?: boolean;
	/** Missing, and the landing pass (`facts`) found nothing naming the item in the main branch either. */
	lost?: boolean;
};

export const NOT_FOUND = "branch not found on this computer";

export function branchState(
	i: Pick<Item, "ref" | "branch" | "project" | "revision"> & { done_at?: string | null; merge_target?: string },
	repo: RepoState | undefined,
	code: CodeLinks,
	own: ReadonlySet<string> = new Set(),
	facts?: ItemFacts,
): BranchState {
	const base = repo?.base ?? facts?.base ?? "";
	const worktree = repo?.worktrees.find((w) => w.branch === i.branch)?.path ?? "";
	const none = { known: false, merged: false, base, ahead: null, worktree };
	if (!i.branch) return { ...none, why: "no branch" };
	if (!repo?.ok) return { ...none, why: repo?.error || "no git state" };
	if (i.merge_target && i.merge_target !== base) return { ...none, why: `delivery to ${i.merge_target} unverified` };
	const tip = repo.tips?.[i.branch];
	// A PR mention is a link. A matching source, target, time and immutable
	// revision can prove a squash merge, including after branch deletion.
	const revision = i.revision?.toLowerCase();
	const matches = (head?: string) => !!head && /^[0-9a-f]{40,64}$/.test(head)
		&& (tip ? tip === head : !!revision)
		&& (!revision || (/^[0-9a-f]{7,64}$/.test(revision) && head.startsWith(revision)));
	if (code[i.ref]?.prs.some((p) => p.state === "MERGED" && p.branch === i.branch && p.base === base && !!base
		&& matches(p.head) && wasOnIt(i.done_at ?? null, p.merged_at ?? "")))
		return { known: true, merged: true, base, ahead: 0, worktree };
	const verified = facts?.landed && facts.landed.into === base && (!revision || facts.verifiedRevision === revision)
		&& (facts.where !== "gone" || !!facts.verifiedRevision) && (!repo.tips || facts.tip === tip);
	if (verified) return { known: true, merged: true, base, ahead: 0, worktree };
	if (!revision && (i.branch === base || (!base && ["main", "master"].includes(i.branch)))) return { known: true, merged: true, base, ahead: 0, worktree };
	const open = repo.unmerged.find((b) => b.name === i.branch);
	if (open) return { known: true, merged: false, base, ahead: open.ahead ?? null, worktree };
	// Pushed to origin and not merged there, though not (or no longer) a branch here.
	const pushed = repo.remoteUnmerged?.find((b) => b.name === i.branch);
	if (pushed) return { known: true, merged: false, base, ahead: pushed.ahead ?? null, worktree };
	// An older helper doesn't list the branches: a branch not among the unmerged ones can't be told from a missing one.
	if (!repo.branches) return { ...none, why: "the computer that sends git state has an older Workbench app" };
	// A branch git has, not among the unmerged ones: merged.
	if (repo.branches.includes(i.branch) || repo.remoteBranches?.includes(i.branch)) {
		if (revision && !matches(tip)) return { ...none, why: "finished revision unverified" };
		return { known: true, merged: true, base, ahead: 0, worktree };
	}
	return { ...none, why: NOT_FOUND, missing: true, ...(facts?.where === "gone" ? { lost: true } : {}) };
}

/** The pull request to show for an item: an open one first, else the newest. */
const prOf = (prs: PullRequest[] = []) => prs.find((p) => p.state === "OPEN") ?? prs[0] ?? null;

/* ---------- The view ---------- */

/** An item as the Agents place shows it. */
const brief = (i: Item) => ({
	id: i.id,
	ref: i.ref,
	project: i.project,
	title: i.title,
	kind: i.kind,
	owner: i.owner,
	status: i.status,
	priority: i.priority,
	branch: i.branch,
	session: i.session,
	session_provider: i.session_provider ?? "",
	session_device: i.session_device ?? "",
	revision: i.revision ?? "",
	merge_target: i.merge_target ?? "",
	verification: i.verification ?? "",
	remaining: i.remaining ?? "",
	needs_review: !!i.needs_review,
	desktop: i.desktop ?? "",
	alive: !!i.alive,
	alive_at: i.alive_at ?? null,
	stale: i.stale ?? null,
	updated_at: i.updated_at,
	done_at: i.done_at,
	// A member wrote or changed it: agents wait for the owner (dispatch.ts memberWrote).
	member_touched: i.member_touched ?? "",
});
export type AgentItem = ReturnType<typeof brief>;
/** A run as the Agents place shows it: without its tail and command. */
const runBrief = (r: Run | undefined | null) => {
	if (!r) return null;
	const { tail: _, command: __, ...rest } = r;
	return rest;
};
export type AgentRun = NonNullable<ReturnType<typeof runBrief>>;

/** The first line of a note, plain, for a list. */
export function firstLine(text: string, max = 200) {
	const line = (text.split("\n").find((l) => l.trim()) ?? "").trim().replace(/^(#+|[-*]|\d+\.)\s+/, "");
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/** The newest note that says something (not one of the board's own lines, nor a change line). */
const lastWords = (notes: Note[]) => [...notes].reverse().find((n) => n.author !== "workbench" && !isChange(n.text));
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const msOf = (t: string) => Date.parse(t.replace(" ", "T") + "Z");
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const ageDays = (t: string, now: number) => Math.max(1, Math.floor((now - msOf(t)) / 86400e3));

/** `event`: the newest thing its run said or did (a run_events row, its text in one line), null without a live run. */
export type Running = { item: AgentItem; run: AgentRun | null; note: string; branch: string; started_at: string; alive_at: string | null; event: { kind: string; tool: string; text: string; at: string } | null };
/** Set on an item that's still open (to-do, doing or waiting) though its branch has work nobody is on: `unmerged`
 * (commits the main branch hasn't) or `in-main` (a commit there names the item: `found`). Mark finished closes it. */
export type OpenWork = { status: Item["status"]; state: "unmerged" | "in-main"; found: string };
/** A branch waiting to be merged, or lost. */
export type Ready = {
	/** The newest finished item on the branch; the newest open one when none is finished. */
	item: AgentItem;
	/** The branch's other items, newest first: finished, then open. One still being worked on, stuck or waiting has no
	 * `open`: it has its own place, and is here because the branch waits for it. */
	also: (AgentItem & { open?: OpenWork })[];
	branch: string;
	base: string;
	/** Commits on the branch that the main branch hasn't; null when the git state doesn't say. */
	ahead: number | null;
	/** Commits that name its items (wb-xxxx), on any branch. */
	commits: number;
	pr: PullRequest | null;
	worktree: string;
	/** The first line of `item`'s finishing note, and what it says was done, in plain words (outcome.ts). */
	note: string;
	outcome: string;
	/** Merge it: refused while anything on the branch is open. */
	land: { allowed: boolean; why: string };
	last_land: AgentRun | null;
	/** false: known not to be merged. null: not known, with why in `unknown` ("branch not found on this computer"). */
	merged: false | null;
	unknown: string;
	/** What the branch changes against the main branch and whether it merges without conflicts (`clean`; null: not
	 * known), from the landing pass; null without one. */
	diff: { ahead: number; files: number; added: number; removed: number; last: string; clean: boolean | null } | null;
	/** Set when `item` is still open: nothing on the branch is finished. */
	open?: OpenWork;
};
export type Stuck = {
	item: AgentItem;
	note?: string;
	blocker?: Pick<LinkRef, "id" | "title" | "kind" | "project">;
	/** A merge run that broke: the other items finished on the branch. */
	also?: AgentItem[];
	why: string;
	reason: "failed" | "stopped" | "incomplete" | "review" | "quiet" | "blocked" | "waits-on-you" | "waiting" | "no-sign-of-life" | "land-failed" | "land-stopped";
	since: string;
	run: AgentRun | null;
	/** Run again (dispatch.ts's restart rule), or Merge it again for a merge run that broke. */
	again: { kind: "run" | "land"; allowed: boolean; why: string };
};
/** `outcome`: what it did, in plain words. `pics`: the item's pictures, oldest first, without their bytes. */
export type Finished = { item: AgentItem; note: string; outcome: string; pics: Pic[]; branch: string; commits: number; ahead: number | null; merged: boolean | null; done_at: string };
export type AgentsView = {
	project: string;
	since: string;
	running: Running[];
	quiet: Stuck[];
	blocked: Stuck[];
	git_checked_at: number | null;
	git_stale: boolean;
	ready: Ready[];
	/** Branches of done items that are gone, with nothing naming them in the main branch: Ask the agent, or Drop. */
	lost: Ready[];
	stuck: Stuck[];
	/** Items that wait on an answer of Konstantinos's: in the Inbox, so not stuck, nor counted as it. */
	waits_on_you: Stuck[];
	finished: Finished[];
	counts: { running: number; quiet: number; blocked: number; waits_on_you: number; ready: number; lost: number; stuck: number; finished: number };
	/** Whether this client may start agents now (on, limits), and why not: Run again and Merge it need it too. */
	start: { allowed: boolean; why: string };
	/** What the board couldn't know (git state on the cloud board, a folder git can't read), in words. */
	limits: string[];
};

/** The projects asked for: one slug, or `*` (every one that isn't archived). Throws for an unknown slug. */
function projectsOf(db: Db, project: string) {
	const all = projects(db);
	if (!project || project === "*") return all.filter((p) => !p.archived_at);
	const p = all.find((x) => x.slug === project);
	if (!p) throw new Error(`no project "${project}"`);
	return [p];
}

const STILL: Record<string, string> = { todo: "still in to-do", doing: "still marked doing", waiting: "still marked waiting" };
/** Why a branch can't be merged yet: an agent item on it is open, or an agent is on a finished one. "" when it can. */
export function branchBusy(db: Db, project: string, branch: string): string {
	const rows = db
		.query(
			`SELECT title, status FROM items WHERE project = ? AND branch = ? AND owner = 'agent' AND (status IN ('todo', 'doing', 'waiting')
			 OR (status = 'done' AND id IN (SELECT item_id FROM runs WHERE ended_at IS NULL AND kind = 'run'))) ORDER BY updated_at DESC, id DESC`,
		)
		.all(project, branch) as { title: string; status: Item["status"] }[];
	const open = rows.filter((r) => r.status !== "done");
	if (open.length > 1) return `${open.length} items on this branch are still open: finish them first`;
	if (open.length) return `"${open[0].title}" on this branch is ${STILL[open[0].status]}: finish it first`;
	return rows.length ? `an agent is still on "${rows[0].title}", on this branch` : "";
}

/** GET /api/agents: the Agents place in one answer. `from`: who asks (whether they may start agents). */
export async function agentsView(db: Db, q: { project?: string; since?: string; visible?: ReadonlySet<string> | null } = {}, from: From | null = null, now = Date.now()): Promise<AgentsView> {
	const project = q.project || "*";
	const list = projectsOf(db, project).filter((p) => !q.visible || q.visible.has(p.slug));
	const slugs = new Set(list.map((p) => p.slug));
	let sinceMs = now - 86400e3;
	if (q.since) {
		sinceMs = Date.parse(q.since);
		if (!Number.isFinite(sinceMs)) throw new Error(`since must be a date and time (ISO 8601), not "${q.since}"`);
	}
	// To the minute: a page that asks "since a day ago" on every poll asks the same thing for a minute, so its answer can be
	// the same, and the ETag says 304 (fresh.ts) rather than sending it all again.
	const since = sqlTime(Math.floor(sinceMs / 60e3) * 60e3);
	const readyFrom = sqlTime(now - READY_DAYS * 86400e3);
	const lostFrom = sqlTime(now - LOST_DAYS * 86400e3);
	const limits: string[] = [];

	// What's open, what finished lately, and the runs on them.
	const open = listItems(db, { owner: "agent", status: OPEN as Item["status"][], projects: slugs });
	const scope = JSON.stringify([...slugs]);
	const doneIds = (
		db.query(`SELECT id FROM items WHERE owner = 'agent' AND status = 'done'
			AND project IN (SELECT value FROM json_each(?))
			AND NOT (kind = 'decision' AND answer != '' AND EXISTS(SELECT 1 FROM item_resolutions WHERE blocker_id = items.id AND revoked_at IS NULL))
			AND (done_at >= ? OR (branch != '' AND done_at >= ?))
			ORDER BY done_at DESC, id DESC`).all(scope, since, readyFrom) as { id: number }[]
	).map((r) => r.id);
	const done = itemsWithNotes(db, doneIds);
	const latest = new Map(
		(db.query("SELECT item_id, MAX(id) AS id FROM runs WHERE kind != 'explain' AND project IN (SELECT value FROM json_each(?)) GROUP BY item_id").all(scope) as { item_id: number; id: number }[]).map((r) => [r.item_id, r.id]),
	);
	const latestRun = (id: number) => (latest.has(id) ? getRun(db, latest.get(id)!) : undefined);
	const notesOf = (() => {
		const ids = open.map((i) => i.id);
		const by = notesByItem(db, ids);
		for (const i of done) by.set(i.id, i.notes);
		return (id: number) => by.get(id) ?? [];
	})();

	// Git, for the projects whose work has a branch: finished, or still open (it may be finished in all but name).
	const openBranch = open.filter((i) => i.branch);
	const withBranch = new Set([...done, ...openBranch].filter((i) => i.branch).map((i) => i.project));
	let git: GitRead = { repos: [], code: {}, limits: [] };
	const gitProjects = list.filter((p) => withBranch.has(p.slug));
	if (gitProjects.length) {
		try {
			git = await agentGit.read(gitProjects, project === "*" ? null : project);
		} catch (e) {
			limits.push(`The board couldn't read git: ${(e as Error).message}`);
		}
	}
	limits.push(...git.limits);
	// The landing desk's pass (landing.ts): what's landed gets its note and isn't ready any more.
	let facts = new Map<number, ItemFacts>();
	if (gitProjects.length && !git.stale)
		try {
			// Open items go through the same pass: it only reads for them (a "Landed" note is for finished work).
			const pass = await settleLanding(db, gitProjects, [...done.filter((i) => i.branch && (i.done_at ?? "") >= readyFrom), ...openBranch.map((i) => ({ ...i, notes: notesOf(i.id) }))]);
			facts = pass.by;
			limits.push(...pass.limits);
		} catch (e) {
			limits.push(`The board couldn't look for landed work: ${(e as Error).message}`);
		}
	const repoOf = new Map(git.repos.map((r) => [r.project, r]));
	const own = new Map<string, Set<string>>();
	for (const i of [...open, ...done])
		if (i.branch && (i.status !== "done" || (i.done_at ?? "") >= readyFrom)) (own.get(i.project) ?? own.set(i.project, new Set()).get(i.project)!).add(i.branch);
	const branchKey = (i: Pick<Item, "project" | "branch">) => `${i.project}\n${i.branch}`;
	// Share PR links within the same branch. Check each item's revision independently.
	const linked = new Map<string, PullRequest[]>();
	for (const i of [...open, ...done])
		for (const p of i.branch ? (git.code[i.ref]?.prs ?? []) : [])
			if (p.branch === i.branch) (linked.get(branchKey(i)) ?? linked.set(branchKey(i), []).get(branchKey(i))!).push(p);
	const stateOf = (i: Item): BranchState => {
		if (git.stale) return { known: false, merged: false, base: "", ahead: null, worktree: "", why: "Git status is stale" };
		const prs = linked.get(branchKey(i)) ?? [];
		return branchState(i, repoOf.get(i.project), { [i.ref]: { prs, commits: [] } }, own.get(i.project), facts.get(i.id));
	};
	const unknown = new Map<string, { n: number; why: string }>();

	const start = from ? await startRefusal(db, from) : { why: "Agents start only from the board on this computer, or a phone paired with it." };
	const startOk = { allowed: !start, why: start?.why ?? "" };
	const landWhy = (i: Item, s: BranchState) =>
		landRefusal(db, i) ?? (s.known && s.merged ? `${i.branch} is merged into ${s.base || "the main branch"} already` : "");

	// ---- Running: live runs, then alive items without one ----
	const running: Running[] = [];
	const taken = new Set<number>();
	// Branches an agent is merging now: their card is under Running, whichever of their items it started from.
	const merging = new Set<string>();
	for (const r of liveRuns(db)) {
		if (!slugs.has(r.project) || taken.has(r.item_id)) continue;
		const i = getItem(db, r.item_id);
		if (!i) continue;
		taken.add(i.id);
		if (r.kind === "land") merging.add(branchKey(i));
		const ev = db.query("SELECT kind, tool, text, at FROM run_events WHERE run_id = ? AND kind != 'message' ORDER BY n DESC LIMIT 1").get(r.id) as Running["event"];
		running.push({
			item: brief(i),
			run: runBrief(r),
			note: firstLine(lastWords(i.notes)?.text ?? ""),
			branch: i.branch,
			started_at: r.started_at,
			alive_at: i.alive_at ?? null,
			event: ev ? { ...ev, tool: ev.tool ?? "", text: firstLine(ev.text) } : null,
		});
	}
	// Alive and in doing: a waiting or to-do item an agent touched isn't running (it may still be stuck below).
	for (const i of open) {
		if (taken.has(i.id) || !i.alive || i.status !== "doing") continue;
		taken.add(i.id);
		const notes = notesOf(i.id);
		const began = [...notes].reverse().find((n) => /(^|· )status: \w+ → doing/.test(n.text))?.at;
		running.push({ item: brief(i), run: runBrief(latestRun(i.id)), note: firstLine(lastWords(notes)?.text ?? ""), branch: i.branch, started_at: began ?? i.alive_at ?? i.updated_at, alive_at: i.alive_at ?? null, event: null });
	}

	// ---- Open, with work on a branch nobody is on: finished in all but name, more often than not ----
	// What the pass found for it: a commit in the main branch names the item, or its branch has commits main hasn't.
	const workOf = (i: Item): OpenWork | null => {
		const f = i.branch ? facts.get(i.id) : undefined;
		if (!f) return null;
		if (f.landed && refsIn(f.landed.subject).has(i.ref.toLowerCase()))
			return { status: i.status, state: "in-main", found: `${f.landed.short} ${f.landed.subject}`.trim() };
		return !f.landed && f.where !== "gone" && (f.ahead ?? 0) > 0 ? { status: i.status, state: "unmerged", found: "" } : null;
	};
	const workWords = (i: Item, w: OpenWork) => {
		const f = facts.get(i.id)!;
		return w.state === "in-main" ? `its work is in ${f.landed?.into || f.base || "the main branch"} already (${w.found})` : `${f.ahead} commit${f.ahead === 1 ? "" : "s"} on ${i.branch} ${f.ahead === 1 ? "isn't" : "aren't"} merged`;
	};
	const openReady: { i: Item; work: OpenWork }[] = [];

	// ---- Stuck, and what waits on an answer ----
	const stuck: Stuck[] = [];
	const quiet: Stuck[] = [];
	const blocked: Stuck[] = [];
	const waitsOnYou: Stuck[] = [];
	for (const i of open) {
		if (taken.has(i.id)) continue;
		const last = latestRun(i.id);
		const work = workOf(i);
		const again = () => {
			const why = itemRefusal(db, i, false, false, from?.person) ?? start?.why ?? "";
			return { kind: "run" as const, allowed: !why, why };
		};
		// Why it's stuck, and what there is of it already: a run that failed after the work was done reads as such.
		const add = (why: string, reason: Stuck["reason"], at: string, link?: LinkRef) => {
			const dest = reason === "waits-on-you" ? waitsOnYou : reason === "quiet" ? quiet : reason === "blocked" ? blocked : stuck;
			const blocker = link && { id: link.id, title: link.title, project: link.project, kind: link.kind };
			dest.push({
				item: brief(i), why: work ? `${why} · ${workWords(i, work)}` : why, reason, since: at, run: runBrief(last),
				note: firstLine(lastWords(notesOf(i.id))?.text ?? ""), blocker,
				again: reason === "quiet" || reason === "blocked" || reason === "review" ? { kind: "run", allowed: false, why } : again(),
			});
		};
		if (i.needs_review) {
			add("An answer was withdrawn", "review", i.updated_at);
			continue;
		}
		// A real dependency takes precedence over an earlier failed attempt. Never include a hidden project's title.
		if (i.status === "waiting") {
			const links = blockersOf(db, i.id).filter((b) => OPEN.includes(b.status) && !b.answer);
			const seen = links.filter((b) => !q.visible || q.visible.has(b.project));
			const ask = seen.find((b) => b.owner === "kostas");
			if (ask) add(`waits on you: ${ask.title}`, "waits-on-you", i.updated_at, ask);
			else if (links.length) add("Waiting for another item", "blocked", i.updated_at, seen[0]);
			if (links.length) continue;
		}
		// A run moved to Claude Desktop goes on there: not stuck.
		if (last?.ended_at && !last.moved && (last.incomplete || last.status === "failed" || last.status === "stopped")) {
			const what = last.kind === "land" ? "its merge run" : "its run";
			if (last.incomplete) add("Run ended without a result or blocker", "incomplete", last.ended_at);
			else if (last.status === "failed") add(`${what} failed${last.error ? `: ${last.error}` : ""}`, "failed", last.ended_at);
			else add(`${what} was stopped`, "stopped", last.ended_at);
			continue;
		}
		if (i.status === "waiting") {
			// Waiting on nothing of yours, with the work on its branch: that's waiting to be merged, said plainly.
			if (work) openReady.push({ i, work });
			else if (i.stale?.why === "waiting") add(`waiting ${days(ageDays(i.stale.since, now))}`, "waiting", i.stale.since);
			else add("Waiting for an update", "blocked", i.updated_at);
			continue;
		}
		// To-do with work on its branch, or doing with nobody on it: stalled, or its run has ended (a live agent was
		// taken above; one in a session of its own that wrote in the last day is still at it).
		if (work && (i.status !== "doing" || i.stale?.why === "stalled" || !!last?.ended_at)) openReady.push({ i, work });
		else if (i.status === "doing" && i.stale?.why === "stalled") add(`no sign of life for ${days(ageDays(i.stale.since, now))}`, "no-sign-of-life", i.stale.since);
		else if (i.status === "doing") add("Activity unconfirmed", "quiet", [i.alive_at || "", i.updated_at].sort()[1]);
	}

	// ---- Waiting to be merged, one per branch, and merge runs that broke ----
	type OnBranch = { done: { i: Item & { notes: Note[] }; s: BranchState }[]; open: { i: Item; work: OpenWork }[] };
	const branches = new Map<string, OnBranch>();
	const branchOf = (i: Item) => branches.get(branchKey(i)) ?? branches.set(branchKey(i), { done: [], open: [] }).get(branchKey(i))!;
	for (const i of done) {
		if (taken.has(i.id) || !i.branch || (i.done_at ?? "") < readyFrom || merging.has(branchKey(i))) continue;
		const s = stateOf(i);
		// A branch git has nowhere here is shown, as not known (it may be on a computer that hasn't fetched it), or as
		// lost once the landing pass found nothing of it in the main branch either.
		if (!s.known && !s.missing) {
			const u = unknown.get(i.project) ?? { n: 0, why: s.why ?? "" };
			u.n++;
			unknown.set(i.project, u);
			continue;
		}
		if (s.merged) continue;
		// Gone for longer than "lost" looks back: not shown (LOST_DAYS).
		if (s.lost && (i.done_at ?? "") < lostFrom) continue;
		branchOf(i).done.push({ i, s });
	}
	for (const o of openReady) if (!merging.has(branchKey(o.i))) branchOf(o.i).open.push(o);
	const newest = (a: Item, b: Item) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
	const ready: Ready[] = [];
	const lost: Ready[] = [];
	for (const [key, b] of branches) {
		// What isn't in the main branch yet goes first: the card is about that.
		b.open.sort((x, y) => Number(x.work.state === "in-main") - Number(y.work.state === "in-main") || newest(x.i, y.i));
		const finished = b.done.map((x) => x.i);
		const lead = b.done[0] as OnBranch["done"][number] | undefined;
		const all = [...finished, ...b.open.map((x) => x.i)];
		const item = all[0];
		// The branch's last merge run, whichever item it started from.
		const merged = finished.map((i) => latestRun(i.id)).filter((r) => r?.kind === "land").sort((x, y) => y!.id - x!.id)[0];
		const land = (i: Item) => {
			const why = (lead ? landWhy(i, lead.s) || branchBusy(db, i.project, i.branch) : b.open.length > 1 ? "Mark them finished first" : "Mark it finished first") || start?.why || "";
			return { allowed: !why, why };
		};
		if (merged?.ended_at && !merged.moved && (merged.status === "failed" || merged.status === "stopped")) {
			const from = finished.find((i) => i.id === merged.item_id)!;
			stuck.push({
				item: brief(from),
				also: finished.filter((i) => i !== from).map(brief),
				why: merged.status === "failed" ? `its merge run failed${merged.error ? `: ${merged.error}` : ""}` : "its merge run was stopped",
				reason: merged.status === "failed" ? "land-failed" : "land-stopped",
				since: merged.ended_at,
				run: runBrief(merged),
				again: { kind: "land", ...land(from) },
			});
			continue;
		}
		// Still open, with a place of its own (running, stuck, waiting) or none; or finished, with an agent on it again.
		const shown = new Set(all.map((i) => i.id));
		const others = [...open, ...done.filter((i) => taken.has(i.id))].filter((i) => i.branch && branchKey(i) === key && !shown.has(i.id)).sort(newest);
		const f = all.map((i) => facts.get(i.id)).find((x) => x && x.where !== "gone" && !x.landed && x.ahead !== undefined);
		const first = b.open[0]?.work;
		const said = finishingNote(notesOf(item.id), lead ? item.done_at : null);
		(lead?.s.lost ? lost : ready).push({
			item: brief(item),
			also: [...finished.slice(1).map(brief), ...b.open.slice(lead ? 0 : 1).map((x) => ({ ...brief(x.i), open: x.work })), ...(lead?.s.lost ? [] : others.map(brief))],
			branch: item.branch,
			base: lead?.s.base ?? facts.get(item.id)?.base ?? "",
			ahead: lead ? lead.s.ahead : (f?.ahead ?? 0),
			commits: new Set(all.flatMap((i) => (git.code[i.ref]?.commits ?? []).map((c) => c.hash))).size,
			pr: prOf(all.flatMap((i) => git.code[i.ref]?.prs ?? []).filter((p) => (!p.branch || p.branch === item.branch) && p.state !== "MERGED")),
			worktree: lead?.s.worktree ?? "",
			note: firstLine((lead ? said : lastWords(notesOf(item.id))?.text) ?? ""),
			outcome: outcome(said, item.branch),
			land: land(item),
			last_land: runBrief(merged),
			// Open work was found by its commits, so what it says of the branch is known.
			merged: !lead || lead.s.known ? false : null,
			unknown: !lead || lead.s.known ? "" : lead.s.lost ? "branch gone, delivery unverified" : (lead.s.why ?? ""),
			diff: f ? { ahead: f.ahead!, files: f.files ?? 0, added: f.added ?? 0, removed: f.removed ?? 0, last: f.last ?? "", clean: f.clean ?? null } : null,
			...(lead || !first ? {} : { open: first }),
		});
	}
	for (const [slug, u] of unknown)
		limits.push(`${slug}: the board can't tell which branches are merged (${u.why}), so ${u.n} finished item${u.n === 1 ? "" : "s"} with a branch ${u.n === 1 ? "isn't" : "aren't"} under waiting to be merged.`);

	// ---- Finished ----
	const lately = done.filter((i) => (i.done_at ?? "") >= since);
	const pics = picsOf(db, lately.map((i) => i.id));
	const finished: Finished[] = lately.map((i) => {
		const s = i.branch ? stateOf(i) : null;
		const said = finishingNote(i.notes, i.done_at);
		return {
			item: brief(i),
			note: firstLine(said),
			outcome: outcome(said, i.branch),
			pics: pics.get(i.id) ?? [],
			branch: i.branch,
			commits: git.code[i.ref]?.commits.length ?? 0,
			ahead: s?.known && !s.merged ? s.ahead : s?.known ? 0 : null,
			merged: s?.known ? s.merged : null,
			done_at: i.done_at!,
		};
	});

	return {
		project,
		since,
		running,
		quiet,
		blocked,
		git_checked_at: git.checkedAt ?? null,
		git_stale: !!git.stale,
		ready,
		lost,
		stuck,
		waits_on_you: waitsOnYou,
		finished,
		counts: { running: running.length, quiet: quiet.length, blocked: blocked.length, waits_on_you: waitsOnYou.length, ready: ready.length, lost: lost.length, stuck: stuck.length, finished: finished.length },
		start: startOk,
		limits,
	};
}

/* ---------- Merge it ---------- */

/** Whether an item's branch is still to land: refused when an item on it is still open, or when the git state the board
 * has says it's merged (an unknown state goes ahead: the agent finds out). */
async function branchCheck(db: Db, i: Item): Promise<{ why?: string; base?: string }> {
	const p = projects(db).find((x) => x.slug === i.project);
	if (!p) return {};
	let git: GitRead;
	try {
		git = await agentGit.read([p], p.slug);
	} catch {
		return { why: branchBusy(db, i.project, i.branch) || undefined };
	}
	if (git.stale) return { why: "Refresh Git status on an online computer before merging." };
	const s = branchState(i, git.repos.find((r) => r.project === p.slug), git.code, itemBranches(db, p.slug));
	if (i.merge_target && s.base !== i.merge_target) return { why: `Verify the merge target ${i.merge_target} before merging.` };
	if (s.known && s.merged) return { why: `${i.branch} is merged into ${s.base || "the main branch"} already` };
	return { why: branchBusy(db, i.project, i.branch) || undefined, base: s.base };
}

/** POST /api/items/:id/land, `wb land`: a run that lands this done item's branch (dispatch.ts startLand). */
export const landItem = (db: Db, itemId: number, from: From) => startLand(db, itemId, from, (i) => branchCheck(db, i));
