/**
 * Jobs: long work that runs on one of the owner's computers (a training run, a game build, a build that eats the
 * machine), so the board shows what runs where, how far it is and when it should end. Agents report them, mostly
 * through `wb job run "what it is" -- <command>` (jobrun.ts), which runs the command here and reports its start, a
 * heartbeat with its last line, and its end.
 *
 * - A job belongs to a device: the computer's name on a board on a computer, the device whose token made the call on
 *   the cloud board, or the name the reporter gave.
 * - Nothing here watches a process: a job says it's alive (alive_at) whenever it reports. A running job with no word
 *   for LOST_MINUTES is shown as lost, never failed: only its reporter knows how it ended.
 * - When it should end is worked out when it's read, never stored unless the reporter gave it (etaOf).
 * - Finished jobs older than KEEP_DAYS go with the board's daily tidy (db.ts tidy).
 */
import { hostname } from "node:os";
import { projectForPath, resolveItem, type Db } from "./db";

export const JOB_STATUSES = ["running", "done", "failed", "stopped"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A running job with no word from it for longer than this is shown as lost (but stays running). */
export const LOST_MINUTES = 10;
/** Finished jobs are kept this long, then tidied with the rest of the board's history. */
export const KEEP_DAYS = 14;
/** What a job is at: one line, at most this long. */
export const NOTE_MAX = 300;
/** At most this many finished jobs per device in GET /api/jobs. */
export const RECENT_PER_DEVICE = 20;
/** Progress below this says too little to work out an end time from. */
const PROGRESS_MIN = 0.02;
/** An estimate longer than this is a typo. */
const ETA_MAX_MINUTES = 60 * 24 * 60;

export function createJobTables(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS jobs (
		id INTEGER PRIMARY KEY,
		device TEXT NOT NULL,
		project TEXT NOT NULL DEFAULT '',
		item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
		title TEXT NOT NULL,
		command TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT 'running',
		started_at TEXT NOT NULL DEFAULT (datetime('now')),
		ended_at TEXT,
		alive_at TEXT NOT NULL DEFAULT (datetime('now')),
		progress REAL,
		eta_at TEXT,
		note TEXT NOT NULL DEFAULT '',
		exit_code INTEGER,
		pid INTEGER,
		by TEXT NOT NULL DEFAULT 'agent'
	)`);
	db.run("CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, ended_at)");
	db.run("CREATE INDEX IF NOT EXISTS jobs_history ON jobs(title, device, project, status)");
}

type Row = {
	id: number;
	device: string;
	project: string;
	item_id: number | null;
	title: string;
	command: string;
	status: JobStatus;
	started_at: string;
	ended_at: string | null;
	alive_at: string;
	progress: number | null;
	eta_at: string | null;
	note: string;
	exit_code: number | null;
	pid: number | null;
	by: string;
};

/** A job as the board shows it (GET /api/jobs, the page, `wb jobs`). Times are the board's UTC "YYYY-MM-DD HH:MM:SS". */
export type Job = {
	id: number;
	device: string;
	project: string;
	item: { id: number; ref: string; title: string } | null;
	title: string;
	command: string;
	status: JobStatus;
	started_at: string;
	ended_at: string | null;
	alive_at: string;
	progress: number | null;
	note: string;
	exit_code: number | null;
	by: string;
	/** When it should end (running jobs only), and how the board knows: the reporter said, its progress, or past runs. */
	eta_at: string | null;
	eta_from: "given" | "progress" | "history" | "";
	/** Seconds since its last word, while it runs; 0 once it has ended. */
	quiet: number;
	/** Running, with no word for more than LOST_MINUTES. */
	lost: boolean;
};

export type JobsView = { devices: { device: string; running: Job[]; recent: Job[] }[]; counts: { running: number } };

/* ---------- Times ---------- */

export const dbTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
export const msOf = (t: string) => Date.parse(`${t.replace(" ", "T")}Z`);

/** This computer's name: where a job runs when nobody says otherwise, on a board on a computer. */
export const thisComputer = () => hostname().trim() || "this computer";

/* ---------- Reading what a reporter sends ---------- */

/**
 * "40m", "2h", "90s", "1h30m" (a bare number is minutes) → minutes. Throws on anything else, and on nothing at all:
 * an estimate of 0 says nothing.
 */
export function parseEta(s: string): number {
	const t = String(s).trim().toLowerCase();
	const bare = /^\d+(\.\d+)?$/.test(t) ? Number(t) : null;
	const m = bare === null ? /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?:in)?)?(?:(\d+)s)?$/.exec(t) : null;
	const minutes = bare ?? (m && t ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) + Number(m[3] ?? 0) / 60 : NaN);
	if (!(minutes > 0) || minutes > ETA_MAX_MINUTES) throw new Error(`--eta takes a time like 40m, 2h, 90s or 1h30m, not "${s}"`);
	return minutes;
}

/**
 * A reporter's progress, as a fraction 0..1. A number up to 1 is a fraction (0.4); above 1, up to 100, a percentage
 * (40). So 1 is all done, never 1 %. Anything else is refused.
 */
export function parseProgress(v: unknown): number {
	const n = typeof v === "string" && v.trim() ? Number(v.trim().replace(/%$/, "")) : typeof v === "number" ? v : NaN;
	if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`progress is a fraction 0..1 or a percentage up to 100, not ${JSON.stringify(v)}`);
	return n > 1 ? n / 100 : n;
}

/** How far a line of output says it is: "37%", "37.5 %", or "12/40" (also "epoch 12/40"); the last one in the line. */
export function progressFrom(line: string): number | null {
	const pct = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%/g)].pop();
	if (pct && Number(pct[1]) <= 100) return Number(pct[1]) / 100;
	const of = [...line.matchAll(/\b(\d+)\s?\/\s?(\d+)\b/g)].filter((m) => Number(m[2]) > 0 && Number(m[1]) <= Number(m[2])).pop();
	return of ? Number(of[1]) / Number(of[2]) : null;
}

/** A line as a note: no terminal colours or control characters, one line, at most NOTE_MAX characters. */
export function cleanNote(s: unknown): string {
	return String(s ?? "")
		// Terminal colours and titles, then any other control character.
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "")
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, NOTE_MAX);
}

const cleanTitle = (s: unknown) => {
	const t = cleanNote(s).slice(0, 200);
	if (!t) throw new Error("a job needs a title: what it is, e.g. \"Release build\"");
	return t;
};

function etaMinutes(v: unknown): number {
	const n = typeof v === "string" ? parseEta(v) : Number(v);
	if (!(n > 0) || n > ETA_MAX_MINUTES) throw new Error(`eta_minutes is a number of minutes above 0, not ${JSON.stringify(v)}`);
	return n;
}

/* ---------- Writing ---------- */

export type JobStart = {
	title: string;
	/** Where it runs. */
	device: string;
	/** A project's slug; without it, the item's project, else the project whose folder holds `cwd`, else none. */
	project?: string;
	/** The item it serves: a ref (wb-k3f9) or an id. */
	item?: string | number | null;
	command?: string;
	eta_minutes?: number | string;
	pid?: number;
	by?: string;
	/** The folder it runs in, for its project. */
	cwd?: string;
};

// Catch common standalone services without rejecting builds or tests that exercise a server.
export function checkJobPurpose(title: string, command = "") {
	const cmd = command.trim()
		.replace(/^(?:ba|z)?sh\s+-l?c\s+['"]?/, "")
		.replace(/^timeout\s+\d+[smhd]?\s+/, "")
		.replace(/^(?:[\w-]+=\S+\s+|exec\s+|npx\s+|bunx\s+)*/, "").replace(/^\S*\//, "");
	const service = /^(?:python[\d.]*\s+-m\s+http\.server|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|serve|preview|start)|(?:next|astro|nuxt)\s+(?:dev|start|preview)|vite(?!\s+(?:build|optimize)\b)|http-server|serve|wb\s+serve)(?=\s|$)/i;
	const serverTitle = /^(?:(?:start|run|launch|set up|keep)\s+)?(?:a\s+|the\s+)?(?:live |local |dev |development |preview |web |http |vite )+server\b/i;
	if (service.test(cmd) || /(?:^|\s)--watch(?:\s|$)/.test(cmd) ||
		serverTitle.test(title.trim()) || /\bpreview\b.*https?:\/\/(?:localhost|127\.0\.0\.1)\b/i.test(title)) {
		throw new Error("Jobs are for long, finite work. Run live servers, previews and watchers directly outside wb job.");
	}
}

export function startJob(db: Db, s: JobStart, now = Date.now()): Job {
	const title = cleanTitle(s.title);
	checkJobPurpose(title, s.command);
	const device = cleanNote(s.device).slice(0, 80) || thisComputer();
	let itemId: number | null = null;
	if (s.item !== undefined && s.item !== null && String(s.item).trim()) {
		const id = resolveItem(db, String(s.item));
		if (id === undefined) throw new Error(`no item ${s.item}`);
		itemId = id;
	}
	let project = "";
	if (s.project) {
		if (!db.query("SELECT 1 FROM projects WHERE slug = ?").get(s.project)) throw new Error(`no project "${s.project}"`);
		project = s.project;
	} else if (itemId !== null) project = (db.query("SELECT project FROM items WHERE id = ?").get(itemId) as { project: string }).project;
	else if (s.cwd) project = projectForPath(db, s.cwd)?.slug ?? "";
	const pid = s.pid === undefined || s.pid === null ? null : Number(s.pid);
	if (pid !== null && !(Number.isInteger(pid) && pid > 0)) throw new Error(`pid is a process id, not ${JSON.stringify(s.pid)}`);
	const at = dbTime(now);
	const eta = s.eta_minutes === undefined || s.eta_minutes === null ? null : dbTime(now + etaMinutes(s.eta_minutes) * 60e3);
	const by = cleanNote(s.by).slice(0, 40) || "agent";
	const command = String(s.command ?? "").slice(0, 2000);
	const id = Number(
		db
			.query(
				"INSERT INTO jobs (device, project, item_id, title, command, status, started_at, alive_at, eta_at, pid, by) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)",
			)
			.run(device, project, itemId, title, command, at, at, eta, pid, by).lastInsertRowid,
	);
	return getJob(db, id, now)!;
}

const rowOf = (db: Db, id: number) => db.query("SELECT * FROM jobs WHERE id = ?").get(id) as Row | null;

function needRow(db: Db, id: number): Row {
	const r = Number.isInteger(id) ? rowOf(db, id) : null;
	if (!r) throw new Error(`no job ${id}`);
	return r;
}

export type JobPatch = { progress?: number | string | null; note?: string; eta_minutes?: number | string | null };

/** A word from a running job: progress, what it's at, a new estimate, or only that it's alive. An ended one stays as it ended. */
export function updateJob(db: Db, id: number, p: JobPatch = {}, now = Date.now()): Job {
	const r = needRow(db, id);
	if (r.status !== "running") return getJob(db, id, now)!;
	const progress = p.progress === undefined ? r.progress : p.progress === null ? null : parseProgress(p.progress);
	const note = p.note === undefined ? r.note : cleanNote(p.note);
	const eta = p.eta_minutes === undefined ? r.eta_at : p.eta_minutes === null ? null : dbTime(now + etaMinutes(p.eta_minutes) * 60e3);
	db.query("UPDATE jobs SET progress = ?, note = ?, eta_at = ?, alive_at = ? WHERE id = ?").run(progress, note, eta, dbTime(now), id);
	return getJob(db, id, now)!;
}

export type JobEnd = { status?: string; exit_code?: number | null; note?: string };

/** How it ended: done when the exit code is 0 or none was given, failed otherwise, unless `status` says. Once only. */
export function endJob(db: Db, id: number, e: JobEnd = {}, now = Date.now()): Job {
	const r = needRow(db, id);
	if (r.status !== "running") return getJob(db, id, now)!;
	const code = e.exit_code === undefined || e.exit_code === null ? null : Number(e.exit_code);
	if (code !== null && !Number.isInteger(code)) throw new Error(`exit_code is a whole number, not ${JSON.stringify(e.exit_code)}`);
	const status = e.status ?? (code ? "failed" : "done");
	if (!["done", "failed", "stopped"].includes(status)) throw new Error(`a job ends done, failed or stopped, not "${status}"`);
	const note = e.note === undefined ? r.note : cleanNote(e.note) || r.note;
	const at = dbTime(now);
	db.query("UPDATE jobs SET status = ?, exit_code = ?, note = ?, ended_at = ?, alive_at = ? WHERE id = ?").run(status, code, note, at, at, id);
	return getJob(db, id, now)!;
}

/* ---------- Reading ---------- */

/** start + the median duration of the last 3 finished `done` jobs with the same title, device and project. */
function historyEnd(db: Db, r: Row): number | null {
	const past = (
		db
			.query(
				"SELECT started_at, ended_at FROM jobs WHERE title = ? AND device = ? AND project = ? AND status = 'done' AND ended_at IS NOT NULL AND id != ? ORDER BY ended_at DESC LIMIT 3",
			)
			.all(r.title, r.device, r.project, r.id) as { started_at: string; ended_at: string }[]
	)
		.map((p) => msOf(p.ended_at) - msOf(p.started_at))
		.filter((d) => d >= 0)
		.sort((a, b) => a - b);
	if (!past.length) return null;
	const mid = past.length >> 1;
	const median = past.length % 2 ? past[mid] : (past[mid - 1] + past[mid]) / 2;
	return msOf(r.started_at) + median;
}

/** When a running job should end, and how the board knows (see Job). */
function etaOf(db: Db, r: Row, now: number): Pick<Job, "eta_at" | "eta_from"> {
	if (r.status !== "running") return { eta_at: null, eta_from: "" };
	if (r.eta_at) return { eta_at: r.eta_at, eta_from: "given" };
	if (r.progress !== null && r.progress >= PROGRESS_MIN) {
		const start = msOf(r.started_at);
		return { eta_at: dbTime(start + (now - start) / r.progress), eta_from: "progress" };
	}
	const h = historyEnd(db, r);
	return h === null ? { eta_at: null, eta_from: "" } : { eta_at: dbTime(h), eta_from: "history" };
}

function jobOf(db: Db, r: Row, now: number): Job {
	const item = r.item_id === null ? null : ((db.query("SELECT id, ref, title FROM items WHERE id = ?").get(r.item_id) as Job["item"]) ?? null);
	// A finished job's last word is its end: it stays 0, so the answer of a board with nothing running stays the same
	// between polls (and the page gets 304s).
	const quiet = r.status === "running" ? Math.max(0, Math.round((now - msOf(r.alive_at)) / 1000)) : 0;
	return {
		id: r.id,
		device: r.device,
		project: r.project,
		item,
		title: r.title,
		command: r.command,
		status: r.status,
		started_at: r.started_at,
		ended_at: r.ended_at,
		alive_at: r.alive_at,
		progress: r.progress,
		note: r.note,
		exit_code: r.exit_code,
		by: r.by,
		...etaOf(db, r, now),
		quiet,
		lost: r.status === "running" && quiet > LOST_MINUTES * 60,
	};
}

export function getJob(db: Db, id: number, now = Date.now()): Job | null {
	const r = rowOf(db, id);
	return r ? jobOf(db, r, now) : null;
}

/** `since` as ms: an ISO time, or one as the board writes them (UTC); the last 24 hours without one. */
export function sinceMs(since: string | null | undefined, now = Date.now()): number {
	const ms = !since ? now - 24 * 3600e3 : /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(since) ? msOf(since) : Date.parse(since);
	if (Number.isNaN(ms)) throw new Error(`since is a time, e.g. 2026-12-10T08:00:00Z, not "${since}"`);
	return ms;
}

/**
 * Every device's jobs: the running ones (newest first), then those that finished since `since` (default: the last
 * 24 hours; newest first, at most `recent` per device). Devices with a running job first, then by name.
 */
export function jobsView(db: Db, o: { since?: string | null; recent?: number; now?: number; projects?: Set<string> | null } = {}): JobsView {
	const now = o.now ?? Date.now();
	const since = sinceMs(o.since, now);
	const limit = o.recent ?? RECENT_PER_DEVICE;
	// Someone who sees only some projects (people.ts): their jobs, before each computer's newest are taken, so what's
	// cut can't be counted.
	const only = o.projects ? "AND project IN (SELECT value FROM json_each($projects))" : "";
	const scope: Record<string, string> = o.projects ? { projects: JSON.stringify([...o.projects]) } : {};
	// Silence hides a report without closing it. A late heartbeat or final result is still valid.
	const running = db.query(`SELECT * FROM jobs WHERE status = 'running' AND alive_at > $cutoff ${only} ORDER BY started_at DESC, id DESC`).all({ ...scope, cutoff: dbTime(now - 24 * 3600_000) }) as Row[];
	const recent = db
		.query(
			`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY device ORDER BY ended_at DESC, id DESC) AS k FROM jobs WHERE status != 'running' AND ended_at >= $since ${only}) WHERE k <= $limit ORDER BY ended_at DESC, id DESC`,
		)
		.all({ since: dbTime(since), limit, ...scope }) as Row[];
	const by = new Map<string, JobsView["devices"][number]>();
	const of = (d: string) => by.get(d) ?? (by.set(d, { device: d, running: [], recent: [] }), by.get(d)!);
	for (const r of running) of(r.device).running.push(jobOf(db, r, now));
	for (const r of recent) of(r.device).recent.push(jobOf(db, r, now));
	const devices = [...by.values()].sort((a, b) => Number(!a.running.length) - Number(!b.running.length) || a.device.localeCompare(b.device));
	return { devices, counts: { running: running.length } };
}

/* ---------- Words (wb jobs) ---------- */

/** "40 s", "12 min", "1.5 h", "3 d". */
export function took(seconds: number): string {
	const s = Math.max(0, Math.round(seconds));
	if (s < 60) return `${s} s`;
	if (s < 3600) return `${Math.round(s / 60)} min`;
	if (s < 86400) return `${Math.round(s / 360) / 10} h`;
	return `${Math.round(s / 8640) / 10} d`;
}

/** A board time as this computer's clock: "14:05", with the date when it isn't today. */
function clock(t: string, now: number): string {
	const d = new Date(msOf(t));
	const hm = d.toTimeString().slice(0, 5);
	return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toDateString().slice(4, 10)} ${hm}`;
}

const ETA_WORD = { given: "as given", progress: "from its progress", history: "from past runs", "": "" } as const;

/** One job in `wb jobs`: two lines at most. */
export function jobLines(j: Job, now = Date.now()): string[] {
	const where = [j.project, j.item ? `wb-${j.item.ref}` : ""].filter(Boolean).join(" ");
	const head = `#${j.id} ${j.title}${where ? `  (${where})` : ""}`;
	if (j.status === "running") {
		const bits = [
			`running ${took((now - msOf(j.started_at)) / 1000)}`,
			j.progress !== null ? `${Math.round(j.progress * 100)}%` : "",
			j.eta_at ? `ends ~${clock(j.eta_at, now)} (${ETA_WORD[j.eta_from]})` : "",
			j.lost ? `no word for ${took(j.quiet)}` : "",
		].filter(Boolean);
		return [`  ● ${head}  ${bits.join(" · ")}`, ...(j.note ? [`      ${j.note}`] : [])];
	}
	const mark = j.status === "done" ? "✓" : j.status === "failed" ? "✗" : "■";
	const how = j.status === "failed" && j.exit_code !== null ? `failed (exit ${j.exit_code})` : j.status;
	const ran = j.ended_at ? took((msOf(j.ended_at) - msOf(j.started_at)) / 1000) : "";
	return [`  ${mark} ${head}  ${how}${j.ended_at ? ` at ${clock(j.ended_at, now)}` : ""} after ${ran}`, ...(j.note ? [`      ${j.note}`] : [])];
}

/** `wb jobs`: per device, what runs and what finished. */
export function jobsText(v: JobsView, now = Date.now()): string {
	if (!v.devices.length) return 'no jobs in the last day. wb job run "what it is" -- <command> reports one';
	const out: string[] = [];
	for (const d of v.devices) {
		out.push(`${d.device}${d.running.length ? ` — ${d.running.length} running` : ""}`);
		for (const j of d.running) out.push(...jobLines(j, now));
		if (d.recent.length) out.push("  finished:");
		for (const j of d.recent) out.push(...jobLines(j, now).map((l) => `  ${l}`));
	}
	return out.join("\n");
}
