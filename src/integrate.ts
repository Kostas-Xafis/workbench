/**
 * Helping an agent wire a project into the workbench, in one place: the rules block that goes into a project's
 * AGENTS.md or CLAUDE.md, the guide `wb integrate` (and the MCP tool integration_guide) prints, the short prompt
 * the board offers to copy, and the check behind Settings → Projects saying which projects are set up.
 *
 * The block sits between markers that carry its version, so running the guide again replaces it rather than
 * adding a second one, and bumping RULES_VERSION shows every project as out of date until it's run there.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { addItem, projects, type Db, type Project } from "./db";
import { toBoard, toLocal } from "./folders";
import { setItemChoice } from "./dispatch";
import { yourName } from "./settings";

/** Bump when RULES changes in a way projects should pick up. */
export const RULES_VERSION = 9;
const START = (v: number) => `<!-- workbench rules v${v}: kept by \`wb integrate\`; run it again to update. Project notes go outside these markers. -->`;
const END = "<!-- /workbench rules -->";
const MARKER = /<!-- workbench rules v(\d+)\b[^>]*-->/;
/** Files an agent reads at the start of a session, in the order the block prefers them. */
export const AGENT_FILES = ["AGENTS.md", "CLAUDE.md"];

/** The rules, as they go into a project's agent file. {{name}} and {{slug}} are filled in. */
const RULES = `## Open work lives on the workbench

{{name}} tracks open work across projects on one board. This project is \`{{slug}}\` there. Use \`wb open\` for the board, the \`wb\` command or the Workbench MCP tools for agent work. Keep tasks, bugs, ideas and requests on the board. Never keep a second list in Markdown.

- **Read the brief.** When a prompt names an item, first use \`wb show <ref>\` (get_item). Read the body, notes and pictures. Record any answer or result from {{name}} word for word with \`wb note\` (add_note) before acting on it.
- **Claim the task.** Use \`wb start <ref> --branch <branch>\` (start_item). File new work first with \`wb add "…"\` (add_item). When asked to pick the next task, use \`wb next --claim\` (start_item with ref "next"). Read the returned brief. Keep the attempt for writes, especially without a linked session (\`--attempt\` or MCP \`attempt\`). If another agent holds it, arrange a handoff. Never reopen or take over work implicitly.
- **Keep the original task.** Record run, sandbox and permission failures with \`wb note <ref> "what passed, what failed, next step"\` (add_note). Never file a separate blocker for these. For an existing dependency use \`wb wait <ref> "why" --on <blocker>\` (wait_item with on). For a decision or check use \`--blocks <ref>\` (add_item with blocks). Follow the answer on the original task.
- **Finish and verify.** Use \`wb done <ref> "what changed"\` (finish_item). Include the branch, revision, merge target, verification and remaining risks where known. Finished work on an unmerged branch is done too. Name the branch so the board can check delivery. Never leave completed work in doing or waiting for a merge, a pull request or CI.
- **Decide what you can.** First read \`wb rulings\` (list_rulings) and follow them. Ask about money, accounts, stores, irreversible actions or what the product should be. Record a decision only when {{name}} has given an answer. Turn a draft of a human ruling into one clear line with \`wb rule <id> "…"\` (update_ruling).
- **Ask clearly.** Read \`wb guide\` before your first request. Give your recommendation and why. Use one decision for related questions (\`--pick many\`). Consequential or uncertain decisions need explicit answers. Only low-risk reversible choices may use \`--approval routine\` for timed defaults. Use a check for numbered steps with expected results, setup for exact clicks and what to copy back, and a notice for what changed. Reviews and notices close after the usual wait. Write for a phone, in plain words with all needed information in the body. Use \`--goal\` for the goal it serves.
- **Attach evidence.** Anything on screen gets a screenshot on its item with \`wb image add <ref> shot.png "what to look at"\` (attach_image). Keep the file out of the repo.
- **Jobs only for long local commands with a clear finish** (builds, test suites, training). Run servers, previews, watchers and quick checks directly. Close manual reports on every exit. Use \`wb job run "what it is" -- <command>\` (job) so the board shows where it runs and when it ends.
- **Item refs** go in brackets at the end of commit titles and PR titles. Keep refs out of code and committed docs. A pull request number is never an item ref.
- **No wb and no MCP server?** End your report with a "For the workbench" list of what to add, start, finish or ask, and {{name}} files it.`;

export function rulesBlock(db: Db, slug: string) {
	return blockFor(yourName(db), slug);
}
const blockFor = (name: string, slug: string) => `${START(RULES_VERSION)}\n${RULES.replaceAll("{{name}}", name).replaceAll("{{slug}}", slug)}\n${END}`;

/**
 * What the guide needs from the board: your name and its projects. From this computer's database, or, while it
 * syncs, from the cloud board (cloudcli.ts, relay.ts), whose projects keep the folders they have on this computer.
 */
export type BoardView = { name: string; projects: Pick<Project, "slug" | "name" | "path">[] };

export type AgentFiles = {
	/** current: the block at today's version · outdated: an older one · manual: rules written by hand, no block · none */
	state: "current" | "outdated" | "manual" | "none";
	/** The file holding the block (or the hand-written rules); else where the block should go. */
	file: string;
	version: number | null;
	files: string[];
};

const read = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

/** Where a project's agent rules stand: the block and its version, hand-written workbench rules, or nothing. */
export function agentFiles(board: string): AgentFiles {
	// The folder on this computer (folders.ts).
	const folder = toLocal(board);
	const found = AGENT_FILES.map((f) => ({ f, text: folder ? read(join(folder, f)) : null })).filter((x) => x.text !== null) as { f: string; text: string }[];
	const files = found.map((x) => x.f);
	// Both files can hold a block (one copied into the other); the oldest decides.
	const blocks = found.filter((x) => MARKER.test(x.text)).map((x) => ({ f: x.f, v: Number(MARKER.exec(x.text)![1]) })).sort((a, b) => a.v - b.v);
	if (blocks.length) return { state: blocks[0].v >= RULES_VERSION ? "current" : "outdated", file: blocks[0].f, version: blocks[0].v, files };
	const manual = found.find((x) => /\bwb (show|start|done|add|ls)\b|\bworkbench\b/i.test(x.text));
	if (manual) return { state: "manual", file: manual.f, version: null, files };
	// AGENTS.md is what every agent but Claude Code reads, and CLAUDE.md can pull it in (`@AGENTS.md`); Codex reads
	// no CLAUDE.md, so rules put there never reach it.
	return { state: "none", file: "AGENTS.md", version: null, files };
}

/** The rules are in CLAUDE.md only: Claude Code follows them, and Codex and the rest never see them. */
function onlyClaude(folder: string, files: AgentFiles) {
	if (files.state === "none" || files.file !== "CLAUDE.md") return false;
	// An AGENTS.md with a block of its own, or one that sends its reader to CLAUDE.md, is fine as it is.
	const agents = read(join(folder, "AGENTS.md"));
	return agents === null || !(MARKER.test(agents) || agents.includes("CLAUDE.md"));
}

/** What Claude Code on this computer knows of the workbench: its MCP server, and whether wb runs without asking. */
export function harness(folder: string) {
	const home = homedir();
	let mcp = "";
	try {
		const cfg = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
		const s = cfg?.mcpServers?.wb ?? cfg?.projects?.[folder]?.mcpServers?.wb;
		if (s) mcp = s.type === "http" || s.url ? `HTTP · ${s.url}` : `stdio · ${[s.command, ...(s.args ?? [])].join(" ")}`;
	} catch {}
	if (!mcp) {
		try {
			if (JSON.parse(readFileSync(join(folder, ".mcp.json"), "utf8"))?.mcpServers?.wb) mcp = "in this project's .mcp.json";
		} catch {}
	}
	const allow: string[] = [];
	for (const f of [join(home, ".claude/settings.json"), join(folder, ".claude/settings.json"), join(folder, ".claude/settings.local.json")]) {
		try {
			allow.push(...(JSON.parse(readFileSync(f, "utf8"))?.permissions?.allow ?? []));
		} catch {}
	}
	return {
		mcp,
		wbAllowed: allow.some((r) => /^Bash\(wb[ :]/.test(r)),
		mcpAllowed: allow.some((r) => r === "mcp__wb" || r.startsWith("mcp__wb__")),
	};
}

/** The repository a folder is in (the folder itself when it's in none). */
export function repoRoot(dir: string) {
	for (let d = dir; d !== dirname(d); d = dirname(d)) if (existsSync(join(d, ".git"))) return d;
	return dir;
}

const slugOf = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";

/** The short prompt the board offers to copy. With a folder, it names it, for a session started elsewhere. */
export function integratePrompt(folder?: string) {
	return `${folder ? `Set up ${folder}` : "Set this project up"} to work with my Workbench: run \`wb integrate${folder ? ` ${folder}` : ""}\` and follow what it says. Ask me before you add the project to the board, change my Claude Code settings or move any to-do lists.`;
}

/** The title of the task Settings → Projects files when you ask an agent to set a project up (agentTask). */
export const AGENT_TASK_TITLE = "Bring the workbench rules for agents up to date";
/** What a run of it starts with, unless the item says otherwise: a small, mechanical job. */
export const AGENT_TASK_CHOICES = { model: "sonnet", effort: "low" } as const;

/**
 * The agent task behind Settings → Projects' "Update agents": an open one of the project's already filed, else a new
 * one, for the board to start a run on (routes.ts). Its body is the brief: what the copied prompt said, with what
 * you approved by clicking (the rules block, committed) and what still waits on you (everything else the guide asks
 * first about), since nobody watches the run.
 */
export function agentTask(db: Db, slug: string, author = "kostas"): number {
	const p = projects(db).find((x) => x.slug === slug);
	if (!p) throw new Error(`no project "${slug}"`);
	if (p.archived_at) throw new Error(`${p.name} is archived`);
	if (!p.path) throw new Error(`${p.name} has no folder (Settings → Projects)`);
	const open = db
		.query("SELECT id FROM items WHERE project = ? AND title = ? AND status IN ('todo', 'doing', 'waiting') ORDER BY id DESC LIMIT 1")
		.get(slug, AGENT_TASK_TITLE) as { id: number } | null;
	if (open) return open.id;
	const name = yourName(db);
	const id = addItem(
		db,
		{
			project: slug,
			title: AGENT_TASK_TITLE,
			kind: "task",
			owner: "agent",
			body: `${name} asked for this from Settings → Projects: put the workbench's current rules into this project's agent file (AGENTS.md or CLAUDE.md), so every agent session here uses the board.

1. Run \`wb integrate --project ${slug}\` (or the MCP tool integration_guide with project ${slug}) and follow its steps.
2. Make the change in the folder you work in: your own worktree when you have one, not the project folder the guide names.
3. Adding or updating the rules block, markers included, is approved: commit it on your branch.
4. Don't do anything else the guide says to ask about first (adding the project to the board, changing Claude Code's settings, moving to-do lists). If one of them is needed, file it as one decision for ${name}, with your recommendation.
5. Finish with a note saying which file changed and to which rules version.`,
		},
		author,
	);
	setItemChoice(db, id, AGENT_TASK_CHOICES);
	return id;
}

/** The guide `wb integrate` prints for a folder: what's there now, the steps that are left, and the block. */
export function integrationGuide(db: Db, dir: string) {
	return guideFor({ name: yourName(db), projects: projects(db) }, dir);
}

/** The same guide for a board seen from afar: `wb integrate` and integration_guide while this computer syncs. */
export function guideFor(board: BoardView, dir: string) {
	const { name } = board;
	// The deepest project folder dir is in, as projectForPath in db.ts: the board names it as its own (folders.ts).
	const at = toBoard(dir);
	const project = board.projects
		.filter((p) => p.path && (at === p.path || at.startsWith(`${p.path}/`)))
		.sort((a, b) => b.path.length - a.path.length)[0];
	const root = (project?.path && toLocal(project.path)) || repoRoot(dir);
	const files = agentFiles(root);
	const h = harness(root);
	const slug = project?.slug ?? suggestSlug(board, root);
	const out: string[] = [];
	const step = (title: string, body: string) => out.push(`## ${out.length}. ${title}\n\n${body}`);

	out.push(`# Wiring ${project?.name ?? basename(root)} into the workbench

The workbench is ${name}'s local board of open work across projects (http://localhost:4321). This guide sets one project up so every agent session in it uses the board: the project on the board, the board's rules in the project's agent file, and Claude Code able to reach it. Run it again any time: it says what's already done.

Where things stand now:
- Folder: ${root}
- On the board: ${project ? `yes, as \`${project.slug}\` ("${project.name}")` : "no"}
- Agent rules: ${{
		current: `${files.file} has the workbench rules (v${files.version}, the latest)`,
		outdated: `${files.file} has the workbench rules v${files.version}; the latest is v${RULES_VERSION}`,
		manual: `${files.file} has workbench rules written by hand, without the standard block`,
		none: files.files.length ? `${files.files.join(" and ")} without any workbench rules` : "no AGENTS.md or CLAUDE.md yet",
	}[files.state]}
- Claude Code: ${h.mcp ? `has the workbench MCP server (${h.mcp})` : "doesn't have the workbench MCP server"}; ${h.wbAllowed ? "runs `wb` without asking" : "asks before each `wb` command"}

Do the steps below that aren't done yet, in order. Ask ${name} where a step says so, and don't commit anything unless ${name} asks.`);

	if (!project)
		step(
			"Put the project on the board (ask first)",
			`Ask ${name} whether to add this folder to the board, and under which name. Suggested:

\`\`\`bash
wb project ${slug} ${root} "${basename(root)}"
\`\`\`

The slug can't change later (items, reports and links point at it), so settle it before you run this. Items added from inside this folder then belong to the project.`,
		);
	else step("The project is on the board", `Nothing to do: it's \`${project.slug}\`. \`wb ls\` lists its open items.`);

	const block = blockFor(name, slug);
	const committed = `\n\nThe file is committed with the project, so every session and every agent sees it. Mention the change in your report; ${name} decides when to commit it.`;
	if (onlyClaude(root, files))
		step(
			"Move the agent rules to AGENTS.md",
			`The rules are in CLAUDE.md, which only Claude Code reads: Codex and most other agents read AGENTS.md, so they never see them.

- ${files.files.includes("AGENTS.md") ? "Add the block at the end of this guide to AGENTS.md" : "Create AGENTS.md with the block at the end of this guide"}, markers included, near the top.
- In CLAUDE.md, put the line \`@AGENTS.md\` in place of ${files.state === "manual" ? "the hand-written workbench rules" : `everything from \`<!-- workbench rules v${files.version}\` to \`<!-- /workbench rules -->\``}: Claude Code reads the rules through it. Leave the rest of the file alone${files.state === "manual" ? ", with what is specific to this project (its own docs, roles or workflow)" : ""}.${committed}`,
		);
	else if (files.state === "current") step("Agent rules", `Nothing to do: ${files.file} has the latest block.`);
	else
		step(
			files.state === "outdated" ? "Update the agent rules" : "Add the agent rules",
			{
				outdated: `Replace everything from \`<!-- workbench rules v${files.version}\` to \`<!-- /workbench rules -->\` in ${files.file} with the block at the end of this guide, markers included. Leave the rest of the file alone.`,
				manual: `${files.file} already has workbench rules written by hand. Put the block at the end of this guide in their place, markers included. Keep only what is specific to this project (its own docs, roles or workflow) and put it just after the block, outside the markers, so a later update can't overwrite it. Drop the lines the block already covers.`,
				none: `${files.files.includes(files.file) ? `Add the block at the end of this guide to ${files.file}` : `Create ${files.file} with the block at the end of this guide`}, markers included. Put it near the top, after any short description of the project, so agents read it early. ${files.files.includes("CLAUDE.md") ? "Check that CLAUDE.md pulls AGENTS.md in (a line `@AGENTS.md`); if it doesn't, add that line: Claude Code reads CLAUDE.md, and the other agents AGENTS.md." : "Claude Code reads CLAUDE.md, so also make a CLAUDE.md that says `@AGENTS.md`."}`,
			}[files.state as "outdated" | "manual" | "none"] + committed,
		);

	const setup: string[] = [];
	if (!h.mcp)
		setup.push(`- The workbench MCP server, so agents have the board as tools (it works without the board running):\n\n  \`\`\`bash\n  claude mcp add -s user wb -- wb mcp\n  \`\`\``);
	if (!h.wbAllowed || !h.mcpAllowed)
		setup.push(`- Let \`wb\`${h.mcp || !h.mcpAllowed ? " and the MCP tools" : ""} run without a permission prompt each time: add ${[!h.wbAllowed && '`"Bash(wb:*)"`', !h.mcpAllowed && '`"mcp__wb"`'].filter(Boolean).join(" and ")} to \`permissions.allow\` in \`~/.claude/settings.json\` (create the list if it isn't there; keep everything else).`);
	if (setup.length)
		step("Claude Code on this computer (ask first)", `These are once per computer, not per project. Ask ${name} before changing either:\n\n${setup.join("\n")}\n\nA new session picks them up.`);
	else step("Claude Code on this computer", "Nothing to do: it has the MCP server and runs `wb` without asking.");

	step(
		"Move open work onto the board (ask first)",
		`Look for open work kept in files: TODO.md or similar, unchecked \`- [ ]\` lists in docs, "next steps" or "open questions" sections, a PLAN with a queue. Don't count the history of done work, or specs. If you find any, show ${name} the list (file and what's in it) and ask whether to move it. For each piece moved, \`wb add\` one item that makes sense by itself (\`wb guide\`), then remove it from the file, or leave a line saying the open work is on the board; keep the old text in the project's history or archive folder if it has one. Then change any rule in the project's docs that tells agents to write such work into a file, so new work goes on the board too. Nothing found: say so in one line.`,
	);
	step(
		"Check",
		`Run the project's own checks (tests, lint, any check on its docs) once you've changed files. If one rejects something in the block, tell ${name} rather than changing the block or the check.`,
	);
	step(
		"Report",
		`Tell ${name} in a few lines what you changed (files, settings, items added) and what you left for them. Settings → Projects on the board now shows this project's agent rules as up to date.`,
	);
	out.push(`## The block\n\nCopy it exactly, markers included:\n\n${block}`);
	return out.join("\n\n");
}

function suggestSlug(board: BoardView, root: string) {
	const taken = new Set(board.projects.map((p) => p.slug));
	let s = slugOf(basename(root));
	for (let n = 2; taken.has(s); n++) s = `${slugOf(basename(root))}-${n}`;
	return s;
}

/** For Settings → About: the prompt to copy, and how many projects on the board have the rules at each state. */
export function integrateSummary(db: Db) {
	const counts = { current: 0, outdated: 0, manual: 0, none: 0 };
	const behind: string[] = [];
	for (const p of projects(db)) {
		if (p.archived_at || !p.path) continue;
		const s = agentFiles(p.path).state;
		counts[s]++;
		if (s !== "current") behind.push(p.name);
	}
	return { prompt: integratePrompt(), version: RULES_VERSION, counts, behind };
}
