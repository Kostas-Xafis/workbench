/**
 * What `wb` takes on its command line, and what travels when the board is in the cloud (cloudcli.ts, cli.ts): the
 * options, which commands need this computer, which files a command reads, and the shape of the call.
 * Nothing here touches the database or the network, so cloudcli.ts can load it before anything else.
 */
import { parseArgs } from "node:util";

export const OPTION_SPEC = {
	kind: { type: "string" },
	owner: { type: "string" },
	project: { type: "string" },
	area: { type: "string" },
	p: { type: "string" },
	body: { type: "string" },
	branch: { type: "string" },
	session: { type: "string" },
	provider: { type: "string" },
	claim: { type: "boolean" },
	attempt: { type: "string" },
	version: { type: "string" },
	revision: { type: "string" },
	"merge-target": { type: "string" },
	verification: { type: "string" },
	remaining: { type: "string" },
	acceptance: { type: "string" },
	source: { type: "string" },
	status: { type: "string" },
	title: { type: "string" },
	mine: { type: "boolean" },
	agents: { type: "boolean" },
	all: { type: "boolean" },
	lan: { type: "boolean" },
	q: { type: "string", short: "q" },
	group: { type: "string" },
	icon: { type: "string" },
	name: { type: "string" },
	yes: { type: "boolean" },
	archive: { type: "boolean" },
	unarchive: { type: "boolean" },
	// wb project folder <slug> --clear (folders.ts)
	clear: { type: "boolean" },
	write: { type: "boolean" },
	goal: { type: "string" },
	due: { type: "string" },
	done: { type: "boolean" },
	drop: { type: "boolean" },
	reopen: { type: "boolean" },
	active: { type: "boolean" },
	position: { type: "string" },
	header: { type: "string", multiple: true },
	command: { type: "string" },
	preset: { type: "string" },
	param: { type: "string", multiple: true },
	every: { type: "string" },
	max: { type: "string" },
	unit: { type: "string" },
	warn: { type: "string" },
	bad: { type: "string" },
	url: { type: "string" },
	note: { type: "string" },
	resets: { type: "string" },
	global: { type: "boolean" },
	json: { type: "boolean" },
	option: { type: "string", multiple: true },
	on: { type: "string", multiple: true },
	"not-on": { type: "string", multiple: true },
	blocks: { type: "string" },
	pick: { type: "string" },
	approval: { type: "string" },
	recommend: { type: "string", multiple: true },
	default: { type: "string", multiple: true },
	"decide-by": { type: "string" },
	image: { type: "string", multiple: true },
	caption: { type: "string", multiple: true },
	item: { type: "string" },
	retired: { type: "boolean" },
	// wb order
	before: { type: "string" },
	after: { type: "string" },
	top: { type: "boolean" },
	bottom: { type: "boolean" },
	// wb sync (sync.ts, cloudcli.ts)
	key: { type: "string" },
	code: { type: "string" },
	replace: { type: "boolean" },
	"keep-local": { type: "boolean" },
	// wb sync pair --for "Maria": whose device the code adds; wb add/edit --for "Maria" (or anyone): who a person's
	// item waits on (people.ts)
	for: { type: "string" },
	// wb sync pair --org acme-press (repeat, or a comma list): what a member's devices see
	org: { type: "string", multiple: true },
	// wb run: what this one run starts with (dispatch.ts Choices)
	model: { type: "string" },
	effort: { type: "string" },
	mode: { type: "string" },
	// wb run: hand one of your own tasks to the agent first; or only explain the item
	take: { type: "boolean" },
	// wb take: take it over from someone else; or let go of it
	over: { type: "boolean" },
	"let-go": { type: "boolean" },
	explain: { type: "boolean" },
	// wb people limits (cli.ts)
	"at-once": { type: "string" },
	"per-day": { type: "string" },
	cost: { type: "string" },
	// wb tidy (cli.ts)
	authors: { type: "boolean" },
	// wb job (cli.ts, jobrun.ts)
	eta: { type: "string" },
	pid: { type: "string" },
	progress: { type: "string" },
	failed: { type: "string" },
	stopped: { type: "boolean" },
	help: { type: "boolean", short: "h" },
} as const;

export const parseWb = (argv: string[]) => parseArgs({ args: argv, allowPositionals: true, options: OPTION_SPEC });
export type Opts = ReturnType<typeof parseWb>["values"];

// Reject retired flags both before forwarding to an older cloud board and on requests from older clients.
export function checkIndependentItems(o: Opts) {
	if (o.on || o.blocks !== undefined || o["not-on"]) throw new Error("Items are independent. Use wb note to record context on the original task.");
}

/**
 * `wb job run "Title" [options] -- <command…>`: what comes before `--` is wb's, everything after it the command's,
 * options and all. Null when there's no `--` or no command after it.
 */
export function jobRunArgs(argv: string[]): { args: string[]; o: Opts; command: string[] } | null {
	const cut = argv.indexOf("--");
	if (cut < 0 || cut === argv.length - 1) return null;
	const { values, positionals } = parseWb(argv.slice(0, cut));
	return { args: positionals, o: values, command: argv.slice(cut + 1) };
}

/** `wb run`'s --model, --effort and --mode, for that run only ("default" for Claude Code's own model or effort). */
export function runChoicesOf(o: Opts): { model?: string; effort?: string; mode?: string } {
	const v = (s: string | undefined) => (s === undefined ? undefined : s === "default" ? "" : s);
	return Object.fromEntries(
		Object.entries({ model: v(o.model), effort: v(o.effort), mode: o.mode }).filter(([, x]) => x !== undefined),
	);
}

/**
 * The commands that need this computer: its folders, its git, its processes, its files and its server. While the
 * board is in the cloud they say so (cloudcli.ts); every other command runs on the board, wherever it is (cli.ts).
 */
export const COMPUTER_ONLY = new Set([
	"integrate",
	"backup",
	"backups",
	// wb fills in a data source's {env:…} and {stdin} on the computer first, then runs it here or on the cloud board.
	"source",
	"mcp",
	"run",
	"land",
	"runs",
	"continue",
	"stop",
	"serve",
	"open",
	"sync",
]);
/**
 * Commands the cloud board's own command code knows only from some version on. Its ping says which it knows
 * (worker/src/board.ts); `wb` refuses one the cloud board doesn't, rather than have older code read it as another
 * command (an older board read `wb project folder x` as a project called "folder").
 */
export const CLI_FEATURES = ["project folder", "tidy --authors"];
export const featureOf = (args: string[], o: Opts = {}) =>
	args[0] === "project" && args[1] === "folder" ? "project folder" : args[0] === "tidy" && o.authors ? "tidy --authors" : "";

export const needsComputer = (cmd: string | undefined) => cmd !== undefined && COMPUTER_ONLY.has(cmd);

/** A file a command reads on this computer. `image`: a picture (images.ts reads it, with its own limits and words). */
export type NamedFile = { path: string; as: "file" | "image" };

/** The files `wb <args>` reads (report pages, SVG icons, pictures, a JSON import), which a cloud board has to be sent. */
export function filesNamed(args: string[], o: Opts): NamedFile[] {
	const svg = (p: string | undefined) => (p && /\.svg$/i.test(p) ? [{ path: p, as: "file" as const }] : []);
	switch (args[0]) {
		case "add":
			return (o.image ?? []).map((path) => ({ path, as: "image" as const }));
		case "image":
			return args[1] === "add" && args[3] ? [{ path: args[3], as: "image" }] : [];
		case "import":
			return args[1] ? [{ path: args[1], as: "file" }] : [];
		case "report":
			return [...(args[1] ? [{ path: args[1], as: "file" as const }] : []), ...svg(o.icon)];
		case "report-icon":
			return svg(args[2]);
		default:
			return [];
	}
}

/** What `wb` sends the cloud board for one command (POST /api/sync/cli). */
export type CliRequest = {
	args: string[];
	options: Opts;
	/** The folder `wb` runs in: the board finds the project whose folder holds it, as it does here. */
	cwd: string;
	/** The same folder as the board names it, when this computer keeps the project elsewhere (folders.ts). */
	folder?: string;
	/** Who runs `wb` (author.ts): the owner's id, "agent", or what WB_AUTHOR says. */
	author: string;
	/** Who a job it starts is by: the agent's own name when it's known. A cloud board older than this ignores it. */
	jobBy?: string;
	/** CLAUDE_CODE_HOST_SESSION_ID: the session `wb start` links to. */
	session?: string;
	provider?: string;
	run?: number;
	tty: boolean;
	/** The port a board here would be on, for the one line of `wb help` that says. */
	port: number;
	/** The files the command reads, by the path as typed: their bytes in base64 (and what to call them), or what's wrong with them. */
	files: Record<string, { b64?: string; error?: string; label?: string }>;
};

/** What comes back: the output in the order it was written, the exit code, and files the command writes (`wb image save`). */
export type CliReply = { lines: ["out" | "err", string][]; code: number; writes: Record<string, string> };

/** The most one call carries, as an MCP request does (mcp.ts). */
export const CLI_BODY_MAX = 16 * 1024 * 1024;
