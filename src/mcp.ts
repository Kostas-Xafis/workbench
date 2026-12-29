/**
 * The workbench as an MCP server: the same items, trackers, reports and links agents reach with `wb`, as tools,
 * resources, prompts and completions. One dispatcher, two transports:
 *
 * - stdio: `wb mcp` (Claude Code: `claude mcp add -s user wb -- wb mcp`). Its default project is the one whose
 *   folder the client started it in, like `wb` itself.
 * - Streamable HTTP: POST http://localhost:4321/mcp on the board (`?project=slug` sets the default project).
 *   This computer only: loopback peers, a localhost Host, no foreign Origin.
 *
 * Dual-era (spec 2026-07-28, basic/versioning): a request whose `_meta` names a protocol version is served
 * statelessly, as that revision; `initialize` picks a legacy revision (2025-11-25 back to 2024-11-05) for the
 * rest of a stdio process, and over HTTP the MCP-Protocol-Version header says which one each request speaks.
 * Results are shaped for the revision they answer: `resultType`, caching hints and serverInfo in `_meta` for
 * 2026-07-28; titles, structured content and resource links only where that revision has them.
 *
 * The vault is reached only through Kostas: vault_list and vault_get open a password window on this computer for
 * every request (vaultask.ts). Data source secrets and deletions of items or reports are not here. An image
 * can be removed: it's an agent's way to replace a picture it got wrong, and the item's history keeps the line.
 */
// `text`, not `file`: the cloud board (worker/) bundles this with esbuild, which takes no file imports.
import { claim, guardWrite, nextTask } from "./claims";
import { sessionIdentity } from "./session";
import iconSvg from "../ui/icon.svg" with { type: "text" };
import {
	addLink,
	addNote,
	answerItem,
	getItem,
	getReport,
	htmlText,
	itemOptions,
	KINDS,
	listItems,
	memberLine,
	listLinks,
	listReports,
	open,
	OWNERS,
	projectForPath,
	projects,
	publishReport,
	reportHtml,
	resolveItem,
	search,
	reportLeftWithoutIcon,
	setReportIcon,
	STATUSES,
	updateItem,
	type Db,
	type Item,
	type ItemPatch,
	type Note,
	type Status,
} from "./db";
import { toBoard, useLocalFolders } from "./folders";
import { applyDue, deadlineText, defaultText, itemPicks, itemRecommended, needsKostas } from "./asks";
import { BRIEF_RULES_SHORT, checkBrief, MERGE_WAIT, waitsForMerge } from "./brief";
import { changeText, checkChange, fileItem, type Filed } from "./filing";
import { activeGoal, addGoal, dueText, GOAL_STATUSES, goalLine, goalsWithStats, goalTitle, needGoal, updateGoal, type GoalInfo } from "./goals";
import { runData, runText } from "./checkruns";
import { integrationGuide } from "./integrate";
import { removeLinks, topUnblockers, waitOn } from "./links";
import { agentGit } from "./agents";
import { addImage, imageBytes, imageData, imageInfo, imageSummary, prepareImage, removeImage, type Prepared } from "./images";
import { PRESETS } from "./presets";
import {
	addRuling,
	getRuling,
	itemRulings,
	listRulings,
	RELEVANT,
	repeatWarning,
	retireRuling,
	rulingSource,
	similarRulings,
	updateRuling,
	type Ruling,
} from "./rulings";
import { ownerDefaultsText, yourName } from "./settings";
import { forName } from "./people";
import { noteMcpContact } from "./setup";
import { noteAlive } from "./alive";
import { listSources } from "./sources";
import { STALLED_DAYS, WAITING_DAYS, staleLabel } from "./stale";
import {
	addTracker,
	cleanReading,
	describeSource,
	listTrackers,
	meterText,
	parseEvery,
	parseReading,
	recordReading,
	refreshTracker,
	removeTracker,
	resolveTracker,
	stopRuns,
	TRACKER_KINDS,
	trackerHistory,
	trackerText,
	updateTracker,
	type Meter,
	type Reading,
	type Tracker,
	type TrackerPatch,
} from "./trackers";
import { briefText } from "./today";
import { latestRun, memberWrote, runLine } from "./dispatch";
import { askPermission, permissionResult, waitPermission } from "./live";
import { FILE_MINUTES, getForAgent, getReply, listForAgent, listReply, type Delivery } from "./vaultask";
import { endJob, startJob, thisComputer, updateJob, type Job } from "./jobs";
/** A run id as an environment variable or header gives it, or undefined. */
const runOf = (s: string | null | undefined) => (s && /^\d{1,9}$/.test(s.trim()) ? Number(s.trim()) : undefined);

const BOARD = `http://localhost:${Number(process.env.WB_PORT ?? 4321)}`;
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED = [MODERN, ...LEGACY];
const M = "io.modelcontextprotocol/";
const VERSION = "1.0.0";
const OPEN: Status[] = ["todo", "doing", "waiting"];

const ICON = `data:image/svg+xml;base64,${Buffer.from(iconSvg).toString("base64")}`;
const SERVER_INFO = {
	name: "workbench",
	title: "Workbench",
	version: VERSION,
	description: "{{name}}'s board of open work across projects: items, status trackers, reports and links.",
	icons: [{ src: ICON, mimeType: "image/svg+xml", sizes: ["any"] }],
	websiteUrl: BOARD,
};
const CAPABILITIES = { tools: {}, resources: {}, prompts: {}, completions: {} };

// {{name}} and {{owner-defaults}} in what agents read are filled in per request (personal), from the board's settings.
const INSTRUCTIONS = `{{name}}'s local board of open work across projects. Open work lives here, never in markdown lists.
- Items are wb-xxxx. A prompt naming one: get_item first, its body and notes are the brief. Starting work {{name}} gave you: start_item its item (list_items q) or add_item one; finish_item with what changed and where. Finished on a branch that isn't merged is done too: finish_item naming the branch (the board shows it as waiting to be merged, and notices the merge); never leave it doing or waiting for a merge, a PR or CI. What you leave for {{name}} is its own item.
- Claim an assigned item with start_item or pass ref "next" for the next eligible task. Use its brief and pass the returned attempt on subsequent writes. Pass the version to reject a stale edit. When blocked or finished, include verification, remaining risks, branch, revision and merge_target where known.
- Kinds: task, bug (code); check ({{name}} tries it on a device: write steps); review (only {{name}} can judge); decision (only {{name}} can answer); setup (accounts, consoles, stores); notice (what changed; doesn't wait on them); idea. {{owner-defaults}} {{name}} is owner kostas.
- Decide yourself and keep moving; ask only about money, accounts, stores, what can't be undone, or what the product should be. Use pick "many" for related choices. Only reversible low-risk decisions may use approval "routine" for timed defaults. File changes as notices.
- Blocked on {{name}}? add_item with blocks: <your item> files the ask and waits in one call (or wait_item on). Your item returns to todo when it's answered: don't poll. The board may run you unwatched: put questions on the board, not in the chat. Agents never start agents.
- {{name}} reads on a phone: an item stands alone, in plain words, with a screenshot (attach_image) for anything on screen.
- Rulings are {{name}}'s standing answers (project_overview, list_rulings): read before you ask, and follow them. Picking up an answered decision: rewrite its drafted ruling as one clear line (update_ruling). add_ruling only for a rule {{name}} states.
- Goals: give the items you file the goal they serve (add_item goal); don't create goals unless asked. Trackers (quotas): list before using one up, refresh after. Reports need their own colour icon. Jobs only for long local work with a clear finish (builds, test suites, training). Never track servers, previews, watchers or quick checks. Use \`wb job run "what it is" -- <command>\` (or job), so the board shows it.
- Secrets: never ask {{name}} to paste one. vault_get opens a password window on their computer and hands you a private .env file; vault_list shows names. If they say no, don't ask again.
- Tools default to this folder's project; project (a slug, "*" for all where a tool lists) works elsewhere.`;

/**
 * Fills {{name}} (Settings → "Your name") and {{owner-defaults}} (who gets each kind) into text agents read, as the
 * settings are at this request: they can change while the board, or a stdio server, runs.
 */
function personal<T>(v: T, c: Conn): T {
	const name = yourName(c.db);
	let defaults: string | undefined;
	const fill = (t: string) =>
		t.replaceAll("{{name}}", () => name).replaceAll("{{owner-defaults}}", () => (defaults ??= ownerDefaultsText(c.db)));
	const walk = (x: unknown): unknown =>
		typeof x === "string"
			? fill(x)
			: Array.isArray(x)
				? x.map(walk)
				: x && typeof x === "object"
					? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
					: x;
	return walk(v) as T;
}

/* ---------- JSON-RPC plumbing ---------- */

type Id = string | number;
type Rpc = { jsonrpc?: string; id?: Id | null; method?: unknown; params?: Record<string, unknown> };
type Json = Record<string, unknown>;

class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
		/** The HTTP status when this ends a Streamable HTTP request. */
		readonly http = 200,
	) {
		super(message);
	}
}
/** A failure the model can act on: reported as a tool result with isError, not a protocol error. */
class ToolError extends Error {}

const unsupported = (requested: unknown) =>
	new RpcError(-32022, "Unsupported protocol version", { supported: SUPPORTED, requested }, 400);
const mismatch = (message: string) => new RpcError(-32020, `Header mismatch: ${message}`, undefined, 400);

/** One client connection: a stdio process, or a single HTTP request. */
type Conn = {
	folder?: string;
	transport: "stdio" | "http";
	db: Db;
	/** The default project for tools and prompts. */
	project?: string;
	/** The desktop-app session the client runs in (stdio), so start_item links it. */
	session?: string;
	provider?: string;
	/** The legacy revision `initialize` picked (stdio). */
	legacy?: string;
	/** The HTTP MCP-Protocol-Version header. */
	header?: string;
	/** The board run this serves (WB_RUN, x-wb-run): it lists and answers the permission tool. */
	run?: number;
	/** Where the client runs, for the jobs it reports: this computer, or on the cloud board the device whose token it has. */
	device?: string;
};

/** What a request speaks: the revision, and whether results get the 2026-07-28 shape. */
type Era = { version: string; modern: boolean };

function eraOf(m: Rpc, c: Conn): Era {
	const meta = (m.params?._meta ?? {}) as Json;
	const v = meta[`${M}protocolVersion`];
	if (v !== undefined) {
		if (typeof v !== "string" || !SUPPORTED.includes(v)) throw unsupported(v);
		return { version: v, modern: v === MODERN };
	}
	if (c.transport === "stdio") return { version: c.legacy ?? LEGACY[0], modern: false };
	// Without the header, a client older than 2025-06-18 (the spec says to assume 2025-03-26).
	return { version: c.header ?? "2025-03-26", modern: false };
}

const since = (era: Era, v: string) => era.version >= v;

/** The standard result fields of the revision: resultType, caching hints and serverInfo for 2026-07-28. */
function shape(era: Era, result: Json, cache?: { ttlMs: number; scope: "public" | "private" }): Json {
	if (!era.modern) return result;
	return {
		resultType: "complete",
		...result,
		...(cache ? { ttlMs: cache.ttlMs, cacheScope: cache.scope } : {}),
		_meta: { [`${M}serverInfo`]: { name: SERVER_INFO.name, version: VERSION }, ...((result._meta as Json) ?? {}) },
	};
}

function serverInfo(era: Era): Json {
	if (since(era, "2025-11-25")) return SERVER_INFO;
	const { name, title, version } = SERVER_INFO;
	return since(era, "2025-06-18") ? { name, title, version } : { name, version };
}

/* ---------- Argument schemas, checked before a tool runs ---------- */

type Schema = {
	type?: "object" | "string" | "integer" | "number" | "boolean" | "array" | "null";
	description?: string;
	properties?: Record<string, Schema>;
	required?: string[];
	additionalProperties?: boolean;
	enum?: readonly (string | number)[];
	items?: Schema;
	anyOf?: Schema[];
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	minItems?: number;
	maxItems?: number;
};

function check(v: unknown, s: Schema, at: string): string | null {
	if (s.anyOf) {
		const errs = s.anyOf.map((alt) => check(v, alt, at));
		return errs.includes(null) ? null : errs[0];
	}
	const name = at || "arguments";
	switch (s.type) {
		case "object": {
			if (!v || typeof v !== "object" || Array.isArray(v)) return `${name} must be an object`;
			const o = v as Json;
			for (const k of s.required ?? []) if (o[k] === undefined) return `${at ? `${at}.` : ""}${k} is required`;
			for (const [k, x] of Object.entries(o)) {
				const p = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
				if (!p) {
					if (s.additionalProperties === false) return `${at ? `${at}.` : ""}${k} is not a parameter of this tool`;
					continue;
				}
				if (x === undefined) continue;
				const e = check(x, p, at ? `${at}.${k}` : k);
				if (e) return e;
			}
			return null;
		}
		case "string":
			if (typeof v !== "string") return `${name} must be a string`;
			if (s.minLength !== undefined && v.trim().length < s.minLength) return `${name} can't be empty`;
			if (s.maxLength !== undefined && v.length > s.maxLength) return `${name} is over ${s.maxLength} characters`;
			break;
		case "integer":
		case "number":
			if (typeof v !== "number" || !Number.isFinite(v) || (s.type === "integer" && !Number.isInteger(v)))
				return `${name} must be ${s.type === "integer" ? "an integer" : "a number"}`;
			if (s.minimum !== undefined && v < s.minimum) return `${name} must be at least ${s.minimum}`;
			if (s.maximum !== undefined && v > s.maximum) return `${name} must be at most ${s.maximum}`;
			break;
		case "boolean":
			if (typeof v !== "boolean") return `${name} must be true or false`;
			break;
		case "null":
			if (v !== null) return `${name} must be null`;
			break;
		case "array": {
			if (!Array.isArray(v)) return `${name} must be an array`;
			if (s.minItems !== undefined && v.length < s.minItems) return `${name} needs at least ${s.minItems}`;
			if (s.maxItems !== undefined && v.length > s.maxItems) return `${name} takes at most ${s.maxItems}`;
			for (let i = 0; i < v.length; i++) {
				const e = s.items && check(v[i], s.items, `${name}[${i}]`);
				if (e) return e;
			}
			break;
		}
	}
	if (s.enum && !s.enum.includes(v as string)) return `${name} must be one of ${s.enum.join(", ")}`;
	return null;
}

const str = (description: string, more: Schema = {}): Schema => ({ type: "string", description, ...more });
// Instructions say it once: tools default to this folder's project; pass project (a slug, or "*" for all where it lists).
const PROJECT: Schema = { type: "string" };
const ALL_PROJECTS: Schema = { type: "string" };
const HANDOFF_FIELDS = {
	branch: { type: "string" }, revision: { type: "string" }, merge_target: { type: "string" },
	verification: { type: "string" }, remaining: { type: "string" },
} as const;
const handoffFields = (a: Partial<Record<keyof typeof HANDOFF_FIELDS, string>>) => ({ branch: a.branch, revision: a.revision, merge_target: a.merge_target, verification: a.verification, remaining: a.remaining });
const WRITE_GUARD = { attempt: { type: "string" }, version: { type: "integer" } } as const;
const REF: Schema = { type: "string", minLength: 1 };
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

/* ---------- Text for the model ---------- */

const projectOf = (c: Conn, p?: string, required = true): string | undefined => {
	if (p !== undefined && p !== "" && p !== "*") {
		const all = projects(c.db);
		const want = p.trim().toLowerCase();
		const found = all.find((x) => x.slug === p) ?? all.find((x) => x.slug.toLowerCase() === want || x.name.toLowerCase() === want);
		if (!found) throw new ToolError(`no project "${p}"; there are: ${all.map((x) => x.slug).join(", ")}`);
		return found.slug;
	}
	if (p === "*") return undefined;
	if (c.project) return c.project;
	if (required)
		throw new ToolError(`which project? Pass project: one of ${projects(c.db).map((x) => x.slug).join(", ")}`);
	return undefined;
};

const itemId = (c: Conn, ref: string) => {
	const id = resolveItem(c.db, ref);
	if (id === undefined) throw new ToolError(`no item "${ref}" (list_items finds them)`);
	return id;
};

/** Who has it: the agent, or the person it waits on (people.ts forName: the owner, a member, "anyone"). */
const WHO = (c: Conn, i: Pick<Item, "owner" | "for_person">) => (i.owner === "kostas" ? forName(c.db, i.for_person) : "agent");

function itemLine(c: Conn, i: Item, withProject: boolean) {
	const bits = [
		`wb-${i.ref}`,
		`P${i.priority}`,
		i.kind,
		`for ${WHO(c, i)}`,
		i.status,
		withProject ? `[${i.project}]` : "",
		i.area ? `(${i.area})` : "",
	].filter(Boolean);
	const due = OPEN.includes(i.status) && i.owner === "kostas" ? deadlineText(i) : "";
	const extra = [i.member_touched && `(${memberLine(i.member_touched)})`, i.goal_id != null && `goal: ${goalTitle(c.db, i.goal_id)}`, i.branch && `branch ${i.branch}`, i.answer && `answered: ${i.answer} (${i.answer_source || "source unknown"})`, i.kind === "decision" && !i.answer && i.approval !== "routine" && "explicit answer required", due, i.image_count && `${i.image_count} image${i.image_count > 1 ? "s" : ""}`, i.unblocks && `unblocks ${i.unblocks}`, i.stale && staleLabel(i.stale)].filter(Boolean).join(" · ");
	return `${bits.join(" ")}: ${i.title}${extra ? ` · ${extra}` : ""}`;
}

const linkLine = (l: { ref: string; title: string; status: string; answer: string }) =>
	`wb-${l.ref} ${l.answer ? "answered" : l.status}: ${l.title}`;
const linkJson = (l: { ref: string; title: string; status: string; owner: string; kind: string; answer: string }) => ({
	ref: `wb-${l.ref}`,
	title: l.title,
	kind: l.kind,
	owner: l.owner,
	status: l.status,
	answer: l.answer || undefined,
});

/** The latest agent run the board started on it (dispatch.ts), for get_item; undefined when none. */
function runJson(db: Db, id: number) {
	const r = latestRun(db, id);
	return r ? { id: r.id, ...(r.kind === "land" ? { kind: r.kind } : {}), status: r.status, started_at: r.started_at, ended_at: r.ended_at ?? undefined, session: r.session || undefined, cost: r.cost ?? undefined, error: r.error || undefined, result: r.result ? r.result.slice(0, 500) : undefined } : undefined;
}

function itemText(c: Conn, i: NonNullable<ReturnType<typeof getItem>>) {
	const lines = [
		`wb-${i.ref}: ${i.title}`,
		`${i.project} · ${i.kind} · for ${WHO(c, i)} · ${i.status} · P${i.priority}${i.area ? ` · ${i.area}` : ""}`,
	];
	// A member wrote or changed it, or what it waits on: the agent reads it as their request (people.ts).
	const member = memberWrote(c.db, i.id);
	if (member) lines.push(`(${memberLine(member)})`);
	if (i.stale) lines.push(`stale: ${staleLabel(i.stale)} (since ${i.stale.since})`);
	if (i.branch || i.session) lines.push([i.branch && `branch ${i.branch}`, i.session && `session ${i.session}`].filter(Boolean).join(" · "));
	if (i.goal_id != null) lines.push(`goal: #${i.goal_id} ${goalTitle(c.db, i.goal_id)}`);
	if (i.sources) lines.push(`from: ${i.sources}`);
	if (i.body) lines.push("", i.body);
	if (i.images.length) lines.push("", "images (see one with get_image):", ...i.images.map((m) => `  ${imageSummary(m)}`));
	const options = itemOptions(i);
	const rec = itemRecommended(i);
	if (options.length)
		lines.push("", i.pick === "many" ? "options (several can be picked):" : "options:", ...options.map((o, n) => `  ${n + 1}. ${o}${rec.includes(o) ? " (recommended)" : ""}`));
	if (i.kind === "decision" && !i.answer && i.approval !== "routine") lines.push("", "Requires an explicit answer. Recommendations never grant approval.");
	else if (i.default_answer) lines.push("", `if ${yourName(c.db)} says nothing: ${defaultText(i)}`);
	if (deadlineText(i) && OPEN.includes(i.status)) lines.push(`deadline: ${deadlineText(i)}`);
	if (i.answer) lines.push("", `answer: ${i.answer} (${i.answer_source || "source unknown"})`);
	const checkRun = runText(c.db, i.id);
	if (checkRun) lines.push("", checkRun);
	if (i.waits_on.length) lines.push("", "waits on:", ...i.waits_on.map((l) => `  ${linkLine(l)}`));
	if (i.blocks.length) lines.push("", "blocks (waiting on this):", ...i.blocks.map((l) => `  ${linkLine(l)}`));
	const rulings = itemRulings(c.db, i.id);
	if (rulings.length) lines.push("", "rulings from it:", ...rulings.map((r) => `  ${rulingLine(r)}`));
	const run = latestRun(c.db, i.id);
	if (run) lines.push("", `latest agent run the board started: ${runLine(run)}`);
	lines.push("", "history:", ...i.notes.map((n) => `  ${n.at} ${n.author ? `${n.author}: ` : ""}${n.text}`));
	return lines.join("\n");
}

const itemJson = (i: Item) => ({
	ref: `wb-${i.ref}`,
	project: i.project,
	goal_id: i.goal_id ?? undefined,
	title: i.title,
	kind: i.kind,
	owner: i.owner,
	status: i.status,
	priority: i.priority,
	rank: i.rank ?? undefined,
	area: i.area || undefined,
	member: i.member_touched ? memberLine(i.member_touched) : undefined,
	branch: i.branch || undefined,
	session: i.session || undefined,
	version: i.version,
	session_provider: i.session_provider || undefined,
	session_device: i.session_device || undefined,
	acceptance: i.acceptance || undefined,
	revision: i.revision || undefined,
	merge_target: i.merge_target || undefined,
	verification: i.verification || undefined,
	remaining: i.remaining || undefined,
	needs_review: !!i.needs_review || undefined,
	options: itemOptions(i).length ? itemOptions(i) : undefined,
	answer: i.answer || undefined,
	answer_source: i.answer_source || undefined,
	approval: i.kind === "decision" ? i.approval : undefined,
	pick: i.pick === "many" ? "many" : undefined,
	picks: i.picks ? itemPicks(i) : undefined,
	recommended: itemRecommended(i).length ? itemRecommended(i) : undefined,
	default: i.default_answer ? defaultText(i) : undefined,
	decide_by: i.decide_by ?? undefined,
	waits_on_kostas: needsKostas(i),
	// Who a person's item waits on, when it isn't the owner (people.ts): a member's name or "anyone".
	for: i.owner === "kostas" && i.for_person ? (i.for_name ?? i.for_person) : undefined,
	images: i.image_count || undefined,
	stale: i.stale ?? null,
	unblocks: i.unblocks || undefined,
	created_at: i.created_at,
	updated_at: i.updated_at,
	done_at: i.done_at ?? undefined,
});

/** "#12 Traditional is the default melisma style (wb-k3f9, 25 Oct; drafted)". */
const rulingLine = (r: Ruling, withProject = false) =>
	`#${r.id}${withProject ? ` [${r.project}]` : ""} ${r.text} (${[rulingSource(r), r.drafted ? "drafted: rewrite it as one clear line" : "", r.retired_at ? `retired ${r.retired_at.slice(0, 10)}` : ""].filter(Boolean).join("; ")})`;

const rulingJson = (r: Ruling) => ({
	id: r.id,
	project: r.project,
	text: r.text,
	item: r.item_ref ? `wb-${r.item_ref}` : undefined,
	question: r.question || undefined,
	drafted: !!r.drafted,
	created_at: r.created_at,
	updated_at: r.updated_at,
	retired_at: r.retired_at ?? undefined,
});

const rulingId = (c: Conn, id: unknown) => {
	const n = Number(String(id).replace(/^#/, ""));
	const r = Number.isInteger(n) ? getRuling(c.db, n) : undefined;
	if (!r) throw new ToolError(`no ruling "${id}" (list_rulings has them)`);
	return r.id;
};

const trackerJson = (t: Tracker) => {
	const { id: _, sort: __, ...rest } = t;
	return { ...rest, source: describeSource(t) };
};

function trackerBlock(t: Tracker) {
	const head = `${t.ref} · ${t.title}${t.project ? "" : " (global)"}: ${trackerText(t)}`;
	const when = t.kind === "manual" ? `recorded ${t.read_at ?? "never"}` : `read ${t.read_at ?? "never"} UTC · ${describeSource(t)}`;
	return `${head}\n  ${when}${t.reading?.url ? ` · ${t.reading.url}` : ""}`;
}

/** A goal for project_overview and list_goals: its line, then what blocks it. */
function goalBlock(c: Conn, g: GoalInfo): string[] {
	const name = yourName(c.db);
	const lines = [`- ${goalLine(g, name)}`];
	if (g.body) lines.push(`  ${g.body.replace(/\s*\n\s*/g, " ").slice(0, 300)}`);
	if (g.stats.blockers.length) {
		lines.push("  blocked by:");
		for (const b of g.stats.blockers.slice(0, 8))
			lines.push(`    wb-${b.ref} ${b.kind} ${b.why === "kostas" ? `for ${name}` : "(agent, waiting)"}: ${b.title}`);
		if (g.stats.blockers.length > 8) lines.push(`    …and ${g.stats.blockers.length - 8} more`);
	}
	return lines;
}

const goalJson = (g: GoalInfo) => ({
	id: g.id,
	project: g.project,
	title: g.title,
	description: g.body || undefined,
	due: g.due || undefined,
	status: g.status,
	active: g.is_active,
	items: g.stats.total,
	done: g.stats.done,
	open: g.stats.open,
	waiting_on_kostas: g.stats.mine,
	blocked_by: g.stats.blockers.map((b) => ({ ref: `wb-${b.ref}`, title: b.title, kind: b.kind, owner: b.owner, status: b.status, why: b.why })),
});

/** The `goal` an add_item or update_item names, as a goal id (null = none). */
function goalArg(c: Conn, goal: string | number | undefined, project?: string): number | null | undefined {
	if (goal === undefined) return undefined;
	if (goal === null || ["none", "no", ""].includes(String(goal).trim().toLowerCase())) return null;
	try {
		return needGoal(c.db, goal, project);
	} catch (e) {
		throw new ToolError((e as Error).message);
	}
}
const GOAL_REF: Schema = {
	anyOf: [{ type: "integer" }, { type: "string" }],
	description: 'Goal number or exact title; "none" takes it off its goal.',
};

const SECTION_ORDER = ["decision", "setup", "check", "review", "notice", "bug", "task", "idea"];

async function overview(c: Conn, slug: string) {
	const p = projects(c.db).find((x) => x.slug === slug)!;
	const open = listItems(c.db, { project: slug, status: OPEN });
	// Notices don't wait on Kostas: they count with the agents' side here.
	const mine = open.filter(needsKostas).length;
	const out = [`# ${p.name} (${p.slug})`, p.path ? `Folder: ${p.path}` : "", ""];
	const goals = goalsWithStats(c.db, { project: slug, status: ["open"] });
	if (goals.length) {
		out.push("## Goals", ...goals.flatMap((g) => goalBlock(c, g)), "");
	}
	const notices = open.filter((i) => i.owner === "kostas" && i.kind === "notice").length;
	out.push(`## Open items: ${open.length} (${mine} for ${yourName(c.db)}, ${notices ? `${notices} notices for them to see, ` : ""}${open.length - mine - notices} for agents)`);
	for (const kind of SECTION_ORDER) {
		const list = open.filter((i) => i.kind === kind);
		if (list.length) out.push(`${kind}:`, ...list.map((i) => `- ${itemLine(c, i, false)}`));
	}
	const stale = open.filter((i) => i.stale);
	if (stale.length)
		out.push("", `## Stale: ${stale.length} (agent work doing with no news for ${STALLED_DAYS}+ days, or waiting for ${WAITING_DAYS}+)`, ...stale.map((i) => `- ${itemLine(c, i, false)}`));
	const top = topUnblockers(c.db, slug);
	if (top.length)
		out.push("", `## What ${yourName(c.db)} can unblock (open items that waiting work depends on)`, ...top.map((t) => `- wb-${t.item.ref} ${t.item.kind}: ${t.item.title} · unblocks ${t.waiters.map((w) => `wb-${w.ref} (${w.title})`).join(", ")}`));
	const rulings = listRulings(c.db, { project: slug });
	out.push("", `## Rulings (${rulings.length}): ${yourName(c.db)}'s standing answers. Follow them; read them before you ask anything`);
	out.push(...(rulings.length ? rulings.map((r) => `- ${rulingLine(r)}`) : ["none yet"]));
	const trackers = listTrackers(c.db, slug);
	out.push("", "## Trackers", ...(trackers.length ? trackers.map((t) => `- ${trackerBlock(t)}`) : ["none"]));
	out.push("", "## Git");
	const git = p.path ? await agentGit.read([p], slug, false).catch(() => null) : null;
	const g = git?.repos.find((repo) => repo.project === slug);
	if (git?.checkedAt) out.push(`${git.stale ? "Cached" : "Checked"} ${new Date(git.checkedAt).toISOString()}`);
	if (git) out.push(...git.limits);
	if (!g) out.push(p.path ? "Git status unavailable" : "no folder");
	else if (!g.ok) out.push(g.error ?? "not a repository");
	else {
		const facts = [
			`branch ${g.branch || "(detached)"}`,
			g.dirty.length ? `${g.dirty.length} uncommitted` : "clean",
			g.ahead ? `${g.ahead} unpushed` : "",
			g.behind ? `${g.behind} behind` : "",
		].filter(Boolean);
		out.push(facts.join(" · "), `last commit: ${g.lastCommit}`);
		if (g.unmerged.length) out.push(`unmerged branches: ${g.unmerged.map((b) => `${b.name} (${b.date})`).join(", ")}`);
		if (g.worktrees.length) out.push(`worktrees: ${g.worktrees.map((w) => `${w.branch} at ${w.path}`).join(", ")}`);
	}
	const reports = listReports(c.db, slug);
	const days = reports.filter((r) => r.name.startsWith("day-"));
	out.push("", `## Reports (${reports.length})`);
	for (const r of reports.filter((r) => !r.name.startsWith("day-")))
		out.push(`- #${r.id} ${r.title}${r.grp ? ` [${r.grp}]` : ""} v${r.version}, updated ${r.updated_at}`);
	if (days.length) {
		const last = [...days].sort((a, b) => b.name.localeCompare(a.name))[0];
		out.push(`- ${days.length} day reports, newest #${last.id} ${last.title}`);
	}
	const links = listLinks(c.db).filter((l) => l.project === slug || !l.project);
	if (links.length) out.push("", "## Links", ...links.map((l) => `- ${l.grp ? `${l.grp} · ` : ""}${l.label}: ${l.url}`));
	const sources = listSources(c.db, slug);
	if (sources.length)
		out.push("", "## Data sources (reports call them with wb.fetch)", ...sources.map((s) => `- ${s.name} (${s.write ? "read/write" : "read"}) ${s.base_url}`));
	return out.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

/* ---------- Tools ---------- */

type Out = {
	text: string;
	data?: Json;
	links?: { uri: string; name: string; title?: string; mimeType?: string }[];
	/** A picture for the model, after the text. */
	image?: { data: string; mimeType: string };
};
type Tool = {
	name: string;
	description: string;
	input: Schema;
	hints: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
	run(a: Record<string, any>, c: Conn): Out | Promise<Out>;
};

const REPORT_ICON = str("One emoji, or SVG (under 8 KB, viewBox, own colours; no currentColor). Left out on a later publish, it stays.");
const RO = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const itemLink = (i: Pick<Item, "ref" | "title">) => ({ uri: `wb://item/wb-${i.ref}`, name: `wb-${i.ref}`, title: i.title, mimeType: "text/markdown" });

function changed(c: Conn, id: number, verb: string, warnings: string[] = []): Out {
	const i = getItem(c.db, id)!;
	const said = warnings.length
		? `\n\nIt's saved, but ${yourName(c.db)} may not follow it yet. Fix these with update_item:\n${warnings.map((w) => `- ${w}`).join("\n")}`
		: "";
	return { text: `${verb} ${itemLine(c, i, true)}${said}`, data: { item: itemJson(i), ...(warnings.length ? { warnings } : {}) }, links: [itemLink(i)] };
}

const ATTACH = "attach_image, with a caption saying what to look at";

/** Reads the images an add_item names, before anything is filed: a wrong path shouldn't leave half an item behind. */
const readImages = (list: { path?: string; data?: string; caption: string }[] = []) =>
	Promise.all(
		list.map(async (m) => {
			const { bytes, label } = imageBytes(m);
			return { image: await prepareImage(bytes, label), caption: m.caption };
		}),
	) as Promise<{ image: Prepared; caption: string }[]>;

const IMAGE_SOURCE = {
	path: str("Absolute path of a PNG, JPEG, WebP or GIF."),
	data: str("Base64, only without a file."),
};
const CAPTION = str("What to look at.", { minLength: 1, maxLength: 500 });

function readingFrom(a: { reading: string | Meter[]; note?: string; resets_at?: string }): Reading {
	const r: Reading = typeof a.reading === "string" ? parseReading(a.reading) : { meters: a.reading };
	if (a.note !== undefined) r.note = a.note;
	if (a.resets_at !== undefined) r.resets_at = a.resets_at;
	return cleanReading(r);
}

const METER: Schema = obj(
	{
		label: str('E.g. "Android" ("" for a single meter).'),
		value: { type: "number" },
		max: { type: "number", description: "The allowance." },
		unit: str('E.g. "min".'),
		text: str('A state in words, e.g. "In review".'),
		level: { type: "string", enum: ["ok", "warn", "bad"], description: "Overrides the thresholds." },
	},
	["label"],
);

/** The report a tool's `report` argument names: its id (#12) or its name in the project. */
function reportId(a: Record<string, any>, c: Conn) {
	const id = Number(String(a.report).replace(/^#/, ""));
	if (Number.isInteger(id) && id >= 1) return id;
	const project = projectOf(c, a.project)!;
	const r = listReports(c.db, project).find((r) => r.name === String(a.report).trim().toLowerCase());
	if (!r) throw new ToolError(`no report "${a.report}" in ${project} (list_reports)`);
	return r.id;
}

/** The fields that let an ask go ahead without {{name}} (asks.ts), on add_item and update_item. */
const ASK_PARAMS: Record<string, Schema> = {
	approval: { type: "string", enum: ["explicit", "routine"], description: "Default explicit. Routine permits a timer." },
	default: {
		anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 12 }],
		description: "Routine choices only. Uses recommended if omitted.",
	},
	decide_by: str('A date, "in 3 days" or "none". Default: the usual wait (Settings → Agents).'),
	pick: { type: "string", enum: ["one", "many"] },
	recommended: {
		anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 12 }],
		description: "Your suggestion, or a list for pick many.",
	},
};
/** The ask fields of a tool call as an item patch. */
const askPatch = (a: Record<string, any>): ItemPatch => ({
	...(a.approval !== undefined ? { approval: a.approval } : {}),
	...(a.default !== undefined ? { default_answer: a.default } : {}),
	...(a.decide_by !== undefined ? { decide_by: a.decide_by } : {}),
	...(a.pick !== undefined ? { pick: a.pick } : {}),
	...(a.recommended !== undefined ? { recommended: a.recommended } : {}),
});

/** A tool with an `action`: one entry per action, with the arguments it needs beyond the schema's. */
type Sub = { need?: string[]; run(a: Record<string, any>, c: Conn): Out | Promise<Out> };
function byAction(subs: Record<string, Sub>): Tool["run"] {
	return (a, c) => {
		const s = subs[a.action];
		if (!s) throw new ToolError(`action must be one of ${Object.keys(subs).join(", ")}`);
		for (const k of s.need ?? []) if (a[k] === undefined) throw new ToolError(`${k} is required for action ${a.action}`);
		return s.run(a, c);
	};
}
const action = (list: string[], description = "") => ({ type: "string", enum: list, description }) as Schema;

/**
 * Tools that went into one with an `action`, in the releases before: still callable under the old name (not listed),
 * with the action and arguments they meant. Dropped after 0.7.
 */
const ALIASES: Record<string, { tool: string; args: Json }> = {
	list_goals: { tool: "goal", args: { action: "list" } },
	add_goal: { tool: "goal", args: { action: "add" } },
	update_goal: { tool: "goal", args: { action: "update" } },
	retire_ruling: { tool: "update_ruling", args: { retire: true } },
	get_image: { tool: "image", args: { action: "get" } },
	remove_image: { tool: "image", args: { action: "remove" } },
	list_reports: { tool: "report", args: { action: "list" } },
	read_report: { tool: "report", args: { action: "read" } },
	publish_report: { tool: "report", args: { action: "publish" } },
	set_report_icon: { tool: "report", args: { action: "icon" } },
	list_trackers: { tool: "tracker", args: { action: "list" } },
	get_tracker: { tool: "tracker", args: { action: "get" } },
	record_tracker: { tool: "tracker", args: { action: "record" } },
	refresh_trackers: { tool: "tracker", args: { action: "refresh" } },
	define_tracker: { tool: "tracker", args: { action: "define" } },
	remove_tracker: { tool: "tracker", args: { action: "remove" } },
};

const TOOLS: Tool[] = [
	{
		name: "list_projects",
		description: "List projects, folders and open counts by owner.",
		input: obj({}),
		hints: RO,
		run(_, c) {
			const counts = c.db
				.query(
					`SELECT project, SUM(owner = 'kostas' AND kind != 'notice') AS kostas, SUM(owner = 'kostas' AND kind = 'notice') AS notices, SUM(owner = 'agent') AS agent FROM items
					WHERE status IN ('todo', 'doing', 'waiting') GROUP BY project`,
				)
				.all() as { project: string; kostas: number; notices: number; agent: number }[];
			const list = projects(c.db).map((p) => {
				const n = counts.find((x) => x.project === p.slug);
				return { slug: p.slug, name: p.name, path: p.path, open_for_kostas: n?.kostas ?? 0, notices_for_kostas: n?.notices ?? 0, open_for_agents: n?.agent ?? 0, current: p.slug === c.project, archived: !!p.archived_at };
			});
			return {
				text: list
					.map((p) => `${p.slug}${p.current ? " (current)" : ""}${p.archived ? " (archived)" : ""}: ${p.name} · ${p.path || "no folder"} · ${p.open_for_kostas} for ${yourName(c.db)}${p.notices_for_kostas ? ` (+${p.notices_for_kostas} notices)` : ""}, ${p.open_for_agents} for agents`)
					.join("\n"),
				data: { projects: list },
			};
		},
	},
	{
		name: "project_overview",
		description: "Project summary with open and stale items, rulings, trackers, Git, reports and links.",
		input: obj({ project: PROJECT }),
		hints: RO,
		async run(a, c) {
			const slug = projectOf(c, a.project)!;
			return { text: await overview(c, slug), links: [{ uri: `wb://project/${slug}`, name: slug, mimeType: "text/markdown" }] };
		},
	},
	{
		name: "goal",
		description: "List goals with progress and blockers. Update priority or state by title or number. Only add when asked.",
		input: obj(
			{
				action: action(["list", "add", "update"]),
				goal: { ...GOAL_REF, description: "update: number or exact title." },
				title: str("add, update.", { minLength: 1, maxLength: 200 }),
				description: str("add, update: markdown, what done looks like."),
				due: str('add, update: YYYY-MM-DD; "" removes.'),
				status: { type: "string", enum: ["open", "all", "done", "dropped"], description: "list: open (default), all or one. update: new status." },
				active: { type: "boolean" },
				position: { type: "integer", minimum: 1, description: "update: among open goals, 1 = first." },
				project: ALL_PROJECTS,
			},
			["action"],
		),
		hints: WRITE,
		run: byAction({
			list: {
				run(a, c) {
					const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
					const status = a.status === "all" ? undefined : [a.status ?? "open"];
					const list = goalsWithStats(c.db, { project, status }).sort((x, y) => x.project.localeCompare(y.project) || Number(y.is_active) - Number(x.is_active));
					const head = `${list.length} goal${list.length === 1 ? "" : "s"}${project ? ` in ${project}` : ""}`;
					return {
						text: [head, ...list.flatMap((g) => goalBlock(c, g).map((l, n) => (n === 0 && !project ? l.replace("- ", `- [${g.project}] `) : l)))].join("\n"),
						data: { goals: list.map(goalJson) },
					};
				},
			},
			add: {
				need: ["title"],
				run(a, c) {
					const g = addGoal(c.db, { project: projectOf(c, a.project)!, title: a.title, body: a.description, due: a.due, active: a.active });
					const info = goalsWithStats(c.db, { project: g.project }).find((x) => x.id === g.id)!;
					return { text: `Added goal ${goalLine(info, yourName(c.db))}`, data: { goal: goalJson(info) } };
				},
			},
			update: {
				need: ["goal"],
				run(a, c) {
					if (a.status === "all") throw new ToolError("status must be open, done or dropped");
					const project = a.project !== undefined ? projectOf(c, a.project) : projectOf(c, undefined, false);
					let id: number;
					try {
						id = needGoal(c.db, a.goal, project);
					} catch (e) {
						throw new ToolError((e as Error).message);
					}
					const g = updateGoal(c.db, id, { title: a.title, body: a.description, due: a.due, status: a.status, active: a.active, position: a.position });
					const info = goalsWithStats(c.db, { project: g.project }).find((x) => x.id === g.id)!;
					return { text: `Updated goal ${goalLine(info, yourName(c.db))}`, data: { goal: goalJson(info) } };
				},
			},
		}),
	},
	{
		name: "integration_guide",
		description: "Check project setup, agent rules, MCP and permissions. Reports remaining steps and required approvals.",
		input: obj({
			folder: str("Absolute path; default the project's."),
			project: PROJECT,
		}),
		hints: RO,
		run(a, c) {
			let dir = a.folder?.trim() || "";
			if (!dir && a.project) dir = projects(c.db).find((p) => p.slug === projectOf(c, a.project))?.path ?? "";
			if (!dir && c.project) dir = projects(c.db).find((p) => p.slug === c.project)?.path ?? "";
			if (!dir && c.transport === "stdio") dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
			if (!dir) throw new ToolError("which folder? Pass folder (the project's absolute path) or project");
			return { text: integrationGuide(c.db, dir) };
		},
	},
	{
		name: "search",
		description: "Search items, reports, links and goals.",
		input: obj({ q: str("Words.", { minLength: 1 }), project: ALL_PROJECTS }, ["q"]),
		hints: RO,
		run(a, c) {
			const project = projectOf(c, a.project, false);
			const r = search(c.db, a.q.trim(), project);
			const text = [
				`items (${r.items.length}):`,
				...r.items.map((i) => `- ${itemLine(c, i, !project)}`),
				`reports (${r.reports.length}):`,
				...r.reports.map((x) => `- #${x.id} ${x.title} [${x.project}]${x.snippet ? `: ${x.snippet}` : ""}`),
				`links (${r.links.length}):`,
				...(r.links as { label: string; url: string }[]).map((l) => `- ${l.label}: ${l.url}`),
				...(r.goals.length ? [`goals (${r.goals.length}):`, ...r.goals.map((g) => `- #${g.id} ${g.title} [${g.project}]${g.status === "open" ? "" : ` (${g.status})`}${g.due ? ` ${dueText(g.due)}` : ""}`)] : []),
			].join("\n");
			return { text, data: { items: r.items.map(itemJson), reports: r.reports, links: r.links, goals: r.goals.map(({ id, project, title, status, due }) => ({ id, project, title, status, due: due || undefined })) } };
		},
	},
	{
		name: "list_items",
		description: "List by urgency. Defaults to open items here.",
		input: obj({
			project: ALL_PROJECTS,
			owner: { type: "string", enum: OWNERS },
			kind: { type: "string", enum: KINDS },
			status: {
				anyOf: [
					{ type: "string", enum: ["open", "all", ...STATUSES] },
					{ type: "array", items: { type: "string", enum: STATUSES } },
				],
				description: "open (default), all, a status or a list.",
			},
			q: str("Words, or a ref."),
			goal: { ...GOAL_REF, description: 'Number, exact title or "none".' },
			limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 50." },
		}),
		hints: RO,
		run(a, c) {
			const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
			const status: Status[] =
				a.status === undefined || a.status === "open" ? OPEN : a.status === "all" ? [] : ([] as Status[]).concat(a.status);
			let goal: number | "none" | undefined;
			if (a.goal !== undefined) goal = String(a.goal).trim().toLowerCase() === "none" ? "none" : goalArg(c, a.goal, project)!;
			const all = listItems(c.db, { project, owner: a.owner, kind: a.kind, status, q: a.q, goal: goal === null ? undefined : goal });
			const items = all.slice(0, a.limit ?? 50);
			const head = `${all.length} item${all.length === 1 ? "" : "s"}${project ? ` in ${project}` : ""}${all.length > items.length ? ` (first ${items.length})` : ""}`;
			return { text: [head, ...items.map((i) => `- ${itemLine(c, i, !project)}`)].join("\n"), data: { total: all.length, items: items.map(itemJson) } };
		},
	},
	{
		name: "get_item",
		description: "Read the brief, history, links and latest run.",
		input: obj({ ref: REF }, ["ref"]),
		hints: RO,
		run(a, c) {
			const i = getItem(c.db, itemId(c, a.ref))!;
			return { text: itemText(c, i), data: { item: { ...itemJson(i), body: i.body, sources: i.sources || undefined, images: i.images.length ? i.images.map(({ id, caption, width, height }) => ({ id, caption, width, height })) : undefined, notes: i.notes.map(({ at, author, text }) => ({ at, author, text })), waits_on: i.waits_on.length ? i.waits_on.map(linkJson) : undefined, blocks: i.blocks.length ? i.blocks.map(linkJson) : undefined, check_run: runData(c.db, i.id), run: runJson(c.db, i.id) } }, links: [itemLink(i)] };
		},
	},
	{
		name: "add_item",
		description: `Files an item and flags missing details.\n\n${BRIEF_RULES_SHORT}`,
		input: obj(
			{
				title: str("Plain words.", { minLength: 1, maxLength: 300 }),
				kind: { type: "string", enum: KINDS, description: "Default task (decision with options)." },
				owner: { type: "string", enum: OWNERS, description: "Default by kind." },
				for: str('Who it waits on: someone on the board by name (wb people), or "anyone" (whoever looks first). Default {{name}}.'),
				project: PROJECT,
				priority: { type: "integer", enum: [1, 2, 3], description: "1 launch blocker, 2 default, 3 later." },
				area: { type: "string" },
				body: str("The whole brief, markdown."),
				acceptance: { type: "string" },
				...WRITE_GUARD,
				images: {
					type: "array",
					maxItems: 12,
					description: "Screenshots.",
					items: obj({ ...IMAGE_SOURCE, caption: CAPTION }, ["caption"]),
				},
				options: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12, description: "A decision's choices." },
				...ASK_PARAMS,
				branch: { type: "string" },
				source: str('E.g. "src/app.ts:42".'),
				status: { type: "string", enum: STATUSES },
				blocks: str("Your item (wb-k3f9) that waits on this one."),
				waits_on: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12, description: "Items this waits on." },
				goal: { ...GOAL_REF, description: "The goal it serves." },
			},
			["title"],
		),
		hints: WRITE,
		async run(a, c) {
			const project = projectOf(c, a.project)!;
			const blocked: number | undefined = a.blocks ? itemId(c, a.blocks) : undefined;
			let filed: Filed;
			try {
				filed = await fileItem(c.db, {
					who: { ...c, attempt: a.attempt, version: a.version },
					item: {
						acceptance: a.acceptance,
						title: a.title,
						kind: a.kind,
						// Without one, the board's setting for the kind.
						owner: a.owner,
						for_person: a.for,
						project,
						goal_id: goalArg(c, a.goal, project),
						priority: a.priority,
						area: a.area,
						body: a.body,
						options: a.options,
						...askPatch(a),
						branch: a.branch,
						sources: a.source,
						status: a.status,
					},
					author: "agent",
					byAgent: true,
					attach: ATTACH,
					images: { count: a.images?.length ?? 0, read: () => readImages(a.images) },
					waitsOn: (a.waits_on ?? []).map((r: string) => itemId(c, r)),
					blocks: blocked,
				});
			} catch (e) {
				throw new ToolError((e as Error).message);
			}
			const { id, repeats } = filed;
			const out = changed(c, id, blocked !== undefined ? `Added (wb-${getItem(c.db, blocked)!.ref} now waits on it)` : "Added", filed.warnings);
			if (filed.attempt) {
				out.text += "\nAttempt " + filed.attempt + " · pass as attempt on writes.";
				out.data = { ...out.data, attempt: filed.attempt };
			}
			if (filed.goesAhead) {
				out.text += `\n\n${filed.goesAhead}`;
				out.data = { ...out.data, goes_ahead: filed.goesAhead };
			}
			// An ask that looks like one already answered: saved all the same, with the ruling it may repeat.
			if (repeats.length) {
				out.text += `\n\n${repeatWarning(repeats, yourName(c.db))}`;
				out.data = { ...out.data, already_ruled: repeats.map((m) => ({ ...rulingJson(m.ruling), score: m.score })) };
			}
			return out;
		},
	},
	{
		name: "update_item",
		description: "Changes an item's fields. For status prefer start_item, wait_item, finish_item, drop_item.",
		input: obj(
			{
				ref: REF,
				title: str("New title.", { minLength: 1, maxLength: 300 }),
				kind: { type: "string", enum: KINDS },
				owner: { type: "string", enum: OWNERS },
				for: str('Who it waits on: someone on the board by name (wb people), or "anyone" (whoever looks first).'),
				status: { type: "string", enum: STATUSES },
				priority: { type: "integer", enum: [1, 2, 3] },
				area: { type: "string" },
				body: str("Replaces the details."),
				acceptance: { type: "string" },
				...WRITE_GUARD,
				options: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12, description: "Replaces the choices." },
				approval: { type: "string", enum: ["explicit", "routine"] },
				default: ASK_PARAMS.default,
				decide_by: { type: "string" },
				pick: { type: "string", enum: ["one", "many"] },
				recommended: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
				branch: { type: "string" },
				project: str("Move it here."),
				goal: GOAL_REF,
				note: str("Also add this note."),
				waits_on: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12, description: "Items it also waits on." },
				not_waiting_on: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12 },
			},
			["ref"],
		),
		hints: { ...WRITE, idempotentHint: true },
		run(a, c) {
			const id = itemId(c, a.ref);
			let patch: ItemPatch = askPatch(a);
			for (const k of ["title", "kind", "owner", "status", "priority", "area", "body", "options", "branch", "acceptance"] as const)
				if (a[k] !== undefined) (patch as Json)[k] = a[k];
			if (a.project !== undefined) patch.project = projectOf(c, a.project)!;
			if (a.for !== undefined) patch.for_person = a.for;
			if (a.goal !== undefined) patch.goal_id = goalArg(c, a.goal, patch.project ?? getItem(c.db, id)!.project);
			// Handing an item to {{name}}, or making it an ask, is filing one: the same rules (filing.ts).
			let gave = false;
			try {
				({ patch, gave } = checkChange(c.db, getItem(c.db, id)!, patch, true));
			} catch (e) {
				throw new ToolError((e as Error).message);
			}
			c.db.transaction(() => {
				const who = { ...c, attempt: a.attempt, version: a.version };
				guardWrite(c.db, id, who, patch.status);
				if (a.waits_on?.length && patch.status && patch.status !== "waiting") throw new Error("Cannot add a blocker and leave waiting together.");
				if (a.waits_on?.length) waitOn(c.db, id, a.waits_on.map((r: string) => itemId(c, r)), "agent");
				if (a.not_waiting_on?.length) removeLinks(c.db, id, a.not_waiting_on.map((r: string) => itemId(c, r)), "agent");
				if (patch.status === "doing") {
					if (!c.session && !a.attempt && !c.run) throw new Error("Use start_item to claim work.");
					claim(c.db, id, who, patch);
					if (a.note?.trim()) addNote(c.db, id, a.note.trim(), "agent");
				} else updateItem(c.db, id, patch, "agent", a.note ?? "");
			}).immediate();
			const i = getItem(c.db, id)!;
			// A status change or a note says nothing new about the brief; rewording it does.
			const reworded = a.title !== undefined || a.body !== undefined || a.kind !== undefined || a.owner !== undefined;
			const brief = reworded ? checkBrief(i, { name: yourName(c.db), images: i.images.length, attach: ATTACH }) : { warnings: [] };
			const out = changed(c, id, "Updated", brief.refuse ? [brief.refuse.replace(" Nothing was filed.", "")] : brief.warnings);
			const said = changeText(c.db, id, gave);
			if (said) out.text += `\n\n${said}`;
			return out;
		},
	},
	{
		name: "attach_image",
		description: "Attach a screenshot with a caption to an item.",
		input: obj({ ref: REF, ...IMAGE_SOURCE, caption: CAPTION }, ["ref", "caption"]),
		hints: WRITE,
		async run(a, c) {
			const id = itemId(c, a.ref);
			const { bytes, label } = imageBytes(a);
			const image = await prepareImage(bytes, label);
			const n = addImage(c.db, id, image, a.caption, "agent");
			return changed(c, id, `Image ${n} (${Math.round(image.data.length / 1024)} KB) added to`);
		},
	},
	{
		name: "image",
		description: "Show or remove an attachment by its get_item image ID. Removals stay in history.",
		input: obj({ action: action(["get", "remove"]), id: { type: "integer", description: "The image's id." } }, ["action", "id"]),
		hints: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		run: byAction({
			get: {
				run(a, c) {
					const info = imageInfo(c.db, a.id);
					const row = imageData(c.db, a.id);
					if (!info || !row) throw new ToolError(`no image ${a.id}`);
					return { text: imageSummary(info), image: { data: Buffer.from(row.data).toString("base64"), mimeType: row.type } };
				},
			},
			remove: {
				run(a, c) {
					if (!imageInfo(c.db, a.id)) throw new ToolError(`no image ${a.id}`);
					return changed(c, removeImage(c.db, a.id, "agent"), `Image ${a.id} removed from`);
				},
			},
		}),
	},
	{
		name: "start_item",
		description: 'Claim ref or "next". Keep the returned attempt for writes.',
		input: obj({ ref: REF, project: PROJECT, branch: { type: "string" }, session: { type: "string" }, provider: { type: "string" }, ...WRITE_GUARD }, ["ref"]),
		hints: WRITE,
		run(a, c) {
			const target = a.ref === "next" ? projectOf(c, a.project)! : itemId(c, a.ref);
			const who = { ...c, session: a.session ?? c.session, provider: a.provider ?? c.provider, attempt: a.attempt, version: a.version };
			const { id, attempt, brief } = claim(c.db, target, who, a.branch ? { branch: a.branch } : {});
			const out = changed(c, id, "Started");
			out.data = { ...out.data, attempt, brief };
			out.text += "\nAttempt " + attempt + " · pass as attempt on writes.\n" + JSON.stringify(brief);
			return out;
		},
	},
	{
		name: "wait_item",
		description:
			"Blocked: shows as waiting, with the reason. Waiting on another item (add_item's blocks files one)? Pass it as on: this goes back to todo when it's answered, finished or dropped. Without on nothing resumes it.",
		input: obj(
			{
				ref: REF,
				...WRITE_GUARD,
				...HANDOFF_FIELDS,
				reason: str("What it waits on.", { minLength: 1 }),
				on: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 12, description: "Items it waits on (all of them)." },
			},
			["ref", "reason"],
		),
		hints: WRITE,
		run(a, c) {
			const id = itemId(c, a.ref);
			c.db.transaction(() => {
				guardWrite(c.db, id, { ...c, attempt: a.attempt, version: a.version }, "waiting");
				// Waiting on nothing but a merge: it's finished, and says so instead.
				if (!a.on?.length && waitsForMerge(a.reason)) throw new Error(MERGE_WAIT);
				if (a.on?.length) {
					updateItem(c.db, id, handoffFields(a), "agent");
					waitOn(c.db, id, a.on.map((r: string) => itemId(c, r)), "agent");
				} else updateItem(c.db, id, { ...handoffFields(a), status: "waiting" }, "agent");
				addNote(c.db, id, a.reason.trim(), "agent");
			}).immediate();
			return changed(c, id, "Waiting:");
		},
	},
	{
		name: "finish_item",
		description: "Marks done: the work is complete, merged or not. Note: what changed and where (commit, branch, PR). Items waiting on it go back to todo.",
		input: obj({ ref: REF, ...WRITE_GUARD, ...HANDOFF_FIELDS, note: str("What changed and where.") }, ["ref"]),
		hints: WRITE,
		run(a, c) {
			const id = itemId(c, a.ref);
			c.db.transaction(() => {
				guardWrite(c.db, id, { ...c, attempt: a.attempt, version: a.version }, "done");
				updateItem(c.db, id, { status: "done", ...handoffFields(a) }, "agent", a.note ?? "");
			}).immediate();
			return changed(c, id, "Done:");
		},
	},
	{
		name: "drop_item",
		description: "Closes an item as dropped, with why.",
		input: obj({ ref: REF, ...WRITE_GUARD, reason: str("Why.") }, ["ref"]),
		hints: WRITE,
		run(a, c) {
			const id = itemId(c, a.ref);
			c.db.transaction(() => {
				guardWrite(c.db, id, { ...c, attempt: a.attempt, version: a.version }, "dropped");
				updateItem(c.db, id, { status: "dropped" }, "agent", a.reason ?? "");
			}).immediate();
			return changed(c, id, "Dropped:");
		},
	},
	{
		name: "add_note",
		description: "Log progress, results or the user’s exact words.",
		input: obj({ ref: REF, text: str("Markdown.", { minLength: 1 }) }, ["ref", "text"]),
		hints: WRITE,
		run(a, c) {
			const id = itemId(c, a.ref);
			addNote(c.db, id, a.text.trim(), "agent");
			return changed(c, id, "Noted on");
		},
	},
	{
		name: "answer_decision",
		description: "Record only an answer the user gave in this conversation. Use a list for multiple choices.",
		input: obj(
			{
				ref: REF,
				answer: {
					anyOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "string", minLength: 1 }, maxItems: 12 }],
					description: "Option, number, words, or a list.",
				},
			},
			["ref", "answer"],
		),
		hints: { ...WRITE, idempotentHint: true },
		run(a, c) {
			const id = itemId(c, a.ref);
			answerItem(c.db, id, a.answer, "agent");
			const out = changed(c, id, "Answered");
			const r = itemRulings(c.db, id).find((x) => x.origin === "answer");
			if (r) out.text += `\n\nIts ruling: ${rulingLine(r)}${r.drafted ? `. Rewrite it as one clear line with update_ruling (id ${r.id}).` : ""}`;
			return out;
		},
	},
	{
		name: "list_rulings",
		description: "Read and follow standing decisions before asking.",
		input: obj({
			project: ALL_PROJECTS,
			q: str("Words."),
			retired: { type: "boolean", description: "List the retired ones." },
		}),
		hints: RO,
		run(a, c) {
			const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
			const list = listRulings(c.db, { project, q: a.q, retired: a.retired === true });
			const head = `${list.length} ${a.retired ? "retired " : ""}ruling${list.length === 1 ? "" : "s"}${project ? ` in ${project}` : ""}`;
			return { text: [head, ...list.map((r) => `- ${rulingLine(r, !project)}`)].join("\n"), data: { rulings: list.map(rulingJson) } };
		},
	},
	{
		name: "add_ruling",
		description: "Record a rule the user stated in one line.",
		input: obj(
			{
				text: str("One line.", { minLength: 1, maxLength: 400 }),
				project: PROJECT,
				item: str("Where it was decided."),
			},
			["text"],
		),
		hints: WRITE,
		run(a, c) {
			const project = projectOf(c, a.project)!;
			const id = addRuling(c.db, { project, text: a.text, item: a.item ? itemId(c, a.item) : undefined }, "agent");
			const r = getRuling(c.db, id)!;
			return { text: `Added ruling ${rulingLine(r)}`, data: { ruling: rulingJson(r) } };
		},
	},
	{
		name: "update_ruling",
		description: "Clarify a draft without changing its meaning, move or retire a ruling.",
		input: obj(
			{
				id: { type: "integer", minimum: 1 },
				text: str("The new line.", { minLength: 1, maxLength: 400 }),
				project: str("Move it here."),
				item: str('Its source item ("" for none).'),
				retire: { type: "boolean" },
			},
			["id"],
		),
		hints: { ...WRITE, idempotentHint: true },
		run(a, c) {
			const id = rulingId(c, a.id);
			if (a.retire) {
				const r = retireRuling(c.db, id, "agent");
				return { text: `Retired ruling ${rulingLine(r)}`, data: { ruling: rulingJson(r) } };
			}
			const r = updateRuling(
				c.db,
				id,
				{ text: a.text, project: a.project !== undefined ? projectOf(c, a.project) : undefined, item: a.item === undefined ? undefined : a.item.trim() ? itemId(c, a.item) : null },
				"agent",
			);
			return { text: `Updated ruling ${rulingLine(r)}`, data: { ruling: rulingJson(r) } };
		},
	},
	{
		name: "report",
		description: "Sandboxed HTML reports. Publish a full page with a unique colour icon. Reusing the name adds a version. API includes wb.items(), wb.git(), wb.trackers(), wb.fetch(source,path) and wb.state. Theme vars --wb-bg, --wb-ink, --wb-accent.",
		input: obj(
			{
				action: action(["list", "read", "publish", "icon"]),
				report: { anyOf: [{ type: "integer", minimum: 1 }, { type: "string", minLength: 1 }], description: "read, icon: id (#12) or name." },
				name: str("publish: unique in the project.", { minLength: 1, maxLength: 80 }),
				html: str("publish: the whole page.", { minLength: 1 }),
				title: str("publish: default the page's <title>."),
				group: str("publish: sidebar heading."),
				icon: { ...REPORT_ICON },
				version: { type: "integer", minimum: 1, description: "read: default the latest." },
				format: { type: "string", enum: ["text", "html"], description: "read: default text (script-drawn pages need html)." },
				include_days: { type: "boolean", description: "list: with the day-* pages." },
				project: ALL_PROJECTS,
			},
			["action"],
		),
		hints: WRITE,
		run: byAction({
			list: {
				run(a, c) {
					const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
					const list = listReports(c.db, project).filter((r) => a.include_days || !r.name.startsWith("day-"));
					return {
						text: list.length
							? list.map((r) => `#${r.id} ${r.project}/${r.name}: ${r.title}${r.grp ? ` [${r.grp}]` : ""}${r.icon || r.name.startsWith("day-") ? "" : " (no icon: give it one)"} v${r.version}, updated ${r.updated_at} · ${BOARD}/#report/${r.id}`).join("\n")
							: "no reports",
						data: { reports: list.map((r) => ({ ...r, url: `${BOARD}/#report/${r.id}` })) },
					};
				},
			},
			read: {
				need: ["report"],
				run(a, c) {
					const id = reportId(a, c);
					const r = getReport(c.db, id);
					const page = r && reportHtml(c.db, id, a.version);
					if (!r || !page) throw new ToolError(`no report #${id}${a.version ? ` v${a.version}` : ""}`);
					const MAX = 60_000;
					let body = a.format === "html" ? page.html : htmlText(page.html);
					const cut = body.length > MAX;
					if (cut) body = body.slice(0, MAX);
					const head = `#${r.id} ${r.title} · ${r.project} · v${page.n} of ${r.version} · ${BOARD}/#report/${r.id}`;
					const hint = a.format !== "html" && body.length < 200 && /<script/i.test(page.html) ? "\n(the page is drawn by script; read it with format html)" : "";
					return {
						text: `${head}\n\n${body}${cut ? `\n\n[cut at ${MAX} characters]` : ""}${hint}`,
						links: [{ uri: `wb://report/${r.id}`, name: r.name, title: r.title, mimeType: "text/html" }],
					};
				},
			},
			publish: {
				need: ["name", "html"],
				run(a, c) {
					const project = projectOf(c, a.project)!;
					if (reportLeftWithoutIcon(c.db, project, String(a.name), a.icon))
						throw new ToolError("every report needs its own icon in the sidebar: pass icon (one emoji, or a small SVG in its own colours). Nothing was published.");
					const r = publishReport(c.db, { project, name: a.name, html: a.html, title: a.title, grp: a.group, icon: a.icon }, "agent");
					return {
						text: `report #${r.id} v${r.n}${r.changed ? "" : " (unchanged)"} in ${project}: ${BOARD}/#report/${r.id}`,
						data: { id: r.id, version: r.n, changed: r.changed, url: `${BOARD}/#report/${r.id}` },
						links: [{ uri: `wb://report/${r.id}`, name: a.name, mimeType: "text/html" }],
					};
				},
			},
			icon: {
				need: ["report", "icon"],
				run(a, c) {
					if (!String(a.icon ?? "").trim()) throw new ToolError("every report keeps an icon: give another one instead of removing it");
					const id = reportId(a, c);
					const icon = setReportIcon(c.db, id, a.icon);
					return { text: `report #${id}: ${icon ? "icon set" : "icon removed"} · ${BOARD}/#report/${id}`, data: { id, icon } };
				},
			},
		}),
	},
	{
		name: "add_link",
		description: "Bookmark a URL in the project sidebar.",
		input: obj(
			{
				label: str("Name.", { minLength: 1, maxLength: 120 }),
				url: str("http(s) address.", { minLength: 1 }),
				project: ALL_PROJECTS,
				group: str("Sidebar group."),
			},
			["label", "url"],
		),
		hints: WRITE,
		run(a, c) {
			const project = a.project === "*" ? "" : projectOf(c, a.project)!;
			const id = addLink(c.db, { label: a.label, url: a.url, project, grp: a.group });
			return { text: `link #${id} added to ${project || "every project"}${a.group ? ` (${a.group})` : ""}: ${a.label}`, data: { id } };
		},
	},
	{
		name: "vault_list",
		description: "List names and notes only. Local approval required within 2 minutes. Once per session.",
		input: obj(
			{
				reason: str("One sentence {{name}} reads.", { minLength: 3, maxLength: 300 }),
				project: ALL_PROJECTS,
			},
			["reason"],
		),
		hints: RO,
		async run(a, c) {
			const project = projectOf(c, a.project, false);
			return listReply(await listForAgent({ db: c.db, project, session: c.session }, a.reason), project);
		},
	},
	{
		name: "vault_get",
		description: "Request all needed secrets once. Local approval required within 2 minutes. Default returns a private .env path valid for 15 minutes. Use text only when essential. Never print, copy or commit values.",
		input: obj(
			{
				names: { type: "array", items: str("E.g. CLOUDFLARE_API_TOKEN.", { minLength: 1, maxLength: 200 }), minItems: 1, maxItems: 20 },
				reason: str("One sentence {{name}} reads.", { minLength: 3, maxLength: 300 }),
				deliver: { type: "string", enum: ["file", "text"] },
				project: ALL_PROJECTS,
			},
			["names", "reason"],
		),
		hints: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		async run(a, c) {
			const project = projectOf(c, a.project, false);
			const deliver: Delivery = a.deliver ?? "file";
			return getReply(await getForAgent({ db: c.db, project, session: c.session }, a.names, a.reason, deliver));
		},
	},
	{
		name: "tracker",
		description: "Monitor quotas and status. List includes globals. Get history, record manual readings, refresh, or define by manual, command or preset. Only remove or schedule local commands when asked. With a max, warn at 75% and flag bad at 90% by default.",
		input: obj(
			{
				action: action(["list", "get", "record", "refresh", "define", "remove", "presets"]),
				tracker: str("Name, or project/name; global ones just name.", { minLength: 1 }),
				name: str("define: lowercase-with-dashes.", { minLength: 1, maxLength: 40 }),
				project: ALL_PROJECTS,
				history: { type: "integer", minimum: 0, maximum: 500, description: "get: default 20." },
				reading: {
					anyOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "object", description: "{label, value, max, unit, text, level}" }, minItems: 1, maxItems: 12 }],
					description: 'record: "12/15", a line per meter ("Android 12/15"), "In review", or meters.',
				},
				note: str("record: line under the meters."),
				resets_at: str("record: ISO date."),
				title: str("define."),
				global: { type: "boolean", description: "define: shown with every project." },
				kind: { type: "string", enum: TRACKER_KINDS, description: "define: default command if given, else manual." },
				command: str("define: its output is the reading: 12/15, 'Android 12/15' lines, or JSON {value, max, unit, label}."),
				params: { type: "object", additionalProperties: true, description: "define: a preset's options (strings)." },
				every: { anyOf: [{ type: "string" }, { type: "integer", minimum: 0 }], description: 'define: "15m", "2h", "off" or seconds. Default 1h.' },
				max: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }], description: "define: default allowance." },
				unit: str("define."),
				warn: str('define: "75%" or a number; "<20%" when low is bad.'),
				bad: str("define: as warn."),
				url: str("define: details page."),
			},
			["action"],
		),
		hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		run: byAction({
			presets: {
				run() {
					return {
						text: Object.entries(PRESETS)
							.map(([k, p]) => `${k}: ${p.about}. params: ${Object.entries(p.options).map(([o, d]) => `${o} (${d.about})`).join("; ")}`)
							.join("\n"),
					};
				},
			},
			list: {
				run(a, c) {
					const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
					const list = listTrackers(c.db, project);
					return {
						text: list.length ? list.map(trackerBlock).join("\n") : "no trackers (tracker define adds one)",
						data: { trackers: list.map(trackerJson) },
					};
				},
			},
			get: {
				need: ["tracker"],
				run(a, c) {
					const t = resolveTracker(c.db, a.tracker, projectOf(c, a.project, false));
					const history = a.history === 0 ? [] : trackerHistory(c.db, t.id, a.history ?? 20);
					const lines = [
						trackerBlock(t),
						t.error ? `  last error (${t.checked_at} UTC): ${t.error}` : "",
						t.stale ? "  stale: it hasn't read for three intervals" : "",
						history.length ? "history:" : "",
						...history.map((h) => `  ${h.at}  ${h.reading.meters.map((m) => meterText({ ...m, level: "" })).join(" · ")}${h.author ? ` (${h.author})` : ""}`),
					];
					return { text: lines.filter(Boolean).join("\n"), data: { tracker: trackerJson(t), history } };
				},
			},
			record: {
				need: ["tracker", "reading"],
				run(a, c) {
					const t = resolveTracker(c.db, a.tracker, projectOf(c, a.project, false));
					const after = recordReading(c.db, t.id, readingFrom(a as { reading: string | Meter[] }), "agent");
					return { text: trackerBlock(after), data: { tracker: trackerJson(after) } };
				},
			},
			refresh: {
				async run(a, c) {
					const project = a.project === "*" ? undefined : projectOf(c, a.project, false);
					const list = a.tracker ? [resolveTracker(c.db, a.tracker, project)] : listTrackers(c.db, project).filter((t) => t.kind !== "manual");
					if (!list.length) return { text: "no self-reading trackers here (manual ones take tracker record)" };
					if (list.some((t) => t.kind === "manual")) throw new ToolError(`${list[0].ref} is manual: use action record`);
					const results = await Promise.allSettled(list.map((t) => refreshTracker(c.db, t.id, "agent")));
					const done = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
					const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${list[i].ref}: ${(r.reason as Error).message}`] : []));
					return { text: [...done.map(trackerBlock), ...failed].join("\n"), data: { trackers: done.map(trackerJson) } };
				},
			},
			define: {
				need: ["name"],
				async run(a, c) {
					const project = a.global ? "" : projectOf(c, a.project)!;
					const patch: TrackerPatch = {};
					for (const k of ["title", "kind", "command", "unit", "warn", "bad", "url", "max"] as const) if (a[k] !== undefined) (patch as Json)[k] = a[k];
					if (a.params !== undefined) {
						for (const [k, v] of Object.entries(a.params as Json)) if (typeof v !== "string") throw new ToolError(`params.${k} must be a string`);
						patch.options = a.params;
					}
					// A number, or a string of digits, is seconds here (as the schema says); "15m", "2h", "off" as usual.
					if (a.every !== undefined) patch.every = typeof a.every === "number" || /^\d+$/.test(a.every) ? Number(a.every) : parseEvery(a.every);
					const name = String(a.name).trim().toLowerCase();
					const existing = c.db.query("SELECT id FROM trackers WHERE project = ? AND name = ?").get(project, name) as { id: number } | null;
					let t = existing ? updateTracker(c.db, existing.id, patch) : addTracker(c.db, { ...patch, name, project });
					if (t.kind !== "manual" && (!existing || !t.checked_at)) t = await refreshTracker(c.db, t.id, "agent");
					return { text: `${existing ? "Changed" : "Added"} ${trackerBlock(t)}${t.error ? `\n  error: ${t.error}` : ""}`, data: { tracker: trackerJson(t) } };
				},
			},
			remove: {
				need: ["tracker"],
				run(a, c) {
					const t = resolveTracker(c.db, a.tracker, projectOf(c, a.project, false));
					removeTracker(c.db, t.id);
					return { text: `tracker ${t.ref} removed` };
				},
			},
		}),
	},
	{
		name: "job",
		description: "Track long, finite local work only. Exclude live servers, previews and watchers. Prefer `wb job run \"title\" -- <command>`. Otherwise start, update and finish using the returned id.",
		input: obj(
			{
				action: action(["start", "update", "finish"]),
				id: { type: "integer", description: "update, finish." },
				title: str("start."),
				ref: str("start: the item it serves."),
				project: PROJECT,
				command: { type: "string" },
				pid: { type: "integer" },
				eta_minutes: { type: "number", description: "Minutes left." },
				progress: { type: "number", description: "0..1, or a percentage above 1." },
				note: str("What it's at, one line."),
				exit_code: { type: "integer" },
				status: { type: "string", enum: ["done", "failed", "stopped"], description: "finish: default by exit_code." },
			},
			["action"],
		),
		hints: WRITE,
		run: byAction({
			start: {
				need: ["title"],
				run(a, c) {
					const j = startJob(c.db, {
						title: a.title,
						device: c.device || thisComputer(),
						project: projectOf(c, a.project, false) ?? "",
						item: a.ref,
						command: a.command,
						pid: a.pid,
						eta_minutes: a.eta_minutes,
						by: "agent",
					});
					return jobOut(j, `Job #${j.id} started on ${j.device}`);
				},
			},
			update: {
				need: ["id"],
				run: (a, c) => jobOut(updateJob(c.db, a.id, { progress: a.progress, note: a.note, eta_minutes: a.eta_minutes }), `Job #${a.id}`),
			},
			finish: {
				need: ["id"],
				run: (a, c) => jobOut(endJob(c.db, a.id, { status: a.status, exit_code: a.exit_code, note: a.note }), `Job #${a.id}`),
			},
		}),
	},
];

/** A job tool's answer: what it is now, in a line, and as data. */
const jobOut = (j: Job, head: string): Out => ({
	text: `${head}: ${j.title} · ${j.status}${j.progress !== null ? ` · ${Math.round(j.progress * 100)}%` : ""}${j.eta_at ? ` · ends ~${j.eta_at} UTC` : ""}`,
	data: { job: j },
});

/**
 * Claude Code's permission prompt for a run the board started (--permission-prompt-tool mcp__wb__permission, live.ts):
 * listed and callable only on a connection that names its run (a run's `wb mcp` has WB_RUN; the relay sends it as
 * x-wb-run), so other sessions' tool lists stay as they are. It waits for the answer on the board, then says allow
 * or deny in the shape Claude Code reads.
 */
const PERMISSION: Tool = {
	name: "permission",
	description: "Claude Code calls this when a tool needs a permission in a run the board started: it asks {{name}} on the board. Not for agents to call.",
	input: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] },
	hints: WRITE,
	async run(a, c) {
		if (!c.run) throw new ToolError("only a run the board started asks for permissions here");
		const asked = askPermission(c.db, c.run, a);
		const p = asked.answer ? asked : await waitPermission(c.db, asked.id);
		return { text: JSON.stringify(permissionResult(p, a.input) ?? { behavior: "deny", message: "Nobody answered on the board." }) };
	},
};

const TOOL = new Map([...TOOLS, PERMISSION].map((t) => [t.name, t]));
/** The tools a connection lists: the board's, and for a run the board started, its permission prompt. */
const toolsFor = (c: Conn) => (c.run ? [...TOOLS, PERMISSION] : TOOLS);

/** A schema as the model reads it: the limits (lengths, counts, additionalProperties) stay with check(), which says what broke. */
function lean(s: unknown): unknown {
	if (Array.isArray(s)) return s.map(lean);
	if (!s || typeof s !== "object") return s;
	return Object.fromEntries(
		Object.entries(s)
			.filter(([k, v]) => !["minLength", "maxLength", "minItems", "maxItems", "additionalProperties"].includes(k) && !(k === "required" && Array.isArray(v) && !v.length))
			.map(([k, v]) => [k, k === "properties" ? Object.fromEntries(Object.entries(v as object).map(([n, x]) => [n, lean(x)])) : lean(v)]),
	);
}

function toolDef(t: Tool, era: Era): Json {
	// No title: the name says it, and the definitions are loaded into every agent session (tools/list size is tested).
	const d: Json = { name: t.name, description: t.description, inputSchema: lean(t.input) };
	// Only what differs from the spec's defaults for a tool that writes (not read-only, destructive, open world).
	if (since(era, "2025-03-26")) d.annotations = t.hints.readOnlyHint ? { readOnlyHint: true } : t.hints.destructiveHint ? {} : { destructiveHint: false };
	return d;
}

/** The tools whose call about an item is a sign of life on it (alive.ts); with `image`, whose item is the image's. */
const ACTS_ON_ITEM = new Set(["start_item", "add_note", "update_item", "finish_item", "wait_item", "attach_image", "answer_decision", "drop_item"]);

async function callTool(params: Json, c: Conn, era: Era): Promise<Json> {
	const name = params.name;
	const alias = typeof name === "string" && Object.hasOwn(ALIASES, name) ? ALIASES[name] : undefined;
	const tool = typeof name === "string" ? TOOL.get(alias?.tool ?? name) : undefined;
	if (tool === PERMISSION && !c.run) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
	if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
	// The alias's own fields win: list_trackers {"action": "remove"} is still a list.
	const args = { ...((params.arguments ?? {}) as Json), ...alias?.args };
	const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
	const bad = check(args, tool.input, "");
	if (bad) return fail(bad);
	// A sign of life (alive.ts): a call that acts on an item (reads don't count), or from the session an item was
	// started in. After the call, so start_item's own session counts, and only if the operation succeeded. The image's
	// item is looked up first: remove takes the image away.
	const acted = ACTS_ON_ITEM.has(tool.name)
		? typeof args.ref === "string"
			? resolveItem(c.db, args.ref)
			: undefined
		: tool.name === "image" && typeof args.id === "number"
			? (imageInfo(c.db, args.id)?.item_id ?? undefined)
			: undefined;
	const alive = () => noteAlive(c.db, { ids: [acted], session: c.session });
	try {
		// Defaults whose deadline passed go ahead first, so what the tool reads or changes is current (asks.ts).
		applyDue(c.db);
		const out = await tool.run(args, c);
		alive();
		const content: Json[] = [{ type: "text", text: out.text }];
		if (out.image) content.push({ type: "image", ...out.image });
		if (since(era, "2025-06-18")) for (const l of out.links ?? []) content.push({ type: "resource_link", ...l });
		return { content, ...(out.data && since(era, "2025-06-18") ? { structuredContent: out.data } : {}), isError: false };
	} catch (e) {
		if (e instanceof RpcError) throw e;
		// Everything a tool refuses (a bad ref, a validation rule) is something the model can fix.
		return fail((e as Error).message || String(e));
	}
}

/* ---------- Resources ---------- */

type Resource = { uri: string; name: string; title?: string; description?: string; mimeType: string };

const TEMPLATES = [
	{ uriTemplate: "wb://item/{ref}", name: "item", title: "Workbench item", description: "An item with its details and history (ref: wb-xxxx).", mimeType: "text/markdown" },
	{ uriTemplate: "wb://project/{project}", name: "project", title: "Project overview", description: "Open items, trackers, git state, reports and links of a project.", mimeType: "text/markdown" },
	{ uriTemplate: "wb://trackers/{project}", name: "project-trackers", title: "Project trackers", description: "A project's status trackers and the global ones, as JSON.", mimeType: "application/json" },
	{ uriTemplate: "wb://report/{id}", name: "report", title: "Report page", description: "A report's latest HTML.", mimeType: "text/html" },
	{ uriTemplate: "wb://rulings/{project}", name: "rulings", title: "Project rulings", description: "A project's standing answers, one line each: read them before asking anything.", mimeType: "text/markdown" },
];

function allResources(c: Conn): Resource[] {
	const out: Resource[] = [
		{ uri: "wb://projects", name: "projects", title: "Projects", description: "Every project with its folder.", mimeType: "application/json" },
		{ uri: "wb://trackers", name: "trackers", title: "Status trackers", description: "Every tracker with its reading.", mimeType: "application/json" },
	];
	for (const p of projects(c.db))
		out.push(
			{ uri: `wb://project/${p.slug}`, name: p.slug, title: `${p.name} overview`, description: `Open items, trackers, git, reports and links of ${p.name}.`, mimeType: "text/markdown" },
			{ uri: `wb://rulings/${p.slug}`, name: `${p.slug}/rulings`, title: `${p.name} rulings`, description: `The standing answers in ${p.name}.`, mimeType: "text/markdown" },
		);
	for (const i of listItems(c.db, { status: OPEN }))
		out.push({ uri: `wb://item/wb-${i.ref}`, name: `wb-${i.ref}`, title: i.title, description: `${i.project} · ${i.kind} for ${WHO(c, i)} · ${i.status}`, mimeType: "text/markdown" });
	for (const r of listReports(c.db).filter((r) => !r.name.startsWith("day-")))
		out.push({ uri: `wb://report/${r.id}`, name: `${r.project}/${r.name}`, title: r.title, description: `Report in ${r.project}, v${r.version}`, mimeType: "text/html" });
	return out;
}

const PAGE = 200;

function listResources(params: Json, c: Conn) {
	const all = allResources(c);
	const start = params.cursor ? Number(Buffer.from(String(params.cursor), "base64url").toString()) : 0;
	if (!Number.isInteger(start) || start < 0 || start > all.length) throw new RpcError(-32602, "Invalid cursor");
	const page = all.slice(start, start + PAGE);
	return { resources: page, ...(start + PAGE < all.length ? { nextCursor: Buffer.from(String(start + PAGE)).toString("base64url") } : {}) };
}

async function readResource(uri: string, c: Conn, era: Era) {
	const notFound = () => new RpcError(era.modern ? -32602 : -32002, `Resource not found: ${uri}`, { uri });
	const text = (t: string, mimeType: string) => ({ contents: [{ uri, mimeType, text: t }] });
	const m = uri.match(/^wb:\/\/([a-z]+)(?:\/(.+))?$/);
	if (!m) throw notFound();
	const [, kind, arg = ""] = m;
	const slug = (s: string) => {
		const p = projects(c.db).find((x) => x.slug === decodeURIComponent(s));
		if (!p) throw notFound();
		return p.slug;
	};
	if (kind === "projects" && !arg) return text(JSON.stringify(projects(c.db), null, 2), "application/json");
	if (kind === "trackers")
		return text(JSON.stringify((arg ? listTrackers(c.db, slug(arg)) : listTrackers(c.db)).map(trackerJson), null, 2), "application/json");
	if (kind === "project" && arg) return text(await overview(c, slug(arg)), "text/markdown");
	if (kind === "rulings" && arg) {
		const list = listRulings(c.db, { project: slug(arg) });
		return text([`# Rulings in ${slug(arg)}`, "", ...(list.length ? list.map((r) => `- ${rulingLine(r)}`) : ["none yet"])].join("\n"), "text/markdown");
	}
	if (kind === "item" && arg) {
		applyDue(c.db);
		const id = resolveItem(c.db, decodeURIComponent(arg));
		if (id === undefined) throw notFound();
		return text(itemText(c, getItem(c.db, id)!), "text/markdown");
	}
	if (kind === "report" && /^\d+$/.test(arg)) {
		const page = reportHtml(c.db, Number(arg));
		if (!page) throw notFound();
		return text(page.html, "text/html");
	}
	throw notFound();
}

/* ---------- Prompts ---------- */

type Prompt = {
	name: string;
	title: string;
	description: string;
	arguments: { name: string; description: string; required?: boolean }[];
	get(a: Record<string, string>, c: Conn): Promise<string> | string;
};

const TRACKING = `Track it on the workbench with this server's tools:
- Use start_item to claim it. Read the brief and keep the returned attempt for writes. Add the branch once you have one.
- add_note for what {{name}} should know along the way; wait_item when you're blocked, saying on what. When it's something {{name}} has to answer or do, file it as its own item and wait on it (add_item with blocks: this item, or wait_item with on): the board resumes you when it's answered.
- finish_item with a note, verification, remaining risks, branch, revision and merge_target where known, as soon as the work is complete: on a branch that isn't merged yet, it's still done.
- Decide what you can yourself. Anything you leave for {{name}} is its own item (add_item): a check, a decision with your recommendation, or a notice of what changed. It makes sense without opening anything else, with a screenshot for anything on screen (attach_image).
- This item's images, if it lists any, are part of the brief: read them with get_image.`;

/** For work-on: the rulings that bear on the item (by its words), and its own drafted one to rewrite. */
function workOnRulings(c: Conn, i: Item) {
	const name = yourName(c.db);
	const own = itemRulings(c.db, i.id).filter((r) => r.drafted && !r.retired_at);
	const near = similarRulings(c.db, i.project, i.title, i.body, { min: RELEVANT, limit: 5, except: i.id });
	const out: string[] = [];
	if (near.length) out.push(`${name}'s rulings in this project that may bear on it (follow them; list_rulings has the rest):`, ...near.map((m) => `- ${rulingLine(m.ruling)}`));
	if (own.length)
		out.push(`${out.length ? "\n" : ""}${name} answered this item, and its ruling is still the automatic draft. Rewrite it as one clear line that stands by itself, in their meaning (update_ruling):`, ...own.map((r) => `- ${rulingLine(r)}`));
	return out.length ? `\n\n${out.join("\n")}` : "";
}

const PROMPTS: Prompt[] = [
	{
		name: "work-on",
		title: "Work on an item",
		description: "Pick up a workbench item: its brief and history, and how to track the work.",
		arguments: [{ name: "ref", description: "The item, e.g. wb-k3f9", required: true }],
		get(a, c) {
			const id = resolveItem(c.db, a.ref);
			if (id === undefined) throw new RpcError(-32602, `no item "${a.ref}"`);
			const i = getItem(c.db, id)!;
			const p = projects(c.db).find((x) => x.slug === i.project);
			return `Work on wb-${i.ref} in ${p?.name ?? i.project}${p?.path ? ` (${p.path})` : ""}. Its body and notes are the brief.\n\n${itemText(c, i)}${workOnRulings(c, i)}\n\n${personal(TRACKING, c)}`;
		},
	},
	{
		name: "next",
		title: "Pick the next task",
		description: "The open agent work in a project, most urgent first, to pick up the next piece.",
		arguments: [{ name: "project", description: "Project slug (default: the current one)" }],
		get(a, c) {
			const slug = projectOrRpc(c, a.project);
			const goal = activeGoal(c.db, slug);
			// In progress first, then todo in the order Kostas set (order.ts), then the unordered todo on the active goal, then the rest, then what waits.
			const rank = (i: Item) => (i.status === "doing" ? 0 : i.status === "waiting" ? 4 : i.rank != null ? 1 : goal && i.goal_id === goal.id ? 2 : 3);
			const items = listItems(c.db, { project: slug, owner: "agent", status: OPEN })
				.map((i, n) => ({ i, n }))
				.sort((x, y) => rank(x.i) - rank(y.i) || x.n - y.n)
				.map((x) => x.i);
			const list = items.length ? items.map((i) => `- ${itemLine(c, i, false)}`).join("\n") : "(nothing open for agents)";
			const focus = goal ? `\nThe active goal is "${goal.title}"${goal.due ? `, ${dueText(goal.due)}` : ""}: prefer work that serves it (those items name it).\n` : "";
			return `Here is the open agent work in ${slug}, most urgent first (doing, then todo in the order ${yourName(c.db)} set, then the rest${goal ? " with the active goal's first" : ""} by priority, then waiting):\n${focus}\n${list}\n\nThe next eligible task is ${nextTask(c.db, slug)?.title ?? "unavailable"}. Resume an existing assignment in this session or use start_item with ref "next" and project "${slug}" for an atomic claim. Use the returned brief and get_item for full context. Don't start it twice.\n\n${personal(TRACKING, c)}`;
		},
	},
	{
		name: "integrate",
		title: "Wire this project into the workbench",
		description: "Set a project up so its agents use the board: the project on the board, the rules in its agent file, Claude Code's MCP server.",
		arguments: [{ name: "project", description: "Project slug (default: the current one, or this folder)" }],
		get(a, c) {
			const p = a.project ? projects(c.db).find((x) => x.slug === projectOrRpc(c, a.project)) : undefined;
			const dir = p?.path || projects(c.db).find((x) => x.slug === c.project)?.path || process.env.CLAUDE_PROJECT_DIR || process.cwd();
			return `Set this project up to work with the workbench by following the guide below. Ask me before you add the project to the board, change my Claude Code settings or move any to-do lists.\n\n${integrationGuide(c.db, dir)}`;
		},
	},
	{
		name: "today",
		title: "Today's brief",
		description: "A one-screen brief: what waits on {{name}}, what agents finished, what's stuck, reports updated..",
		arguments: [
			{ name: "project", description: "Project slug (default: all projects)" },
			{ name: "since", description: "From when, e.g. 2026-11-12 08:00 (UTC; default: the last 24 hours)" },
		],
		get(a, c) {
			if (a.project && !projects(c.db).some((p) => p.slug === a.project)) throw new RpcError(-32602, `no project "${a.project}"`);
			return `Here is today's brief. Tell me in a few plain lines what I should look at first, then what agents got done.\n\n${briefText(c.db, a.project ?? "", a.since)}`;
		},
	},
	{
		name: "status",
		title: "Project status",
		description: "Where a project stands (open items, what waits on {{name}}, trackers, git) for a short status write-up.",
		arguments: [{ name: "project", description: "Project slug (default: the current one)" }],
		async get(a, c) {
			const slug = projectOrRpc(c, a.project);
			return `Write me a short status of ${slug}: what's in progress, what waits on me (decisions first, and which of them hold up the most waiting work), anything blocked, stale agent work to chase, trackers that warn, and git loose ends. A few lines, no preamble.\n\n${await overview(c, slug)}`;
		},
	},
];

function projectOrRpc(c: Conn, p?: string) {
	try {
		return projectOf(c, p)!;
	} catch (e) {
		throw new RpcError(-32602, (e as Error).message);
	}
}

/* ---------- Completions ---------- */

function complete(params: Json, c: Conn) {
	const ref = (params.ref ?? {}) as Json;
	const arg = (params.argument ?? {}) as { name?: string; value?: string };
	const value = String(arg.value ?? "").toLowerCase();
	let pool: string[] = [];
	const refs = () =>
		listItems(c.db, { status: OPEN, project: c.project }).concat(c.project ? listItems(c.db, { status: OPEN }) : []).map((i) => `wb-${i.ref}`);
	const slugs = () => projects(c.db).map((p) => p.slug);
	if (ref.type === "ref/prompt") {
		if (arg.name === "ref") pool = refs();
		else if (arg.name === "project") pool = slugs();
	} else if (ref.type === "ref/resource") {
		const uri = String(ref.uri ?? "");
		if (uri === "wb://item/{ref}") pool = refs();
		else if (uri === "wb://project/{project}" || uri === "wb://trackers/{project}" || uri === "wb://rulings/{project}") pool = slugs();
		else if (uri === "wb://report/{id}") pool = listReports(c.db).filter((r) => !r.name.startsWith("day-")).map((r) => String(r.id));
	} else throw new RpcError(-32602, "ref must be ref/prompt or ref/resource");
	const uniq = [...new Set(pool)];
	const hits = uniq.filter((v) => v.toLowerCase().startsWith(value)).concat(uniq.filter((v) => !v.toLowerCase().startsWith(value) && v.toLowerCase().includes(value)));
	return { completion: { values: hits.slice(0, 100), total: hits.length, hasMore: hits.length > 100 } };
}

/* ---------- Dispatch ---------- */

// The lists carry your name and who gets new items (Settings → Agents), so clients don't keep them long.
const CACHE_STATIC = { ttlMs: 5 * 60_000, scope: "public" as const };

/**
 * Answers one JSON-RPC message: a response object, or null for a notification. Protocol failures come back as
 * RpcError, which the transport turns into an error response.
 */
async function dispatch(m: Rpc, c: Conn): Promise<Json | null> {
	const method = m.method as string;
	const params = (m.params ?? {}) as Json;
	if (m.id === undefined || m.id === null) return null; // notifications: initialized, cancelled, roots changes
	// The setup guide's live check that agents reach the board (setup.ts): who called, at most once a minute.
	const meta = ((params as Record<string, Json>)._meta ?? {}) as Record<string, Json>;
	const client = ((params as Record<string, Json>).clientInfo ?? meta[`${M}clientInfo`]) as Record<string, Json> | undefined;
	noteMcpContact(c.db, c.transport, typeof client?.name === "string" ? client.name : "");
	if (method === "initialize") {
		// A legacy client: answer with its revision if we have it, else the newest legacy one (it may then hang up).
		const asked = params.protocolVersion;
		const version = typeof asked === "string" && LEGACY.includes(asked) ? asked : LEGACY[0];
		if (c.transport === "stdio") c.legacy = version;
		const era = { version, modern: false };
		return { protocolVersion: version, capabilities: CAPABILITIES, serverInfo: personal(serverInfo(era), c), instructions: personal(INSTRUCTIONS, c) };
	}
	const era = eraOf(m, c);
	switch (method) {
		case "server/discover":
			return shape(
				{ ...era, modern: true },
				personal({ supportedVersions: SUPPORTED, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, _meta: { [`${M}serverInfo`]: SERVER_INFO } }, c),
				CACHE_STATIC,
			);
		case "ping":
			return shape(era, {});
		case "tools/list":
			return shape(era, { tools: personal(toolsFor(c).map((t) => toolDef(t, era)), c) }, CACHE_STATIC);
		case "tools/call":
			return shape(era, await callTool(params, c, era));
		case "resources/list": {
			const page = listResources(params, c);
			if (!since(era, "2025-06-18")) page.resources = page.resources.map(({ title: _, ...r }) => r);
			return shape(era, page, { ttlMs: 30_000, scope: "private" });
		}
		case "resources/templates/list":
			return shape(
				era,
				{ resourceTemplates: since(era, "2025-06-18") ? TEMPLATES : TEMPLATES.map(({ title: _, ...t }) => t) },
				CACHE_STATIC,
			);
		case "resources/read": {
			if (typeof params.uri !== "string") throw new RpcError(-32602, "uri is required");
			return shape(era, await readResource(params.uri, c, era), { ttlMs: 0, scope: "private" });
		}
		case "prompts/list":
			return shape(
				era,
				{ prompts: personal(PROMPTS.map(({ get: _, title, ...p }) => (since(era, "2025-06-18") ? { ...p, title } : p)), c) },
				CACHE_STATIC,
			);
		case "prompts/get": {
			const p = PROMPTS.find((x) => x.name === params.name);
			if (!p) throw new RpcError(-32602, `Unknown prompt: ${String(params.name)}`);
			const args = (params.arguments ?? {}) as Record<string, string>;
			for (const a of p.arguments) if (a.required && !String(args[a.name] ?? "").trim()) throw new RpcError(-32602, `${a.name} is required`);
			const text = await p.get(args, c);
			return shape(era, { description: personal(p.description, c), messages: [{ role: "user", content: { type: "text", text } }] });
		}
		case "completion/complete":
			return shape(era, complete(params, c));
	}
	throw new RpcError(-32601, `Method not found: ${method}`, undefined, era.modern ? 404 : 200);
}

/** A request or notification: jsonrpc 2.0, a method, and an id that (when there is one) is a string or a number. */
function validRpc(m: unknown): m is Rpc {
	if (!m || typeof m !== "object" || Array.isArray(m)) return false;
	const r = m as Rpc;
	return r.jsonrpc === "2.0" && typeof r.method === "string" && (!("id" in r) || typeof r.id === "string" || typeof r.id === "number");
}

const errorReply = (id: Id | null | undefined, e: RpcError) => ({
	jsonrpc: "2.0",
	id: id ?? null,
	error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) },
});

async function answer(m: unknown, c: Conn): Promise<{ reply: Json | null; status: number }> {
	if (!validRpc(m)) {
		const raw = m && typeof m === "object" ? (m as Rpc).id : null;
		const id = typeof raw === "string" || typeof raw === "number" ? raw : null;
		const why = raw === null && m && typeof m === "object" && "id" in m ? "Invalid Request: id can't be null" : "Invalid Request";
		return { reply: errorReply(id, new RpcError(-32600, why)), status: 400 };
	}
	try {
		const result = await dispatch(m, c);
		if (result === null) return { reply: null, status: 202 };
		return { reply: { jsonrpc: "2.0", id: m.id!, result }, status: 200 };
	} catch (e) {
		const err = e instanceof RpcError ? e : new RpcError(-32603, `Internal error: ${(e as Error).message}`);
		if (!(e instanceof RpcError)) console.error(`wb mcp: ${m.method}:`, e);
		return { reply: m.id === undefined ? null : errorReply(m.id, err), status: err.http };
	}
}

/* ---------- stdio ---------- */

/** The project a stdio client works in: WB_PROJECT, else the folder it was started in (or Claude Code's project). */
function defaultProject(db: Db) {
	const env = process.env.WB_PROJECT;
	if (env && projects(db).some((p) => p.slug === env)) return env;
	for (const dir of [process.env.CLAUDE_PROJECT_DIR, process.cwd()]) {
		// By the board's folder: this computer may keep the project elsewhere (folders.ts).
		const p = dir && projectForPath(db, toBoard(dir));
		if (p) return p.slug;
	}
	return undefined;
}

/** What `wb mcp` keeps for the whole process, whichever board answers: the revision `initialize` agreed (relay.ts). */
export type StdioState = { agreed?: string };

/**
 * `wb mcp` answered from this computer's board: one parsed message (or a batch) at a time, from relay.ts's
 * serveMcp, which also relays to the cloud board while this computer syncs. The database opens with the first
 * message. `state` is shared with the relay, so the board can move in the middle of a session without a new
 * initialize.
 */
export function stdioSession(state: StdioState) {
	let db: Db | undefined;
	let conn: Conn | undefined;
	const write = (msg: Json) => process.stdout.write(`${JSON.stringify(msg)}\n`);
	// Requests still running, so a notifications/cancelled can stop their answer, and open subscriptions/listen.
	const running = new Map<Id, { cancelled: boolean }>();
	const pending = new Set<Promise<unknown>>();
	const connOf = (): Conn => {
		if (conn) return conn;
		db = open();
		useLocalFolders(db);
		const d = db;
		conn = {
			transport: "stdio",
			db: d,
			project: defaultProject(d),
			...sessionIdentity(),

			device: thisComputer(),
			folder: process.cwd(),
			get legacy() {
				return state.agreed;
			},
			set legacy(v) {
				state.agreed = v;
			},
		};
		return conn;
	};

	const onMessage = async (m: unknown, c: Conn) => {
		if (validRpc(m) && m.method === "notifications/cancelled") {
			const r = running.get((m.params?.requestId ?? "") as Id);
			if (r) r.cancelled = true;
			running.delete((m.params?.requestId ?? "") as Id);
			return;
		}
		if (validRpc(m) && m.method === "subscriptions/listen" && m.id != null) {
			// Nothing here changes on its own between requests that a client could watch, so the stream is
			// acknowledged with no notification types and stays quiet until the client cancels it.
			try {
				eraOf(m, c);
			} catch (e) {
				return write(errorReply(m.id, e as RpcError));
			}
			running.set(m.id, { cancelled: false });
			return write({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { [`${M}subscriptionId`]: m.id }, notifications: {} } });
		}
		const id = validRpc(m) ? m.id : undefined;
		const st = { cancelled: false };
		if (id != null) running.set(id, st);
		const { reply } = await answer(m, c);
		if (id != null) running.delete(id);
		if (reply && !st.cancelled) write(reply);
	};

	const take = (m: unknown): Promise<unknown> => {
		const c = connOf();
		let p: Promise<unknown>;
		if (!Array.isArray(m)) p = onMessage(m, c).catch((e) => console.error("wb mcp:", e));
		// A batch (2025-03-26) gets one array of answers; an empty one is itself an invalid request.
		else if (!m.length) return Promise.resolve(write(errorReply(null, new RpcError(-32600, "Invalid Request: empty batch"))));
		else
			p = Promise.all(m.map((one) => answer(one, c))).then((rs) => {
				const replies = rs.map((r) => r.reply).filter(Boolean);
				if (replies.length) process.stdout.write(`${JSON.stringify(replies)}\n`);
			});
		pending.add(p);
		p.finally(() => pending.delete(p));
		return p;
	};

	return {
		take,
		/**
		 * The process is ending (stdin closed, a signal): a tracker read still running is stopped (its process group
		 * killed and its lease given back, so the board can read it).
		 */
		stop: () => {
			if (db) stopRuns(db);
		},
		/**
		 * The board moved to the cloud: the answers still running finish, then the database closes (`wb sync off` may
		 * put a new file in its place, which the next session here opens).
		 */
		close: async () => {
			await Promise.allSettled([...pending]);
			db?.close();
		},
	};
}

/* ---------- Streamable HTTP ---------- */

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const BODY_MAX = 16 * 1024 * 1024;

const httpJson = (body: Json | null, status: number, headers: Record<string, string> = {}) =>
	body === null
		? new Response(null, { status, headers })
		: Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** `Mcp-Name` may carry `=?base64?…?=` for values that aren't plain ASCII. */
function headerValue(v: string | null) {
	if (v === null) return null;
	const m = v.match(/^=\?base64\?(.*)\?=$/);
	return m ? Buffer.from(m[1], "base64").toString("utf8") : v;
}

/** 2026-07-28 requests mirror their version, method and name into headers; they must match the body. */
function checkHeaders(req: Request, m: Rpc) {
	const meta = (m.params?._meta ?? {}) as Json;
	const v = meta[`${M}protocolVersion`];
	const hv = req.headers.get("mcp-protocol-version");
	if (v === undefined) return;
	if (typeof v !== "string" || !SUPPORTED.includes(v)) throw unsupported(v);
	if (hv !== v) throw mismatch(`MCP-Protocol-Version ${hv === null ? "is missing" : `'${hv}'`} but _meta says '${v}'`);
	if (v !== MODERN) return;
	const method = req.headers.get("mcp-method");
	if (method !== m.method) throw mismatch(`Mcp-Method ${method === null ? "is missing" : `'${method}'`} but the body says '${String(m.method)}'`);
	if (["tools/call", "prompts/get", "resources/read"].includes(String(m.method))) {
		const want = String(m.method === "resources/read" ? m.params?.uri : m.params?.name);
		const name = headerValue(req.headers.get("mcp-name"));
		if (name !== want) throw mismatch(`Mcp-Name ${name === null ? "is missing" : `'${name}'`} but the body says '${want}'`);
	}
}

/**
 * POST /mcp on the board. Answers with application/json (never a session id); notifications get 202. GET and
 * DELETE get 405: there is no standalone stream and no session to end.
 */
export async function mcpHttp(req: Request, db: Db, { loopback, cloud = false, device }: { loopback: boolean; cloud?: boolean; device?: string }): Promise<Response> {
	const refuse = (status: number, message: string) => httpJson(errorReply(null, new RpcError(-32600, message)), status);
	const origin = req.headers.get("origin");
	if (cloud) {
		// The cloud board's gate already checked the device token (an Authorization header: `wb mcp` relays to it).
		// No web page calls it: a browser always sends an Origin with a POST.
		if (origin) return refuse(403, `Origin ${origin} may not use this server`);
	} else {
		// The board has no login: MCP is for processes on this computer, and no web page may reach it (DNS rebinding).
		if (!loopback) return refuse(403, "the workbench MCP server answers only on this computer (localhost)");
		if (!LOCAL_HOST.test(req.headers.get("host") ?? "")) return refuse(403, "Host must be localhost");
		if (origin && !LOCAL_ORIGIN.test(origin)) return refuse(403, `Origin ${origin} may not use this server`);
	}
	if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
	if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
		return refuse(415, "Content-Type must be application/json");
	if (Number(req.headers.get("content-length")) > BODY_MAX) return refuse(413, "the request is over 16 MB");

	let body: unknown;
	try {
		body = JSON.parse(await req.text());
	} catch {
		return httpJson(errorReply(null, new RpcError(-32700, "Parse error")), 400);
	}
	const url = new URL(req.url);
	const asked = url.searchParams.get("project") ?? undefined;
	const project = asked && projects(db).some((p) => p.slug === asked) ? asked : undefined;
	if (asked && !project) return refuse(400, `no project "${asked}" (?project= takes a slug)`);
	const hv = req.headers.get("mcp-protocol-version");
	// The session `wb mcp`'s relay runs in (relay.ts), as a stdio server has it: start_item links it, alive.ts counts it.
	const session = req.headers.get("x-wb-session")?.trim();
	// The run the board started that this connection serves (the relay sends WB_RUN as x-wb-run): its permission prompt.
	const run = runOf(req.headers.get("x-wb-run"));
	const conn: Conn = { transport: "http", db, provider: req.headers.get("x-wb-provider") ?? undefined, project, header: hv ?? undefined, ...(session && /^[\w.:-]{1,120}$/.test(session) ? { session } : {}), ...(run ? { run } : {}), ...(device ? { device } : {}) };

	const one = async (m: unknown): Promise<{ reply: Json | null; status: number }> => {
		if (!validRpc(m)) return answer(m, conn);
		try {
			checkHeaders(req, m);
			// A legacy request names its revision in the header only (initialize negotiates it in the body).
			const hasMeta = ((m.params?._meta ?? {}) as Json)[`${M}protocolVersion`] !== undefined;
			if (!hasMeta && m.method !== "initialize" && hv !== null) {
				if (hv === MODERN) throw mismatch(`MCP-Protocol-Version is ${MODERN} but the request has no _meta.${M}protocolVersion`);
				if (!LEGACY.includes(hv)) throw unsupported(hv);
			}
		} catch (e) {
			return { reply: errorReply(m.id, e as RpcError), status: (e as RpcError).http };
		}
		return answer(m, conn);
	};

	if (Array.isArray(body)) {
		if (!body.length) return httpJson(errorReply(null, new RpcError(-32600, "Invalid Request: empty batch")), 400);
		const replies = (await Promise.all(body.map(one))).map((r) => r.reply).filter(Boolean);
		return replies.length ? Response.json(replies) : new Response(null, { status: 202 });
	}
	if (validRpc(body) && body.method === "subscriptions/listen" && body.id != null) return listen(req, body, conn);
	const { reply, status } = await one(body);
	return reply ? httpJson(reply, status) : new Response(null, { status: 202 });
}

/** subscriptions/listen over HTTP: acknowledged with no notification types, then kept open with keep-alives. */
async function listen(req: Request, m: Rpc, c: Conn): Promise<Response> {
	try {
		checkHeaders(req, m);
		eraOf(m, c);
	} catch (e) {
		return httpJson(errorReply(m.id, e as RpcError), (e as RpcError).http);
	}
	const enc = new TextEncoder();
	let timer: ReturnType<typeof setInterval> | undefined;
	const stream = new ReadableStream<Uint8Array>({
		start(ctrl) {
			const ack = { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { [`${M}subscriptionId`]: m.id }, notifications: {} } };
			ctrl.enqueue(enc.encode(`data: ${JSON.stringify(ack)}\n\n`));
			timer = setInterval(() => {
				try {
					ctrl.enqueue(enc.encode(":\n\n"));
				} catch {
					clearInterval(timer);
				}
			}, 15_000);
			req.signal.addEventListener("abort", () => {
				clearInterval(timer);
				try {
					ctrl.close();
				} catch {}
			});
		},
		cancel() {
			clearInterval(timer);
		},
	});
	return new Response(stream, {
		headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
	});
}


/* ---------- wb mcp's relay (relay.ts): a tool answered on this computer, shaped as this server shapes it ---------- */

/** The JSON-RPC reply to a tools/call that the relay answered itself (vault_get and vault_list, cloudvault.ts). */
export function relayedToolReply(m: { id?: Id | null; params?: Json }, agreed: string | undefined, out: { text: string; data?: Json } | { error: string }): Json {
	const meta = ((m.params?._meta ?? {}) as Json)[`${M}protocolVersion`];
	const era: Era = typeof meta === "string" ? { version: meta, modern: meta === MODERN } : { version: agreed ?? "2025-03-26", modern: false };
	const result: Json =
		"error" in out
			? { content: [{ type: "text", text: out.error }], isError: true }
			: { content: [{ type: "text", text: out.text }], ...(out.data && since(era, "2025-06-18") ? { structuredContent: out.data } : {}), isError: false };
	return { jsonrpc: "2.0", id: m.id ?? null, result: shape(era, result) };
}
