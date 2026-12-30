import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { makeWorktree, repoOf } from "./dsh";

const help = "wb codex [-w | --worktree] [--model MODEL] [--effort LEVEL] [--resume UUID] (reads WB_PROMPT)";
const emit = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");

/** Run Codex in the board's checkout and adapt its JSONL thread events to the shared run log. */
export async function codexCommand(argv: string[]): Promise<number> {
	const bin = Bun.which("codex") || Bun.which("/usr/lib/chatgpt/resources/codex");
	if (argv.includes("--help")) {
		console.log(help);
		return 0;
	}
	if (!bin) {
		console.error("Install the Codex CLI and sign in before starting Codex.");
		return 1;
	}
	if (argv.includes("--version")) return spawnSync(bin, ["--version"], { stdio: "inherit" }).status ?? 1;
	const { values } = parseArgs({ args: argv, options: {
		worktree: { type: "boolean", short: "w" }, model: { type: "string" },
		effort: { type: "string" }, resume: { type: "string" },
	} });
	const prompt = process.env.WB_PROMPT;
	if (!prompt) throw new Error(help);
	let cwd = process.cwd();
	const repo = repoOf(cwd);
	if (values.worktree && !values.resume && repo) {
		const wt = makeWorktree(repo.root, repo.common);
		if ("error" in wt) throw new Error(wt.error);
		cwd = wt.cwd;
	}
	const explain = process.env.WB_KIND === "explain";
	// The MCP process needs the same board and run identity for writes to the reserved item.
	const args = ["exec", "--json", "--sandbox", explain ? "read-only" : "workspace-write",
		"-c", 'approval_policy="never"', "-c", 'mcp_servers.wb.command="wb"', "-c", 'mcp_servers.wb.args=["mcp"]',
		"-c", 'mcp_servers.wb.env_vars=["WB_RUN","WB_DB","WB_PROJECT","WB_ITEM","WB_KIND"]'];

	if (!repo) args.push("--skip-git-repo-check");
	if (repo && !explain) {
		args.push("--add-dir", repo.common);
		if (process.env.WB_KIND === "land") args.push("--add-dir", repo.main);
	}
	if (values.model) args.push("--model", values.model);
	if (values.effort) args.push("--effort", values.effort);
	if (values.resume) args.push("resume", values.resume);
	args.push("-");
	const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
	let error = "", reply = "", completed = false;
	const exit = new Promise<number>((resolve) => {
		child.on("error", (e) => { error = e.message; resolve(1); });
		child.on("close", (code) => resolve(code ?? 1));
	});
	child.stdin.on("error", () => {});
	child.stdin.end(prompt);
	for await (const line of createInterface({ input: child.stdout })) {
		let event;
		try { event = JSON.parse(line); } catch { console.error(line); continue; }
		const item = event.item;
		if (event.type === "thread.started") {
			emit({ type: "system", subtype: "init", session_id: event.thread_id, cwd, model: values.model });
		} else if (event.type === "item.completed" && item?.type === "agent_message") {
			reply = item.text;
			emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
		} else if (event.type === "item.started" && item && ["command_execution", "mcp_tool_call", "file_change"].includes(item.type)) {
			emit({ type: "assistant", message: { content: [{ type: "tool_use", id: item.id,
				name: item.tool || (item.command ? "Bash" : "Edit"), input: item.arguments || { command: item.command, changes: item.changes } }] } });
		} else if (event.type === "turn.completed") completed = true;
		else if (event.type === "turn.failed" || event.type === "error") error = event.error?.message || event.message;
	}
	const ok = (await exit) === 0 && completed;
	emit({ type: "result", subtype: ok ? "success" : "error", is_error: !ok, result: ok ? reply : error || "Codex stopped before completing the turn." });
	return ok ? 0 : 1;
}
