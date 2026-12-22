/**
 * Who is running `wb`: an agent, or the board's owner at a terminal. The history signs every line with it, an
 * agent's asks get the filing checks, a default and a deadline (filing.ts), and an agent may not start another. So a
 * wrong guess either way costs trust: an agent taken for the owner writes "his" instructions for the next agent.
 *
 * In order:
 * 1. WB_AUTHOR, when set: whoever calls `wb` says who it is ("kostas" is the owner, whatever he is called).
 * 2. A run the board started (WB_RUN), or a variable an agent puts in the shell it gives its model (AGENTS).
 * 3. No terminal on stdin, stdout or stderr: an agent. What starts a command outside its shell drops the environment
 *    (`systemd-run --user`, which agents use for long jobs), and a person types in a terminal: one of the three is
 *    still it in `wb ls | grep x` or `wb export > file`. A script of the owner's with none of them (cron, a
 *    timer) sets WB_AUTHOR=kostas.
 * 4. Else the owner.
 */
import { isatty } from "node:tty";
import { OWNER_ID } from "./people";

export type Env = Record<string, string | undefined>;

/**
 * What each agent sets in the shell of its model, and nowhere a person types. Each was read in the agent's own code
 * or docs, or seen in its shell. Left out on purpose, as they are also set where a person types, or are settings a
 * person exports:
 * - CODEX_SHELL: the ChatGPT app puts it in its own environment, which the terminal inside the app inherits.
 * - DSH_SESSION_ID: DeepSeek Harness's terminal for the person has it too (DSH_SHELL is only the model's).
 * - CURSOR_TRACE_ID, OPENCODE_TERMINAL, TERM_PROGRAM: those editors' own terminals.
 * - CODEX_HOME, DSH_HOME, CLAUDE_CONFIG_DIR, GOOSE_PROVIDER, COPILOT_MODEL: settings.
 */
const AGENTS: { name: string; vars: string[] }[] = [
	{ name: "Claude Code", vars: ["CLAUDECODE"] },
	{
		name: "Codex",
		vars: ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"],
	},
	{ name: "DeepSeek Harness", vars: ["DSH_SHELL"] },
	{ name: "Cursor", vars: ["CURSOR_AGENT"] },
	{ name: "Gemini CLI", vars: ["GEMINI_CLI"] },
	{ name: "Qwen Code", vars: ["QWEN_CODE"] },
	{ name: "Copilot CLI", vars: ["COPILOT_CLI", "COPILOT_AGENT_SESSION_ID"] },
	{ name: "opencode", vars: ["OPENCODE"] },
	{ name: "goose", vars: ["GOOSE_TERMINAL"] },
	{ name: "Crush", vars: ["CRUSH"] },
];
/** The names agents share: Claude Code and Crush set AI_AGENT, goose, Crush and opencode AGENT (a name, or "1"). */
const SHARED = ["AI_AGENT", "AGENT"];

/** Set, and not to a word for no. A test or a script clears one by setting it to "". */
const on = (v: string | undefined) => !!v?.trim() && !/^(0|false|no|off)$/i.test(v.trim());

/**
 * The agent `env` belongs to, by name, or "" when nothing in it says so. This is what "agents don't start agents"
 * goes by, never the missing terminal: a script of the owner's may start one. WB_AUTHOR=kostas doesn't get an agent
 * past it, and WB_AUTHOR=agent is an agent saying so (`wb dsh` sets it for the agent it starts).
 */
export function agentByEnv(env: Env): string {
	const known = AGENTS.find((a) => a.vars.some((v) => on(env[v])));
	if (known) return known.name;
	for (const v of SHARED) {
		const s = env[v]?.trim() ?? "";
		// A plain name or "1": a path or a sentence in AGENT is something else's.
		if (on(s) && /^[\w.@+-]{1,60}$/.test(s)) return s === "1" ? "an agent" : s;
	}
	return on(env.WB_RUN) || env.WB_AUTHOR?.trim() === "agent" ? "an agent" : "";
}

/** The author `wb` signs as: "agent", the owner's id, or what WB_AUTHOR says. `tty`: a terminal on any of the three. */
export function authorFrom(env: Env, tty: boolean): string {
	const said = env.WB_AUTHOR?.trim();
	if (said) return said;
	return agentByEnv(env) || !tty ? "agent" : OWNER_ID;
}

/**
 * Who a job is by (jobs.ts): the agent's name when its environment gives one ("Codex"), else the author. A job's `by`
 * is only a label, so it can say more than history's author, which the board compares with "agent" and "kostas".
 */
export function jobByFrom(env: Env, tty: boolean): string {
	const name = agentByEnv(env);
	return !env.WB_AUTHOR?.trim() && name && name !== "an agent" ? name : authorFrom(env, tty);
}

const onTerminal = () => [0, 1, 2].some((fd) => isatty(fd));

/** This process's author, and who a job it reports is by. */
export const wbAuthor = () => authorFrom(process.env, onTerminal());
export const wbJobBy = () => jobByFrom(process.env, onTerminal());

/** Why this process may not start (merge, continue) an agent, or "" when it may. `instead`: what does it on the board. */
export const mayNotStart = (instead: string, env: Env = process.env) =>
	agentByEnv(env) ? `agents don't start agents: leave it for the board (${instead})` : "";
