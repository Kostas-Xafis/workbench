/** One writer per task. The attempt survives a quiet period. An explicit handoff ends it. */
import { memberWrote } from "./dispatch";
import { getItem, getProject, listItems, updateItem, type Db, type Item, type ItemPatch } from "./db";
import { takenRefusal } from "./take";
import { OWNER_ID } from "./people";
import { providerName } from "./session";
import { listRulings } from "./rulings";

export function createClaims(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS work_attempts (
		attempt TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		person TEXT NOT NULL, provider TEXT NOT NULL, session TEXT NOT NULL, device TEXT NOT NULL,
		run_id INTEGER, started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT
	)`);
	const columns = db.query("PRAGMA table_info(work_attempts)").all() as { name: string }[];
	if (!columns.some(c => c.name === "folder")) db.run("ALTER TABLE work_attempts ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
	db.run("CREATE UNIQUE INDEX IF NOT EXISTS active_attempt ON work_attempts(item_id) WHERE ended_at IS NULL");
}
export type Identity = { folder?: string; board?: boolean; session?: string; provider?: string; device?: string; person?: string; run?: number; attempt?: string; version?: number };
type Attempt = { attempt: string; person: string; provider: string; session: string; device: string; run_id: number | null };
const active = (db: Db, id: number) => db.query("SELECT * FROM work_attempts WHERE item_id = ? AND ended_at IS NULL AND (run_id IS NULL OR run_id IN (SELECT id FROM runs WHERE ended_at IS NULL))").get(id) as Attempt | null;
const running = (db: Db, id: number) =>
	db.query("SELECT id, person, provider, session, computer, cwd, kind, status FROM runs WHERE item_id = ? AND ended_at IS NULL").get(id) as
		{ id: number; person: string; provider: string; session: string; computer: string; cwd: string; kind: string; status: string } | null;

export function releaseAttempt(db: Db, id: number) {
	db.query("UPDATE work_attempts SET ended_at = datetime('now') WHERE item_id = ? AND ended_at IS NULL").run(id);
}

export function checkVersion(i: Item, version?: number) {
	if (version !== undefined && version !== i.version) throw new Error(`wb-${i.ref} changed (version ${i.version}). Read it again before retrying.`);
}

function mine(a: Attempt, who: Identity) {
	if (a.run_id) return a.run_id === who.run && (!who.person || who.person === a.person);
	if (a.person !== (who.person || OWNER_ID)) return false;
	if (who.attempt) return who.attempt === a.attempt;
	if (who.board) return a.provider === "board";
	return !!a.session && a.session === who.session && a.provider === providerName(who.provider);
}
function held(i: Item, a: Attempt) {
	return `wb-${i.ref} is held by ${a.provider}${a.device ? " on " + a.device : ""}. Read the latest update or request a handoff before starting.`;
}

/** Used inside the same transaction as the write, including link changes. */
export function guardWrite(db: Db, id: number, who: Identity, status?: string) {
	const i = getItem(db, id);
	if (!i) throw new Error("No such item");
	checkVersion(i, who.version);
	const run = running(db, id);
	if (run && ((who.person && run.person !== who.person) || run.id !== who.run || run.kind !== "run" || run.status === "stopped"))
		throw new Error(`wb-${i.ref} has a live or stopping run. Wait for it to finish.`);
	const a = active(db, id);
	if (a && !mine(a, who)) throw new Error(held(i, a));
	if (who.attempt && (!a || who.attempt !== a.attempt)) throw new Error("That attempt has ended. Read the current task before retrying.");
	if (who.run && !run && db.query("SELECT 1 FROM runs WHERE id = ? AND item_id = ?").get(who.run, id))
		throw new Error("That run has ended. Read the task again.");
	if (!a && !run && who.session && status && status !== "doing" &&
		db.query("SELECT 1 FROM work_attempts WHERE item_id = ? AND session = ? AND provider = ? AND ended_at IS NOT NULL").get(id, who.session, providerName(who.provider)))
		throw new Error("That assignment has ended. Claim the task again before changing its status.");
	const no = takenRefusal(db, i, run?.person ?? who.person ?? OWNER_ID);
	if (no) throw new Error(no);
	if (i.needs_review && status && status !== "waiting" && status !== "dropped") throw new Error("An answer was withdrawn. Review the decision before continuing.");
	if (i.waiting_on && status && status !== "waiting" && status !== "dropped")
		throw new Error(`wb-${i.ref} still waits on ${i.waits_on.map((b) => "wb-" + b.ref).join(", ")}. Resolve the blockers first.`);
	if (status && ["done", "dropped"].includes(i.status) && status !== i.status)
		throw new Error(`wb-${i.ref} is ${i.status}. Reopen it explicitly on the board.`);
	return i;
}

/** Common eligibility for suggested work, automatic dispatch and external agents. */
export function unavailable(db: Db, i: Item, person = OWNER_ID): string | undefined {
	if (i.status !== "todo" || i.owner !== "agent" || i.kind === "idea") return "Choose an agent task in to-do.";
	if (i.needs_review) return "An answer was withdrawn. Review the task first.";
	if (i.waiting_on) return "Resolve the blockers first.";
	if (getProject(db, i.project)?.archived_at) return "Reopen the project first.";
	if (running(db, i.id)) return "An agent is already working on it.";
	const a = active(db, i.id);
	if (a) return held(i, a);
	return takenRefusal(db, i, person);
}
export function nextTask(db: Db, project: string, who: Identity = {}) {
	const items = listItems(db, { project, owner: "agent", status: ["todo"] });
	return items.find((i) => !unavailable(db, i, who.person) && !heldForRetry(db, i.id) && !memberWrote(db, i.id));
}

export function heldForRetry(db: Db, id: number) {
	const last = db.query("SELECT status, incomplete FROM runs WHERE item_id = ? AND kind = 'run' ORDER BY id DESC LIMIT 1").get(id) as { status: string; incomplete: number } | null;
	return !!last && (last.status === "stopped" || last.status === "failed" || !!last.incomplete)
		&& !db.query("SELECT 1 FROM resume_requests WHERE item_id = ? AND state = 'pending'").get(id);
}

function record(db: Db, id: number, who: Identity) {
	releaseAttempt(db, id);
	const attempt = crypto.randomUUID();
	const folder = who.folder || (db.query("SELECT p.path FROM projects p JOIN items i ON p.slug = i.project WHERE i.id = ?").get(id) as {path:string} | null)?.path || "";
	db.query("INSERT INTO work_attempts(attempt, item_id, person, provider, session, device, run_id, folder) VALUES (?,?,?,?,?,?,?,?)")
		.run(attempt, id, who.person || OWNER_ID, who.board ? "board" : providerName(who.provider), who.session ?? "", who.device ?? "", who.run ?? null, folder);
	db.query("UPDATE resume_requests SET state = 'claimed', attempt = ? WHERE item_id = ? AND state = 'pending'").run(attempt, id);
	return attempt;
}

/** Run check, INSERT and bind share one immediate transaction, with no external process call inside. */
export function reserveRun(db: Db, id: number, kind: string, continues?: number, request?: number) {
	const i = getItem(db, id);
	if (!i || running(db, id)) throw new Error("Another run already reserved this task.");
	if (kind !== "run") return;
	if (getProject(db, i.project)?.archived_at) throw new Error("Reopen the project first.");
	if (i.needs_review) throw new Error("An answer was withdrawn. Review the task first.");
	if (i.waiting_on) throw new Error("The task is blocked. Resolve its dependencies first.");
	if (request !== undefined && !db.query("SELECT 1 FROM resume_requests WHERE id = ? AND item_id = ? AND state = 'pending'").get(request, id))
		throw new Error("This handoff was already claimed or withdrawn.");
	if (!continues && (i.owner !== "agent" || i.kind === "idea" || i.status === "done" || i.status === "dropped"))
		throw new Error("The task is no longer available.");
	const a = active(db, id);
	if (a) throw new Error(held(i, a));
}
export function bindRun(db: Db, id: number, run: number, kind: string) {
	if (kind !== "run") return;
	const r = running(db, id)!;
	record(db, id, { run, folder: r.cwd, person: r.person, provider: r.provider, device: r.computer, session: r.session });
}

/** External agents and the board's own runner use the same named start. */
export function claim(db: Db, target: number | string, who: Identity, patch: ItemPatch = {}, by = "agent") {
	return db.transaction(() => {
		// Lost response to "next" — return the assignment the same caller already owns.
		const existing = typeof target === "string" && (who.attempt || who.session || who.run)
			? (db.query(`SELECT a.* FROM work_attempts a JOIN items i ON i.id = a.item_id
				WHERE i.project = ? AND a.ended_at IS NULL ORDER BY a.rowid DESC`).all(target) as (Attempt & {item_id: number})[])
				.find(a => mine(a, who)) : undefined;
		const id = typeof target === "number" ? target : existing?.item_id ?? nextTask(db, target, who)?.id;
		if (id == null) throw new Error("No eligible task. Check blockers or held attempts.");
		const run = running(db, id);
		const a = active(db, id);
		const current = getItem(db, id);
		const retry = a && mine(a, who) && current?.status === "doing" &&
			Object.entries(patch).every(([key, value]) => current[key as keyof Item] === value);
		const i = guardWrite(db, id, retry ? { ...who, version: undefined } : who, "doing");
		if (retry) return { id, attempt: a.attempt, brief: handoff(db, id) };
		if (i.owner !== "agent" || i.kind === "idea" || i.status === "waiting") throw new Error(`wb-${i.ref} is ${i.status}. Choose an available agent task.`);
		if (!a && !run) {
			const no = unavailable(db, i, who.person);
			if (no) throw new Error(`wb-${i.ref}: ${no}`);
		}
		const attempt = a?.attempt ?? record(db, id, { ...who, run: run?.id });
		const session = run?.session || (a ? a.session : who.session) || "";
		const provider = who.board ? "board" : providerName(run?.provider || a?.provider || who.provider);
		const device = run?.computer || a?.device || who.device || "";
		if (/[\r\n]/.test(session) || session.length > 120 || device.length > 120) throw new Error("Invalid session or device.");
		db.query("UPDATE items SET session_provider = ?, session_device = ?, alive_at = datetime('now') WHERE id = ?").run(provider, device, id);
		updateItem(db, id, { ...patch, status: "doing", session }, by);
		return { id, attempt, brief: handoff(db, id) };
	}).immediate();
}

export function handoff(db: Db, id: number) {
	const i = getItem(db, id)!;
	const notes = i.notes.filter((n) => n.text !== "created" && !/^(status|branch|session):|^body edited/.test(n.text));
	const goal = i.goal_id ? db.query("SELECT title,substr(body,1,640) AS body FROM goals WHERE id = ?").get(i.goal_id) : null;
	const rulings = listRulings(db, { project: i.project }).filter((r) => !r.drafted);
	const decisions = db.query(`SELECT answer FROM item_resolutions WHERE item_id = ? AND revoked_at IS NULL
		AND outcome = 'answered' ORDER BY id DESC LIMIT 3`).all(id) as {answer:string}[];
	return {
		ref: "wb-" + i.ref, version: i.version, objective: i.title, brief: i.body.slice(0, 1800),
		goal, decisions: decisions.map(d => d.answer), answer: i.answer || undefined, answer_source: i.answer_source || undefined, acceptance: i.acceptance || "See the brief. Report what you checked and any remaining risk.",
		rulings: rulings.slice(0, 6).map((r) => r.text.slice(0, 300)), more_rulings: Math.max(0, rulings.length - 6),
		blockers: i.waits_on.map((b) => "wb-" + b.ref), branch: i.branch, revision: i.revision, merge_target: i.merge_target, verification: i.verification, remaining: i.remaining,
		latest: notes.slice(-3).map((n) => ({ by: n.author, text: n.text.slice(0, 480) })),
		evidence: i.images.slice(-4).map(({ id, caption }) => ({ id, caption })),
		next: i.waiting_on ? "Resolve blockers" : i.remaining || (i.status === "done" ? "Check delivery" : "Work through the acceptance checks"),
	};
}
