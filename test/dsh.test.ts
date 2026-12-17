// The board's DeepSeek Harness runner (src/dsh.ts, `wb dsh`) and the board starting a DSH agent.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem } from "../src/db";
import {
	continueRun,
	getRun,
	isSession,
	pollRuns,
	resumeCommand,
	runChoices,
	runEvents,
	runLine,
	startRun,
	testCommand,
	type From,
} from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { freshDb } from "./helpers";

const wbScript = join(import.meta.dir, "..", "src", "wb.ts");
const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "dsh-"));
const folder = join(dir, "repo");
mkdirSync(folder);
const argsFile = join(dir, "args");
const promptFile = join(dir, "prompt");
const session = "session-11111111-2222-3333-4444-555555555555";
const fake = join(dir, "fake-dsh");
writeFileSync(
	fake,
	`#!/usr/bin/env bash
case "$1" in
  --version) echo "9.9.9 (Fake DSH)"; exit 0;;
esac
printf '%s\\n' "$@" > "$FAKE_DSH_ARGS"
cat > "$FAKE_DSH_PROMPT"
sid="${session}"
prev=""
for a in "$@"; do [ "$prev" = "--session-id" ] && sid="$a"; prev="$a"; done
echo '{"type":"session","sessionId":"'"$sid"'","cwd":"'"$PWD"'"}'
echo '{"type":"status","phase":"turn_start","turn":1}'
echo '{"type":"thinking","text":"thinking"}'
echo '{"type":"text","text":"Looking at it."}'
echo '{"type":"tool_call","callId":"c1","tool":"bash","input":{"command":"git status"}}'
echo '{"type":"tool_result","callId":"c1","status":"completed","result":"clean"}'
if [ -n "$FAKE_DSH_FAIL" ]; then
  echo '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"it broke"}}}'
  echo '{"type":"final","sessionId":"'"$sid"'","reason":{"kind":"error","error":{"message":"it broke"}},"text":""}'
  exit 1
fi
echo '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}'
echo '{"type":"final","sessionId":"'"$sid"'","reason":{"kind":"completed"},"text":"All done."}'
`,
);
chmodSync(fake, 0o755);
const wb = join(dir, "wb");
writeFileSync(wb, `#!/usr/bin/env bash\nexec '${process.execPath}' '${wbScript}' "$@"\n`);
chmodSync(wb, 0o755);
const dshCmd = `${wb} dsh --session-id new`;

const before = { WB_DSH: process.env.WB_DSH, WB_PROMPT: process.env.WB_PROMPT, WB_SESSION: process.env.WB_SESSION };
process.env.WB_DSH = fake;
process.env.FAKE_DSH_ARGS = argsFile;
process.env.FAKE_DSH_PROMPT = promptFile;
afterAll(() => {
	for (const [k, v] of Object.entries(before)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	delete process.env.FAKE_DSH_ARGS;
	delete process.env.FAKE_DSH_PROMPT;
});

const db = freshDb();
addProject(db, { slug: "repo", name: "Repo", path: folder });
const here: From = { where: "local", label: "this computer" };

async function ended(id: number) {
	for (let n = 0; n < 300; n++) {
		pollRuns(db);
		const r = getRun(db, id)!;
		if (r.ended_at) return r;
		await Bun.sleep(50);
	}
	throw new Error(`run #${id} didn't end`);
}

describe("wb dsh", () => {
	test("the continue command goes after wb dsh, not between wb and dsh", () => {
		expect(resumeCommand(dshCmd)).toBe(`${wb} dsh --resume "$WB_RESUME"`);
		expect(resumeCommand("wb dsh --session-id new -w")).toBe('wb dsh --resume "$WB_RESUME"');
		expect(resumeCommand('wb dsh --session-id "$WB_SESSION" -w')).toBe('wb dsh --resume "$WB_RESUME"');
	});

	test("runs DSH headless, restores the saved sign-in, adds the board's MCP server, and translates its events", async () => {
		const out = Bun.spawnSync(["bun", wbScript, "dsh", "--session-id", "00000000-0000-0000-0000-000000000000"], {
			cwd: dir,
			env: { ...process.env, WB_PROMPT: "Do the thing", WB_SESSION: "00000000-0000-0000-0000-000000000000", WB_RUN: "5", WB_ITEM: "wb-abc" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(out.exitCode).toBe(0);
		const lines = out.stdout.toString().trim().split("\n").map((l) => JSON.parse(l));
		expect(lines.map((l) => l.type)).toEqual(["system", "assistant", "assistant", "user", "result"]);
		expect(lines[0].session_id).toBe(session);
		expect(lines[1].message.content[0].text).toBe("Looking at it.");
		expect(lines[2].message.content[0]).toMatchObject({ type: "tool_use", name: "Bash", input: { command: "git status" } });
		expect(lines[3].message.content[0]).toMatchObject({ type: "tool_result", is_error: false });
		expect(lines[4]).toMatchObject({ is_error: false, result: "All done.", session_id: session });
		const args = readFileSync(argsFile, "utf8");
		expect(args).toContain("--profile\nheadless\n");
		expect(args).toContain("--json");
		expect(args).not.toContain("--session-id\n00000000");
		const patch = args.split("\n")[args.split("\n").indexOf("--patch") + 1];
		expect(existsSync(patch)).toBe(false); // removed with the run
		expect(readFileSync(promptFile, "utf8")).toBe("Do the thing");
	});

	test("-w makes a worktree of its own and the agent runs there", async () => {
		const work = join(dir, "git-repo");
		mkdirSync(work);
		const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: work, stdout: "pipe", stderr: "pipe" });
		git(["init", "-q"]);
		git(["config", "user.email", "t@t"]);
		git(["config", "user.name", "t"]);
		writeFileSync(join(work, "README.md"), "x\n");
		git(["add", "."]);
		git(["commit", "-qm", "init"]);
		const out = Bun.spawnSync(["bun", wbScript, "dsh", "-w"], {
			cwd: work,
			env: { ...process.env, WB_PROMPT: "Do it", WB_RUN: "9", WB_ITEM: "wb-abc" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(out.exitCode).toBe(0);
		const first = JSON.parse(out.stdout.toString().split("\n")[0]);
		expect(first.cwd).toBe(join(work, ".claude", "worktrees", "worktree-wb-abc-9"));
		expect(existsSync(first.cwd)).toBe(true);
		expect(git(["branch", "--format=%(refname:short)"]).stdout.toString()).toContain("worktree-wb-abc-9");
		expect(readFileSync(join(work, ".git", "info", "exclude"), "utf8")).toContain(".claude/worktrees/");
	});

	test("a resumed session keeps its id and is passed to DSH", async () => {
		const out = Bun.spawnSync(["bun", wbScript, "dsh", "--resume", session], {
			cwd: dir,
			env: { ...process.env, WB_PROMPT: "Carry on", WB_RESUME: session },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(out.exitCode).toBe(0);
		expect(JSON.parse(out.stdout.toString().split("\n")[0]).session_id).toBe(session);
		const args = readFileSync(argsFile, "utf8");
		expect(args).toContain(`--session-id\n${session}\n`);
	});

	test("Test the command checks wb dsh's own flags", async () => {
		const t = await testCommand(dshCmd);
		expect(t.ok).toBe(true);
		expect(t.version).toContain("Fake DSH");
	});
});

describe("a DSH agent the board starts", () => {
	const task = (title = "Do DSH work") => addItem(db, { title, project: "repo", owner: "agent" });
	const set = (patch: Record<string, unknown>) => updateSettings(db, patch);
	set({ "agents.on": true, "agents.kind": "dsh", "agents.dsh-command": dshCmd, "agents.ask": false, "agents.tell": false, "agents.per-day": 50 });

	test("the board's model, effort and mode don't go into a DSH run", () => {
		const t = task();
		set({ "agents.model": "opus", "agents.effort": "high" });
		expect(runChoices(db, getItem(db, t)!)).toEqual({});
		set({ "agents.model": null, "agents.effort": null });
	});

	test("Run records the DSH session and what it did", async () => {
		const t = task();
		const run = await startRun(db, t, here);
		const r = await ended(run.id);
		expect(r.status).toBe("done");
		expect(r.session).toBe(session);
		expect(isSession(r.session)).toBe(true);
		expect(r.cost).toBeNull();
		expect(r.result).toBe("All done.");
		expect(r.tail).toContain("Looking at it.");
		const ev = runEvents(db, r.id);
		expect(ev.some((e) => e.kind === "start")).toBe(true);
		expect(ev.some((e) => e.kind === "text" && e.text === "Looking at it.")).toBe(true);
		expect(ev.some((e) => e.kind === "tool" && e.tool === "Bash")).toBe(true);
		expect(ev.some((e) => e.kind === "result" && e.is_error === false)).toBe(true);
		expect(readFileSync(promptFile, "utf8")).toContain("get_item");
		expect(runLine(r)).toContain(`wb continue ${r.id}`);
		expect(getItem(db, t)!.notes.some((n) => n.text.startsWith(`Agent run #${r.id} finished`))).toBe(true);
	});

	test("Continue resumes the DSH session with the message", async () => {
		const first = getItem(db, task())!;
		const r1 = await ended((await startRun(db, first.id, here)).id);
		const r2 = await ended((await continueRun(db, r1.id, "one more thing", here)).id);
		expect(r2.status).toBe("done");
		expect(r2.session).toBe(session);
		expect(r2.continues).toBe(r1.id);
		expect(readFileSync(argsFile, "utf8")).toContain(`--session-id\n${session}\n`);
		expect(readFileSync(promptFile, "utf8")).toContain("one more thing");
		expect(runEvents(db, r2.id).some((e) => e.kind === "message" && e.text === "one more thing")).toBe(true);
	});

	test("a failing DSH run ends as failed, with why", async () => {
		process.env.FAKE_DSH_FAIL = "1";
		const r = await ended((await startRun(db, task(), here)).id);
		delete process.env.FAKE_DSH_FAIL;
		expect(r.status).toBe("failed");
		expect(r.exit_code).toBe(1);
		expect(r.error).toContain("it broke");
	});

	test("with -w the run and its continuation work in the worktree it made", async () => {
		const repo = join(dir, "board-git");
		mkdirSync(repo);
		const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
		git(["init", "-q"]);
		git(["config", "user.email", "t@t"]);
		git(["config", "user.name", "t"]);
		writeFileSync(join(repo, "README.md"), "x\n");
		git(["add", "."]);
		git(["commit", "-qm", "init"]);
		addProject(db, { slug: "board-git", name: "Board Git", path: repo });
		set({ "agents.dsh-command": `${wb} dsh --session-id "$WB_SESSION" -w` });
		const t = addItem(db, { title: "In a worktree", project: "board-git", owner: "agent" });
		const r1 = await ended((await startRun(db, t, here)).id);
		expect(r1.status).toBe("done");
		expect(r1.cwd).toContain(".claude/worktrees/worktree-wb-");
		expect(existsSync(r1.cwd)).toBe(true);
		expect(readFileSync(promptFile, "utf8")).toContain("git worktree of your own");
		const r2 = await ended((await continueRun(db, r1.id, "again", here)).id);
		expect(r2.status).toBe("done");
		expect(r2.cwd).toBe(r1.cwd);
		set({ "agents.dsh-command": dshCmd });
	});
});
