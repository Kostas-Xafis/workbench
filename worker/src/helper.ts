/**
 * The computer helper, on the cloud board's side (docs/cloud.md, "The computer helper"). The cloud board has no
 * computer: what needs one (agents, tracker commands, git and pull requests, logos, Usage, project folders) is done by
 * a helper on a computer that syncs with it (src/helper.ts), which the board's own code reaches through the hooks it
 * already has (dispatch.ts `launcher`, `places` and `costs`, trackers.ts `reader`).
 *
 * - **Getting through.** A helper holds a WebSocket to this Durable Object (hibernatable: an idle one costs nothing,
 *   and its pings are answered without waking the board), authenticated by its device token like `wb`. One that
 *   can't keep a WebSocket polls instead (/api/helper/poll). Both speak the same messages.
 * - **Jobs.** `ask()` puts a job in `helper_jobs` for one helper (the one online with the folder it needs) and waits
 *   for its answer. Each job goes to exactly one helper, so several computers can sync. With none online, the page
 *   says so in words: no computer is online to do it.
 * - **Runs.** startRun runs here, checks and all; only the process starts on the computer. The helper sends each
 *   run's output as it comes and how it ended; dispatch.ts writes them (save, endRun). Stop asks that computer.
 * - **Idle costs nothing.** The helper's pings are answered without waking the board, and it ticks (trackers that
 *   are due, autopilot) only when the board says something will be due.
 * - **What the page polls** (git state, commits and pull requests, GitHub runs, logos, Usage) is kept in
 *   `helper_cache` and asked again in the background when it's old, so the page never waits on a computer twice.
 */
import { getItem, logVaultAccess, projects, resolveItem, type Db, type VaultAccess } from "../../src/db";
import { maskedPath, noteFound, type Found } from "../../src/folders";
import {
	checkChoices,
	cleanEvents,
	continueRun,
	costs,
	desktop,
	endRun,
	folderOf,
	getRun,
	helperContinues,
	ASK_WAIT_MS,
	LaunchUnconfirmed,
	launcher,
	limits,
	markMoved,
	places,
	runsInfo,
	save,
	startRefusal,
	startRun,
	type From,
	type Launch,
	type InputSent,
	type Launched,
	type ReadLog,
} from "../../src/dispatch";
import { reader, RUN_TIMEOUT_MS, runDue, type Reading } from "../../src/trackers";
import { autopilotAny, runAutopilot } from "../../src/autopilot";
import { agentGit, agentsView, landItem, type GitRead } from "../../src/agents";
import { codeAsked, codePick, type CodeLinks, type RepoState } from "../../src/git";
import { landingGit, landingNightly, type Ask, type DiffStat, type FactsRead, type LandingFacts } from "../../src/landing";
import { ghRuns, IDLE_MS, limitsOf, maxAgeOf, type RunsAll, type RunsRead } from "../../src/ghruns";
import { getSetting } from "../../src/settings";
import { askerOf, OWNER_ID, visibleProjects, type Asker } from "../../src/people";
import { guestRefusal } from "../../src/access";
import type { Device } from "../../src/devices";

type RouteCtx = { device: { id: string; name: string } | null; who?: Asker };
/** What a run started from a device says it came from: the device, and a member's name with it. */
const deviceLabel = (c: RouteCtx) => {
	if (!c.device) return "the cloud board";
	if (!c.who || c.who.owner) return c.device.name;
	// "Maria's laptop" says whose already.
	const whose = `${c.who.person.name}'s`;
	return c.device.name.toLowerCase().startsWith(whose.toLowerCase()) ? c.device.name : `${whose} ${c.device.name}`;
};
/** A member's runs are theirs (dispatch.ts From.by); the owner's stay "kostas". */
const memberBy = (c: RouteCtx): { by?: string; person?: string } => (c.who && !c.who.owner ? { by: c.who.person.name, person: c.who.person.id } : {});

export const NO_COMPUTER =
	"No computer is online to do it. Open the Workbench app, or run wb serve, on a computer that syncs with this board.";
const NO_COMPUTER_AGENTS = "No computer is online to start agents on. Open the Workbench app, or run wb serve, on a computer that syncs with this board.";

/** A helper is online while its WebSocket pings (every 30 s) or it polls (every 25 s) within this long. */
const ONLINE_MS = 90e3;
/** The longest a poll waits for a job. */
const POLL_MS = 25e3;

/** What a helper sends. */
type Hello = { t: "hello"; name?: unknown; version?: unknown; folders?: unknown; caps?: unknown; found?: unknown; remotes?: unknown };
type Wire = ReadLog;
type FromHelper =
	| Hello
	| { t: "done"; id: number; ok?: unknown; error?: string }
	| { t: "run"; id: number; tag?: string; pid?: number; unit?: string; live: Wire }
	| { t: "ended"; id: number; tag?: string; code: number | null; live: Wire }
	| { t: "tick" }
	| { t: "adopt"; id: number };
/** What it gets back. */
type ToHelper =
	| { t: "welcome"; device: string; name: string; runs: RunRef[]; orphans: RunRef[] }
	| { t: "job"; id: number; kind: string; payload: unknown }
	| { t: "stop"; id: number; tag?: string }
	| { t: "ack"; id: number }
	/** When to tick next: when the next tracker is due (a minute at most while autopilot is on). */
	| { t: "next"; ms: number };

type RunRef = { id: number; tag: string; pid: number; unit: string; status: string; started_at: string };
/** `caps`: what its helper says it can do beyond what its version says ("continue"); none from one before 0.5.0. */
/** `person`: whose computer it is (people.ts). Only the owner's do the board's work; a member's runs only the agents
 * that member starts (launch). */
export type Computer = { device: string; name: string; version: string; folders: string[]; caps?: string[]; via: "ws" | "poll"; ws?: WebSocket; person?: string };
type Attachment = { device: string; at: number; hello?: Omit<Computer, "device" | "via" | "ws" | "person"> };

export class NoComputer extends Error {}
/** More than one of the starter's computers could run it: the page asks which, and starts it again with `computer`. */
export class WhichComputer extends Error {
	constructor(readonly computers: { device: string; name: string }[]) {
		super(`Which computer runs it? ${computers.map((c) => c.name).join(", ")}`);
	}
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

export class Helpers {
	private lastJob = 0;
	private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	private readonly pollers = new Map<string, Set<() => void>>();
	/** Cache refreshes on their way, by cache key, so a page that polls doesn't ask twice. */
	private readonly refreshing = new Map<string, Promise<unknown>>();
	private costMemo: { key: string; at: number; value: Map<string, number> } | null = null;
	private ticking = false;
	/** After a helper's message changed the board (a job's answer, a run that ended, a tick): push.ts tells the devices. */
	changed: () => void = () => {};

	constructor(
		private readonly ctx: DurableObjectState,
		private readonly db: Db,
	) {
		db.run(`CREATE TABLE IF NOT EXISTS helper_jobs (
			id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, device TEXT NOT NULL,
			cache TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, expires INTEGER NOT NULL, taken_at INTEGER)`);
		db.run("CREATE TABLE IF NOT EXISTS helper_seen (device TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, folders TEXT NOT NULL, seen INTEGER NOT NULL)");
		if (!(db.query("PRAGMA table_info(helper_seen)").all() as { name: string }[]).some((c) => c.name === "caps"))
			db.run("ALTER TABLE helper_seen ADD COLUMN caps TEXT NOT NULL DEFAULT '[]'");
		db.run("CREATE TABLE IF NOT EXISTS helper_runs (run_id INTEGER PRIMARY KEY, device TEXT NOT NULL)");
		// Which computer each run ran on, kept after it ends (helper_runs is only the live ones): a continuation goes
		// to the computer that has the session.
		db.run("CREATE TABLE IF NOT EXISTS helper_ran (run_id INTEGER PRIMARY KEY, device TEXT NOT NULL)");
		db.run("CREATE TABLE IF NOT EXISTS helper_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL)");
		// A helper's keep-alive, answered without waking the board.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		// The board's own code, with what needs a computer handed to one.
		launcher.launch = (spec) => this.launch(spec);
		places.computer = () => "";
		// Any computer's, a member's too: whose computer runs it is the launcher's to say (runner).
		places.has = (path) => this.helpers().some((h) => h.folders.includes(path));
		places.continueWhy = (session, folder, _computer, run = 0) => {
			try {
				const h = this.continuer(session, folder, run);
				return helperContinues(h.version, h.caps) ? "" : `Update the Workbench app on ${h.name} to continue sessions from the board.`;
			} catch (e) {
				return (e as Error).message;
			}
		};
		// While a run goes (live.ts): what the computers that have the folder can do (an older app can't), and a message
		// to a running agent on the computer that runs it.
		places.live = (folder) => {
			const hs = this.online().filter((h) => h.folders.includes(folder));
			const all = (cap: string) => hs.length > 0 && hs.every((h) => h.caps?.includes(cap));
			return { ask: all("ask"), tell: all("tell") };
		};
		places.tell = (r, text) => this.tell(r.id, text);
		places.settle = () => {};
		costs.of = (sessions, since = 0) => this.costs(sessions, since);
		agentGit.read = (list, _only, withCode) => this.gitForAgents(list, withCode);
		landingGit.facts = (asks, maxAge, fresh) => this.landingFor(asks, maxAge, fresh);
		landingGit.diff = (p, branch) => this.diffFor(p, branch);
		ghRuns.all = (list) => this.ghRunsFor(list);
		desktop.here = false;
		reader.read = (t, folder) =>
			this.ask<Reading>("tracker", { tracker: { id: t.id, kind: t.kind, command: t.command, options: t.options, name: t.name, project: t.project }, folder }, { prefer: folder, timeout: RUN_TIMEOUT_MS + 15e3 });
	}

	/* ---------- Who is online ---------- */

	/** The owner's computers that are online: what does the board's work (jobs, trackers, git, costs, runs of the owner's). */
	online(): Computer[] {
		return this.helpers().filter((h) => h.person === OWNER_ID);
	}

	/** Every computer online, the members' too, each with whose it is. */
	helpers(): Computer[] {
		const out = new Map<string, Computer>();
		const now = Date.now();
		for (const ws of this.ctx.getWebSockets()) {
			const a = ws.deserializeAttachment() as Attachment | null;
			if (!a?.hello) continue;
			const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
			if (now - Math.max(a.at, pinged) > ONLINE_MS) continue;
			if (!out.has(a.device)) out.set(a.device, { device: a.device, ...a.hello, via: "ws", ws });
		}
		const seen = this.db.query("SELECT device, name, version, folders, caps FROM helper_seen WHERE seen > ?").all(now - ONLINE_MS) as {
			device: string;
			name: string;
			version: string;
			folders: string;
			caps: string;
		}[];
		for (const s of seen) if (!out.has(s.device)) out.set(s.device, { ...s, folders: JSON.parse(s.folders), caps: JSON.parse(s.caps || "[]"), via: "poll" });
		// A removed device is no helper, even before its socket closes.
		const people = new Map((this.db.query("SELECT id, person FROM devices").all() as { id: string; person: string }[]).map((d) => [d.id, d.person]));
		return [...out.values()].filter((h) => people.has(h.device)).map((h) => ({ ...h, person: people.get(h.device) }));
	}

	/**
	 * A member's computer knows the projects it sees by maskedPath (src/access.ts): what it says it has goes back to
	 * the board's folders, of their projects only. The owner's computers say the board's folders as they are.
	 */
	private boardFolders(device: string, folders: string[]): string[] {
		const person = this.personOf(device);
		if (!person || person === OWNER_ID) return folders;
		const a = askerOf(this.db, { person } as Device);
		const has = new Set(folders);
		return projects(this.db)
			.filter((p) => p.path && a.sees(p.slug) && has.has(maskedPath(p.path)))
			.map((p) => p.path);
	}

	/** A run's folders as a member's computer knows them (boardFolders, the other way). */
	private forMember(spec: Launch): Launch {
		const paths = projects(this.db).map((p) => p.path).filter(Boolean).sort((x, y) => y.length - x.length);
		const mask = (f?: string) => {
			if (!f) return f;
			const base = paths.find((p) => f === p || f.startsWith(`${p}/`));
			return base ? maskedPath(base) + f.slice(base.length) : f;
		};
		return { ...spec, cwd: mask(spec.cwd) ?? "", ...(spec.folder ? { folder: mask(spec.folder) } : {}) };
	}

	/** Whose device it is (people.ts), or undefined for one no longer on the board. */
	private personOf(device: string): string | undefined {
		return (this.db.query("SELECT person FROM devices WHERE id = ?").get(device) as { person: string } | null)?.person;
	}

	/** A device on the board that's the owner's: a member's computer is never a helper (src/access.ts), so no job for
	 * a project they can't see ever goes to it, and nothing it reports is taken. */
	private deviceOk(device: string) {
		return !!this.db.query("SELECT 1 FROM devices WHERE id = ? AND person = ?").get(device, OWNER_ID);
	}

	/** The helper for a job: one with `need` (a folder) when given, else preferably one with `prefer`, a WebSocket first. */
	private pick(o: { need?: string; prefer?: string; device?: string } = {}): Computer {
		const all = this.online();
		if (o.device) {
			// Named by the caller, who chose it for its own reasons (a member's run on their computer: runner).
			const h = this.helpers().find((x) => x.device === o.device);
			if (!h) throw new NoComputer("The computer that runs it isn't online.");
			return h;
		}
		if (!all.length) throw new NoComputer(NO_COMPUTER);
		const fit = o.need ? all.filter((h) => h.folders.includes(o.need!)) : all;
		if (!fit.length) throw new NoComputer(`No computer that's online has ${o.need}. Open the Workbench app, or run wb serve, on the one that has it.`);
		const score = (h: Computer) => (o.prefer && h.folders.includes(o.prefer) ? 2 : 0) + (h.via === "ws" ? 1 : 0);
		return fit.sort((a, b) => score(b) - score(a) || b.folders.length - a.folders.length)[0];
	}

	/* ---------- Jobs ---------- */

	/** A job for one helper, and its answer (thrown when it fails, or when none answers in `timeout`). */
	ask<T>(kind: string, payload: unknown, o: { need?: string; prefer?: string; device?: string; timeout?: number; cache?: string } = {}): Promise<T> {
		let h: Computer;
		try {
			h = this.pick(o);
		} catch (e) {
			return Promise.reject(e);
		}
		const timeout = o.timeout ?? 20e3;
		const now = Date.now();
		// Deleting the last SQLite row can reuse its number. A delayed response must never satisfy the next request.
		const { id } = this.db
			.query("INSERT INTO helper_jobs (id, kind, payload, device, cache, created, expires) SELECT MAX(COALESCE(MAX(id), 0) + 1, ?), ?, ?, ?, ?, ?, ? FROM helper_jobs RETURNING id")
			.get(Math.max(now * 1000, this.lastJob + 1), kind, JSON.stringify(payload), h.device, o.cache ?? "", now, now + timeout) as { id: number };
		this.lastJob = id;
		const answer = new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				const job = this.db.query("DELETE FROM helper_jobs WHERE id = ? RETURNING taken_at").get(id) as { taken_at: number | null } | null;
				if (kind === "run" && job?.taken_at !== null)
					reject(new LaunchUnconfirmed(`Waiting for ${h.name} to confirm the launch was stopped. Open Workbench there to reconnect.`));
				else reject(new Error(`${h.name} didn't answer within ${Math.round(timeout / 1000)} s.`));
			}, timeout);
			this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
		});
		this.deliver(h.device);
		return answer;
	}

	/** Hands a device its waiting jobs: over its WebSocket, or to its poll. */
	private deliver(device: string) {
		const ws = this.socketOf(device);
		if (ws) {
			for (const job of this.take(device))
				try {
					ws.send(JSON.stringify(job));
				} catch {
					this.db.query("UPDATE helper_jobs SET taken_at = NULL WHERE id = ?").run(job.id);
				}
		} else for (const wake of this.pollers.get(device) ?? []) wake();
	}

	private socketOf(device: string) {
		return this.helpers().find((h) => h.device === device && h.ws)?.ws;
	}

	/** The device's jobs that nobody took yet, now taken. */
	private take(device: string): Extract<ToHelper, { t: "job" }>[] {
		const now = Date.now();
		this.db.query("DELETE FROM helper_jobs WHERE expires < ?").run(now);
		const rows = this.db
			.query("UPDATE helper_jobs SET taken_at = ? WHERE id IN (SELECT id FROM helper_jobs WHERE device = ? AND taken_at IS NULL ORDER BY id LIMIT 20) RETURNING id, kind, payload")
			.all(now, device) as { id: number; kind: string; payload: string }[];
		return rows.sort((a, b) => a.id - b.id).map((r) => ({ t: "job", id: r.id, kind: r.kind, payload: JSON.parse(r.payload) }));
	}

	private done(device: string, m: Extract<FromHelper, { t: "done" }>) {
		const job = this.db.query("DELETE FROM helper_jobs WHERE id = ? AND device = ? RETURNING cache").get(Number(m.id), device) as { cache: string } | null;
		if (!job) return;
		if (job?.cache && m.error === undefined)
			this.db.query("INSERT OR REPLACE INTO helper_cache (key, value, at) VALUES (?, ?, ?)").run(job.cache, JSON.stringify(m.ok ?? null), Date.now());
		const w = this.waiting.get(Number(m.id));
		if (!w) return;
		clearTimeout(w.timer);
		this.waiting.delete(Number(m.id));
		if (m.error !== undefined) w.reject(new Error(String(m.error)));
		else w.resolve(m.ok);
	}

	// A helper may lose the original launch reply while still reporting output or completion.
	private confirmLaunch(device: string, tag: string, launched: Launched) {
		const pending = this.db.query("SELECT id FROM helper_jobs WHERE kind='run' AND device=? AND json_extract(payload,'$.tag')=?").get(device, tag) as { id: number } | null;
		if (pending) this.done(device, { t: "done", id: pending.id, ok: launched });
	}

	/* ---------- The board's hooks ---------- */

	/** A checkout on another computer does not hold this session or its worktree. */
	private continuer(session: string, folder: string, run: number): Computer {
		// Different providers and people can have identical session labels.
		const before = this.db.query("SELECT h.device, r.person FROM helper_ran h JOIN runs r ON r.id = h.run_id WHERE r.id = ? AND r.session = ?")
			.get(run, session) as { device: string; person:string } | null;
		const h = before && this.online().find((x) => x.device === before.device && x.person === before.person && x.folders.includes(folder));
		if (!h) throw new NoComputer("Open Workbench on the original computer with this project's folder, or start a fresh run.");
		return h;
	}

	/**
	 * The computer a fresh run starts on: one of the starter's own that has the folder. The one they pressed it on
	 * when it has it; the one they picked (`computer`); their only one with it; else they're asked which (WhichComputer).
	 * The owner's runs (autopilot's too) go to the owner's computers as before.
	 */
	runner(spec: Pick<Launch, "person" | "device" | "computer">, folder: string): Computer {
		const person = spec.person ?? OWNER_ID;
		const mine = this.helpers().filter((h) => h.person === person);
		// The owner is never asked: the computer they picked, the one they pressed it on, else any of theirs (pick).
		if (person === OWNER_ID && !spec.computer) return mine.find((h) => h.device === spec.device && h.folders.includes(folder)) ?? this.pick({ need: folder });
		const fit = mine.filter((h) => h.folders.includes(folder));
		if (spec.computer) {
			const h = mine.find((x) => x.device === spec.computer);
			if (!h) throw new NoComputer("That computer isn't one of yours that's online.");
			if (!h.folders.includes(folder)) throw new NoComputer(`${h.name} doesn't have ${folder}.`);
			return h;
		}
		const here = fit.find((h) => h.device === spec.device);
		if (here) return here;
		if (fit.length === 1) return fit[0];
		if (fit.length > 1) throw new WhichComputer(fit.map((h) => ({ device: h.device, name: h.name })));
		if (person === OWNER_ID) return this.pick({ need: folder });
		throw new NoComputer(
			mine.length
				? `None of your computers that's online has ${folder}. Open the project there, or start it from a computer that has it.`
				: "None of your computers is online to run it. Open the Workbench app on yours.",
		);
	}

	private async launch(spec: Launch): Promise<Launched> {
		const folder = spec.folder || spec.cwd;
		const original = spec.resume ? this.db.query("SELECT continues FROM runs WHERE id = ?").get(spec.id) as { continues: number } | null : null;
		const h = spec.resume ? this.continuer(spec.resume, folder, original?.continues ?? 0) : this.runner(spec, folder);
		// An older helper would run a continuation as a fresh run (it knows no resume, folder or base).
		if (spec.resume && !helperContinues(h.version, h.caps)) throw new Error(`Update the Workbench app on ${h.name} to continue sessions from the board.`);
		if ((spec.live?.ask && !h.caps?.includes("ask")) || (spec.live?.tell && !h.caps?.includes("tell")))
			throw new Error(`Update the Workbench app on ${h.name} to answer agents' permissions and send them messages from the board.`);
		this.db.query("INSERT OR REPLACE INTO helper_runs (run_id, device) VALUES (?, ?)").run(spec.id, h.device);
		this.db.query("INSERT OR REPLACE INTO helper_ran (run_id, device) VALUES (?, ?)").run(spec.id, h.device);
		this.db.query("UPDATE runs SET computer = ? WHERE id = ?").run(h.name, spec.id);
		this.db.query("UPDATE work_attempts SET device = ? WHERE run_id = ? AND ended_at IS NULL").run(h.name, spec.id);
		// Long enough for the computer's window asking whether a new command may run (ASK_WAIT_MS): a yes starts it.
		let out: Launched;
		try {
			out = await this.ask<Launched>("run", h.person === OWNER_ID ? spec : this.forMember(spec), { device: h.device, timeout: ASK_WAIT_MS + 30e3 });
		} catch (e) {
			const current = getRun(this.db, spec.id);
			// A lost launch reply may be followed by the helper's progress or final report.
			if (e instanceof LaunchUnconfirmed && current && (current.ended_at || current.pid))
				return { pid: current.pid, unit: current.unit, cwd: current.cwd };
			throw e;
		}
		return { pid: Number(out?.pid) || 0, unit: String(out?.unit ?? ""), cwd: typeof out?.cwd === "string" ? out.cwd.slice(0, 1000) : "" };
	}

	/** A message to a running agent: the computer that runs it writes it to the run's stdin (src/helper.ts, "tell"). */
	private async tell(id: number, text: string): Promise<InputSent> {
		const at = (this.db.query("SELECT device FROM helper_runs WHERE run_id = ?").get(id) as { device: string } | null)?.device;
		const h = at ? this.helpers().find((x) => x.device === at) : undefined;
		if (!h) throw new Error("The computer that runs it isn't online.");
		if (!h.caps?.includes("tell")) throw new Error(`Update the Workbench app on ${h.name} to send messages to a running agent.`);
		const out = await this.ask<string>("tell", { id, text }, { device: h.device, timeout: 15e3 });
		return out === "sent" || out === "closed" ? out : "gone";
	}

	/** What sessions cost, from Claude Code's transcripts on a computer: asked at most once a minute. */
	private async costs(sessions: string[], since: number): Promise<Map<string, number>> {
		const ids = sessions.filter(Boolean);
		if (!ids.length || !this.online().length) return new Map();
		const key = `${since}:${ids.join(",")}`;
		if (this.costMemo?.key === key && Date.now() - this.costMemo.at < 60e3) return this.costMemo.value;
		try {
			const got = await this.ask<Record<string, number>>("costs", { sessions: ids, since }, { timeout: 8e3 });
			const value = new Map(Object.entries(got ?? {}).map(([k, v]) => [k, Number(v) || 0]));
			this.costMemo = { key, at: Date.now(), value };
			return value;
		} catch {
			return this.costMemo?.value ?? new Map();
		}
	}

	/**
	 * What a computer knows, kept in helper_cache: fresh for `maxAge`; older, it's answered at once and asked again
	 * behind it. Only the first time does a request wait (up to `wait`) for the computer.
	 */
	private async cached<T>(key: string, maxAge: number, kind: string, payload: unknown, fallback: T, wait = 8e3, device?: string): Promise<T> {
		const row = this.db.query("SELECT value, at FROM helper_cache WHERE key = ?").get(key) as { value: string; at: number } | null;
		if (row && Date.now() - row.at < maxAge) return JSON.parse(row.value) as T;
		if (!this.online().length) return row ? (JSON.parse(row.value) as T) : fallback;
		let p = this.refreshing.get(key) as Promise<T> | undefined;
		if (!p) {
			p = this.ask<T>(kind, payload, { cache: key, timeout: 60e3, ...(device ? { device } : {}) });
			this.refreshing.set(key, p);
			p.catch(() => {}).finally(() => this.refreshing.delete(key));
		}
		if (row) return JSON.parse(row.value) as T;
		return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), wait))]).catch(() => fallback);
	}

	/**
	 * The Agents place's git (agents.ts), for the projects it names (those with finished work on a branch): what the
	 * page's git poll and the reader's code keep, when that covers them (the board-wide answer, key "", or the one
	 * project's: GET /api/code reads one item's project under its key),
	 * else these projects alone, asked under a key of their own. With what isn't known said in words.
	 */
	private async gitForAgents(wanted: { slug: string; path: string }[], withCode = true): Promise<GitRead> {
		const list = wanted.map((p) => ({ slug: p.slug, path: p.path }));
		const slugs = list.map((p) => p.slug).sort();
		const live = new Set(
			projects(this.db)
				.filter((p) => !p.archived_at)
				.map((p) => p.slug),
		);
		const read = async <T>(kind: "git" | "code", maxAge: number, fallback: T): Promise<{ value: T; at: number | null }> => {
			const own = slugs.length === 1 ? `${kind}:${slugs[0]}` : `${kind}:agents:${slugs.join(",")}`;
			const keys = slugs.every((s) => live.has(s)) ? [own, `${kind}:`] : [own];
			const rows = keys
				.map((k) => this.db.query("SELECT value, at FROM helper_cache WHERE key = ?").get(k) as { value: string; at: number } | null)
				.filter((r): r is { value: string; at: number } => !!r)
				.sort((a, b) => b.at - a.at);
			const newest = rows[0];
			if (newest && Date.now() - newest.at < maxAge) return { value: JSON.parse(newest.value) as T, at: newest.at };
			// Old: shown meanwhile, and these projects asked again behind it (only ever under their own key).
			if (newest) {
				void this.cached<T>(own, maxAge, kind, { projects: list }, fallback).catch(() => {});
				return { value: JSON.parse(newest.value) as T, at: newest.at };
			}
			const value = await this.cached<T>(own, maxAge, kind, { projects: list }, fallback);
			const at = (this.db.query("SELECT at FROM helper_cache WHERE key = ?").get(own) as { at: number } | null)?.at ?? null;
			return { value, at };
		};
		const [g, c] = await Promise.all([read<RepoState[]>("git", 30e3, []), withCode ? read<CodeLinks>("code", 90e3, {}) : { value: {} }]);
		const repos = (g.value ?? []).filter((r) => slugs.includes(r.project));
		const code = c.value;
		const limits: string[] = [];
		const row = g.at === null ? null : { at: g.at };
		const online = this.online();
		if (!online.length)
			limits.push(
				row
					? `No computer is online: git state is as a computer last sent it, ${Math.max(1, Math.round((Date.now() - row.at) / 60e3))} min ago.`
					: "No computer is online, and none has sent git state yet: the board can't tell which branches are merged.",
			);
		else if (!row) limits.push(`${online[0].name} is reading git state for the first time: waiting to be merged fills in on the next look.`);
		if ((repos ?? []).some((r) => r.ok && r.base === undefined))
			limits.push("The computer that sends git state has an older Workbench app: no commit counts per branch, and the main branch is taken to be main or master. Update the app there.");
		if (!(repos ?? []).length && list.length && row) limits.push("No computer has these projects' folders, so their git state isn't known.");
		return { repos: repos ?? [], code: code ?? {}, limits, checkedAt: g.at, stale: !online.length || !g.at || Date.now() - g.at >= 30e3 };
	}

	/* ---------- The landing desk (src/landing.ts) ---------- */

	/** A helper that runs the landing desk's jobs (an app from before them doesn't), one with `folder` first. */
	private lander(folder = ""): Computer | null {
		const fit = this.online().filter((h) => h.caps?.includes("landing") && (!folder || h.folders.includes(folder)));
		return fit.sort((a, b) => (b.via === "ws" ? 1 : 0) - (a.via === "ws" ? 1 : 0) || b.folders.length - a.folders.length)[0] ?? null;
	}

	/** The landing pass for the Agents place, kept in helper_cache like git state; `fresh` (the daily pass) waits for it. */
	private async landingFor(asks: Ask[], maxAge: number, fresh = false): Promise<FactsRead> {
		const key = `landing:${asks.map((a) => a.project.slug).sort().join(",")}`;
		const payload = { projects: asks.map((a) => ({ slug: a.project.slug, path: a.project.path, want: a.want, own: a.own })) };
		const online = this.online();
		const h = this.lander();
		const limits: string[] = [];
		if (online.length && !h) limits.push(`Update the Workbench app on ${online[0].name} so the board can tell which finished work landed, which is lost, and which merges cleanly.`);
		if (!h) {
			const row = this.db.query("SELECT value FROM helper_cache WHERE key = ?").get(key) as { value: string } | null;
			return { facts: row ? (JSON.parse(row.value) as LandingFacts[]) : [], limits };
		}
		if (fresh) return { facts: (await this.ask<LandingFacts[]>("landing", payload, { device: h.device, cache: key, timeout: 60e3 })) ?? [], limits };
		return { facts: (await this.cached<LandingFacts[]>(key, maxAge, "landing", payload, [], 8e3, h.device)) ?? [], limits };
	}

	/** What one branch changes (the reader's file list), from a computer that has the project's folder. */
	private async diffFor(p: { slug: string; path: string }, branch: string): Promise<DiffStat> {
		const h = this.lander(p.path);
		if (!h) {
			const any = this.online().find((x) => x.folders.includes(p.path));
			throw new NoComputer(any ? `Update the Workbench app on ${any.name} to see what a branch changes.` : `No computer that's online has ${p.path}.`);
		}
		return this.ask<DiffStat>("diffstat", { project: p, branch }, { device: h.device, timeout: 20e3 });
	}

	/* ---------- GitHub runs (src/ghruns.ts) ---------- */

	/** A helper that reads GitHub runs (an app from before them doesn't), the one with the most folders first. */
	private ghReader(): Computer | null {
		const fit = this.online().filter((h) => h.caps?.includes("ghruns"));
		return fit.sort((a, b) => b.folders.length - a.folders.length || (b.via === "ws" ? 1 : 0) - (a.via === "ws" ? 1 : 0))[0] ?? null;
	}

	/**
	 * Projects' GitHub runs as a computer read them, kept in helper_cache like git state: asked again after 30 s while
	 * one of them has a run queued or going, after 5 minutes otherwise. What couldn't be read is said in words.
	 */
	private async ghRunsFor(list: { slug: string; path: string }[]): Promise<RunsAll> {
		const key = `ghruns:${list.map((p) => p.slug).sort().join(",")}`;
		const row = this.db.query("SELECT value, at FROM helper_cache WHERE key = ?").get(key) as { value: string; at: number } | null;
		const kept = row ? (JSON.parse(row.value) as RunsRead[]) : null;
		const h = this.ghReader();
		if (!h) {
			const online = this.online();
			const limits = online.length
				? [`Update the Workbench app on ${online[0].name} to see projects' GitHub runs.`]
				: row
					? [`No computer is online: GitHub runs are as one last read them, ${Math.max(1, Math.round((Date.now() - row.at) / 60e3))} min ago.`]
					: ["No computer is online to read GitHub runs."];
			return { reads: kept ?? [], limits };
		}
		const maxAge = kept?.length ? Math.min(...kept.map(maxAgeOf)) : IDLE_MS;
		const reads = (await this.cached<RunsRead[]>(key, maxAge, "ghruns", { projects: list }, [], 5e3, h.device)) ?? [];
		return { reads, limits: limitsOf(reads, h.name) };
	}

	/** When the daily landing pass last ran here (helper_cache, so a board that slept doesn't run it again). */
	private readonly night = {
		get: () => Number((this.db.query("SELECT value FROM helper_cache WHERE key = 'landing:night'").get() as { value: string } | null)?.value ?? 0) || 0,
		set: (ms: number) => void this.db.query("INSERT OR REPLACE INTO helper_cache (key, value, at) VALUES ('landing:night', ?, ?)").run(String(ms), ms),
	};

	/* ---------- Routes the board hands over ---------- */

	/**
	 * The routes a computer answers on the cloud board (board.ts sends them here before its own table). null: the
	 * board's own route answers it (the hooks above do the computer's part).
	 */
	async route(pattern: string, req: Request, url: URL, c: { device: { id: string; name: string } | null; who?: Asker; boardOnly: boolean; localRead: boolean }): Promise<Response | null> {
		const db = this.db;
		const list = (only: string | null) =>
			projects(db)
				.filter((p) => (only ? p.slug === only : !p.archived_at))
				.map((p) => ({ slug: p.slug, path: p.path }));
		const post = req.method === "POST";
		const refuse = (error: string, status = 403) => json({ error }, status);
		switch (pattern) {
			case "/api/runs": {
				if (req.method === "GET" && !url.searchParams.get("item")) {
					// A guest starts none: the panel says why (access.ts).
					if (c.who?.guest) return json({ ...(await runsInfo(db, { where: "local", label: c.device?.name ?? "" })), member_start: { allowed: false, why: guestRefusal(db) } });
					return json(await this.runsPanel(c.device?.name ?? "", c.who && !c.who.owner ? c.who.person.id : ""));
				}
				if (!post) return null;
				if (!c.boardOnly) return refuse("agents start only from the board's own page or a tool with this board's token");
				// A member's run goes to one of their own computers (runner); the owner's to the owner's.
				const member = !!c.who && !c.who.owner;
				if (!(member ? this.helpers().some((h) => h.person === c.who!.person.id) : this.online().length))
					return refuse(member ? "None of your computers is online to run it. Open the Workbench app on yours." : NO_COMPUTER_AGENTS, 503);
				try {
					const { item, answer, shortcut, object, from, choices, take, explain, computer } = (await req.json()) as { item?: unknown; answer?: unknown; shortcut?: boolean; object?: unknown; from?: unknown; choices?: unknown; take?: unknown; explain?: unknown; computer?: unknown };
					const id = resolveItem(db, String(item));
					if (id === undefined) throw new Error(`no item ${item}`);
					const how = answer !== undefined ? { answer: answer as string | string[], shortcut: shortcut === true } : object !== undefined ? { object: String(object) } : {};
					const name = deviceLabel(c);
					const who: From = {
						...(from === "cli" ? { where: "cli", label: `wb run on ${name}` } : { where: "local", label: name }),
						...memberBy(c),
						...(c.device ? { device: c.device.id } : {}),
						...(typeof computer === "string" && computer ? { computer } : {}),
					};
					// A model, effort or mode for this run only (wb run --model …); the computer still checks the command.
					// Which computer, asked before the run is made, so a question leaves no failed run behind.
					const it = getItem(db, id);
					const folder = it ? folderOf(db, it.project) : "";
					if (folder && (who.person || who.computer)) this.runner({ person: who.person, device: who.device, computer: who.computer }, folder);
					const run = await startRun(db, id, who, { ...how, choices: checkChoices(choices), take: take === true, explain: explain === true });
					return json({ run, item: getItem(db, answer !== undefined ? id : run.item_id) }, 201);
				} catch (e) {
					// Asked which of their computers: the page picks one and starts it again (ui/dispatch.js).
					if (e instanceof WhichComputer) return json({ error: e.message, computers: e.computers }, 409);
					return json({ error: (e as Error).message }, e instanceof NoComputer ? 503 : 400);
				}
			}
			case "/api/runs/:id/continue": {
				if (!post) return null;
				if (!c.boardOnly) return refuse("agents start only from the board's own page or a tool with this board's token");
				if (!this.online().length) return refuse(NO_COMPUTER_AGENTS, 503);
				try {
					const { message, from } = (await req.json()) as { message?: unknown; from?: unknown };
					const name = deviceLabel(c);
					const who: From = { ...(from === "cli" ? { where: "cli", label: `wb continue on ${name}` } : { where: "local", label: name }), ...memberBy(c) };
					const run = await continueRun(db, Number(url.pathname.split("/")[3]), String(message ?? ""), who);
					return json({ run, item: getItem(db, run.item_id) }, 201);
				} catch (e) {
					return json({ error: (e as Error).message }, 400);
				}
			}
			case "/api/agents": {
				const name = c.device?.name || "the cloud board";
				try {
					const member = c.who && !c.who.owner ? c.who.person.id : "";
					const visible = c.who ? visibleProjects(db, c.who) : null;
					const view = await agentsView(db, { project: url.searchParams.get("project") || "*", since: url.searchParams.get("since") || undefined, visible }, c.boardOnly ? { where: "local", label: name, ...memberBy(c) } : null);
					// A member's agents run on their own computers; the owner's on the owner's.
					if (c.who?.guest) view.start = { allowed: false, why: guestRefusal(db) };
					else if (!(member ? this.helpers().some((h) => h.person === member) : this.online().length))
						view.start = { allowed: false, why: view.start.why || (member ? "None of your computers is online to run agents. Open the Workbench app on yours." : NO_COMPUTER_AGENTS) };
					return json(view);
				} catch (e) {
					return json({ error: (e as Error).message }, 400);
				}
			}
			case "/api/items/:id/land": {
				if (!post) return null;
				if (!c.boardOnly) return refuse("agents start only from the board's own page or a tool with this board's token");
				if (!this.online().length) return refuse(NO_COMPUTER_AGENTS, 503);
				try {
					const ref = decodeURIComponent(url.pathname.split("/")[3] ?? "");
					const id = resolveItem(db, ref);
					if (id === undefined) throw new Error(`no item ${ref}`);
					const { from } = (await req.json().catch(() => ({}))) as { from?: unknown };
					const name = deviceLabel(c);
					const who: From = { ...(from === "cli" ? { where: "cli", label: `wb land on ${name}` } : { where: "local", label: name }), ...memberBy(c) };
					const run = await landItem(db, id, who);
					return json({ run, item: getItem(db, run.item_id) }, 201);
				} catch (e) {
					return json({ error: (e as Error).message }, 400);
				}
			}
			case "/api/runs/:id/stop": {
				if (!post) return null;
				if (!c.boardOnly) return refuse("runs stop only from the board's own page or a tool with this board's token");
				const id = Number(url.pathname.split("/")[3]);
				// A member stops their own runs only.
				if (c.who && !c.who.owner && getRun(db, id)?.person !== c.who.person.id) return refuse("only whoever started a run, or the board's owner, stops it");
				return this.stop(id);
			}
			// Move to Claude Desktop: marked moved here, then stopped on its computer as Stop does. The page opens the
			// session's link on the device it's on.
			case "/api/runs/:id/move": {
				if (!post) return null;
				if (!c.boardOnly) return refuse("runs stop only from the board's own page or a tool with this board's token");
				try {
					markMoved(db, Number(url.pathname.split("/")[3]));
				} catch (e) {
					return json({ error: (e as Error).message }, 400);
				}
				return this.stop(Number(url.pathname.split("/")[3]));
			}
			case "/api/runs/test": {
				if (!post) return null;
				if (!c.boardOnly) return refuse("Settings → Agents tests the command from the board's own page");
				const { command } = (await req.json().catch(() => ({}))) as { command?: unknown };
				try {
					return json(await this.ask("test", { command: String(command || limits(db).command) }, { timeout: 45e3 }));
				} catch (e) {
					return refuse((e as Error).message, e instanceof NoComputer ? 503 : 504);
				}
			}
			case "/api/trackers/:id/refresh":
				return post && !this.online().length ? refuse(NO_COMPUTER, 503) : null;
			case "/api/git": {
				const only = url.searchParams.get("project");
				return json(await this.cached(`git:${only ?? ""}`, 30e3, "git", { projects: list(only) }, [] as unknown[]));
			}
			// Under the project's own key, which the Agents place reads too (gitForAgents).
			case "/api/code": {
				const asked = codeAsked(db, url);
				if ("error" in asked) return json({ error: asked.error }, 404);
				const { slug, path } = asked.project;
				return json(codePick(await this.cached<CodeLinks>(`code:${slug}`, 90e3, "code", { projects: [{ slug, path }] }, {}), asked.pick));
			}
			case "/api/projects/:slug/logo": {
				const p = projects(db).find((x) => x.slug === decodeURIComponent(url.pathname.split("/")[3] ?? ""));
				const logo = p
					? await this.cached<{ type: string; b64: string } | null>(`logo:${p.slug}:${p.path}:${p.icon ?? ""}`, 86400e3, "logo", { project: { slug: p.slug, path: p.path, icon: p.icon } }, null, 5e3)
					: null;
				if (!logo) return new Response("no logo", { status: 404, headers: { "cache-control": "max-age=300" } });
				return new Response(Buffer.from(logo.b64, "base64"), {
					headers: { "content-type": logo.type, "cache-control": "max-age=3600", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
				});
			}
			case "/api/usage": {
				if (!c.localRead) return refuse("usage opens on the board's own page");
				const online = this.online().length > 0;
				// On opening, show the cached report immediately. Let the page request an expired
				// report itself so it receives the result and we don't ask the computer twice.
				if (!online || req.headers.get("x-wb-preview") === "1") {
					const row = db.query("SELECT value, at FROM helper_cache WHERE key = 'usage'").get() as { value: string; at: number } | null;
					if (row) {
						let report: Record<string, unknown> | null = null;
						try {
							const value: unknown = JSON.parse(row.value);
							if (value && typeof value === "object" && !Array.isArray(value)) report = value as Record<string, unknown>;
						} catch {}
						if (report) {
							if (online) report.refreshIn = Math.min(60e3, Math.max(0, row.at + 60e3 - Date.now()));
							return json(report);
						}
						// A corrupt row is as good as no cache: drop it so the next read can replace it.
						db.query("DELETE FROM helper_cache WHERE key = 'usage'").run();
					}
					if (!online) return refuse(NO_COMPUTER, 503);
				}
				try {
					if (url.searchParams.has("fresh")) return json(await this.ask("usage", { projects: projects(db), fresh: true }, { cache: "usage", timeout: 120e3 }));
					return json(await this.cached("usage", 60e3, "usage", { projects: projects(db) }, null, 60e3) ?? { error: "The computer is still reading usage. Try again in a moment." });
				} catch (e) {
					return refuse((e as Error).message, 504);
				}
			}
			case "/api/settings/folders":
				try {
					return json(await this.ask("folders", { projects: list(null) }, { timeout: 10e3 }));
				} catch (e) {
					return refuse((e as Error).message, e instanceof NoComputer ? 503 : 504);
				}
		}
		return null;
	}

	/** Settings → Agents and the item dialog's panel: as on a computer, with whether a computer is there to run them. */
	private async runsPanel(device: string, member = "") {
		const info = await runsInfo(this.db, { where: "local", label: device });
		const computers = this.online().map((h) => h.name);
		// A member: whether they may start one now, by their own limits and on their own computers (access.ts sifts
		// the rest of the panel down to their projects).
		if (member) {
			const no = (await startRefusal(this.db, { where: "local", label: device, person: member }))?.why;
			const theirs = this.helpers().some((h) => h.person === member);
			return { ...info, member_start: { allowed: !no && theirs, why: no ?? (theirs ? "" : "None of your computers is online to run agents. Open the Workbench app on yours.") } };
		}
		if (computers.length) return { ...info, computers };
		return { ...info, allowed: false, why: info.on ? NO_COMPUTER_AGENTS : info.why, computers };
	}

	/** A project's folder was set by hand for `device` (PUT /api/projects/:slug/folder): its helper finds its own again. */
	nudgeFolders(device: string) {
		for (const h of this.online()) if (h.ws && (!device || h.device === device)) h.ws.send(JSON.stringify({ t: "folders" }));
	}

	/** Settings → Projects: the folders and their agent files as the computer sees them. */
	async projectsTab(res: Response): Promise<Response> {
		if (!res.ok || !this.online().length) return res;
		const list = (await res.json()) as { path: string; folder?: unknown; agents?: unknown }[];
		const paths = [...new Set(list.map((p) => p.path).filter(Boolean))];
		try {
			const seen = await this.ask<Record<string, { folder: unknown; agents: unknown }>>("projects", { paths }, { timeout: 10e3 });
			for (const p of list) if (seen?.[p.path]) Object.assign(p, seen[p.path]);
		} catch {}
		return json(list);
	}

	/** Stop: the run is marked stopped here, and the computer that runs it ends it (and says how it ended). */
	private async stop(id: number): Promise<Response> {
		const db = this.db;
		const r = getRun(db, id);
		if (!r) return json({ error: "no such run" }, 400);
		if (r.ended_at) return json(r);
		db.query("UPDATE runs SET status = 'stopped' WHERE id = ? AND ended_at IS NULL").run(id);
		const at = (db.query("SELECT device FROM helper_runs WHERE run_id = ?").get(id) as { device: string } | null)?.device;
		// If no helper has taken the launch, withdraw it before the computer can reconnect.
		const unsent = db.query("SELECT id FROM helper_jobs WHERE kind = 'run' AND taken_at IS NULL AND json_extract(payload,'$.tag') = ?").get(r.tag) as { id: number } | null;
		if (unsent && at) {
			this.done(at, { t: "done", id: unsent.id, error: "Stop was requested before launch." });
			endRun(db, { ...r, status: "stopped" }, null, { offset: 0, lines: [], session: r.session, cost: null, result: "", isError: false, refused: {} });
			db.query("DELETE FROM helper_runs WHERE run_id = ?").run(id);
			return json(getRun(db, id));
		}
		const there = !!at && this.helpers().some((h) => h.device === at);
		if (there) await this.ask("stop", { id: r.id, pid: r.pid, tag: r.tag, unit: r.unit }, { device: at, timeout: 10e3 }).catch(() => {});
		// The outstanding row is the durable cancellation. Its computer receives it on every welcome until
		// it reports "ended". The slot and the item remain reserved even if the helper is currently offline.
		const now = getRun(db, id)!;
		return json(now, now.ended_at ? 200 : 202);
	}

	/* ---------- What helpers send ---------- */

	/** One message from a helper; what it gets back. */
	async handle(device: string, m: FromHelper, ws?: WebSocket): Promise<ToHelper[]> {
		const db = this.db;
		if (m?.t === "run" || m?.t === "ended") {
			const assigned = db.query("SELECT r.tag FROM helper_runs h JOIN runs r ON r.id = h.run_id WHERE r.id = ? AND h.device = ?").get(Number(m.id), device) as { tag: string } | null;
			if (!assigned || (m.tag !== undefined && m.tag !== assigned.tag))
				return m.t === "run" ? [{ t: "stop", id: Number(m.id), tag: m.tag }] : [{ t: "ack", id: Number(m.id) }];
		}
		// A member's computer: it says hello, answers its jobs (only its own runs' are ever sent to it) and reports on
		// the runs it runs; nothing else it says is taken.
		if (this.personOf(device) !== OWNER_ID) {
			if (!["run", "ended", "hello", "done"].includes(m?.t)) return [];
		}
		switch (m?.t) {
			case "hello":
				return this.hello(device, m, ws);
			case "done":
				this.done(device, m);
				this.changed();
				return [];
			case "run": {
				const r = getRun(db, Number(m.id));
				// Ended here (stopped from the board, or it failed to start in time): its process goes too.
				if (!r || r.ended_at || r.status === "stopped") return [{ t: "stop", id: Number(m.id), tag: r?.tag }];
				if (!r.pid && m.tag === r.tag && Number.isSafeInteger(m.pid) && Number(m.pid) > 1) {
					const unit = m.unit === r.tag ? r.tag : "";
					db.query("UPDATE runs SET pid = ?, unit = ? WHERE id = ?").run(m.pid!, unit, r.id);
					this.confirmLaunch(device, r.tag, { pid: m.pid!, unit });
				}
				save(db, r, wire(m.live));
				return [];
			}
			case "ended": {
				const r = getRun(db, Number(m.id));
				if (r && !r.ended_at) {
					endRun(db, r, m.code === null ? null : Number(m.code), wire(m.live));
					if (!r.pid) this.confirmLaunch(device, r.tag, { pid: 0, unit: r.unit });
				}
				db.query("DELETE FROM helper_runs WHERE run_id = ?").run(Number(m.id));
				this.changed();
				return [{ t: "ack", id: Number(m.id) }];
			}
			case "adopt":
				// A run that was going before this board was in the cloud (or whose helper's row went): its process is on that computer.
				db.query("INSERT OR IGNORE INTO helper_runs (run_id, device) SELECT id, ? FROM runs WHERE id = ? AND ended_at IS NULL").run(device, Number(m.id));
				db.query("INSERT OR REPLACE INTO helper_ran SELECT run_id, device FROM helper_runs WHERE run_id = ? AND device = ?").run(Number(m.id), device);
				return [];
			case "tick":
				await this.tick();
				this.changed();
				return [{ t: "next", ms: this.nextTick() }];
		}
		return [];
	}

	private hello(device: string, m: Hello, ws?: WebSocket): ToHelper[] {
		const db = this.db;
		// Named as its device is (Settings → Data lists it), not as it names itself.
		const named = (db.query("SELECT name FROM devices WHERE id = ?").get(device) as { name: string } | null)?.name;
		const hello = {
			name: String(named || m.name || "a computer").slice(0, 80),
			version: String(m.version ?? "").slice(0, 40),
			folders: this.boardFolders(device, (Array.isArray(m.folders) ? m.folders : []).filter((f): f is string => typeof f === "string").slice(0, 1000)),
			caps: (Array.isArray(m.caps) ? m.caps : []).filter((c): c is string => typeof c === "string").slice(0, 20).map((c) => c.slice(0, 40)),
		};
		// Where it keeps each project (src/folders.ts), for Settings → Projects, and its folders' remotes, which another
		// computer finds its own copy by. Not from a member's computer, which is no helper.
		if (this.deviceOk(device) && (m.found !== undefined || m.remotes !== undefined)) noteFound(db, device, cleanFound(m.found), cleanRemotes(m.remotes));
		if (ws) ws.serializeAttachment({ device, at: Date.now(), hello } satisfies Attachment);
		else
			db.query("INSERT OR REPLACE INTO helper_seen (device, name, version, folders, caps, seen) VALUES (?, ?, ?, ?, ?, ?)").run(
				device,
				hello.name,
				hello.version,
				JSON.stringify(hello.folders),
				JSON.stringify(hello.caps),
				Date.now(),
			);
		// Trackers that couldn't read while no computer was online read again now.
		db.query("UPDATE trackers SET checked_at = NULL WHERE error LIKE 'No computer%'").run();
		db.query("DELETE FROM helper_runs WHERE run_id NOT IN (SELECT id FROM runs WHERE ended_at IS NULL)").run();
		const runs = db
			.query("SELECT r.id, r.tag, r.pid, r.unit, r.status, r.started_at FROM runs r JOIN helper_runs h ON h.run_id = r.id WHERE h.device = ? AND r.ended_at IS NULL")
			.all(device) as RunRef[];
		// Runs no computer claims are the owner's computers' to adopt, never a member's.
		const orphans = this.deviceOk(device)
			? (db.query("SELECT id, tag, pid, unit, status, started_at FROM runs WHERE ended_at IS NULL AND pid > 0 AND id NOT IN (SELECT run_id FROM helper_runs)").all() as RunRef[])
			: [];
		// Jobs that waited for it (a reconnect) go once it has its welcome. Older helpers ignore status on
		// welcome, so also send Stop explicitly for any already-started process.
		if (ws) setTimeout(() => this.deliver(device), 0);
		return [{ t: "welcome", device, name: hello.name, runs, orphans }, ...runs.filter((r) => r.status === "stopped" && r.pid).map((r) => ({ t: "stop" as const, id: r.id, tag: r.tag }))];
	}

	/** Every 15 s from a helper: the trackers that are due, and autopilot. */
	private async tick() {
		if (this.ticking) return;
		this.ticking = true;
		try {
			for (const t of await runDue(this.db)) if (t.error) console.log(`tracker ${t.ref}: ${t.error}`);
			for (const r of await runAutopilot(this.db)) console.log(`agents: run #${r.id} on wb-${r.ref} started by autopilot`);
			// The landing desk's daily pass, with a computer that can do it; not waited for (it asks the computer).
			if (this.lander())
				void landingNightly(this.db, this.night)
					.then((n) => n && this.changed())
					.catch((e) => console.error(`landing: ${(e as Error).message}`));
		} catch (e) {
			console.error(`helper tick: ${(e as Error).message}`);
		} finally {
			this.ticking = false;
		}
	}

	/** How long until a tick has something to do, so an idle board isn't woken for nothing (15 s to 10 min). */
	private nextTick() {
		const row = this.db
			.query(
				`SELECT MIN(CASE WHEN checked_at IS NULL THEN 0 ELSE CAST(strftime('%s', checked_at) AS INTEGER) + every - CAST(strftime('%s', 'now') AS INTEGER) END) AS s
				FROM trackers WHERE kind != 'manual' AND every > 0 AND project NOT IN (SELECT slug FROM projects WHERE archived_at IS NOT NULL)`,
			)
			.get() as { s: number | null } | null;
		let ms = row?.s == null ? 600e3 : row.s * 1000;
		if (getSetting<boolean>(this.db, "agents.on") && autopilotAny(this.db)) ms = Math.min(ms, 60e3);
		return Math.max(15e3, Math.min(600e3, ms));
	}

	/* ---------- The way in ---------- */

	/** /api/helper/*: only a tool with a device token in a header (a helper, `wb`), never a page. */
	async fetch(req: Request, url: URL, device: { id: string; name: string } | null): Promise<Response> {
		if (!device || !/^Bearer\s/i.test(req.headers.get("authorization") ?? "") || req.headers.get("origin"))
			return json({ error: "the helper's calls take a device token in an Authorization header" }, 403);
		const what = url.pathname.slice("/api/helper/".length);
		// A member's computer runs only their own agents: it connects, polls and reports, and lists only its own.
		const member = this.personOf(device.id) !== OWNER_ID;
		if (member && !["ws", "poll", "call", ""].includes(what)) return json({ error: "only the board's owner's computers do that" }, 403);
		// A guest starts no agents, so their computer runs none.
		if (member && this.db.query("SELECT 1 FROM people p JOIN devices d ON d.person = p.id WHERE d.id = ? AND p.guest = 1").get(device.id))
			return json({ error: guestRefusal(this.db) }, 403);
		if (what === "ws") {
			if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "this is a WebSocket" }, 426);
			const pair = new WebSocketPair();
			const [client, server] = [pair[0], pair[1]];
			this.ctx.acceptWebSocket(server, [device.id]);
			server.serializeAttachment({ device: device.id, at: Date.now() } satisfies Attachment);
			return new Response(null, { status: 101, webSocket: client } as ResponseInit);
		}
		if (what === "" && req.method === "GET")
			return json({
				computers: (member ? this.helpers().filter((h) => h.person === this.personOf(device.id)) : this.online()).map(({ ws: _, folders, ...h }) => ({ ...h, folders: folders.length })),
			});
		if (req.method !== "POST") return json({ error: "POST" }, 405);
		const body = (await req.json().catch(() => ({}))) as { msgs?: FromHelper[]; hello?: Hello; wait?: number; entry?: Omit<VaultAccess, "id" | "at"> };
		if (what === "call") {
			const out: ToHelper[] = [];
			for (const m of (body.msgs ?? []).slice(0, 100)) out.push(...(await this.handle(device.id, m)));
			return json({ msgs: out });
		}
		if (what === "poll") {
			const out = body.hello ? this.hello(device.id, { ...body.hello, t: "hello" }) : [];
			let jobs = this.take(device.id);
			if (!jobs.length) {
				const wait = Math.min(POLL_MS, Math.max(0, Number(body.wait) || 0) * 1000);
				await new Promise<void>((resolve) => {
					const set = this.pollers.get(device.id) ?? new Set();
					const done = () => {
						clearTimeout(timer);
						set.delete(done);
						resolve();
					};
					const timer = setTimeout(done, wait);
					set.add(done);
					this.pollers.set(device.id, set);
				});
				jobs = this.take(device.id);
			}
			return json({ msgs: [...out, ...jobs] });
		}
		if (what === "vault-log") {
			// The relay's vault_get and vault_list (relay.ts) open the window on that computer; the log is kept here.
			const e = body.entry;
			const outcomes = ["given", "denied", "no-answer", "wrong-password", "off", "failed"];
			if (!e || !["names", "values"].includes(e.what) || !outcomes.includes(e.outcome)) return json({ error: "not a vault request" }, 400);
			logVaultAccess(this.db, {
				project: String(e.project ?? "").slice(0, 80),
				session: String(e.session ?? "").slice(0, 120),
				what: e.what,
				asked: Number(e.asked) || 0,
				secrets: (Array.isArray(e.secrets) ? e.secrets : []).map(Number).filter(Number.isInteger).slice(0, 50),
				delivery: e.delivery === "text" ? "text" : e.delivery === "file" ? "file" : "",
				outcome: e.outcome,
			});
			return json({ ok: true });
		}
		return json({ error: "no such helper call" }, 404);
	}

	async message(ws: WebSocket, data: string | ArrayBuffer) {
		const a = ws.deserializeAttachment() as Attachment | null;
		if (!a || !this.personOf(a.device)) {
			try {
				ws.close(4001, "this computer's device was removed from the cloud board");
			} catch {}
			return;
		}
		let m: FromHelper;
		try {
			m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
		} catch {
			return;
		}
		if (m?.t !== "hello" && a.hello) ws.serializeAttachment({ ...a, at: Date.now() } satisfies Attachment);
		for (const out of await this.handle(a.device, m, ws))
			try {
				ws.send(JSON.stringify(out));
			} catch {}
	}

	/** A helper's socket closed: what it had taken and not answered goes to its next connection. */
	closed(ws: WebSocket) {
		const a = ws.deserializeAttachment() as Attachment | null;
		try {
			ws.close(1000, "closed");
		} catch {}
		if (!a) return;
		const others = this.ctx.getWebSockets(a.device).filter((s) => s !== ws);
		// Replaying a launch or a message can execute the same work twice. Reconcile those through the run.
		if (!others.length) this.db.query("UPDATE helper_jobs SET taken_at = NULL WHERE device = ? AND kind NOT IN ('run', 'tell')").run(a.device);
	}
}

/** A run's output as a helper sent it, checked. */
function wire(l: Partial<Wire> | undefined): Wire {
	return {
		offset: Number(l?.offset) || 1,
		lines: (Array.isArray(l?.lines) ? l.lines : []).map(String).slice(-200),
		session: String(l?.session ?? ""),
		cost: typeof l?.cost === "number" ? l.cost : null,
		result: String(l?.result ?? ""),
		isError: !!l?.isError,
		// Tool names and counts only (an older helper sends none).
		refused: Object.fromEntries(
			Object.entries(l?.refused && typeof l.refused === "object" ? l.refused : {})
				.filter(([k, n]) => typeof n === "number" && n > 0 && k.length <= 100)
				.slice(0, 50)
				.map(([k, n]) => [k, Math.floor(n as number)]),
		),
		// The folder it runs in, and what it said and did (an older helper sends neither).
		cwd: typeof l?.cwd === "string" ? l.cwd.slice(0, 1000) : "",
		events: cleanEvents(l?.events),
	};
}

/** What a helper says it found where (src/folders.ts), as far as it reads right. */
function cleanFound(v: unknown): Found[] {
	const ways = new Set(["set", "same", "home", "remote"]);
	return (Array.isArray(v) ? v : [])
		.filter((f): f is Found => !!f && typeof f === "object" && typeof f.slug === "string" && typeof f.folder === "string" && ways.has(f.how))
		.slice(0, 1000)
		.map((f) => ({ slug: f.slug.slice(0, 80), folder: f.folder.slice(0, 1000), how: f.how }));
}

/** A helper's remotes by project, as far as they read right. */
function cleanRemotes(v: unknown): Record<string, string> {
	if (!v || typeof v !== "object" || Array.isArray(v)) return {};
	return Object.fromEntries(
		Object.entries(v)
			.filter(([k, r]) => typeof r === "string" && k.length <= 80)
			.slice(0, 1000)
			.map(([k, r]) => [k, (r as string).slice(0, 500)]),
	);
}
