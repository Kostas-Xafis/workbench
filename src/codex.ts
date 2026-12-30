import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { CODEX_MODES } from "./settings";
import { makeWorktree, repoOf } from "./dsh";

const help = "wb codex [-w | --worktree] [--model MODEL] [--effort LEVEL] [--permission-mode read-only|workspace-write|danger-full-access] [--resume UUID] (reads WB_PROMPT)";
const emit = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");

/** Run Codex in the board's checkout and adapt its app-server events to the shared run log. */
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
		effort: { type: "string" }, "permission-mode": { type: "string" }, resume: { type: "string" },
	} });
	const prompt = process.env.WB_PROMPT;
	if (!prompt) throw new Error(help);
	const explain = process.env.WB_KIND === "explain";
	const sandbox = explain ? "read-only" : values["permission-mode"] ?? "workspace-write";
	if (!(CODEX_MODES as readonly string[]).includes(sandbox)) throw new Error(help);
	let cwd = process.cwd();
	const repo = repoOf(cwd);
	if (values.worktree && !values.resume && repo) {
		const wt = makeWorktree(repo.root, repo.common);
		if ("error" in wt) throw new Error(wt.error);
		cwd = wt.cwd;
	}
	// exec sessions are excluded from the app's interactive history. A local app-server
	// creates a regular durable thread, with the worktree as its actual working directory.
	const dirs = repo && sandbox === "workspace-write" ? [repo.common, ...(process.env.WB_KIND === "land" ? [repo.main] : [])] : [];
	const args = ["app-server", "-c", 'mcp_servers.wb.command="wb"', "-c", 'mcp_servers.wb.args=["mcp"]',
		"-c", 'mcp_servers.wb.env_vars=["WB_RUN","WB_DB","WB_PROJECT","WB_ITEM","WB_KIND"]',
		"-c", "sandbox_workspace_write.writable_roots=" + JSON.stringify(dirs)];
	const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let failure = "Codex closed before completing the turn.";
	child.on("error", (e) => { failure = e.message; });
	child.stdin.on("error", () => {});
	const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
	let sequence = 0, threadId = "", reply = "", needsReview = false;
	let finished: { status: string; error?: { message?: string } } | undefined;

	// Read notifications even while waiting for an RPC reply. A short turn can end
	// while the thread name is being saved. Never start a second turn on an error.
	async function receive() {
		const line = await lines.next();
		if (line.done) throw new Error(failure);
		const msg = JSON.parse(line.value);
		if (msg.method && msg.id != null) {
			// This runner has no interactive approver. Fail closed on server requests.
			send({ id: msg.id, error: { code: -32601, message: "Unattended Workbench run" } });
		} else if (threadId && msg.params?.threadId === threadId) {
			const item = msg.params.item;
			if (msg.method === "turn/completed") finished = msg.params.turn;
			else if (msg.method === "item/completed" && item?.type === "mcpToolCall" && item.server === "wb" && item.status === "completed" && !item.result?.isError) {
				const input = item.arguments ?? {};
				if (item.tool === "wait_item" && input.ref === process.env.WB_ITEM) needsReview = true;
				if (item.tool === "add_item" && ["review", "setup", "decision", "check"].includes(input.kind)) needsReview = true;
			} else if (msg.method === "item/completed" && item?.type === "agentMessage") {
				reply = item.text;
				emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
			} else if (msg.method === "item/started" && ["commandExecution", "mcpToolCall", "fileChange"].includes(item?.type)) {
				emit({ type: "assistant", message: { content: [{ type: "tool_use", id: item.id,
					name: item.tool || (item.command ? "Bash" : "Edit"), input: item.arguments || { command: item.command, changes: item.changes } }] } });
			}
		}
		return msg;
	}
	async function request(method: string, params: object) {
		const id = ++sequence;
		send({ method, id, params });
		const timer = setTimeout(() => { failure = "Codex timed out on " + method; child.kill(); }, 60000);
		try {
			for (;;) {
				const msg = await receive();
				if (msg.id !== id || msg.method) continue;
				if (msg.error) throw new Error(method + ": " + msg.error.message);
				return msg.result;
			}
		} finally { clearTimeout(timer); }
	}
	// Older app servers may lack project and read-state support. These are cosmetic.
	const optional = (method: string, params: object) => request(method, params).catch((e) => {
		console.error(String(e));
		return undefined;
	});
	try {
		await request("initialize", { clientInfo: { name: "workbench", version: "1" }, capabilities: { experimentalApi: true } });
		send({ method: "initialized" });
		// Resuming a legacy "codex exec" thread keeps it out of interactive history,
		// even after assigning it to a project. Fork that history once and report
		// the new ID so subsequent replies resume the interactive thread directly.
		const previous = values.resume
			? (await request("thread/read", { threadId: values.resume, includeTurns: false })).thread
			: undefined;
		const migrate = previous?.source === "exec";
		let projectId: string | undefined = previous?.projectId ?? undefined;
		if (!projectId && (!values.resume || migrate)) {
			let cursor: string | undefined;
			do {
				const page = await optional("project/list", { limit: 100, cursor });
				projectId = page?.data?.find((p: { roots: { path: string }[] }) =>
					p.roots.some(r => r.path === process.cwd() || (repo && r.path === repo.main)))?.id;
				cursor = page?.nextCursor;
			} while (cursor && !projectId);
		}
		const settings = { cwd, model: values.model, sandbox, approvalPolicy: "never" };
		const started = values.resume
			? await request(migrate ? "thread/fork" : "thread/resume", { ...settings, threadId: values.resume, excludeTurns: true })
			: await request("thread/start", { ...settings, projectId, ephemeral: false });
		threadId = started.thread.id;
		if (!threadId || (!migrate && values.resume && threadId !== values.resume)) throw new Error("Unexpected Codex thread.");
		if (migrate && (started.thread.forkedFromId !== values.resume || threadId === values.resume || started.thread.source === "exec"))
			throw new Error("Codex did not create an interactive copy of the requested session.");
		emit({ type: "system", subtype: "init", session_id: threadId, cwd, model: started.model || values.model });
		if (migrate && projectId && !started.thread.projectId)
			await optional("thread/metadata/update", { threadId, projectId });
		const title = process.env.WB_TITLE?.replace(/\[?\bwb-[a-z0-9]+\b\]?/gi, "").replace(/\s+/g, " ").trim() || "Workbench task";
		const review = explain || (values.resume && process.env.WB_KIND === "run") ? "" : "\n\nIn the final reply, if you need the owner's inspection, decision or action, start with “Review needed” and say what to check. Include the relevant Workbench request. Otherwise summarize the result and verification.";
		await request("turn/start", { threadId, effort: values.effort, input: [{ type: "text", text: prompt + review, text_elements: [] }] });
		if (!values.resume || migrate) await optional("thread/name/set", { threadId, name: title });
		while (!finished) await receive();
		const ok = finished.status === "completed";
		const attention = !ok || needsReview || /^\s*[*# _]*review needed\b/i.test(reply);
		if (attention || (values.resume && started.thread.name === "Review · " + title)) {
			await optional("thread/name/set", { threadId, name: (attention ? "Review · " : "") + title });
		}
		if (attention) {
			const state = (await optional("thread/read", { threadId, includeTurns: false }))?.readState;
			if (state?.revision && !state.firstUnread)
				await optional("thread/readState/update", { threadId, operation: { type: "unread" }, expectedRevision: state.revision });
		}
		if (!ok) throw new Error(finished.error?.message || "Codex turn " + finished.status);
		emit({ type: "result", subtype: "success", is_error: false, result: reply });
		return 0;
	} catch (error) {
		emit({ type: "result", subtype: "error", is_error: true, result: String(error) });
		return 1;
	} finally {
		child.stdin.end();
		const kill = setTimeout(() => child.kill(), 3000);
		kill.unref();
	}
}
