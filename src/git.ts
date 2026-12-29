import { projects, resolveItem, type Db, type Project } from "./db";
import { shellPath } from "./trackers";
import { toBoard, toLocal } from "./folders";

export type RepoState = {
	project: string;
	ok: boolean;
	error?: string;
	branch: string;
	/** The main branch (origin's HEAD, else main or master), which `unmerged` is measured against. Missing from an
	 * older computer helper. */
	base?: string;
	dirty: string[];
	ahead: number;
	behind: number;
	/** Local branches not merged into `base`; `ahead`: how many commits they have that it hasn't (not from an older helper). */
	unmerged: { name: string; date: string; ahead?: number }[];
	/** When the checkout is on another branch than `base` (an integration branch such as overnight): the local branches
	 * not merged into that one either. A branch merged there counts as landed (agents.ts). Not from an older helper. */
	unmergedHead?: string[];
	/** Every local branch, so a branch that isn't among the unmerged ones is known to be merged rather than missing.
	 * Not from an older helper: without it, a branch not listed as unmerged is "not known" (agents.ts). */
	branches?: string[];
	/** origin's branches (without `origin/`), from the remote-tracking refs this computer has fetched. */
	remoteBranches?: string[];
	/** origin's branches not merged into `base`, for a branch pushed but never checked out here. */
	remoteUnmerged?: { name: string; ahead?: number }[];
	/** Local branch tips, falling back to fetched origin tips for remote-only branches. */
	tips?: Record<string, string>;
	worktrees: { path: string; branch: string }[];
	lastCommit: string;
};

async function git(cwd: string, ...args: string[]) {
	const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
	if (code !== 0) throw new Error((await new Response(p.stderr).text()).trim() || `git ${args[0]} failed`);
	return out.trimEnd();
}

const lines = (s: string) => s.split("\n").filter(Boolean);
/** Local branches from `git branch --format=%(refname)…`: a detached HEAD is listed too ("(HEAD detached at …)"), and isn't one. */
const heads = (s: string) => lines(s).filter((l) => l.startsWith("refs/heads/")).map((l) => l.slice("refs/heads/".length));

export async function defaultBranch(cwd: string) {
	try {
		return (await git(cwd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).replace(/^origin\//, "");
	} catch {
		const local = lines(await git(cwd, "branch", "--format=%(refname:short)"));
		return local.includes("main") ? "main" : "master";
	}
}

/** Count the first 60 unmerged branches on each side in one history walk. Use full refs so
 * a local and an origin branch with the same name can have different tips. */
async function countAhead(cwd: string, base: string, local: RepoState["unmerged"], remote: NonNullable<RepoState["remoteUnmerged"]>) {
	const refs = new Map<string, { ahead?: number }>();
	for (const b of local.slice(0, 60)) refs.set(`refs/heads/${b.name}`, b);
	for (const b of remote.slice(0, 60)) refs.set(`refs/remotes/origin/${b.name}`, b);
	if (!refs.size) return;
	// A closing parenthesis in a legal branch name would end the format field early.
	if (!base.includes(")")) {
		try {
			const counts = await git(cwd, "for-each-ref", `--format=%(refname)\t%(ahead-behind:${base})`, "--", ...refs.keys());
			for (const line of lines(counts)) {
				const [ref, pair] = line.split("\t");
				const branch = refs.get(ref);
				if (!branch || !/^\d+ \d+$/.test(pair)) continue;
				branch.ahead = Number(pair.split(" ")[0]);
				refs.delete(ref);
			}
		} catch {} // Older Git has no ahead-behind field.
	}
	// Keep the fallback bounded even when several projects are refreshing at once.
	const pending = [...refs];
	while (pending.length) {
		await Promise.all(
			pending.splice(0, 4).map(async ([ref, branch]) => {
				try {
					branch.ahead = Number(await git(cwd, "rev-list", "--count", `${base}..${ref}`)) || 0;
				} catch {} // A branch may have disappeared since we listed it.
			}),
		);
	}
}

export async function repoState(p: Project): Promise<RepoState> {
	const empty = {
		project: p.slug,
		branch: "",
		dirty: [],
		ahead: 0,
		behind: 0,
		unmerged: [],
		worktrees: [],
		lastCommit: "",
	};
	if (!p.path) return { ...empty, ok: false, error: "no path" };
	try {
		const cwd = toLocal(p.path);
		const base = await defaultBranch(cwd);
		const [branch, status, unmerged, worktrees, lastCommit, local, remote, remoteOpen] = await Promise.all([
			git(cwd, "branch", "--show-current"),
			git(cwd, "status", "--porcelain"),
			git(cwd, "branch", "--no-merged", base, "--format=%(refname)\t%(committerdate:short)"),
			git(cwd, "worktree", "list", "--porcelain"),
			git(cwd, "log", "-1", "--format=%h %cr · %s"),
			git(cwd, "branch", "--format=%(refname)\t%(objectname)"),
			git(cwd, "branch", "-r", "--format=%(refname:short)\t%(objectname)").catch(() => ""),
			git(cwd, "branch", "-r", "--no-merged", base, "--format=%(refname:short)").catch(() => ""),
		]);
		// origin/<name> only; origin/HEAD (shown as "origin") isn't a branch.
		const fromOrigin = (s: string) =>
			lines(s)
				.filter((r) => r.startsWith("origin/") && r !== "origin/HEAD")
				.map((r) => r.slice("origin/".length));
		const remoteUnmerged = fromOrigin(remoteOpen).map((name) => ({ name }) as { name: string; ahead?: number });
		const locals = heads(local).map((s) => s.split("\t"));
		const remotes = fromOrigin(remote).map((s) => s.split("\t")).filter(([name]) => name !== "HEAD");
		// On an integration branch: what isn't merged there either.
		const unmergedHead = branch && branch !== base ? heads(await git(cwd, "branch", "--no-merged", "HEAD", "--format=%(refname)").catch(() => "")) : undefined;
		const branches = heads(unmerged).map((l) => {
			const [name, date] = l.split("\t");
			return { name, date } as { name: string; date: string; ahead?: number };
		});
		await countAhead(cwd, base, branches, remoteUnmerged);
		let ahead = 0;
		let behind = 0;
		try {
			const counts = await git(cwd, "rev-list", "--left-right", "--count", "@{upstream}...HEAD");
			[behind, ahead] = counts.split(/\s+/).map(Number);
		} catch {}
		const trees = worktrees
			.split("\n\n")
			.slice(1)
			.map((block) => ({
				// As the board names it: inside the project's folder on the board (folders.ts).
				path: toBoard(block.match(/^worktree (.+)$/m)?.[1] ?? ""),
				branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? "(detached)",
			}));
		return {
			project: p.slug,
			ok: true,
			branch,
			base,
			dirty: lines(status),
			ahead,
			behind,
			unmerged: branches,
			...(unmergedHead ? { unmergedHead } : {}),
			branches: locals.map(([name]) => name),
			remoteBranches: remotes.map(([name]) => name),
			tips: Object.fromEntries([...remotes, ...locals]),
			remoteUnmerged,
			worktrees: trees,
			lastCommit,
		};
	} catch (e) {
		return { ...empty, ok: false, error: (e as Error).message };
	}
}

/* ---------- Read once, used by every place that asks ---------- */

const repoCache = new Map<string, { at: number; value: Promise<RepoState> }>();
const codeCache = new Map<string, { at: number; value: Promise<CodeLinks> }>();
function memo<T>(cache: Map<string, { at: number; value: Promise<T> }>, p: Project, maxAge: number, read: (p: Project) => Promise<T>) {
	const key = `${p.slug}:${p.path}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < maxAge) return hit.value;
	const value = read(p);
	cache.set(key, { at: Date.now(), value });
	return value;
}
/** A project's git state, read again when what was read is older than `maxAge` (0: now). GET /api/git reads it now,
 * the Agents place (agents.ts) takes what that read when it's under 30 s old. */
export const repoStateOf = (p: Project, maxAge: number) => memo(repoCache, p, maxAge, repoState);
/** A project's commits and pull requests (gh is slow and rate-limited), shared by GET /api/code and the Agents place. */
export const codeLinksOf = (p: Project, maxAge: number) => memo(codeCache, p, maxAge, codeLinks);
/** Forgets what was read (tests). */
export const forgetGitReads = () => (repoCache.clear(), codeCache.clear());

export type Commit = { hash: string; short: string; date: string; subject: string; url: string };
export type PullRequest = {
	number: number;
	title: string;
	/** OPEN, MERGED or CLOSED. */
	state: string;
	draft: boolean;
	/** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or ''. */
	review: string;
	checks: "passing" | "failing" | "pending" | "";
	url: string;
	/** The branch it's from, and when it was merged (ISO, '' when it isn't). Missing from an older app's answer. */
	branch?: string;
	base?: string;
	head?: string;
	merged_at?: string;
};
/** Commits and pull requests that mention an item, by its ref (`k3f9` for wb-k3f9). */
export type CodeLinks = Record<string, { commits: Commit[]; prs: PullRequest[] }>;

/**
 * What GET /api/code reads for a request, on a computer and on the cloud board alike: `?item=wb-k3f9` the item's own
 * project (the reader's Code, asked when it opens an item; only that item's answer goes back: `pick`), `?project=` that
 * project. Every item's code at once is several hundred kB a load, so there's no answer for all projects.
 */
export function codeAsked(db: Db, url: URL): { project: Project; pick?: string } | { error: string } {
	const item = url.searchParams.get("item");
	if (item !== null) {
		const id = resolveItem(db, item);
		const row = id === undefined ? null : (db.query("SELECT ref, project FROM items WHERE id = ?").get(id) as { ref: string; project: string } | null);
		const project = row && projects(db).find((p) => p.slug === row.project);
		return row && project ? { project, pick: row.ref } : { error: `no item ${item.replace(/^wb-/i, "")}` };
	}
	const slug = url.searchParams.get("project");
	const project = slug ? projects(db).find((p) => p.slug === slug) : undefined;
	return project ? { project } : { error: slug ? `unknown project "${slug}"` : "ask for one item's code (?item=wb-…) or one project's (?project=…)" };
}
/** One item's part of a project's code, by its ref, there even when nothing mentions it. */
export const codePick = (code: CodeLinks, ref?: string): CodeLinks => (ref ? { [ref]: code[ref] ?? { commits: [], prs: [] } } : code);

// The ref alphabet has no 0, 1, i, l or o.
export const REF = /\bwb-([2-9a-hjkmnp-z]{4})\b/gi;
export const refsIn = (text: string) => new Set(Array.from(text.matchAll(REF), (m) => m[1].toLowerCase()));

/** https://github.com/owner/repo for an origin on GitHub, else ''. */
export function githubWeb(remote: string) {
	const m = remote.trim().match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
	return m ? `https://github.com/${m[1]}/${m[2]}` : "";
}

type GhCheck = { conclusion?: string; status?: string; state?: string };
function checkState(rollup: GhCheck[] = []): PullRequest["checks"] {
	if (!rollup.length) return "";
	const states = rollup.map((c) => (c.conclusion || c.state || c.status || "").toUpperCase());
	if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(s))) return "failing";
	if (states.some((s) => ["", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING"].includes(s))) return "pending";
	return "passing";
}

async function ghPulls(cwd: string) {
	// gh may be missing or signed out; the board then just shows commits.
	try {
		const p = Bun.spawn(
			[
				"gh",
				"pr",
				"list",
				"--state",
				"all",
				"--limit",
				"200",
				"--json",
				"number,title,body,headRefName,headRefOid,baseRefName,state,isDraft,reviewDecision,statusCheckRollup,url,mergedAt",
			],
			// The terminal's PATH: under systemd the board's own may not reach gh (~/.local/bin, Homebrew, …).
			{ cwd, stdout: "pipe", stderr: "ignore", env: { ...process.env, PATH: await shellPath(), GH_PROMPT_DISABLED: "1" } },
		);
		const timer = setTimeout(() => p.kill(), 12000);
		const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
		clearTimeout(timer);
		return code === 0 ? (JSON.parse(out) as Record<string, unknown>[]) : [];
	} catch {
		return [];
	}
}

export async function codeLinks(p: Project): Promise<CodeLinks> {
	const out: CodeLinks = {};
	if (!p.path) return out;
	const at = (ref: string) => (out[ref] ??= { commits: [], prs: [] });
	let web = "";
	const cwd = toLocal(p.path);
	try {
		web = githubWeb(await git(cwd, "remote", "get-url", "origin"));
	} catch {}
	try {
		const log = await git(cwd, "log", "--all", "-i", "--grep=wb-", "-n", "2000", "--format=%H%x1f%h%x1f%cs%x1f%s%x1f%b%x1e");
		for (const rec of log.split("\x1e")) {
			const [hash, short, date, subject, body = ""] = rec.trim().split("\x1f");
			if (!hash) continue;
			for (const ref of refsIn(`${subject}\n${body}`))
				at(ref).commits.push({ hash, short, date, subject, url: web && `${web}/commit/${hash}` });
		}
	} catch {}
	if (web)
		for (const pr of await ghPulls(cwd)) {
			const refs = refsIn(`${pr.title}\n${pr.body ?? ""}\n${String(pr.headRefName ?? "").replaceAll("/", " ")}`);
			for (const ref of refs)
				at(ref).prs.push({
					number: pr.number as number,
					title: pr.title as string,
					state: pr.state as string,
					draft: Boolean(pr.isDraft),
					review: (pr.reviewDecision as string) || "",
					checks: checkState(pr.statusCheckRollup as GhCheck[]),
					url: pr.url as string,
					branch: (pr.headRefName as string) || "",
					head: (pr.headRefOid as string) || "",
					base: (pr.baseRefName as string) || "",
					merged_at: (pr.mergedAt as string) || "",
				});
		}
	return out;
}
