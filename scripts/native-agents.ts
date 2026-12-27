/** A large board can exceed the host's SQL parameter limit when it builds the
 * combined Agents view. Reuse its smaller, permission-filtered reads. Never
 * infer a clean merge or permission to launch work from a branch name. */
import { branchState, READY_DAYS } from "../src/agents";
import type { Item, Project, getItem } from "../src/db";
import type { Run } from "../src/dispatch";
import type { RepoState } from "../src/git";
import type { Today } from "../src/today";
import { sqlTime } from "../src/asks";
import { finishingNote, outcome, type Pic } from "../src/outcome";

type Activity = Pick<Run, "id" | "item_id" | "kind" | "person" | "started_at" | "ended_at" | "status" | "moved">;
type Runs = { active: Activity[]; runs: Activity[] };

function brief(i: Item) {
	const { id, ref, project, title, status, branch, member_touched } = i;
	return { id, ref, project, title, status, branch, member_touched };
}

export function desktopAgents(items: Item[], projects: Project[], runs: Runs, today?: Today, repos: RepoState[] = []) {
	const visible = new Set(projects.filter(p => !p.archived_at).map(p => p.slug));
	const agents = items.filter(i => visible.has(i.project) && i.owner === "agent");
	const active = new Map(runs.active.map(r => [r.item_id, r]));
	const running = [], stuck = [], ready = [];
	const finished = [];
	const cutoff = sqlTime(new Date(Date.now() - READY_DAYS * 86400e3));
	const branches = new Map<string, Item[]>();
	const known = new Map<string, Set<string>>();
	for (const i of agents) {
		const item = brief(i);
		const live = active.get(i.id);
		const open = i.status !== "done" && i.status !== "dropped";
		if (i.branch && (open || (i.done_at && i.done_at >= cutoff))) {
			const own = known.get(i.project) ?? new Set<string>();
			own.add(i.branch);
			known.set(i.project, own);
			const key = JSON.stringify([i.project, i.branch]);
			const group = branches.get(key) ?? [];
			group.push(i);
			branches.set(key, group);
		}
		if (live || (i.alive && i.status === "doing")) {
			running.push({ item, run: live, branch: i.branch, started_at: live?.started_at || i.alive_at || i.updated_at });
		} else if (open) {
			const run = runs.runs.find(r => r.item_id === i.id && r.kind !== "explain");
			if (run?.ended_at && !run.moved && (run.status === "failed" || run.status === "stopped")) {
				stuck.push({ item, run, reason: run.status, why: "Run " + run.status, since: run.ended_at });
			} else if (i.stale && (i.stale.why === "stalled" || i.stale.why === "waiting")) {
				stuck.push({ item, reason: i.stale.why, why: i.stale.why === "waiting" ? "Waiting" : "No recent activity", since: i.stale.since });
			}
		}
	}
	const state = (i: Item) => branchState(i, repos.find(r => r.project === i.project), {}, known.get(i.project));
	if (today) {
		const byId = new Map(agents.map(i => [i.id, i]));
		for (const d of today.done) {
			const i = byId.get(d.id);
			if (!i || !i.done_at || i.status !== "done") continue;
			const s = state(i);
			finished.push({ item: brief(i), done_at: i.done_at, branch: i.branch, outcome: d.outcome,
				pics: d.pics, merged: s.known ? s.merged : null });
		}
		for (const group of branches.values()) {
			if (group.some(i => i.status !== "done" || active.has(i.id))) continue;
			const [lead, ...others] = group.sort((a, b) => b.done_at!.localeCompare(a.done_at!));
			const s = state(lead);
			if (s.known && !s.merged) ready.push({ item: brief(lead), also: others.map(brief), branch: lead.branch,
				unknown: "Unmerged in Git. Merge checks unavailable." });
		}
	}
	return { running, stuck, ready, finished, since: today?.since,
		limits: ["The board couldn’t load the full Agents view. Showing recent runs and available Git data. Automatic merge checks are unavailable."] };
}

// The history route accepts a lower time bound only. A busy project may have
// hundreds of completions. Fetch the newest window together, then hydrate
// older pages only on "Show more", retaining summaries but never image bytes.
type Summary = { id: number; outcome: string; pics: Pic[] };
type Read = (path: string) => Promise<any>;

export class ProjectHistory {
	private cache = new Map<number, { version: string; data: Summary }>();
	private slug = "";

	async load(items: Item[], slug: string, limit: number, read: Read) {
		const rows = items.filter(i => i.project === slug && i.owner === "agent" && i.status === "done" && i.done_at)
			.sort((a, b) => b.done_at!.localeCompare(a.done_at!) || b.id - a.id);
		if (slug !== this.slug) {
			this.cache.clear();
			this.slug = slug;
		}
		const page = rows.slice(0, limit);
		const recent = page[Math.min(page.length, 60) - 1];
		const details = new Map<number, Summary>();
		if (recent) {
			const path = "/api/today?project=" + encodeURIComponent(slug) + "&since=" + encodeURIComponent(recent.done_at!);
			try {
				const result: Today = await read(path);
				for (const row of result.done) details.set(row.id, row);
			} catch (e) {
				// Completions can share a timestamp, even across a page boundary.
				if (!(e instanceof Error && /too many SQL variables/i.test(e.message))) throw e;
			}
		}
		const needed = page.filter(i => !details.has(i.id) && this.cache.get(i.id)?.version !== i.updated_at);
		for (let n = 0; n < needed.length; n += 4) {
			await Promise.all(needed.slice(n, n + 4).map(async i => {
				const d: NonNullable<ReturnType<typeof getItem>> = await read("/api/items/" + i.id);
				if (d.id !== i.id || d.project !== slug || d.status !== "done") return;
				const data = { id: i.id, outcome: outcome(finishingNote(d.notes, d.done_at), d.branch), pics: d.images };
				this.cache.set(i.id, { version: i.updated_at, data });
			}));
		}
		const done = page.map(i => {
			const d = details.get(i.id) ?? this.cache.get(i.id)?.data;
			return { ...brief(i), done_at: i.done_at, outcome: d?.outcome, pics: d?.pics };
		});
		return { done, total: rows.length };
	}
}
