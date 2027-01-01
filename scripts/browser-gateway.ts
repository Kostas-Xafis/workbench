/**
 * Desktop-only transport. The renderer has a private loopback network. Its relay
 * can reach this Unix socket, never the device token or the computer's loopback.
 * The upstream serves the real page, including its member and cloud attributes.
 */
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ServerWebSocket } from "bun";
import { version } from "../package.json";
import { ACCESS } from "../src/access";
import { cleanUrl, readSync, syncFile } from "../src/sync";
import { instanceId, localOrigin, nativeDatabase, packaged } from "./native-config";

export const desktopOrigin = "http://127.0.0.1:24812";
const desktopHost = new URL(desktopOrigin).host;
// Keep in sync with the request-header allowlist in blood/browser/gateway/relay.c.
const readHeaders = ["accept", "content-type", "if-none-match", "if-modified-since", "range", "x-wb-delta", "x-wb-preview", "x-vault-auth"];
const sendHeaders = ["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "cache-control",
	"etag", "last-modified", "retry-after", "x-wb-delta", "accept-ranges", "content-range"];
const jsonError = (error: string, status = 403) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

// Keep the desktop's HTTP surface aligned with the actual board route table.
// CLI sync, pairing redemption, helper control and push subscriptions stay out.
const boardRoutes = Object.keys(ACCESS).filter(key => key.includes(" /api/") && !key.endsWith(" /api/pair")).map(key => {
	const [method, path] = key.split(" ");
	return { method, pattern: new RegExp("^" + path.replace(/:[a-z]+/gi, "[^/]+") + "$") };
});

function unavailable(url: URL, error: string, status = 502) {
	if (url.pathname !== "/") return jsonError(error, status);
	return new Response(`<!doctype html><meta charset="utf-8"><title>Workbench</title>
<style>body{font:16px/1.5 system-ui;color:#222;background:#f6f5f2;max-width:34em;margin:16vh auto;padding:24px}
button{font:inherit;background:#3954d4;border:0;border-radius:8px;color:white;padding:8px 18px;cursor:pointer}</style>
<h1>Workbench</h1><p>${Bun.escapeHTML(error)}</p><button onclick="location.reload()">Try again</button>`,
		{ status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function selected(db: string) {
	const cfg = readSync(db);
	if (!cfg && !existsSync(syncFile(db))) return null;
	if (!cfg?.token || /[\s;\x00-\x1f]/.test(cfg.token)) throw new Error("Cannot read the cloud connection. Check Workbench sync.");
	try {
		const origin = cleanUrl(cfg.url);
		if (origin !== cfg.url.replace(/\/$/, "")) throw new Error();
		return { origin, token: cfg.token, device: cfg.device };
	} catch {
		throw new Error("Invalid Workbench cloud address.");
	}
}

function copyHeaders(input: Headers, names: string[]) {
	const headers = new Headers();
	for (const name of names) {
		const value = input.get(name);
		if (value !== null) headers.set(name, value);
	}
	return headers;
}

function allowed(req: Request, url: URL, cloud: boolean) {
	const origin = req.headers.get("origin");
	const site = req.headers.get("sec-fetch-site");
	if (url.origin !== desktopOrigin || req.headers.get("host") !== desktopHost ||
		(origin !== null && origin !== desktopOrigin) || (site && site !== "same-origin" && site !== "none")) return false;
	const path = url.pathname;
	const read = req.method === "GET" || req.method === "HEAD";
	if (!read && (!["POST", "PUT", "DELETE", "PATCH"].includes(req.method) ||
		!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? ""))) return false;
	if (cloud && path === "/api/sync/join") return false;
	if (path.startsWith("/api/")) {
		const method = req.method === "HEAD" ? "GET" : req.method;
		return !/%(?:2f|5c|00)/i.test(path) && boardRoutes.some(r => (r.method === method || r.method === "*") && r.pattern.test(path));
	}
	return read && (/^\/(?:favicon\.svg|manifest\.webmanifest|ui\/[\w.-]+\.(?:css|js)|icons\/[\w.-]+|r\/[1-9]\d*)?$/.test(path));
}

type Options = { socket: string; port?: number; env?: NodeJS.ProcessEnv; status?: (value: unknown) => void };
type Ping = { app?: string; version?: string; pid?: number; db?: string; lan?: boolean; moved?: string; cloud?: boolean };
type Peer = { upstream?: WebSocket; queued: string[] };

export async function startGateway({ socket, port, env = process.env, status }: Options) {
	const parent = lstatSync(dirname(socket));
	if (!isAbsolute(socket) || !parent.isDirectory() || parent.uid !== process.getuid?.() ||
		(parent.mode & 0o077) || existsSync(socket)) throw new Error("A new socket in a private desktop directory is required.");
	if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid Workbench port.");
	const explicit = port !== undefined || !!env.WB_APP_URL;
	const local = localOrigin(port !== undefined ? "http://127.0.0.1:" + port : env.WB_APP_URL || "http://127.0.0.1:" + (env.WB_PORT || 4321));
	const db = nativeDatabase(env);
	const config = env.XDG_CONFIG_HOME || resolve(env.HOME || homedir(), ".config");
	const phoneFile = resolve(config, "workbench-browser", "phone-" + instanceId(db));
	const phoneSetting = () => !explicit && !cloud && (env.WB_APP_LAN === "1" || existsSync(phoneFile));
	const cloud = explicit ? null : selected(db);
	const origin = cloud?.origin ?? local;
	const stop = new AbortController();
	const peers = new Set<ServerWebSocket<Peer>>();
	let child: Bun.Subprocess | undefined;
	const running = () => child?.exitCode === null && child.signalCode === null;
	let info: Ping = {};
	let launching: Promise<void> | undefined;
	let failure = "";
	let pinned = explicit ? undefined : db;
	let ready = false;
	let confirmSwitch: ReturnType<typeof setTimeout> | undefined;
	function disconnect(next?: ReturnType<typeof selected>) {
		if (!failure) {
			failure = "Board connection changed. Reopen Workbench.";
			for (const ws of peers) ws.close(1001, "Board changed");
			if (ready) status?.({ error: failure, changed: true, switching: next !== undefined });
			// Block the old board immediately. Only follow a stable change in
			// this computer's pairing, never an upstream redirect or a 401.
			if (ready && next !== undefined) confirmSwitch = setTimeout(() => {
				try {
					const now = selected(db);
					if (now?.origin === next?.origin && now?.device === next?.device && now?.token === next?.token) {
						status?.({ changed: true, restart: true });
						return;
					}
				} catch { /* A partial replacement is not a request for the local board. */ }
				status?.({ changed: true, error: failure });
			}, 2500);
		}
		return false;
	}
	const current = () => {
		if (failure || stop.signal.aborted) return false;
		if (explicit) return true;
		try {
			const cfg = selected(db);
			if (cfg?.origin === cloud?.origin && cfg?.token === cloud?.token && cfg?.device === cloud?.device) return true;
			return disconnect(cfg);
		} catch { /* Invalid replacement file. Do not silently use the local database. */ }
		return disconnect();
	};

	async function attached() {
		let res: Response;
		try {
			res = await fetch(local + "/api/ping", { signal: AbortSignal.timeout(1500), redirect: "error" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return false;
			throw new Error("Cannot contact the local Workbench server.");
		}
		if (cloud) {
			// Existing helpers belong to the desktop/service that started them.
			await res.body?.cancel();
			return true;
		}
		const ping = res.ok ? await res.json().catch(() => ({})) as Ping : {};
		if (ping?.moved || ping?.cloud) {
			if (ready) disconnect();
			throw new Error("Cloud pairing is disabled for a local port. Launch with --live.");
		}
		if (ping?.app !== "workbench" || typeof ping.db !== "string" || !ping.db || (pinned && resolve(ping.db) !== pinned)) {
			if (ready) disconnect();
			throw new Error("The local address is not serving the selected Workbench database.");
		}
		pinned ??= resolve(ping.db);
		info = ping;
		return true;
	}

	async function ensure(lan = phoneSetting()) {
		if (await attached()) return;
		if (explicit) throw new Error("The selected local Workbench server is unavailable.");
		if (!current()) throw new Error(failure);
		if (running()) throw new Error("The Workbench server is starting.");
		mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
		const command = [process.execPath, ...(packaged ? [] : [import.meta.path]), "--server"];
		if (cloud) command.push("--helper");
		else if (lan) command.push("--lan");
		child = Bun.spawn(command, {
			env: { ...env, WB_BROWSER_SOCKET: undefined, WB_PORT: new URL(local).port || "80", WB_DB: db, WB_APP: "1" },
			stdout: "ignore", stderr: "ignore", stdin: "pipe",
		});
		for (let n = 0; n < 80; n++) {
			await Bun.sleep(75);
			if (stop.signal.aborted || !running()) break;
			if (await attached()) return;
		}
		throw new Error("Could not start the Workbench server.");
	}

	const owns = () => running() && child?.pid === info.pid;
	const kill = () => { if (running()) child?.kill(); };
	function connect() {
		if (!launching) launching = ensure().then(() => { if (ready) announce(); }).finally(() => { launching = undefined; });
		return launching;
	}
	try {
		await connect();
	} catch (error) {
		kill();
		if (!cloud) throw error; // The cloud page can open while its computer helper is down.
	}

	async function phoneAccess(lan: boolean) {
		if (explicit || cloud || !child || !owns() || launching || !current() || !await attached() || !owns() || !current())
			throw new Error("Only the app that started this local server can change phone access.");
		if (lan === !!info.lan) return;
		child.kill();
		launching = child.exited.then(() => ensure(lan)).finally(() => { launching = undefined; });
		await launching;
		if (!owns() || !!info.lan !== lan || !current()) throw new Error("Phone access could not be changed.");
		if (lan) {
			mkdirSync(dirname(phoneFile), { recursive: true, mode: 0o700 });
			if (!existsSync(phoneFile)) writeFileSync(phoneFile, "on\n", { mode: 0o600, flag: "wx" });
		} else rmSync(phoneFile, { force: true });
	}

	const address = () => ({
		ready: true, cloud: !!cloud, origin, version, port: Number(new URL(origin).port || (origin.startsWith("https:") ? 443 : 80)),
		server: cloud ? "cloud" : owns() ? "owned" : "attached", lan: !!info.lan,
		profile: instanceId(cloud ? db : info.db!, JSON.stringify([origin, cloud?.device])),
	});
	let previous = address();
	function announce() {
		const { server, lan } = address();
		if (previous.server !== server || previous.lan !== lan) {
			previous = address();
			status?.({ server, lan });
		}
	}
	const proxy = Bun.serve({
		unix: socket, development: false, idleTimeout: 120, maxRequestBodySize: 64 * 1024 * 1024,
		async fetch(req, server) {
			const url = new URL(req.url);
			if (!allowed(req, url, !!cloud)) return jsonError("Not a Workbench page request.");
			if (!current()) return unavailable(url, failure, 409);
			// A borrowed port may have gone away or changed boards. Share the
			// check across a burst of reads and never replay a failed write.
			if (!cloud && (!owns() || launching)) {
				try { await connect(); }
				catch { return unavailable(url, "The selected Workbench server is unavailable."); }
			}
			if (url.pathname === "/api/live") {
				if (req.method === "GET" && server.upgrade(req, { data: { queued: [] } })) return;
				return jsonError("WebSocket required.", 426);
			}
			const board = new URL(url.pathname + url.search, origin);
			if (board.origin !== origin) return jsonError("Invalid Workbench address.");
			const headers = copyHeaders(req.headers, readHeaders);
			if (!/^\/api\/(?:vault|secrets)(?:\/|$)/.test(url.pathname)) headers.delete("x-vault-auth");
			// Give the server browser permissions only. Never return credentials, or
			// pass the renderer's cookies, authorization or forwarding headers.
			if (cloud) headers.set("cookie", "wb_device=" + cloud.token);
			if (req.headers.has("origin")) headers.set("origin", origin);
			try {
				const body = req.body ? await req.arrayBuffer() : undefined;
				if (launching) await launching;
				if (!current()) return unavailable(url, failure, 409);
				const res = await fetch(board, {
					method: req.method, headers, body, redirect: "manual",
					signal: AbortSignal.any([stop.signal, req.signal, AbortSignal.timeout(120000)]),
				});
				if (res.status === 401 && res.headers.get("x-wb-pair")) disconnect();
				if (!current() || (res.status >= 300 && res.status < 400 && res.status !== 304) ||
					(url.pathname === "/" && !res.ok && res.status !== 304)) {
					await res.body?.cancel();
					return unavailable(url, failure || "Cannot open the selected board. Check your Workbench connection and device pairing.");
				}
				return new Response(res.body, { status: res.status, headers: copyHeaders(res.headers, sendHeaders) });
			} catch {
				return unavailable(url, "The Workbench server is unavailable. Check your connection.");
			}
		},
		websocket: {
			data: {} as Peer, idleTimeout: 120, maxPayloadLength: 4096,
			open(ws) {
				peers.add(ws);
				const upstream = ws.data.upstream = new WebSocket(origin.replace(/^http/, "ws") + "/api/live", {
					headers: cloud ? { cookie: "wb_device=" + cloud.token } : {},
				} as unknown as string[]);
				upstream.onopen = () => {
					for (const text of ws.data.queued) upstream.send(text);
					ws.data.queued.length = 0;
				};
				upstream.onmessage = event => {
					if (typeof event.data === "string" && current()) ws.sendText(event.data);
				};
				upstream.onerror = upstream.onclose = () => ws.close(1001, "Board disconnected");
			},
			message(ws, text) {
				if (typeof text !== "string" || !current()) return;
				const upstream = ws.data.upstream;
				if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
				else if (ws.data.queued.length < 16) ws.data.queued.push(text);
				else ws.close(1008, "Board not ready");
			},
			close(ws) {
				peers.delete(ws);
				ws.data.upstream?.close();
			},
		},
	});
	ready = true;
	const watch = setInterval(() => {
		if (current() && !launching && !explicit && !running())
			void connect().catch(() => {}); // Retry the helper or restart a local server that stopped.
	}, 2500);
	return {
		address, phoneAccess,
		async close() {
			clearInterval(watch);
			clearTimeout(confirmSwitch);
			stop.abort();
			for (const ws of peers) ws.close();
			kill();
			await proxy.stop(true);
			await child?.exited;
		},
	};
}

async function main() {
	const [mode, arg] = Bun.argv.slice(2);
	if (mode === "--demo") return void await import("./browser-demo");
	if (mode === "--server") {
		if (!process.env.WB_DB) throw new Error("Missing Workbench database.");
		if (!!selected(process.env.WB_DB) !== (arg === "--helper")) throw new Error("The selected board changed.");
		const { serve, serveMoved, exitWhenBoardMoves } = await import("../src/server");
		const cfg = readSync();
		exitWhenBoardMoves(cfg);
		if (cfg) serveMoved(cfg);
		else serve({ lan: arg === "--lan" });
		process.stdin.resume();
		process.stdin.on("end", () => process.exit(0));
		return;
	}
	if (!process.env.WB_BROWSER_SOCKET || !["--live", "--port"].includes(mode))
		throw new Error("Select --live or --port and set WB_BROWSER_SOCKET.");
	const send = (data: unknown) => process.stdout.write(JSON.stringify(data) + "\n");
	const gateway = await startGateway({ socket: process.env.WB_BROWSER_SOCKET, port: mode === "--port" ? Number(arg) : undefined, status: send });
	const input = createInterface({ input: process.stdin });
	const quit = () => input.close();
	process.on("SIGTERM", quit);
	process.on("SIGINT", quit);
	send(gateway.address());
	try {
		for await (const line of input) {
			try {
				const { lan } = JSON.parse(line);
				if (typeof lan !== "boolean") throw new Error("Expected a phone access setting.");
				await gateway.phoneAccess(lan);
				send({ server: gateway.address().server, lan });
			} catch (error) {
				send({ server: gateway.address().server, lan: gateway.address().lan, error: (error as Error).message });
			}
		}
	} finally {
		await gateway.close();
	}
}

if (import.meta.main) main().catch(error => {
	const message = (error as Error).message;
	console.log(JSON.stringify({ ready: false, error: message }));
	console.error(message);
	process.exitCode = 1;
});
