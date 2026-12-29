/**
 * `wb job run "what it is" -- <command…>`: runs a command on this computer as it would run anyway (its output on
 * this terminal, its exit code wb's), and reports it to the board as a job (jobs.ts): its start, a heartbeat every
 * HEARTBEAT_MS with the last line it printed (and the progress in that line, "37%" or "12/40"), and its end.
 *
 * The reports go to the board wherever it is: this computer's database (localReporter), or the cloud board while this
 * computer syncs (httpReporter, with this computer's token). Either way the command runs here, and a report that
 * fails never stops it: wb says so once on stderr and the command goes on.
 */
import { constants } from "node:os";
import { shellWord, type Db } from "./db";
import { jobRunArgs } from "./cliargs";
import { checkJobPurpose, cleanNote, endJob, parseEta, progressFrom, startJob, thisComputer, updateJob, type JobStart } from "./jobs";
import { cloudFetch, type SyncConfig } from "./sync";

/** How often a running command says it's alive: well inside the board's LOST_MINUTES. */
export const HEARTBEAT_MS = 30e3;
/** A report that takes longer than this is given up on (the next one tries again). */
const REPORT_MS = 10e3;

export const JOB_RUN_USAGE = 'usage: wb job run "what it is" [--project P] [--item wb-xxxx] [--eta 40m] -- <command…>';

/** Where a job's reports go. */
export type Reporter = {
	start(s: Omit<JobStart, "device">): number | Promise<number>;
	update(id: number, p: { progress?: number; note?: string }): unknown;
	end(id: number, e: { status?: string; exit_code: number; note?: string }): unknown;
};

/** This computer's board: straight into its database. */
export const localReporter = (db: Db): Reporter => ({
	start: (s) => startJob(db, { ...s, device: thisComputer() }).id,
	update: (id, p) => updateJob(db, id, p),
	end: (id, e) => endJob(db, id, e),
});

/** A board over HTTP (the cloud board, with this computer's token): the device is the token's. */
export const httpReporter = (cfg: Pick<SyncConfig, "url" | "token">): Reporter => ({
	start: async (s) => ((await (await cloudFetch(cfg, "/api/jobs", { method: "POST", body: JSON.stringify(s) })).json()) as { id: number }).id,
	update: (id, p) => cloudFetch(cfg, `/api/jobs/${id}`, { method: "PATCH", body: JSON.stringify(p) }),
	end: (id, e) => cloudFetch(cfg, `/api/jobs/${id}/end`, { method: "POST", body: JSON.stringify(e) }),
});

/**
 * `cwd` is where the command runs, on this computer. `folder` is that folder as the board knows it (toBoard), which
 * the job's report carries: on another computer's board it may be a path that doesn't exist here. It defaults to cwd.
 */
export type JobRun = { title: string; command: string[]; cwd: string; folder?: string; by: string; project?: string; item?: string; eta_minutes?: number };
type Sink = { write(chunk: Uint8Array): unknown };

/** Runs the command, reporting as it goes. Returns its exit code (128 + the signal's number when a signal ended it). */
export async function runJob(
	rep: Reporter,
	j: JobRun,
	o: { heartbeatMs?: number; drainMs?: number; stdout?: Sink; stderr?: Sink; warn?: (line: string) => void } = {},
): Promise<number> {
	const warn = o.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
	let warned = false;
	// A report never stops the work: it's tried, given up on after REPORT_MS, and the first failure is said once.
	const quietly = async <T>(what: () => T | Promise<T>): Promise<T | undefined> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				Promise.resolve().then(what),
				new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("no answer in 10 s")), REPORT_MS))),
			]);
		} catch (e) {
			if (!warned) warn(`wb: the board didn't take this job's report (${(e as Error).message}); the command runs on`);
			warned = true;
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	};
	const start = { title: j.title, project: j.project, item: j.item, eta_minutes: j.eta_minutes, command: j.command.map(shellWord).join(" "), by: j.by, cwd: j.folder ?? j.cwd };

	checkJobPurpose(j.title, j.command.join(" "));
	let child: ReturnType<typeof Bun.spawn<"inherit", "pipe", "pipe">>;
	try {
		child = Bun.spawn(j.command, { cwd: j.cwd, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
	} catch (e) {
		const why = `can't run ${j.command[0]}: ${(e as Error).message}`;
		warn(`wb: ${why}`);
		const id = await quietly(() => rep.start(start));
		if (id !== undefined) await quietly(() => rep.end(id, { status: "failed", exit_code: 127, note: why }));
		return 127;
	}
	// The command is already running: the board hears of it after, never before.
	const started = quietly(() => rep.start({ ...start, pid: child.pid }));

	// The last line it printed, from stdout or stderr: a progress bar redrawn with \r counts as a line.
	let last = "";
	let partial = "";
	const take = (text: string) => {
		const parts = (partial + text).split(/[\r\n]/);
		partial = (parts.pop() ?? "").slice(-4096);
		for (const p of parts) if (p.trim()) last = p;
	};
	const lastLine = () => cleanNote(partial.trim() ? partial : last);
	const tee = async (from: ReadableStream<Uint8Array>, to: Sink) => {
		const dec = new TextDecoder();
		for await (const chunk of from as unknown as AsyncIterable<Uint8Array>) {
			to.write(chunk);
			take(dec.decode(chunk, { stream: true }));
		}
	};
	const pumped = Promise.all([tee(child.stdout, o.stdout ?? process.stdout), tee(child.stderr, o.stderr ?? process.stderr)]);

	const beat = setInterval(async () => {
		const id = await started;
		if (id === undefined) return;
		const note = lastLine();
		const progress = progressFrom(note);
		await quietly(() => rep.update(id, { ...(note ? { note } : {}), ...(progress !== null ? { progress } : {}) }));
	}, o.heartbeatMs ?? HEARTBEAT_MS);

	// Ctrl-C at a terminal reaches the command too (it's in the same process group), so only a signal sent to wb
	// alone is passed on: SIGTERM always, SIGINT and SIGHUP when there's no terminal. Either way the job ends stopped.
	let stopped = false;
	const onSignal = (sig: NodeJS.Signals) => {
		stopped = true;
		if (sig === "SIGTERM" || !process.stdin.isTTY) child.kill(sig);
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	for (const s of signals) process.on(s, onSignal);
	try {
		await child.exited;
		// What it left running in the background (a server started with &) may hold its output open for good: once
		// the command has ended, its last words get a moment to come through, and the job ends with it.
		await Promise.race([pumped, Bun.sleep(o.drainMs ?? 1000)]);
	} finally {
		clearInterval(beat);
		for (const s of signals) process.off(s, onSignal);
	}
	const sig = child.signalCode as NodeJS.Signals | null;
	const code = child.exitCode ?? 128 + (sig ? (constants.signals[sig] ?? 0) : 0);
	const id = await started;
	if (id !== undefined) await quietly(() => rep.end(id, { ...(stopped ? { status: "stopped" } : {}), exit_code: code, note: lastLine() }));
	return code;
}

/** `wb job run …` from the whole command line (`argv` as typed after wb). Throws its usage when it isn't one. */
export function jobRunCommand(rep: Reporter, argv: string[], at: { cwd: string; folder?: string; by: string }): Promise<number> {
	const p = jobRunArgs(argv);
	const title = p?.args[2];
	if (!p || !title || p.args[0] !== "job" || p.args[1] !== "run") throw new Error(JOB_RUN_USAGE);
	const eta_minutes = p.o.eta ? parseEta(p.o.eta) : undefined;
	return runJob(rep, { title, command: p.command, cwd: at.cwd, folder: at.folder, by: at.by, project: p.o.project, item: p.o.item, eta_minutes });
}
