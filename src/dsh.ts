/**
 * `wb dsh`: the workbench's runner for a DeepSeek Harness agent started by the board (Settings → Agents → Agent the
 * board starts: DeepSeek Harness, docs/agents.md). The board's command is `wb dsh --session-id new -w`:
 * this program starts `dsh --profile headless`, giving it the board's prompt and tools, and turns DSH's JSON events
 * into the stream-json the board already reads. A run that didn't come from the board can use it too:
 *
 *   wb dsh "look around the repo"                 a task in this folder
 *   wb dsh --restore? (not needed: credentials are restored for every run)
 *   wb dsh --resume <dsh session id> "carry on"    continue a session
 *   wb dsh -w "fix the tests"                       in a git worktree of its own
 *
 * What it does for a board run (and a manual one, the same way):
 * - restores the DeepSeek account saved in DSH (the headless profile ignores it by default), so no API key has to be
 *   exported;
 * - adds the workbench's MCP server to that run's profile, so the agent has the board's tools;
 * - with -w, makes a git worktree under `.claude/worktrees/` in the project and runs there. It also grants DSH's
 *   sandbox the repository's shared git folder, so the agent can stage and commit in a worktree, and (for a merge
 *   run, WB_KIND=land) the main checkout, where a local merge goes;
 * - translates DSH's `--json` events (session, text, tool_call, tool_result, status, error, final) into Claude
 *   Code's stream-json, so the board shows what the agent does, records the real DSH session for Continue, and
 *   ends the run the same way.
 *
 * It doesn't create a new DSH session id from the board: DSH headless generates its own `session-<uuid>` and Continue
 * passes it back with `--session-id`. The board's `--session-id new` (or its older `$WB_SESSION`) is only the marker
 * the board uses to make a continue command; this program ignores it when it is that marker.
 */
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const dshBin = () => process.env.WB_DSH || "dsh";
const HELP = `wb dsh — start a DeepSeek Harness agent (dsh --profile headless) for the workbench

Usage: wb dsh [options] [task...]

  task                   the task; defaults to $WB_PROMPT, else stdin
  --session-id <id>      a new session id marker from the board (a DSH session id resumes that session)
  --resume <id>          resume a DSH session with this id
  -w, --worktree         run in a git worktree of its own
  --permission-mode <p>  DSH permission preset (workspace-write by default)
  --approval-policy <p>  ask or never
  --add-dir <path>       another writable directory under workspace-write
  --version              print dsh's version and exit
  -h, --help             this help`;

type Args = {
	resume: string;
	worktree: boolean;
	promptWords: string[];
	pass: string[];
};

function parse(argv: string[]): Args | string {
	const out: Args = { resume: "", worktree: false, promptWords: [], pass: [] };
	for (let n = 0; n < argv.length; n++) {
		const a = argv[n];
		if (a === "--") {
			out.promptWords.push(...argv.slice(n + 1));
			break;
		}
		if (a === "-w" || a === "--worktree") out.worktree = true;
		else if (a === "--session-id") {
			const v = argv[++n] ?? "";
			// The board's fresh-run marker is WB_SESSION; a DSH session id means resume.
			if (v && v !== process.env.WB_SESSION && /^session-/.test(v)) out.resume = v;
		} else if (a === "--resume") out.resume = argv[++n] ?? "";
		else if (a === "--permission-mode" || a === "--approval-policy" || a === "--add-dir") {
			const v = argv[++n];
			if (v === undefined) return `${a} needs a value`;
			out.pass.push(a, v);
		} else if (a.startsWith("-")) return `unknown option ${a} (wb dsh --help lists them)`;
		else out.promptWords.push(a);
	}
	return out;
}

type Git = { root: string; common: string; main: string };

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
	const p = spawnSync("git", args, { cwd, encoding: "utf8" });
	return { ok: p.status === 0, out: (p.stdout ?? "").trim(), err: (p.stderr ?? "").trim() || (p.error?.message ?? "") };
}

/** Where this checkout is, or '' when the folder isn't in a git repository. */
export function repoOf(cwd: string): Git | "" {
	const top = git(cwd, ["rev-parse", "--show-toplevel"]);
	if (!top.ok || !top.out) return "";
	let common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!common.ok || !common.out) common = git(cwd, ["rev-parse", "--git-common-dir"]);
	if (!common.ok || !common.out) return "";
	const abs = common.out.startsWith("/") ? common.out : join(cwd, common.out);
	const main = abs.split("/").pop() === ".git" ? dirname(abs) : top.out;
	return { root: top.out, common: abs, main };
}

/** Keeps worktrees out of the main checkout's status, as `claude -w` does. */
function ignoreWorktrees(common: string) {
	try {
		const info = join(common, "info");
		const file = join(info, "exclude");
		mkdirSync(info, { recursive: true });
		const text = existsSync(file) ? readFileSync(file, "utf8") : "";
		if (!text.split("\n").some((l) => l.trim() === ".claude/worktrees/" || l.trim() === ".claude/worktrees")) {
			appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}.claude/worktrees/\n`);
		}
	} catch {}
}

/** A new worktree on a new branch under the checkout at `root`. Returns its folder, or why not. */
export function makeWorktree(root: string, common: string): { cwd: string } | { error: string } {
	ignoreWorktrees(common);
	const base = `${process.env.WB_ITEM || "wb"}-${process.env.WB_RUN || randomUUID().slice(0, 8)}`.replace(/[^\w.-]+/g, "-");
	for (let n = 0; n < 5; n++) {
		const branch = `worktree-${base}${n ? `-${randomUUID().slice(0, 4)}` : ""}`;
		const path = join(root, ".claude", "worktrees", branch);
		if (existsSync(path)) continue;
		if (git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok) continue;
		const add = git(root, ["worktree", "add", "-b", branch, path, "HEAD"]);
		if (add.ok) return { cwd: path };
		// A branch or folder appeared meanwhile: try another name.
	}
	return { error: `couldn't make a git worktree in ${root}` };
}

/** The patch overlay for one run: the saved DeepSeek sign-in, and the workbench's MCP server as `wb`. */
function patchFor(): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), "wb-dsh-"));
	const file = join(dir, "cordis.patch.yml");
	writeFileSync(
		file,
		[
			"# written by wb dsh for one run",
			"- id: credentials",
			"  disabled: false",
			"- id: authorization",
			"  disabled: false",
			"- id: deepseek-account",
			"  disabled: false",
			"- insert:",
			"    - id: workbench-mcp",
			"      name: '@deepseek-ai/dsh-mcp-client'",
			"      config:",
			"        serverName: wb",
			"        transport: stdio",
			"        command: wb",
			"        args: ['mcp']",
			"",
		].join("\n"),
		{ mode: 0o600 },
	);
	return { dir, file };
}

/** DSH's tool names in Claude Code's spelling, for the board's tool lines and glyphs. */
const TOOL: Record<string, string> = {
	bash: "Bash",
	pwsh: "PowerShell",
	read: "Read",
	read_image: "Read",
	write: "Write",
	edit: "Edit",
	apply_patch: "Edit",
	str_replace_editor: "Edit",
	glob: "Glob",
	grep: "Grep",
	web_search: "WebSearch",
	web_fetch: "WebFetch",
	todo_write: "TodoWrite",
};
const toolName = (s: unknown) => {
	const name = typeof s === "string" && s ? s : "tool";
	return TOOL[name] ?? name;
};

const out = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);

function version(): number {
	const p = spawnSync(dshBin(), ["--version"], { encoding: "utf8" });
	if (p.error || p.status !== 0) {
		const why = p.error?.message || (p.stderr || "").trim() || `exit ${p.status}`;
		process.stderr.write(`wb dsh: ${dshBin()} --version failed: ${why}\nInstall DeepSeek Harness, or set WB_DSH to its program.\n`);
		return 1;
	}
	process.stdout.write(`${(p.stdout || "").trim()}\n`);
	return 0;
}

/** Runs DSH with the translated events. Resolves with its exit code. */
async function run(cwd: string, opts: Args, prompt: string, gitInfo: Git | ""): Promise<number> {
	const patch = patchFor();
	const dshArgs = ["--profile", "headless", "--patch", patch.file, "--json"];
	if (opts.resume) dshArgs.push("--session-id", opts.resume);
	dshArgs.push(...opts.pass);
	// The sandbox needs the shared git folder (a worktree's git is outside its root) and, for a merge run, the main
	// checkout. Both are under workspace-write only.
	if (gitInfo) {
		dshArgs.push("--add-dir", gitInfo.common);
		if (process.env.WB_KIND === "land" && gitInfo.main !== cwd) dshArgs.push("--add-dir", gitInfo.main);
	}
	dshArgs.push("-");
	let final = false;
	let session = opts.resume;
	let lastError = "";
	let turns = 0;
	let closed = false;
	const started = Date.now();
	const child = spawn(dshBin(), dshArgs, {
		cwd,
		// What it writes with `wb` is an agent's, whoever started it: a script of the owner's may say WB_AUTHOR=kostas.
		env: { ...process.env, WB_AUTHOR: "agent" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const finish = (code: number) => {
		if (!final) {
			const ok = code === 0 && !lastError;
			final = true;
			out({
				type: "result",
				subtype: ok ? "success" : "error",
				is_error: !ok,
				session_id: session,
				result: lastError || (ok ? "" : `dsh exited with code ${code}`),
				num_turns: turns || undefined,
				duration_ms: Date.now() - started,
			});
		}
		try {
			rmSync(patch.dir, { recursive: true, force: true });
		} catch {}
		return code;
	};
	const lines = createInterface({ input: child.stdout });
	// DSH's diagnostics go to the board's log as they are; one provider notice about listing models isn't one.
	const diag = createInterface({ input: child.stderr });
	diag.on("line", (line) => {
		if (!line.startsWith("[llm-deepseek-api-key]")) process.stderr.write(`${line}\n`);
	});
	lines.on("line", (raw) => {
		const t = raw.trim();
		if (!t.startsWith("{")) return; // a provider's notice on stdout, not an event
		let d: Record<string, any>;
		try {
			d = JSON.parse(t);
		} catch {
			return;
		}
		if (d.type === "session") {
			session = typeof d.sessionId === "string" ? d.sessionId : session;
			out({ type: "system", subtype: "init", session_id: session, cwd: typeof d.cwd === "string" ? d.cwd : cwd });
		} else if (d.type === "text") {
			if (typeof d.text === "string" && d.text.trim())
				out({ type: "assistant", message: { content: [{ type: "text", text: d.text }] } });
		} else if (d.type === "tool_call") {
			out({
				type: "assistant",
				message: {
					content: [{ type: "tool_use", id: d.callId, name: toolName(d.tool), input: d.input ?? {} }],
				},
			});
		} else if (d.type === "tool_result") {
			const ok = d.status !== "error";
			let text = typeof d.result === "string" ? d.result : d.result == null ? "" : JSON.stringify(d.result);
			if (!ok && d.error) {
				const e = typeof d.error === "string" ? d.error : d.error.message || d.error.reason || JSON.stringify(d.error);
				text = text ? `${text}\n${e}` : e;
			}
			out({
				type: "user",
				message: { content: [{ type: "tool_result", tool_use_id: d.callId, is_error: !ok, content: text }] },
			});
		} else if (d.type === "status") {
			if (d.phase === "turn_end") turns++;
		} else if (d.type === "error") {
			lastError = typeof d.message === "string" ? d.message : JSON.stringify(d);
		} else if (d.type === "final") {
			const reason = d.reason && typeof d.reason === "object" ? d.reason : null;
			const ok = !reason || reason.kind === "completed";
			const why = ok ? "" : reason?.error?.message || reason?.error?.code || reason?.kind || "the run didn't complete";
			const text = typeof d.text === "string" ? d.text : "";
			if (typeof d.sessionId === "string") session = d.sessionId;
			final = true;
			out({
				type: "result",
				subtype: ok ? "success" : String(reason?.kind || "error"),
				is_error: !ok,
				session_id: session,
				result: ok ? text : text || why,
				num_turns: turns || undefined,
				duration_ms: Date.now() - started,
			});
		}
	});
	child.stdin.on("error", () => {});
	child.stdin.end(prompt);
	const closedP = new Promise<number>((resolve) => {
		child.on("error", (e) => {
			lastError = e.message;
			resolve(1);
		});
		child.on("close", (code, signal) => {
			if (!closed) {
				closed = true;
				resolve(code ?? (signal ? 1 : 1));
			}
		});
	});
	const stop = () => child.kill("SIGTERM");
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	const code = await closedP;
	// Let the last lines settle before the final event and the exit.
	await new Promise((r) => setImmediate(r));
	return finish(code);
}

/** `wb dsh` (src/wb.ts calls this before its own argument parsing). */
export async function dshCommand(argv: string[]): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(`${HELP}\n`);
		return 0;
	}
	if (argv.includes("--version")) return version();
	const opts = parse(argv);
	if (typeof opts === "string") {
		process.stderr.write(`wb dsh: ${opts}\n`);
		return 1;
	}
	if (!opts.resume) opts.resume = process.env.WB_RESUME || "";
	let prompt = process.env.WB_PROMPT ?? "";
	if (!prompt && opts.promptWords.length) prompt = opts.promptWords.join(" ");
	if (!prompt) {
		if (process.stdin.isTTY) {
			process.stderr.write(`wb dsh: a task is required (an argument, $WB_PROMPT, or stdin)\n`);
			return 1;
		}
		try {
			prompt = readFileSync(0, "utf8");
		} catch {}
	}
	if (!prompt.trim()) {
		process.stderr.write(`wb dsh: a task is required (an argument, $WB_PROMPT, or stdin)\n`);
		return 1;
	}
	let cwd = process.cwd();
	const fresh = !opts.resume;
	if (fresh && opts.worktree) {
		const repo = repoOf(cwd);
		if (!repo) {
			process.stderr.write(`wb dsh: -w needs a git repository in ${cwd}\n`);
			return 1;
		}
		const wt = makeWorktree(repo.root, repo.common);
		if ("error" in wt) {
			process.stderr.write(`wb dsh: ${wt.error}\n`);
			return 1;
		}
		cwd = wt.cwd;
	}
	const gitInfo = repoOf(cwd);
	return run(cwd, opts, prompt, gitInfo);
}
