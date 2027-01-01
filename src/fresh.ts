/**
 * What keeps the board's page quick over the network (the cloud board, a phone on the LAN), and costs nothing on
 * this computer. See docs/development.md, "The board's page".
 *
 * - Reads answer with an ETag, and with 304 and no body when the page already has that answer (If-None-Match). The
 *   page polls every 10 s (ui/boot.js); most of the time nothing changed, so a poll is a handful of tiny 304s
 *   instead of the whole board again. The answer is still worked out each time and hashed, so it can never be
 *   stale, whoever wrote to the database (the server, `wb`, an agent, the cloud board's helper).
 * - When it did change, the page gets only what changed since the answer it has (deltaOf, below), not all of it again.
 * - The page names each of its files with its content's hash (/ui/board.js?v=…), and a file asked for that way may be
 *   kept for a year: a page load reads them from the browser's cache, and a changed file has a new name.
 */
import { createHash } from "node:crypto";

/** A file under its hashed name: the same name always means the same bytes. Private: the cloud board's files are
 *  only for paired devices, so no shared cache keeps them. */
export const IMMUTABLE = "private, max-age=31536000, immutable";

/** A short hash of some bytes, for an ETag or a file's version. */
export function hashOf(data: string | ArrayBuffer | Uint8Array) {
	return createHash("sha1")
		.update(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer))
		.digest("base64url")
		.slice(0, 16);
}

// A proxy can weaken the ETag when compressing the response. Both request headers refer to the same JSON.
const withoutWeakPrefix = (tag: string) => tag.replace(/^W\//, "");
const matches = (req: Request, tag: string) =>
	(req.headers.get("if-none-match") ?? "")
		.split(",")
		.map((t) => withoutWeakPrefix(t.trim()))
		.some((t) => t === tag || t === "*");

/**
 * A GET's answer with an ETag, or 304 when the request already has it. Only for JSON (the API) and the page itself;
 * anything else, a failure, or an answer with its own ETag goes out as it is. JSON that says nothing about caching
 * gets no-store: the page keeps the answers it polls itself (ui/core.js), and the browser keeps none on disk by itself
 * (some are secrets; what the page keeps for its next open is ui/kept.js's list).
 */
export async function withEtag(req: Request, res: Response): Promise<Response> {
	if ((req.method !== "GET" && req.method !== "HEAD") || res.status !== 200 || res.headers.has("etag")) return res;
	const type = res.headers.get("content-type") ?? "";
	const isJson = type.startsWith("application/json");
	if (!isJson && !type.startsWith("text/html")) return res;
	const body = await res.arrayBuffer();
	const tag = `"${hashOf(body)}"`;
	const headers = new Headers(res.headers);
	headers.set("etag", tag);
	if (isJson && !headers.has("cache-control")) headers.set("cache-control", "no-store");
	if (matches(req, tag)) {
		headers.delete("content-type");
		headers.delete("content-length");
		return new Response(null, { status: 304, headers });
	}
	const delta = isJson && req.method === "GET" ? deltaOf(req, body, tag) : null;
	if (delta !== null) {
		headers.set(DELTA, "1");
		headers.set("cache-control", "no-store");
		headers.delete("content-length");
		return new Response(delta, { status: 200, headers });
	}
	return new Response(body, { status: 200, headers });
}

/**
 * Delta answers: what changed since the answer the page already has, not the whole answer again. One agent's heartbeat
 * changes one item of /api/items (hundreds of kB), and every device would download and parse all of it again.
 *
 * The page asks with `x-wb-delta: <the ETag it has>` ("0" when it has none yet). For a JSON answer of a few kB or more
 * that is a list of objects with distinct `id`s, or an object, the server keeps each element's hash under the answer's
 * ETag (in memory, by who asks and the address). When the page's ETag is one of those, the answer is
 * `{ set: [[key, value], …], del: [key, …], order?: [key, …] }` with `x-wb-delta: 1` and the whole answer's ETag:
 * `set` is what's new or changed (key: the element's id, or the object's key), `del` what went, and `order` every key
 * in order when it isn't the old order without `del`. Otherwise (no shape kept, the server restarted, most of it
 * changed) the whole answer goes, as before. ui/core.js api() puts the answer back together.
 */
export const DELTA = "x-wb-delta";
type Key = string | number;
type Shape = { array: boolean; order: Key[]; hashes: Map<Key, string> };
/** Answers smaller than this go whole: a delta wouldn't save much, and isn't worth the memory. */
const DELTA_MIN = 4096;
/** How many answers' shapes are kept, the least recently used going first: a page's poll keeps about ten. */
const SHAPES = 128;
const shapes = new Map<string, Shape>();

/** An answer's elements by key, or null when it can't be sent as a delta. */
function elements(data: unknown): { array: boolean; values: Map<Key, unknown> } | null {
	if (Array.isArray(data)) {
		const values = new Map<Key, unknown>();
		for (const el of data) {
			const id = el && typeof el === "object" && !Array.isArray(el) ? (el as { id?: unknown }).id : undefined;
			if ((typeof id !== "number" && typeof id !== "string") || values.has(id)) return null;
			values.set(id, el);
		}
		return { array: true, values };
	}
	if (data && typeof data === "object") return { array: false, values: new Map(Object.entries(data)) };
	return null;
}

/** The delta's body for this answer, or null to send it whole. Keeps the answer's shape for the next request either way. */
function deltaOf(req: Request, body: ArrayBuffer, tag: string): string | null {
	const asked = req.headers.get(DELTA);
	if (asked === null || body.byteLength < DELTA_MIN) return null;
	let parts: ReturnType<typeof elements>;
	try {
		parts = elements(JSON.parse(new TextDecoder().decode(body)));
	} catch {
		return null;
	}
	if (!parts) return null;
	const hashes = new Map<Key, string>();
	for (const [k, v] of parts.values) hashes.set(k, hashOf(JSON.stringify(v)));
	const order = [...parts.values.keys()];
	// Whose answer it is: a member's device sees less than the owner's, and never learns the keys of what it can't see.
	const u = new URL(req.url);
	const who = hashOf(`${req.headers.get("authorization") ?? ""}\n${req.headers.get("cookie") ?? ""}\n${u.pathname}${u.search}`);
	const base = shapes.get(`${who} ${withoutWeakPrefix(asked)}`);
	shapes.delete(`${who} ${tag}`);
	shapes.set(`${who} ${tag}`, { array: parts.array, order, hashes });
	while (shapes.size > SHAPES) shapes.delete(shapes.keys().next().value!);
	if (!base || base.array !== parts.array) return null;
	const set: [Key, unknown][] = [];
	for (const [k, h] of hashes) if (base.hashes.get(k) !== h) set.push([k, parts.values.get(k)]);
	if (set.length * 2 > order.length) return null;
	const del = base.order.filter((k) => !hashes.has(k));
	const kept = base.order.filter((k) => hashes.has(k));
	const sameOrder = kept.length === order.length && kept.every((k, i) => k === order[i]);
	return JSON.stringify(sameOrder ? { set, del } : { set, del, order });
}

/** Wraps every GET of a route table (Bun.serve's shape) in withEtag. */
export function etagRoutes<T extends Record<string, unknown>>(routes: T): T {
	type Handler = (req: Request, srv: unknown) => Response | Promise<Response>;
	// No answer: the host took the request over (a WebSocket upgrade, pulse.ts), and there's nothing to tag.
	const wrap = (h: Handler): Handler => async (req, srv) => {
		const res = await h(req, srv);
		return res ? withEtag(req, res) : res;
	};
	for (const [path, v] of Object.entries(routes)) {
		if (typeof v === "function") (routes as Record<string, unknown>)[path] = wrap(v as Handler);
		else if (v && typeof v === "object" && !(v instanceof Response) && typeof (v as { GET?: unknown }).GET === "function") {
			const byMethod = v as Record<string, Handler>;
			byMethod.GET = wrap(byMethod.GET);
		}
	}
	return routes;
}

/** The page with each /ui/<file> it loads named by its version (its hash): /ui/board.js?v=…. */
export function versionedPage(html: string, versions: Record<string, string>) {
	return html.replace(/((?:href|src)="\/ui\/)([^"?#]+)"/g, (m, start: string, name: string) =>
		versions[name] ? `${start}${name}?v=${versions[name]}"` : m,
	);
}

/** The /ui/ files a page loads. */
export const pageFiles = (html: string) => [...new Set([...html.matchAll(/(?:href|src)="\/ui\/([^"?#]+)/g)].map((m) => m[1]))];
