// Who `wb` takes its caller for (src/author.ts), by itself and with `wb` started as an agent and as a person start it.
import { beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentByEnv, authorFrom, jobByFrom, mayNotStart, type Env } from "../src/author";
import { getItem, listItems, open, type Db } from "../src/db";
import { inherits } from "../src/dispatch";
import { guideFor } from "../src/integrate";
import { jobsView } from "../src/jobs";

describe("who the environment says", () => {
	test("each agent's own variable, by name", () => {
		const said: [Env, string][] = [
			[{ CLAUDECODE: "1", AI_AGENT: "claude-code_2-1-0_agent" }, "Claude Code"],
			[{ CODEX_THREAD_ID: "01a2" }, "Codex"],
			[{ CODEX_SESSION_ID: "01a2" }, "Codex"],
			[{ CODEX_CI: "1" }, "Codex"],
			[{ CODEX_SANDBOX: "seatbelt" }, "Codex"],
			[{ CODEX_SANDBOX_NETWORK_DISABLED: "1" }, "Codex"],
			[{ DSH_SHELL: "1", DSH_HOME: "/home/x/.dsh" }, "DeepSeek Harness"],
			[{ CURSOR_AGENT: "1" }, "Cursor"],
			[{ GEMINI_CLI: "1" }, "Gemini CLI"],
			[{ QWEN_CODE: "1" }, "Qwen Code"],
			[{ COPILOT_CLI: "1" }, "Copilot CLI"],
			[{ OPENCODE: "1", AGENT: "1" }, "opencode"],
			[{ GOOSE_TERMINAL: "1", AGENT: "goose" }, "goose"],
			[{ CRUSH: "1", AGENT: "crush", AI_AGENT: "crush" }, "Crush"],
			// One this version doesn't know, by the names agents share.
			[{ AI_AGENT: "newcomer" }, "newcomer"],
			[{ AGENT: "1" }, "an agent"],
			[{ WB_RUN: "12" }, "an agent"],
			[{ WB_AUTHOR: "agent" }, "an agent"],
		];
		for (const [env, name] of said) expect([env, agentByEnv(env)]).toEqual([env, name]);
	});
	test("not what a person exports, or what an app's own terminal has", () => {
		for (const env of [
			{},
			{ CODEX_HOME: "/home/x/.codex" },
			{ CODEX_SHELL: "1", CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop" },
			{ DSH_HOME: "/home/x/.dsh", DSH_SESSION_ID: "session-1" },
			{ CURSOR_TRACE_ID: "abc", TERM_PROGRAM: "vscode" },
			{ OPENCODE_TERMINAL: "1", GOOSE_PROVIDER: "x", COPILOT_MODEL: "x", CLAUDE_CONFIG_DIR: "/x" },
			{ AGENT: "/tmp/ssh-agent.sock", GPG_AGENT_INFO: "/run/gpg:0:1", SSH_AUTH_SOCK: "/run/x" },
			// Cleared, or said no to.
			{ CLAUDECODE: "", CODEX_CI: "0", AI_AGENT: "false", WB_RUN: "" },
			{ WB_AUTHOR: "kostas" },
		] as Env[])
			expect([env, agentByEnv(env)]).toEqual([env, ""]);
	});
});

describe("the author", () => {
	test("WB_AUTHOR wins, then an agent's environment, then no terminal at all, then the owner", () => {
		expect(authorFrom({ WB_AUTHOR: "kostas", CLAUDECODE: "1" }, false)).toBe("kostas");
		expect(authorFrom({ WB_AUTHOR: "agent" }, true)).toBe("agent");
		expect(authorFrom({ WB_AUTHOR: "" }, true)).toBe("kostas");
		expect(authorFrom({ CODEX_THREAD_ID: "01a2" }, true)).toBe("agent");
		expect(authorFrom({}, false)).toBe("agent");
		expect(authorFrom({}, true)).toBe("kostas");
	});
	test("a job is by the agent's own name when it's known", () => {
		expect(jobByFrom({ CODEX_THREAD_ID: "01a2" }, false)).toBe("Codex");
		expect(jobByFrom({ CODEX_THREAD_ID: "01a2", WB_AUTHOR: "agent" }, false)).toBe("agent");
		expect(jobByFrom({ WB_RUN: "3" }, false)).toBe("agent");
		expect(jobByFrom({}, false)).toBe("agent");
		expect(jobByFrom({}, true)).toBe("kostas");
	});
	test("only an environment that says agent may not start one: a script of the owner's without a terminal may", () => {
		expect(mayNotStart("Run", {})).toBe("");
		expect(mayNotStart("Run", { WB_AUTHOR: "kostas" })).toBe("");
		expect(mayNotStart("Run", { CODEX_CI: "1" })).toBe("agents don't start agents: leave it for the board (Run)");
		// Calling itself the owner doesn't get an agent past it.
		expect(mayNotStart("Run", { CODEX_CI: "1", WB_AUTHOR: "kostas" })).toContain("agents don't start agents");
	});
	test("a run doesn't inherit WB_AUTHOR from whoever started it", () => {
		expect(inherits("WB_AUTHOR")).toBe(false);
	});
});

const WB = join(import.meta.dir, "..", "src", "wb.ts");
const BRIEF = "Which colour the new button gets. I recommend red, as it stands out on both themes and reads well.";
/** This process's environment with nothing in it that says who runs `wb`: the tests are often run by an agent. */
const plain = () => Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k !== "WB_AUTHOR" && !agentByEnv({ [k]: v })));

describe("wb as it's started", () => {
	let dir = "";
	let file = "";
	beforeEach(() => {
		// Always a file `wb` can open, whichever SQLite the other tests run on.
		dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "author-"));
		file = join(dir, "workbench.db");
		const db = open(file);
		db.query("INSERT INTO projects (slug, name, path) VALUES ('demo', 'Demo', ?)").run(dir);
		db.close();
	});
	const env = (more: Env) => ({ ...plain(), WB_DB: file, WB_BACKUPS: join(dir, "backups"), ...more }) as Record<string, string>;
	/** With no terminal anywhere, as an agent's shell or `systemd-run` starts it. */
	const wb = async (args: string[], more: Env = {}, stdin = "") => {
		const p = Bun.spawn(["bun", WB, ...args], { cwd: dir, env: env(more), stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { out, err, code };
	};
	/** Typed in a terminal; `sh` lets a line pipe or redirect it, as a person does. */
	const typed = async (line: string, more: Env = {}) => {
		let out = "";
		const p = Bun.spawn(["sh", "-c", line], { cwd: dir, env: env(more), terminal: { cols: 200, rows: 50, data: (_, d) => void (out += new TextDecoder().decode(d)) } });
		return { code: await p.exited, out };
	};
	const only = (db: Db = open(file)) => getItem(db, listItems(db, { project: "demo" })[0].id)!;
	const ask = ["add", "Pick a colour for the button", "--kind", "decision", "--approval", "routine", "--option", "Red", "--option", "Blue", "--body", BRIEF];

	test("an ask Codex files gets the filing checks, a default and a deadline, and counts as an agent's", async () => {
		const no = await wb(ask, { CODEX_THREAD_ID: "01a2" });
		expect(no.code).toBe(1);
		expect(no.err).toContain("A routine decision needs recommended");
		const yes = await wb([...ask, "--recommend", "Red"], { CODEX_THREAD_ID: "01a2" });
		expect(yes.code).toBe(0);
		const i = only();
		expect(i.notes[0]).toMatchObject({ author: "agent", text: "created" });
		expect(i.default_answer).toBe("Red");
		expect(i.decide_by).not.toBeNull();
	});
	test("so does one from a job that lost its environment: no terminal anywhere", async () => {
		expect((await wb(ask)).err).toContain("A routine decision needs recommended");
	});
	test("the owner in a terminal: no checks, his name, also when the output is piped or sent to a file", async () => {
		const add = `bun ${WB} add "Pick a colour" --option Red --option Blue`;
		expect((await typed(add)).code).toBe(0);
		expect((await typed(`${add} | cat`)).code).toBe(0);
		expect((await typed(`${add} < /dev/null > ${join(dir, "id.txt")}`)).code).toBe(0);
		const db = open(file);
		const all = listItems(db, { project: "demo" }).map((i) => getItem(db, i.id)!);
		expect(all.map((i) => [i.notes[0].author, i.decide_by])).toEqual([["kostas", null], ["kostas", null], ["kostas", null]]);
	});
	test("an agent that has a terminal is still an agent", async () => {
		await typed(`bun ${WB} add "Tidy the shelf"`, { CODEX_CI: "1" });
		expect(only().notes[0].author).toBe("agent");
	});
	test("agents don't start agents, whichever they are and whatever they sign as", async () => {
		for (const more of [{ CODEX_THREAD_ID: "01a2" }, { DSH_SHELL: "1" }, { CODEX_CI: "1", WB_AUTHOR: "kostas" }] as Env[])
			for (const args of [["run", "wb-zzzz"], ["land", "wb-zzzz"], ["continue", "1", "go on"]]) {
				const r = await wb(args, more);
				expect([args[0], r.code]).toEqual([args[0], 1]);
				expect(r.err).toContain("agents don't start agents");
			}
		// A script of the owner's, without a terminal: it gets as far as the item.
		expect((await wb(["run", "wb-zzzz"])).err).toContain('no item "wb-zzzz"');
	});
	test("a job says which agent runs it", async () => {
		expect((await wb(["job", "run", "Build it", "--", "true"], { CODEX_THREAD_ID: "01a2" })).code).toBe(0);
		expect((await wb(["job", "start", "Watch it"], { DSH_SHELL: "1" })).code).toBe(0);
		const by = jobsView(open(file), {}).devices.flatMap((d) => [...d.running, ...d.recent]).map((j) => [j.title, j.by]);
		expect(Object.fromEntries(by)).toEqual({ "Build it": "Codex", "Watch it": "DeepSeek Harness" });
	});
	test("the MCP server signs as the agent, whoever starts it", async () => {
		const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_item", arguments: { title: "Tidy the shelf", body: BRIEF, project: "demo" } } };
		// Codex starts an MCP server with next to nothing of its environment.
		await wb(["mcp"], { WB_AUTHOR: "kostas" }, `${JSON.stringify(call)}\n`);
		expect(only().notes[0]).toMatchObject({ author: "agent", text: "created" });
	});
	test("wb dsh: the agent it starts signs as one, even from a script that says WB_AUTHOR=kostas", async () => {
		const fake = join(dir, "dsh");
		writeFileSync(fake, `#!/bin/sh\ncat > /dev/null\nprintf %s "$WB_AUTHOR" > ${join(dir, "said.txt")}\n`);
		chmodSync(fake, 0o755);
		await wb(["dsh", "do it"], { WB_AUTHOR: "kostas", WB_DSH: fake });
		expect(readFileSync(join(dir, "said.txt"), "utf8")).toBe("agent");
	});
});

describe("where the guide puts the rules", () => {
	const block = (v: number) => `<!-- workbench rules v${v}: kept by \`wb integrate\` -->\nrules\n<!-- /workbench rules -->`;
	const guide = (files: Record<string, string>) => {
		const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "guide-"));
		for (const [f, text] of Object.entries({ ".git": "", ...files })) writeFileSync(join(dir, f), text);
		return guideFor({ name: "Maria", projects: [{ slug: "demo", name: "Demo", path: dir }] }, dir);
	};
	test("in AGENTS.md, which Codex reads, with CLAUDE.md pulling it in", () => {
		const none = guide({});
		expect(none).toContain("Create AGENTS.md with the block");
		expect(none).toContain("make a CLAUDE.md that says `@AGENTS.md`");
		const claude = guide({ "CLAUDE.md": "# Demo\nRun the tests.\n" });
		expect(claude).toContain("Create AGENTS.md with the block");
		expect(claude).toContain("Check that CLAUDE.md pulls AGENTS.md in");
	});
	test("rules that are only in CLAUDE.md move, up to date or not", () => {
		for (const v of [1, 9999]) {
			const g = guide({ "CLAUDE.md": `# Demo\n${block(v)}\n` });
			expect(g).toContain("Move the agent rules to AGENTS.md");
			expect(g).toContain(`everything from \`<!-- workbench rules v${v}\``);
		}
		expect(guide({ "CLAUDE.md": block(9999), "AGENTS.md": "# Demo\n" })).toContain("Add the block at the end of this guide to AGENTS.md");
	});
	test("rules Codex sees already stay where they are", () => {
		for (const files of [{ "AGENTS.md": block(9999), "CLAUDE.md": "@AGENTS.md\n" }, { "CLAUDE.md": block(9999), "AGENTS.md": "Read CLAUDE.md first.\n" }] as Record<string, string>[]) {
			const g = guide(files);
			expect(g).not.toContain("Move the agent rules");
			expect(g).toContain("has the latest block");
		}
	});
});
