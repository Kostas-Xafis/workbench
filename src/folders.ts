/**
 * Project folders per computer (docs/board.md, "Projects"; docs/cloud.md, "The computer helper").
 *
 * A project has one folder on the board (`projects.path`): the one everyone sees, the one the board's own records
 * name (runs' folders, worktrees, a `wb` call's folder). Another computer may keep the same project elsewhere (the
 * laptop's home is not the PC's). Each computer works out its own folder for each project:
 *
 * 1. the one set by hand for that computer (`wb project folder`, Settings → Projects), kept in `project_folders`;
 * 2. else the board's folder, when this computer has it;
 * 3. else the same path under this computer's home (`/home/kostas/Projects/x` → `~/Projects/x`), letter case aside;
 * 4. else a git repository under `~/Projects` whose `origin` is the project's (`projects.remote`, which a computer
 *    that has the folder records).
 *
 * The board keeps board paths only. A computer turns them into its own folders where it touches files (toLocal:
 * launching a run, git, trackers, logos, Usage) and its own folders back into board paths where it tells the board
 * one (toBoard: a run's folder, a worktree, the folder `wb` runs in).
 *
 * `device` in `project_folders` is the computer's device id on the cloud board, '' for the computer a board runs on.
 * Rows `how = 'set'` are set by hand; the others are what a computer's helper found (`same`, `home`, `remote`: how),
 * kept to show in Settings.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { Db, Project } from "./db";

/** How a computer found its folder for a project. */
export type How = "set" | "same" | "home" | "remote";
/** A project's folder on this computer. `path`: the board's. `exists`: false only for a folder set by hand that isn't here. */
export type Place = { slug: string; path: string; folder: string; how: How; exists: boolean };
/** What placesFor needs of a project: its board folder, its origin, and the folder set by hand on this computer ('' for none). */
export type Wanted = { slug: string; path: string; remote?: string; here?: string };

const isDir = (p: string) => {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
};

/** A path is `dir` or inside it. */
export const within = (p: string, dir: string) => !!dir && (p === dir || p.startsWith(`${dir}/`) || p.startsWith(`${dir}\\`));

/* ---------- Git remotes ---------- */

/**
 * The same remote however it's written: `git@github.com:Owner/Repo.git`, `https://github.com/owner/repo`,
 * `ssh://git@github.com/owner/repo/` are all `github.com/owner/repo`. Anything else is kept, trimmed, in lower case.
 */
export function normRemote(url: string): string {
	let u = String(url ?? "").trim();
	if (!u) return "";
	u = u.replace(/\/+$/, "").replace(/\.git$/i, "");
	const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
	if (scheme) return `${scheme[1]}/${scheme[2]}`.toLowerCase();
	const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(u);
	if (scp && !/^[a-z]$/i.test(scp[1])) return `${scp[1]}/${scp[2]}`.toLowerCase();
	return u.toLowerCase();
}

/** The git directory whose `config` a checkout uses: `.git`, or what a `.git` file points at (a worktree's common dir). */
function configOf(dir: string): string {
	const dotgit = join(dir, ".git");
	try {
		const st = statSync(dotgit);
		if (st.isDirectory()) return join(dotgit, "config");
		const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"));
		if (!m) return "";
		const gitdir = resolve(dir, m[1].trim());
		const common = join(gitdir, "commondir");
		return existsSync(common) ? join(resolve(gitdir, readFileSync(common, "utf8").trim()), "config") : join(gitdir, "config");
	} catch {
		return "";
	}
}

/** A checkout's `origin`, normalized (normRemote), read from its git config without running git; '' when none. */
export function originOf(dir: string): string {
	const file = configOf(dir);
	if (!file) return "";
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return "";
	}
	let inOrigin = false;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("[")) inOrigin = /^\[remote\s+"origin"\]$/.test(line);
		else if (inOrigin) {
			const m = /^url\s*=\s*(.+)$/.exec(line);
			if (m) return normRemote(m[1]);
		}
	}
	return "";
}

/** Git checkouts under `root`, down to `depth` folders (not inside one another, nor in hidden folders or node_modules). */
export function reposUnder(root: string, depth = 3, max = 3000): string[] {
	const out: string[] = [];
	let seen = 0;
	const walk = (dir: string, left: number) => {
		if (seen++ > max) return;
		if (existsSync(join(dir, ".git"))) return void out.push(dir);
		if (left <= 0) return;
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const n of names.sort()) {
			if (n.startsWith(".") || n === "node_modules") continue;
			const p = join(dir, n);
			if (isDir(p)) walk(p, left - 1);
		}
	};
	walk(root, depth);
	return out;
}

/* ---------- Finding a project's folder here ---------- */

const HOME = /^(~|\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/;

/**
 * A project's folder as a member sees it (access.ts): under the owner's home it's "~/" and the rest, so nothing names
 * the owner's account, and a member's own computer still finds its copy there (underHome); elsewhere, "~/" and its
 * last part. The cloud board turns what their computer says back into the board's folders (maskedPath again).
 */
export function maskedPath(path: string): string {
	if (!path) return "";
	const m = HOME.exec(path);
	if (m) return `~${path.slice(m[1].length).replace(/\\/g, "/")}`;
	const last = path.split(/[\\/]+/).filter(Boolean).pop();
	return last ? `~/${last}` : "";
}

/** The same path under `home`: each folder by its name, or by its name in another letter case when only one matches. */
export function underHome(path: string, home: string): string {
	const m = HOME.exec(path);
	if (!m) return "";
	const rel = path.slice(m[1].length).split(/[\\/]+/).filter(Boolean);
	if (!rel.length) return "";
	let dir = home;
	for (const seg of rel) {
		if (isDir(join(dir, seg))) {
			dir = join(dir, seg);
			continue;
		}
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return "";
		}
		const hit = names.filter((n) => n.toLowerCase() === seg.toLowerCase() && isDir(join(dir, n)));
		if (hit.length !== 1) return "";
		dir = join(dir, hit[0]);
	}
	return dir === path ? "" : dir;
}

export type FindOptions = { home?: string; roots?: string[] };

/**
 * Each project's folder on this computer, for the projects it finds one for (see the top of this file). A folder set
 * by hand is taken as it is, here or not (`exists` says). One checkout is never given to two projects by its remote.
 */
export function placesFor(list: Wanted[], o: FindOptions = {}): Place[] {
	const home = o.home ?? homedir();
	const out: Place[] = [];
	let repos: Map<string, string[]> | null = null;
	const byRemote = () => {
		if (repos) return repos;
		repos = new Map();
		for (const root of o.roots ?? [join(home, "Projects")])
			for (const dir of reposUnder(root)) {
				const r = originOf(dir);
				if (r) repos.set(r, [...(repos.get(r) ?? []), dir]);
			}
		return repos;
	};
	const pending: Wanted[] = [];
	for (const p of list) {
		if (!p.path && !p.here) continue;
		const here = (p.here ?? "").trim();
		if (here) out.push({ slug: p.slug, path: p.path, folder: here, how: "set", exists: isDir(here) });
		else if (p.path && isAbsolute(p.path) && isDir(p.path)) out.push({ slug: p.slug, path: p.path, folder: p.path, how: "same", exists: true });
		else pending.push(p);
	}
	for (const p of pending) {
		const near = p.path ? underHome(p.path, home) : "";
		if (near) {
			out.push({ slug: p.slug, path: p.path, folder: near, how: "home", exists: true });
			continue;
		}
		const remote = normRemote(p.remote ?? "");
		if (!remote || !p.path) continue;
		const taken = new Set(out.map((x) => x.folder));
		const dirs = (byRemote().get(remote) ?? []).filter((d) => !taken.has(d));
		const name = basename(p.path).toLowerCase();
		const best = dirs.sort((a, b) => Number(basename(b).toLowerCase() === name) - Number(basename(a).toLowerCase() === name) || a.length - b.length)[0];
		if (best) out.push({ slug: p.slug, path: p.path, folder: best, how: "remote", exists: true });
	}
	return out;
}

/* ---------- This computer's folders, for the code that touches files ---------- */

type Entry = { path: string; folder: string };
const state: { entries: Entry[]; loader: (() => Entry[]) | null; at: number; ttl: number } = { entries: [], loader: null, at: 0, ttl: 60e3 };
const differs = (list: Entry[]) => list.filter((e) => e.path && e.folder && e.path !== e.folder);

/** This computer's folders, where they differ from the board's: what toLocal and toBoard go by (the helper sets them). */
export function useFolders(list: Entry[]) {
	state.entries = differs(list);
	state.loader = null;
	state.at = Date.now();
}

/** Where this computer's folders come from on a board on this computer: read again when a minute old. */
export function folderLoader(load: () => Entry[], ttl = 60e3) {
	state.loader = load;
	state.ttl = ttl;
	state.at = 0;
}

/** Find this computer's folders again on the next look (one was just set by hand). */
export const forgetFolders = () => {
	state.at = 0;
};

function entries(): Entry[] {
	if (state.loader && Date.now() - state.at > state.ttl) {
		state.at = Date.now();
		try {
			state.entries = differs(state.loader());
		} catch {}
	}
	return state.entries;
}

const deepest = (list: Entry[], p: string, key: keyof Entry) =>
	list.filter((e) => within(p, e[key])).sort((a, b) => b[key].length - a[key].length)[0];

/** A board path (or one inside a project's board folder) as a path on this computer. Unchanged when there's no other. */
export function toLocal(p: string): string {
	if (!p) return p;
	const e = deepest(entries(), p, "path");
	return e ? e.folder + p.slice(e.path.length) : p;
}

/** A path on this computer (or inside one of its project folders) as the board names it. Unchanged when it's the board's. */
export function toBoard(p: string): string {
	if (!p) return p;
	const e = deepest(entries(), p, "folder");
	return e ? e.path + p.slice(e.folder.length) : p;
}

/* ---------- On the board: folders set by hand, and found ---------- */

export type FolderRow = { project: string; device: string; path: string; how: How; at: string };

/** Every computer's folders for `slug` (or all projects). */
export const folderRows = (db: Db, slug?: string) =>
	(slug
		? db.query("SELECT project, device, path, how, at FROM project_folders WHERE project = ? ORDER BY device").all(slug)
		: db.query("SELECT project, device, path, how, at FROM project_folders ORDER BY project, device").all()) as FolderRow[];

/** The folders set by hand on `device`, by project. */
export function setHere(db: Db, device: string): Map<string, string> {
	const rows = db.query("SELECT project, path FROM project_folders WHERE device = ? AND how = 'set'").all(device) as { project: string; path: string }[];
	return new Map(rows.map((r) => [r.project, r.path]));
}

/**
 * Sets `device`'s folder for a project by hand ('' takes it away, so the computer finds its own again). Returns the
 * folder as kept. A folder is absolute: `wb` resolves one typed relative to where it runs before it gets here.
 */
export function setProjectFolder(db: Db, slug: string, device: string, path: string): string {
	if (!db.query("SELECT 1 FROM projects WHERE slug = ?").get(slug)) throw new Error(`no project "${slug}"`);
	const folder = String(path ?? "").trim().replace(/(.)[\\/]+$/, "$1");
	if (!folder) {
		db.query("DELETE FROM project_folders WHERE project = ? AND device = ?").run(slug, device);
		return "";
	}
	if (!isAbsolute(folder) && !/^[A-Za-z]:[\\/]/.test(folder)) throw new Error(`a folder is a full path, like /home/me/Projects/${slug}, not ${folder}`);
	if (folder.length > 1000) throw new Error("that folder is too long");
	db.query(
		`INSERT INTO project_folders (project, device, path, how, at) VALUES (?, ?, ?, 'set', datetime('now'))
		ON CONFLICT(project, device) DO UPDATE SET path = excluded.path, how = 'set', at = excluded.at`,
	).run(slug, device, folder);
	return folder;
}

export type Found = { slug: string; folder: string; how: How };

/**
 * What a computer's helper found (cloud board): its found rows are replaced (a folder set by hand stays), and the
 * projects' remotes are recorded from the board's own folder or one set by hand, or where none is known yet.
 * Writes only what changed. Returns whether anything did.
 */
export function noteFound(db: Db, device: string, found: Found[], remotes: Record<string, string>): boolean {
	const slugs = new Set((db.query("SELECT slug FROM projects").all() as { slug: string }[]).map((r) => r.slug));
	const set = setHere(db, device);
	const ways: How[] = ["same", "home", "remote"];
	const want = new Map(
		found.filter((f) => slugs.has(f.slug) && !set.has(f.slug) && f.folder && ways.includes(f.how)).map((f) => [f.slug, `${f.how}\t${f.folder.slice(0, 1000)}`]),
	);
	const have = new Map(
		(db.query("SELECT project, path, how FROM project_folders WHERE device = ? AND how != 'set'").all(device) as { project: string; path: string; how: string }[]).map((r) => [
			r.project,
			`${r.how}\t${r.path}`,
		]),
	);
	let changed = false;
	if (want.size !== have.size || [...want].some(([k, v]) => have.get(k) !== v)) {
		db.query("DELETE FROM project_folders WHERE device = ? AND how != 'set'").run(device);
		const ins = db.query("INSERT OR IGNORE INTO project_folders (project, device, path, how, at) VALUES (?, ?, ?, ?, datetime('now'))");
		for (const [slug, v] of want) {
			const [how, folder] = v.split("\t");
			ins.run(slug, device, folder, how);
		}
		changed = true;
	}
	const how = new Map(found.map((f) => [f.slug, f.how]));
	for (const [slug, raw] of Object.entries(remotes)) {
		const remote = normRemote(raw).slice(0, 500);
		if (!remote || !slugs.has(slug)) continue;
		const trusted = how.get(slug) === "same" || how.get(slug) === "set";
		const res = trusted
			? db.query("UPDATE projects SET remote = ? WHERE slug = ? AND remote != ?").run(remote, slug, remote)
			: db.query("UPDATE projects SET remote = ? WHERE slug = ? AND remote = ''").run(remote, slug);
		if (res.changes) changed = true;
	}
	return changed;
}

/**
 * On a board on this computer: its folders (device ''), found again when asked (folderLoader), and the remotes of
 * the projects whose folder it has recorded on the way.
 */
export function localPlaces(db: Db, o: FindOptions = {}): Place[] {
	const set = setHere(db, "");
	const list = db.query("SELECT slug, path, remote FROM projects").all() as Pick<Project, "slug" | "path" | "remote">[];
	const places = placesFor(list.map((p) => ({ ...p, here: set.get(p.slug) ?? "" })), o);
	const remotes: Record<string, string> = {};
	for (const p of places) if (p.exists && (p.how === "same" || p.how === "set")) remotes[p.slug] = originOf(p.folder);
	for (const [slug, remote] of Object.entries(remotes))
		if (remote) db.query("UPDATE projects SET remote = ? WHERE slug = ? AND remote != ?").run(remote, slug, remote);
	return places;
}

/** toLocal and toBoard on a board on this computer go by its own folders. */
export function useLocalFolders(db: Db) {
	folderLoader(() => localPlaces(db).filter((p) => p.exists));
}

/* ---------- While this computer syncs: its folders, for `wb` ---------- */

/** What the helper (or `wb`) last found here, so a `wb` call needn't ask the cloud board first. Next to the database. */
export const foldersFile = (dbPath: string) => `${dbPath}.folders.json`;
const CACHE_MS = 15 * 60e3;

export function writeFolderCache(dbPath: string, places: Place[]) {
	try {
		writeFileSync(foldersFile(dbPath), `${JSON.stringify({ at: Date.now(), places })}\n`, { mode: 0o600 });
	} catch {}
}

/** This computer's folders from the file, when they're under 15 minutes old. */
export function readFolderCache(dbPath: string): Place[] | null {
	try {
		const c = JSON.parse(readFileSync(foldersFile(dbPath), "utf8")) as { at: number; places: Place[] };
		return Date.now() - c.at < CACHE_MS && Array.isArray(c.places) ? c.places : null;
	} catch {
		return null;
	}
}

/** A project's folder on one computer, for Settings → Projects. */
export type ComputerFolder = { device: string; name: string; path: string; how: How };

/**
 * Settings → Projects: each project's folder on each computer. On the cloud board, what each computer's helper found
 * and what was set by hand, under the device's name; on a board on this computer, this computer's, found now.
 */
export function computerFolders(db: Db, cloud: boolean): Map<string, ComputerFolder[]> {
	const out = new Map<string, ComputerFolder[]>();
	const add = (slug: string, f: ComputerFolder) => out.set(slug, [...(out.get(slug) ?? []), f]);
	if (!cloud) {
		for (const p of localPlaces(db)) add(p.slug, { device: "", name: "This computer", path: p.folder, how: p.how });
		return out;
	}
	const names = new Map((db.query("SELECT id, name FROM devices").all() as { id: string; name: string }[]).map((d) => [d.id, d.name]));
	for (const r of folderRows(db)) if (names.has(r.device)) add(r.project, { device: r.device, name: names.get(r.device)!, path: r.path, how: r.how });
	return out;
}
