/**
 * `wb mcp` while this computer syncs (sync.ts): the MCP server's stdio, relayed to the cloud board's /mcp, so the
 * agents' configuration (`claude mcp add -s user wb -- wb mcp`) stays as it is. Each JSON-RPC message from stdin
 * goes in its own POST with this computer's device token; each answer comes back out on stdout.
 *
 * - The sync file is read before each message (serveMcp): a session open when `wb sync on` or `wb sync off` ran
 *   follows the board at its next call, relayed here or answered by this computer's board (mcp.ts).
 *
 * - The default project is the one whose folder the client started in, as with the local server: by the board's
 *   folders, which this computer may keep elsewhere (folders.ts).
 * - Over HTTP every request names its protocol revision in headers (mcp.ts). A 2026-07-28 request mirrors its
 *   `_meta` into them; a legacy one sends the revision `initialize` agreed.
 * - A picture given as a file (attach_image, add_item's images) is a path on this computer: the relay reads it and
 *   sends its bytes instead, since the cloud board has no files.
 * - The desktop-app session it runs in (CLAUDE_CODE_HOST_SESSION_ID) goes along in `x-wb-session`, so start_item
 *   links it and the board sees the session's calls as signs of life (alive.ts), as with the local server.
 * - vault_list and vault_get are answered here (cloudvault.ts): the password window opens on this computer, and the
 *   .env file is written here, where the agent runs.
 * - integration_guide is answered here too: it reads the project's folder and Claude Code's settings on this
 *   computer, with the cloud board's projects and your name (cloudGuide, also `wb integrate`).
 */
import { sessionIdentity } from "./session";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { cloudFetch, readSync, type SyncConfig } from "./sync";
import { toBoard } from "./folders";
import { useSyncedFolders } from "./syncfolders";
import { VAULT_TOOLS, vaultHere } from "./cloudvault";
import { relayedToolReply, stdioSession, type StdioState } from "./mcp";
import { guideFor, type BoardView } from "./integrate";
import { PERMISSION_WAIT, permissionResult, type Permission } from "./live";

const M = "io.modelcontextprotocol/";
const MAX_IMAGE = 20 * 1024 * 1024;
type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

const headerValue = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?base64?${Buffer.from(v).toString("base64")}?=`);

/** A path to a picture, as the MCP server takes it (images.ts), read here and sent as base64. */
function inlineImage(src: Record<string, unknown>) {
	if (typeof src.path !== "string" || !src.path.trim() || src.data) return src;
	const path = resolve(src.path.trim().replace(/^~(?=\/|$)/, homedir()));
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		throw new Error(`no file at ${path}`);
	}
	if (size > MAX_IMAGE) throw new Error(`${path} is over ${MAX_IMAGE / 1024 / 1024} MB`);
	const { path: _, ...rest } = src;
	return { ...rest, data: readFileSync(path).toString("base64") };
}

function withImages(m: Msg): Msg {
	if (m.method !== "tools/call" || !m.params) return m;
	const name = m.params.name;
	const a = m.params.arguments as Record<string, unknown> | undefined;
	if (!a) return m;
	if (name === "attach_image") return { ...m, params: { ...m.params, arguments: inlineImage(a) } };
	if (name === "add_item" && Array.isArray(a.images))
		return { ...m, params: { ...m.params, arguments: { ...a, images: a.images.map((i) => (i && typeof i === "object" ? inlineImage(i as Record<string, unknown>) : i)) } } };
	return m;
}

/** The slug of the project whose folder `dir` is in (the deepest), as projectForPath in db.ts, by the board's folders. */
async function projectFor(cfg: SyncConfig, dir: string) {
	try {
		await useSyncedFolders(cfg, { dir });
		dir = toBoard(dir);
		const list = (await (await cloudFetch(cfg, "/api/projects")).json()) as { slug: string; path: string }[];
		return list
			.filter((p) => p.path && (dir === p.path || dir.startsWith(`${p.path}/`)))
			.sort((a, b) => b.path.length - a.path.length)[0]?.slug;
	} catch {
		return undefined;
	}
}

/** Your name and the projects, from the cloud board, for the integration guide. */
async function cloudBoardView(cfg: SyncConfig): Promise<BoardView> {
	const projects = (await (await cloudFetch(cfg, "/api/projects")).json()) as BoardView["projects"];
	const settings = (await (await cloudFetch(cfg, "/api/settings")).json()) as { name?: string };
	return { name: settings.name || "Konstantinos", projects };
}

/**
 * The integration guide (integrate.ts) for a folder on this computer while the board is in the cloud. `project`
 * (a slug) names the folder, as with `wb integrate --project`; else `dir`, else the folder the agent runs in.
 */
export async function cloudGuide(cfg: SyncConfig, o: { dir?: string; project?: string }) {
	const board = await cloudBoardView(cfg);
	let dir = o.dir?.trim() ? resolve(o.dir.trim().replace(/^~(?=\/|$)/, homedir())) : "";
	if (o.project) {
		const p = board.projects.find((x) => x.slug === o.project);
		if (!p) throw new Error(`unknown project "${o.project}" (wb projects)`);
		if (!p.path) throw new Error(`project ${p.slug} has no folder; set one with wb project ${p.slug} <path>`);
		dir = p.path;
	}
	return guideFor(board, dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

/**
 * The permission tool for a run on the cloud board: filed there (POST /api/runs/:id/permissions), then asked again
 * every 25 s until it's answered or times out on the board, so no one request has to stay open for minutes. What it
 * answers Claude Code is made here, with the call's input as it came.
 */
export async function permissionHere(cfg: SyncConfig, run: number, args: Record<string, unknown>): Promise<{ text: string }> {
	const call = async (path: string, init?: RequestInit) => {
		const res = await cloudFetch(cfg, path, init);
		const body = (await res.json().catch(() => ({}))) as { permission?: Permission; error?: string };
		if (!res.ok || !body.permission) throw new Error(body.error || `the cloud board said ${res.status}`);
		return body.permission;
	};
	let p = await call(`/api/runs/${run}/permissions`, { method: "POST", body: JSON.stringify({ tool_name: args.tool_name, input: args.input, tool_use_id: args.tool_use_id }) });
	const until = Date.now() + PERMISSION_WAIT.ms + 120e3;
	while (!p.answer && Date.now() < until) {
		try {
			p = await call(`/api/permissions/${p.id}?wait=25`);
		} catch {
			await Bun.sleep(5000);
		}
	}
	return { text: JSON.stringify(permissionResult(p, args.input) ?? { behavior: "deny", message: "Nobody answered on the board." }) };
}

/**
 * `wb mcp` relayed to the cloud board at `cfg`: one parsed message (or a batch, sent one by one) at a time, from
 * serveMcp. The default project is found with the first message. `state` is shared with the local session.
 */
export function relaySession(cfg: SyncConfig, state: StdioState) {
	let projectOnce: Promise<string | undefined> | undefined;
	const projectNow = () => (projectOnce ??= projectFor(cfg, process.cwd()));
	const { session, provider } = sessionIdentity();
	const run = /^\d{1,9}$/.test(process.env.WB_RUN ?? "") ? Number(process.env.WB_RUN) : undefined;
	const write = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
	const failed = (m: Msg, message: string) => {
		if (m.id !== undefined && m.id !== null) write({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message } });
	};

	const send = async (raw: Msg) => {
		const project = await projectNow();
		const endpoint = `/mcp${project ? `?project=${encodeURIComponent(project)}` : ""}`;
		// ---- A run's permission prompt (live.ts): asked on the cloud board, waited for here in short polls ----
		if (raw.method === "tools/call" && raw.params?.name === "permission" && run) {
			const out = await permissionHere(cfg, run, (raw.params.arguments ?? {}) as Record<string, unknown>).catch((e) => ({ error: (e as Error).message }));
			if (raw.id !== undefined && raw.id !== null) write(relayedToolReply(raw as Parameters<typeof relayedToolReply>[0], state.agreed, out));
			return;
		}
		// ---- The vault's password window, on this computer (cloudvault.ts) ----
		if (raw.method === "tools/call" && VAULT_TOOLS.has(String(raw.params?.name))) {
			const out = await vaultHere(cfg, String(raw.params!.name), (raw.params!.arguments ?? {}) as Record<string, unknown>, project);
			if (raw.id !== undefined && raw.id !== null) write(relayedToolReply(raw as Parameters<typeof relayedToolReply>[0], state.agreed, out));
			return;
		}
		// ---- end of the vault ----
		// ---- The integration guide reads this computer's folders and settings ----
		if (raw.method === "tools/call" && raw.params?.name === "integration_guide") {
			const a = (raw.params.arguments ?? {}) as { folder?: string; project?: string };
			const out = await cloudGuide(cfg, { dir: a.folder, project: a.project || (a.folder ? undefined : project) })
				.then((text) => ({ text }))
				.catch((e) => ({ error: (e as Error).message }));
			if (raw.id !== undefined && raw.id !== null) write(relayedToolReply(raw as Parameters<typeof relayedToolReply>[0], state.agreed, out));
			return;
		}
		let m = raw;
		try {
			m = withImages(raw);
		} catch (e) {
			return failed(raw, (e as Error).message);
		}
		const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
		// The session this runs in, as a stdio server on a computer has it: start_item links it, and the board counts
		// its calls as a sign of life on the items that record it (alive.ts).
		if (session) headers["x-wb-session"] = session;
		if (provider) headers["x-wb-provider"] = provider;
		// The board run this serves (its command started this server with WB_RUN): the cloud board lists its permission tool.
		if (run) headers["x-wb-run"] = String(run);
		const meta = ((m.params?._meta ?? {}) as Record<string, unknown>)[`${M}protocolVersion`];
		if (typeof meta === "string") {
			headers["mcp-protocol-version"] = meta;
			if (m.method) headers["mcp-method"] = m.method;
			const target = m.method === "resources/read" ? m.params?.uri : m.params?.name;
			if (["tools/call", "prompts/get", "resources/read"].includes(String(m.method)) && typeof target === "string") headers["mcp-name"] = headerValue(target);
		} else if (state.agreed && m.method !== "initialize") headers["mcp-protocol-version"] = state.agreed;
		let res: Response;
		try {
			res = await fetch(new URL(endpoint, cfg.url), {
				method: "POST",
				headers: { ...headers, authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
				body: JSON.stringify(m),
			});
		} catch (e) {
			return failed(m, `can't reach the cloud board at ${cfg.url}: ${(e as Error).message}`);
		}
		if (res.status === 202) return;
		// The MCP server's own errors come as JSON-RPC with a 4xx: those go back as they are. Anything else is the gate's.
		if (!res.ok && !(res.headers.get("content-type") ?? "").includes("json")) return failed(m, `the cloud board said ${res.status}`);
		if ((res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
			// subscriptions/listen: every event's data is a message.
			const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
			let buf = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += value;
				for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
					const event = buf.slice(0, i);
					buf = buf.slice(i + 2);
					const data = event
						.split("\n")
						.filter((l) => l.startsWith("data:"))
						.map((l) => l.slice(5).trimStart())
						.join("\n");
					if (data) write(JSON.parse(data));
				}
			}
			return;
		}
		const body = (await res.json()) as Msg | Msg[] | { error?: string };
		if (!res.ok && !Array.isArray(body) && !("jsonrpc" in body)) return failed(m, `the cloud board said ${res.status}: ${(body as { error?: string }).error ?? ""}`);
		for (const r of (Array.isArray(body) ? body : [body]) as Msg[]) {
			if (m.method === "initialize" && typeof r.result?.protocolVersion === "string") state.agreed = r.result.protocolVersion;
			write(r);
		}
	};

	const take = (m: unknown): Promise<unknown> =>
		Promise.allSettled((Array.isArray(m) ? m : [m]).map((one: Msg) => send(one).catch((e) => failed(one, (e as Error).message))));
	return { take, stop: () => {}, close: async () => {} };
}

/** Which board answers `wb mcp`: "" for this computer's, else the cloud board's url and this computer's token there. */
const boardKey = (cfg: SyncConfig | null) => (cfg ? `${cfg.url} ${cfg.token}` : "");

/**
 * `wb mcp`, both ways: this computer's board (mcp.ts), or relayed to the cloud board while this computer syncs.
 * The sync file is read again before each message, so a session that was open when `wb sync on` (or off) ran
 * follows the board at its next call, with the revision `initialize` agreed. A switch says so on stderr.
 */
export async function serveMcp() {
	const state: StdioState = {};
	type Session = { take: (m: unknown) => Promise<unknown>; stop: () => void; close: () => Promise<void> };
	let key: string | undefined;
	let current: Session | undefined;
	const pick = (): Session => {
		const cfg = readSync();
		const now = boardKey(cfg);
		if (current && now === key) return current;
		if (key !== undefined)
			console.error(cfg ? `wb mcp: the board is in the cloud now (${cfg.url}): relaying to it` : "wb mcp: the board is back on this computer: answering from it");
		void current?.close();
		key = now;
		return (current = cfg ? relaySession(cfg, state) : stdioSession(state));
	};
	const end = () => {
		current?.stop();
		process.exit(0);
	};
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, end);

	const write = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
	const pending = new Set<Promise<unknown>>();
	const take = (line: string) => {
		if (!line.trim()) return;
		let m: unknown;
		try {
			m = JSON.parse(line);
		} catch {
			return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		}
		const p = pick()
			.take(m)
			.catch((e) => console.error("wb mcp:", e));
		pending.add(p);
		p.finally(() => pending.delete(p));
	};
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of Bun.stdin.stream()) {
		buf += decoder.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			take(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
		}
	}
	take(buf);
	// stdin closed: the client is gone. Quick answers still go out.
	current?.stop();
	setTimeout(() => process.exit(0), 3000).unref();
	await Promise.allSettled([...pending]);
}
