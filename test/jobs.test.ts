// Jobs (jobs.ts): long work on a computer, reported by `wb job run`, `wb job …`, the MCP tool `job` or the API.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { addItem, getItem, tidy } from "../src/db";
import {
	dbTime,
	endJob,
	getJob,
	jobsView,
	LOST_MINUTES,
	parseEta,
	parseProgress,
	progressFrom,
	startJob,
	thisComputer,
	updateJob,
	type Job,
	type JobsView,
} from "../src/jobs";
import { httpReporter, localReporter, runJob } from "../src/jobrun";
import { mcpHttp } from "../src/mcp";
import { freshDb } from "./helpers";

const db = freshDb();
const T0 = Date.parse("2026-12-10T10:00:00Z");
const min = 60e3;

describe("a job's life", () => {
	test("start, update and end, with every field the board shows", () => {
		const item = addItem(db, { project: "demo", title: "Ship the build" });
		const ref = getItem(db, item)!.ref;
		const j = startJob(db, { title: "  Release build ", device: "laptop", item: `wb-${ref}`, command: "make release", pid: 4242, by: "agent" }, T0);
		expect(j).toEqual({
			id: j.id,
			device: "laptop",
			project: "demo",
			item: { id: item, ref, title: "Ship the build" },
			title: "Release build",
			command: "make release",
			status: "running",
			started_at: "2026-12-10 10:00:00",
			ended_at: null,
			alive_at: "2026-12-10 10:00:00",
			progress: null,
			note: "",
			exit_code: null,
			by: "agent",
			eta_at: null,
			eta_from: "",
			quiet: 0,
			lost: false,
		});
		const u = updateJob(db, j.id, { progress: 40, note: "\x1b[32mlinking\x1b[0m\nstep 3" }, T0 + 4 * min);
		expect(u).toMatchObject({ progress: 0.4, note: "linking step 3", alive_at: "2026-12-10 10:04:00" });
		// An update with nothing in it still says it's alive.
		expect(updateJob(db, j.id, {}, T0 + 5 * min).alive_at).toBe("2026-12-10 10:05:00");
		expect(getJob(db, j.id, T0 + 6 * min)!.quiet).toBe(60);
		const e = endJob(db, j.id, { exit_code: 2, note: "x".repeat(400) }, T0 + 7 * min);
		expect(e).toMatchObject({ status: "failed", exit_code: 2, ended_at: "2026-12-10 10:07:00", eta_at: null, eta_from: "" });
		expect(e.note.length).toBe(300);
		// Ending an ended job, or a late heartbeat, changes nothing.
		expect(endJob(db, j.id, { status: "done" }, T0 + 8 * min)).toEqual(getJob(db, j.id, T0 + 8 * min)!);
		expect(updateJob(db, j.id, { progress: 0.9 }, T0 + 8 * min).progress).toBe(0.4);
		expect(endJob(db, startJob(db, { title: "ok", device: "laptop" }).id).status).toBe("done");
		expect(endJob(db, startJob(db, { title: "ctrl-c", device: "laptop" }).id, { status: "stopped", exit_code: 130 }).status).toBe("stopped");
	});

	test("what's refused: no title, an unknown project or item, nonsense progress, a bad status", () => {
		expect(() => startJob(db, { title: " ", device: "x" })).toThrow("needs a title");
		expect(() => startJob(db, { title: "a", device: "x", project: "nope" })).toThrow('no project "nope"');
		expect(() => startJob(db, { title: "a", device: "x", item: "wb-zzzz" })).toThrow("no item");
		const j = startJob(db, { title: "a", device: "x" });
		for (const bad of [-1, 101, "lots", Number.NaN]) expect(() => updateJob(db, j.id, { progress: bad })).toThrow("progress is");
		expect(() => endJob(db, j.id, { status: "exploded" })).toThrow("done, failed or stopped");
		expect(() => updateJob(db, 99999, {})).toThrow("no job 99999");
		endJob(db, j.id);
	});

	test("the project comes from the item, else the folder it runs in", () => {
		expect(startJob(db, { title: "in a sub-folder", device: "x", cwd: "/tmp/demo/app" }).project).toBe("demo");
		expect(startJob(db, { title: "elsewhere", device: "x", cwd: "/somewhere/else" }).project).toBe("");
	});
});

describe("when it should end", () => {
	const d = freshDb();
	test("given by the reporter wins", () => {
		const j = startJob(d, { title: "Train", device: "gpu", eta_minutes: 90 }, T0);
		expect(j).toMatchObject({ eta_at: "2026-12-10 11:30:00", eta_from: "given" });
		expect(updateJob(d, j.id, { progress: 0.5 }, T0 + 10 * min)).toMatchObject({ eta_at: "2026-12-10 11:30:00", eta_from: "given" });
		expect(updateJob(d, j.id, { eta_minutes: "20m" }, T0 + 10 * min)).toMatchObject({ eta_at: "2026-12-10 10:30:00", eta_from: "given" });
	});
	test("from progress: started + elapsed / progress, once there is some", () => {
		const j = startJob(d, { title: "Bake", device: "gpu" }, T0);
		expect(updateJob(d, j.id, { progress: 0.01 }, T0 + min).eta_from).toBe("");
		// A quarter done in 10 minutes: 40 in all.
		expect(updateJob(d, j.id, { progress: 25 }, T0 + 10 * min)).toMatchObject({ eta_at: "2026-12-10 10:40:00", eta_from: "progress" });
	});
	test("from history: the median of the last 3 done runs with the same title, device and project", () => {
		// One a night, in this order.
		let night = 10;
		const past = (minutes: number, status = "done", device = "gpu") => {
			const at = T0 - night-- * 24 * 3600e3;
			endJob(d, startJob(d, { title: "Nightly", device }, at).id, { status }, at + minutes * min);
		};
		past(100); // older than the last three: left out
		past(10);
		past(30);
		past(999, "failed");
		past(5, "done", "other computer");
		past(20);
		const j = startJob(d, { title: "Nightly", device: "gpu" }, T0);
		expect(getJob(d, j.id, T0 + min)).toMatchObject({ eta_at: "2026-12-10 10:20:00", eta_from: "history" });
		expect(startJob(d, { title: "Nightly", device: "new box" }, T0)).toMatchObject({ eta_at: null, eta_from: "" });
	});
});

describe("the view", () => {
	test(`a running job with no word for ${LOST_MINUTES} minutes is lost, still running`, () => {
		const d = freshDb();
		const j = startJob(d, { title: "Quiet", device: "a" }, T0);
		expect(getJob(d, j.id, T0 + LOST_MINUTES * min)!.lost).toBe(false);
		const later = getJob(d, j.id, T0 + LOST_MINUTES * min + 1000)!;
		expect(later).toMatchObject({ lost: true, status: "running", quiet: LOST_MINUTES * 60 + 1 });
		expect(getJob(d, endJob(d, j.id, {}, T0 + 20 * min).id, T0 + 60 * min)!.lost).toBe(false);
	});

	test("per device: those running something first, then by name; running newest first, then what finished since", () => {
		const d = freshDb();
		const at = (h: number) => T0 + h * 3600e3;
		const done = (title: string, device: string, started: number, ended: number) => endJob(d, startJob(d, { title, device }, started).id, {}, ended);
		done("old", "alpha", at(-30), at(-29));
		done("a1", "alpha", at(-3), at(-2));
		done("a2", "alpha", at(-2), at(-1));
		done("z1", "zulu", at(-5), at(-4));
		startJob(d, { title: "m-early", device: "mike" }, at(-2));
		startJob(d, { title: "m-late", device: "mike" }, at(-1));
		startJob(d, { title: "b-run", device: "bravo" }, at(-1));
		const v = jobsView(d, { now: at(0) });
		const names = (js: Job[]) => js.map((j) => j.title);
		expect(v.counts).toEqual({ running: 3 });
		expect(v.devices.map((x) => x.device)).toEqual(["bravo", "mike", "alpha", "zulu"]);
		expect(names(v.devices[1].running)).toEqual(["m-late", "m-early"]);
		expect(names(v.devices[2].recent)).toEqual(["a2", "a1"]);
		// since moves the window; recent caps each device.
		expect(names(jobsView(d, { now: at(0), since: new Date(at(-100)).toISOString() }).devices.find((x) => x.device === "alpha")!.recent)).toEqual(["a2", "a1", "old"]);
		expect(jobsView(d, { now: at(0), since: dbTime(at(-100)), recent: 1 }).devices.find((x) => x.device === "alpha")!.recent).toHaveLength(1);
		expect(() => jobsView(d, { since: "yesterday-ish" })).toThrow("since is a time");
	});

	test("finished jobs older than 14 days go with the daily tidy; running ones never", () => {
		const d = freshDb();
		const old = startJob(d, { title: "old", device: "a" });
		endJob(d, old.id);
		d.query("UPDATE jobs SET ended_at = datetime('now', '-15 days') WHERE id = ?").run(old.id);
		const fresh = endJob(d, startJob(d, { title: "fresh", device: "a" }).id);
		const running = startJob(d, { title: "still", device: "a" });
		d.query("UPDATE jobs SET started_at = datetime('now', '-30 days') WHERE id = ?").run(running.id);
		expect(tidy(d).jobs).toBe(1);
		expect([getJob(d, old.id), !!getJob(d, fresh.id), !!getJob(d, running.id)]).toEqual([null, true, true]);
	});
});

describe("reading what a reporter says", () => {
	test("--eta", () => {
		expect([parseEta("40m"), parseEta("2h"), parseEta("90s"), parseEta("1h30m"), parseEta("15"), parseEta("1.5h")]).toEqual([40, 120, 1.5, 90, 15, 90]);
		for (const bad of ["", "0m", "soon", "h", "-5m", "40x"]) expect(() => parseEta(bad)).toThrow("--eta takes");
	});
	test("progress: a fraction up to 1, a percentage above", () => {
		expect([parseProgress(0.4), parseProgress(1), parseProgress(40), parseProgress("37%"), parseProgress("100")]).toEqual([0.4, 1, 0.4, 0.37, 1]);
	});
	test("progress from a line of output", () => {
		expect(progressFrom("Compiling 37%")).toBe(0.37);
		expect(progressFrom("epoch 12/40 loss 0.31")).toBe(0.3);
		expect(progressFrom("[####    ] 50 % (3/4)")).toBe(0.5);
		expect(progressFrom("saved to out/2026/12")).toBe(null);
		expect(progressFrom("40/12 isn't progress")).toBe(null);
		expect(progressFrom("nothing here")).toBe(null);
	});
});

describe("the MCP tool", () => {
	const mdb = freshDb();
	let n = 1;
	const call = async (args: Record<string, unknown>) => {
		const req = new Request("http://localhost:4401/mcp?project=demo", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:4401", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: n++, method: "tools/call", params: { name: "job", arguments: args } }),
		});
		const r = ((await (await mcpHttp(req, mdb, { loopback: true })).json()) as any).result;
		return { text: r.content[0].text as string, job: r.structuredContent?.job as Job, error: r.isError as boolean };
	};
	test("start, update, finish; on this computer, in the server's project", async () => {
		const s = await call({ action: "start", title: "Index the corpus", eta_minutes: 30 });
		expect(s.error).toBe(false);
		expect(s.job).toMatchObject({ device: thisComputer(), project: "demo", by: "agent", eta_from: "given" });
		expect((await call({ action: "update", id: s.job.id, progress: 0.5, note: "half" })).job).toMatchObject({ progress: 0.5, note: "half" });
		expect((await call({ action: "finish", id: s.job.id, exit_code: 1 })).job).toMatchObject({ status: "failed", exit_code: 1 });
		expect((await call({ action: "update" })).error).toBe(true);
	});
});

describe("running a command", () => {
	const d = freshDb();
	const sink = { write: () => {} };
	const spy = () => {
		const calls: [string, unknown][] = [];
		const rep = localReporter(d);
		return {
			calls,
			rep: {
				start: (x: Parameters<typeof rep.start>[0]) => (calls.push(["start", x]), rep.start(x)),
				update: (id: number, x: Parameters<typeof rep.update>[1]) => (calls.push(["update", x]), rep.update(id, x)),
				end: (id: number, x: Parameters<typeof rep.end>[1]) => (calls.push(["end", x]), rep.end(id, x)),
			},
		};
	};
	test("a heartbeat carries the last line and the progress in it", async () => {
		const s = spy();
		const code = await runJob(s.rep, { title: "Beats", command: ["sh", "-c", "printf 'step 3/4\\r'; sleep 0.4; echo finished"], cwd: "/tmp", by: "agent" }, { heartbeatMs: 100, stdout: sink, stderr: sink });
		expect(code).toBe(0);
		expect(s.calls.find(([k]) => k === "update")).toEqual(["update", { note: "step 3/4", progress: 0.75 }]);
		expect(s.calls.at(-1)).toEqual(["end", { exit_code: 0, note: "finished" }]);
	});
	test("a command that leaves something running in the background ends when it does", async () => {
		const s = spy();
		const t = Date.now();
		const code = await runJob(s.rep, { title: "Bg", command: ["sh", "-c", "(sleep 3 &); echo started"], cwd: "/tmp", by: "agent" }, { drainMs: 200, stdout: sink, stderr: sink });
		expect(code).toBe(0);
		expect(Date.now() - t).toBeLessThan(2000);
		expect(s.calls.at(-1)).toEqual(["end", { exit_code: 0, note: "started" }]);
	});
	test("it runs in this computer's folder and tells the board the board's path for it", async () => {
		const s = spy();
		const here = realpathSync(mkdtempSync(join(process.env.WB_TEST_DIR!, "here-")));
		const onBoard = "/home/someone-else/Projects/demo"; // another computer's path: it doesn't exist here
		const code = await runJob(s.rep, { title: "Where", command: ["pwd"], cwd: here, folder: onBoard, by: "agent" }, { stdout: sink, stderr: sink });
		expect(code).toBe(0);
		expect(s.calls[0]).toEqual(["start", expect.objectContaining({ cwd: onBoard })]);
		expect(s.calls.at(-1)).toEqual(["end", { exit_code: 0, note: here }]);
	});
	test("a SIGTERM to wb goes on to the command, and the job ends stopped", async () => {
		const s = spy();
		const running = runJob(s.rep, { title: "Long", command: ["sleep", "5"], cwd: "/tmp", by: "agent" }, { stdout: sink, stderr: sink });
		await Bun.sleep(150);
		process.emit("SIGTERM", "SIGTERM");
		expect(await running).toBe(143);
		expect(s.calls.at(-1)).toEqual(["end", { status: "stopped", exit_code: 143, note: "" }]);
		expect(jobsView(d).devices[0].recent[0]).toMatchObject({ title: "Long", status: "stopped", exit_code: 143 });
	});
});

/** `wb` and the board as processes, on their own throwaway database and port. */
describe("wb job run and the routes", () => {
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "jobs-"));
	const PORT = Number(process.env.WB_PORT) + 90;
	const BASE = `http://127.0.0.1:${PORT}`;
	const env = {
		...process.env,
		WB_DB: join(dir, "workbench.db"),
		WB_BACKUPS: join(dir, "backups"),
		WB_PORT: String(PORT),
		HOME: join(dir, "home"),
		XDG_RUNTIME_DIR: join(dir, "run"),
		XDG_CONFIG_HOME: join(dir, "config"),
		WB_AUTHOR: "agent",
	};
	const root = join(import.meta.dir, "..", "src");
	let server: ReturnType<typeof Bun.spawn>;
	beforeAll(async () => {
		mkdirSync(env.HOME, { recursive: true });
		mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
		server = Bun.spawn(["bun", join(root, "server.ts")], { cwd: dir, env, stdout: "ignore", stderr: "ignore" });
		for (let i = 0; i < 100; i++) {
			try {
				if ((await fetch(`${BASE}/api/ping`)).ok) return;
			} catch {}
			await Bun.sleep(100);
		}
		throw new Error("the test server didn't start");
	}, 15_000);
	afterAll(() => server?.kill());

	const send = (path: string, method: string, body: unknown) =>
		fetch(BASE + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

	test("wb job run: the command's output as usual, the job ends failed with its code and last line, and wb exits with it", async () => {
		const p = Bun.spawn(["bun", join(root, "wb.ts"), "job", "run", "Two steps", "--eta", "1m", "--", "sh", "-c", "echo 1/2; sleep 0.3; echo 2/2; exit 3"], {
			cwd: dir,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		expect(code).toBe(3);
		expect(out).toBe("1/2\n2/2\n");
		expect(err).toBe("");
		const v = (await (await fetch(`${BASE}/api/jobs`)).json()) as JobsView;
		const j = v.devices.flatMap((x) => x.recent).find((x) => x.title === "Two steps")!;
		expect(j).toMatchObject({ device: thisComputer(), status: "failed", exit_code: 3, note: "2/2", by: "agent", command: "sh -c 'echo 1/2; sleep 0.3; echo 2/2; exit 3'" });
	}, 15_000);

	test("the routes: start, a heartbeat, the end; refused without JSON; the poll gets 304", async () => {
		const made = await send("/api/jobs", "POST", { title: "Game build", project: "", command: "godot --export", eta_minutes: 20, pid: 77, device: "workstation", by: "kostas" });
		expect(made.status).toBe(201);
		const j = (await made.json()) as Job;
		expect(j).toMatchObject({ device: "workstation", status: "running", eta_from: "given", by: "kostas", command: "godot --export" });
		expect(((await (await send(`/api/jobs/${j.id}`, "PATCH", { progress: 60, note: "textures" })).json()) as Job).progress).toBe(0.6);
		expect((await send(`/api/jobs/${j.id}`, "PATCH", { progress: 300 })).status).toBe(400);
		expect((await send("/api/jobs", "POST", { title: "" })).status).toBe(400);
		expect((await fetch(`${BASE}/api/jobs`, { method: "POST", body: JSON.stringify({ title: "form" }), headers: { "content-type": "text/plain" } })).status).toBe(415);
		const first = await fetch(`${BASE}/api/jobs`);
		const v = (await first.json()) as JobsView;
		expect(v.devices[0]).toMatchObject({ device: "workstation", running: [{ id: j.id, progress: 0.6, note: "textures" }] });
		expect(v.counts.running).toBe(1);
		const ended = (await (await send(`/api/jobs/${j.id}/end`, "POST", { exit_code: 0 })).json()) as Job;
		expect(ended).toMatchObject({ status: "done", exit_code: 0, note: "textures" });
		expect(((await (await send(`/api/jobs/${j.id}/end`, "POST", { status: "failed" })).json()) as Job).status).toBe("done");
		// Nothing running: the answer stays the same until something changes (a finished job's quiet stays 0), so a poll gets 304.
		const again = await fetch(`${BASE}/api/jobs`);
		expect((await fetch(`${BASE}/api/jobs`, { headers: { "if-none-match": again.headers.get("etag")! } })).status).toBe(304);
	});

	test("the HTTP reporter (what wb uses with the cloud board): the device is the board's to say, the work goes on when it can't be reached", async () => {
		const sink = { write: () => {} };
		const code = await runJob(httpReporter({ url: BASE, token: "unused here" }), { title: "Over HTTP", command: ["sh", "-c", "echo 45%; exit 0"], cwd: dir, by: "agent" }, { stdout: sink, stderr: sink });
		expect(code).toBe(0);
		const v = (await (await fetch(`${BASE}/api/jobs`)).json()) as JobsView;
		expect(v.devices.flatMap((x) => x.recent).find((x) => x.title === "Over HTTP")).toMatchObject({ device: thisComputer(), status: "done", note: "45%" });
		const said: string[] = [];
		const offline = await runJob(httpReporter({ url: "http://127.0.0.1:9", token: "x" }), { title: "Nobody listens", command: ["sh", "-c", "exit 4"], cwd: dir, by: "agent" }, { stdout: sink, stderr: sink, warn: (l) => said.push(l) });
		expect(offline).toBe(4);
		expect(said).toHaveLength(1);
		expect(said[0]).toContain("the board didn't take this job's report");
	});

	test("wb job start, update, done and wb jobs", async () => {
		const wb = async (...args: string[]) => {
			const p = Bun.spawn(["bun", join(root, "wb.ts"), ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
			return { out, err, code };
		};
		const started = await wb("job", "start", "Fine-tune", "--eta", "1h30m", "--pid", "999");
		expect(started.code).toBe(0);
		const id = started.out.trim();
		expect(id).toMatch(/^\d+$/);
		expect((await wb("job", "update", id, "--progress", "25", "--note", "epoch 1/4")).out).toContain("25%");
		const list = await wb("jobs");
		expect(list.out).toContain(`#${id} Fine-tune`);
		expect(list.out).toContain("(as given)");
		expect(list.out).toContain("epoch 1/4");
		expect((await wb("job", "done", id, "--failed", "out of memory")).out).toContain("failed");
		expect(((await (await fetch(`${BASE}/api/jobs/${id}`)).json()) as Job).note).toBe("out of memory");
		expect((await wb("job", "update", "nope")).code).toBe(1);
		expect((await wb("job", "run", "No command")).err).toContain("usage: wb job run");
		expect((await wb("job", "start", "x", "--eta", "soon")).err).toContain("--eta takes");
	});
});

test("standalone services stay out of Jobs while finite builds and tests qualify", () => {
	const d = freshDb();
	for (const command of ["bash -lc 'timeout 1d python3 -m http.server 8080'", "python3 -m http.server 8000", "npm run dev", "npx vite preview", "bun test --watch", "/usr/bin/vite --host"]) {
		expect(() => startJob(d, { device: "local", title: "Editor", command })).toThrow("finite work");
	}
	expect(() => startJob(d, { device: "local", title: "Set up a live local server" })).toThrow("finite work");
	for (const command of ["vite build", "bun test server", "npm run build"]) startJob(d, { device: "local", title: "Verify server", command });
	expect(jobsView(d).counts.running).toBe(3);
});

test("a day without reports hides a job until it reports again, regardless of runtime", () => {
	const d = freshDb();
	const j = startJob(d, { device: "local", title: "Training" }, T0);
	const now = T0 + 1440 * min;
	expect(jobsView(d, { now: now - min }).counts.running).toBe(1);
	expect(jobsView(d, { now }).devices).toEqual([]);
	updateJob(d, j.id, {}, now);
	expect(jobsView(d, { now }).counts.running).toBe(1);
});
