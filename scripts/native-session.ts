/** The live desktop's pipe to the existing board. The native window never needs a database or device token. */
import { existsSync } from "node:fs";
import { open, unlink, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sqlTime } from "../src/asks";
import { launcher, startsOnLogin } from "./native-launcher";
import { updateCommand } from "./native-update";
import type { NativeReports } from "./native-reports";
import { binDir, packaged, instanceId, localOrigin, nativeDatabase } from "./native-config";
import type { Item, Project } from "../src/db";
import { cleanUrl, readSync, syncFile } from "../src/sync";
import { DELTA, hashOf } from "../src/fresh";

type Message = Record<string, unknown>;
type Send = (message: Message) => void;
type Rows = { etag: string; rows: { id?: number }[] };

// Only send the archive columns needed for navigation. Fetch the full item
// (including its description, history and attachments) on selection.
export function desktopItems(rows: Item[], projects: Project[], person: string, now = new Date()) {
	const archived = new Set(projects.filter(p => p.archived_at).map(p => p.slug));
	const at = sqlTime(now);
	let wake = "";
	const items = rows.map(item => {
		const { id, ref, project, title, kind, status, owner, priority } = item;
		if (status === "done" || status === "dropped")
			return { id, ref, project, title, kind, status, owner, priority, goal_id: item.goal_id, mine: false };
		const assigned = owner !== "agent" && !archived.has(project)
			&& (item.for_person === "*" || (item.for_person || owner) === person);
		const until = item.deferred_until;
		const deferred = !!(assigned && until && until > at);
		if (deferred && until && (!wake || until < wake)) wake = until;
		return { ...item, mine: assigned && !deferred, deferred };
	});
	return { items, wake };
}

async function answer(response: Response) {
	const text = await response.text();
	const value = text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
	if (!response.ok) throw new Error(value?.error || text.slice(0, 500) || `Board request failed (${response.status})`);
	return value;
}

// Enforce the limit while reading, including responses without Content-Length.
async function imageData(body: ReadableStream<Uint8Array>, limit: number) {
	const parts: Uint8Array[] = [];
	let bytes = 0;
	for await (const part of body) {
		if ((bytes += part.length) > limit) throw new Error("Image too large.");
		parts.push(part);
	}
	return Buffer.concat(parts).toString("base64");
}

export class NativeSession {
	private readonly db: string;
	private readonly local: string;
	private readonly cloud: { url: string; token: string } | null;
	private readonly stop = new AbortController();
	private reports?: NativeReports;
	private server?: Bun.Subprocess;
	private lan = false;
	private ownsListener = false;
	private starting?: Promise<void>;
	private timer?: ReturnType<typeof setInterval>;
	private socket?: WebSocket;
	private loading?: Promise<void>;
	private again = false;
	private items?: Rows;
	private history?: import("./native-agents").ProjectHistory;
	private projects?: Rows;
	private goals?: Rows;
	private orgs?: Rows;
	private person?: string;
	private status = "";
	private wake = "";
	private people = "";

	constructor(private send: Send, private env = process.env) {
		this.db = nativeDatabase(env);
		this.local = localOrigin(env.WB_APP_URL || `http://127.0.0.1:${env.WB_PORT || 4321}`);
		// An explicit local test URL never inherits the computer's cloud credentials.
		const cfg = env.WB_APP_URL ? null : readSync(this.db);
		if (!env.WB_APP_URL && existsSync(syncFile(this.db)) && !cfg?.token)
			throw new Error("Cannot read the cloud connection. Check the board's sync status.");
		this.cloud = cfg ? { url: cleanUrl(cfg.url), token: cfg.token } : null;
	}

	private message(error: unknown) {
		const text = error instanceof Error ? error.message : String(error);
		return this.cloud ? text.replaceAll(this.cloud.token, "[redacted]") : text;
	}

	private async ping() {
		this.ownsListener = false;
		let response: Response;
		try {
			response = await fetch(this.local + "/api/ping", {
				signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(1500)]), redirect: "error",
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return false;
			throw error;
		}
		if (this.cloud) {
			await response.body?.cancel();
			return true; // Occupied port. The cloud API works even without a computer helper.
		}
		const info = await answer(response);
		if (info?.app !== "workbench" || typeof info.db !== "string" || resolve(info.db) !== this.db)
			throw new Error("The local address is not serving the selected Workbench database.");
		this.ownsListener = this.server?.exitCode === null && info.pid === this.server.pid;
		this.lan = info.lan === true;
		return true;
	}

	// Only start the existing server when nobody is listening. It also owns the cloud helper.
	private async ensureServer(enableLan = false) {
		if (await this.ping()) return;
		if (this.env.WB_APP_URL && (!this.env.WB_APP_DB && !this.env.WB_DB || existsSync(syncFile(this.db))))
			throw new Error("The local test board is unavailable.");
		this.stop.signal.throwIfAborted();
		if (!this.server || this.server.exitCode !== null) {
			await mkdir(dirname(this.db), { recursive: true, mode: 0o700 });
			this.stop.signal.throwIfAborted();
			const command = packaged ? [process.execPath, "--server"] : [process.execPath, join(import.meta.dir, "../src/server.ts")];
			if (enableLan && !this.cloud) command.push("--lan");
			this.server = Bun.spawn(command, {
				env: { ...this.env, WB_DB: this.db, WB_PORT: new URL(this.local).port || "80" },
				stdin: "ignore", stdout: "ignore", stderr: "ignore",
			});
		}
		for (let i = 0; i < 80; i++) {
			await Bun.sleep(100);
			if (await this.ping()) return;
			if (this.server.exitCode !== null) break;
		}
		throw new Error("The Workbench server could not start.");
	}

	private async phoneAccess(enable: boolean) {
		await this.connect();
		const child = this.server;
		if (this.cloud || !this.ownsListener || !child || child.exitCode !== null)
			throw new Error("Only the local server started by this window can change phone access.");
		if (this.lan === enable) return;
		this.starting = (async () => {
			child.kill();
			await child.exited;
			this.stop.signal.throwIfAborted();
			this.server = undefined;
			await this.ensureServer(enable);
			if (!this.ownsListener || this.lan !== enable) throw new Error("Phone access could not be changed.");
		})().finally(() => { this.starting = undefined; });
		await this.starting;
		void this.refresh();
	}

	private async connect() {
		// Never carry an editor or cached reply across a change of board or device.
		if (!this.env.WB_APP_URL) {
			const cfg = readSync(this.db);
			if ((cfg ? cleanUrl(cfg.url) : undefined) !== this.cloud?.url || cfg?.token !== this.cloud?.token
				|| (!cfg && existsSync(syncFile(this.db)))) throw new Error("Board connection changed. Reopen Workbench.");
		}
		if (!this.starting) this.starting = this.ensureServer().finally(() => { this.starting = undefined; });
		if (!this.cloud) await this.starting;
		else void this.starting.catch(() => {}); // The helper is optional. Do not delay a cloud request on it.
	}

	private request(path: string, method = "GET", body?: unknown, etag?: string, vaultAuth?: unknown) {
		const origin = this.cloud?.url || this.local;
		const url = new URL(path, origin);
		const report = method === "GET" && /^\/r\/[1-9]\d*\?v=[1-9]\d*$/.test(path);
		if ((!report && (!path.startsWith("/api/") || !url.pathname.startsWith("/api/"))) || url.origin !== origin || url.hash
			|| /[\\\r\n]/.test(path) || !["GET", "POST", "PUT", "DELETE", "PATCH"].includes(method))
			throw new Error("Invalid board request.");
		const headers = new Headers();
		if (/^\/api\/(vault|secrets)(?:\/|$)/.test(url.pathname)
			&& url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
			throw new Error("Remote vault access requires HTTPS.");
		if (vaultAuth !== undefined) {
			if (typeof vaultAuth !== "string" || !/^[a-f0-9]{64}$/i.test(vaultAuth)
				|| !/^\/api\/(?:secrets(?:\/[1-9]\d*)?|vault\/(?:access|rekey))$/.test(path))
				throw new Error("Invalid vault request.");
			headers.set("x-vault-auth", vaultAuth);
		}
		if (etag) headers.set("if-none-match", etag);
		if (method === "GET" && path === "/api/items?bodies=open") headers.set(DELTA, etag || "0");
		if (this.cloud) headers.set("authorization", `Bearer ${this.cloud.token}`);
		if (method !== "GET") headers.set("content-type", "application/json");
		return fetch(url, {
			method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error",
			signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(30000)]),
		});
	}

	private async rows(path: string, previous?: Rows): Promise<Rows> {
		const res = await this.request(path, "GET", undefined, previous?.etag);
		if (res.status === 304 && previous) return previous;
		let rows = await answer(res);
		// The board's delta protocol lets a single edit travel without the full archive.
		if (previous && res.headers.get(DELTA) === "1") {
			const index = new Map(previous.rows.map(row => [row.id, row]));
			for (const id of rows.del) index.delete(id);
			for (const [id, row] of rows.set) index.set(id, row);
			rows = rows.order ? rows.order.map((id: number) => index.get(id)) : [...index.values()];
		}
		if (!Array.isArray(rows)) throw new Error("Invalid list from the board.");
		const etag = res.headers.get("etag") || `"${hashOf(JSON.stringify(rows))}"`;
		return previous?.etag === etag ? previous : { etag, rows };
	}

	private setStatus(message: string) {
		if (this.status === message || this.stop.signal.aborted) return;
		this.status = message;
		this.send({ type: "status", message });
	}

	private async agents(path: string, badge: boolean) {
		const { desktopAgents } = await import("./native-agents");
		const since = new URL(path, this.local).searchParams.get("since");
		const day = "/api/today" + (since ? "?since=" + encodeURIComponent(since) : "");
		const [runs, today, repos] = await Promise.all([
			this.request("/api/runs").then(answer),
			badge ? undefined : this.request(day).then(answer),
			badge ? [] : this.request("/api/git").then(answer).catch(() => []),
		]);
		return desktopAgents((this.items?.rows ?? []) as Item[], (this.projects?.rows ?? []) as Project[], runs, today, repos);
	}

	private async load() {
		try {
			await this.connect();
			if (this.timer && !this.socket) this.listen();
			const [items, projects, goals, orgs, devices] = await Promise.all([
				this.rows("/api/items?bodies=open", this.items), this.rows("/api/projects", this.projects),
				this.rows("/api/goals", this.goals),
				// Boards predating organizations still work. Keep the last groups on a transient error.
				this.rows("/api/orgs", this.orgs).catch(() => this.orgs),
				this.request("/api/devices").then(answer),
			]);
			const person = devices?.you?.person;
			if (typeof person !== "string") throw new Error("The board did not identify this device.");
			if (this.stop.signal.aborted) return;
			const people = (devices.people ?? []).map(({ id, name }: { id: string; name: string }) => ({ id, name }));
			const member = devices.you.owner === false;
			const names = JSON.stringify([people, member]);
			if (items !== this.items || projects !== this.projects || goals !== this.goals || orgs !== this.orgs || person !== this.person
				|| this.people !== names || (this.wake && this.wake <= sqlTime(new Date()))) {
				const view = desktopItems(items.rows as Item[], projects.rows as Project[], person);
				this.send({ type: "board", items: view.items, projects: projects.rows, goals: goals.rows, orgs: orgs?.rows ?? [], cloud: !!this.cloud, person, people, ...(member ? { member } : {}) });
				this.people = names;
				this.wake = view.wake;
				this.items = items;
				this.projects = projects;
				this.goals = goals;
				this.orgs = orgs;
				this.person = person;
			}
			this.setStatus("");
		} catch (error) {
			this.setStatus(this.message(error));
		}
	}

	// A burst of writes while refreshing warrants just one more look after the first finishes.
	refresh(): Promise<void> {
		if (this.loading) {
			this.again = true;
			return this.loading;
		}
		this.loading = (async () => {
			do {
				this.again = false;
				await this.load();
			} while (this.again && !this.stop.signal.aborted);
			this.loading = undefined;
		})();
		return this.loading;
	}

	private listen() {
		const url = (this.cloud?.url || this.local).replace(/^http/, "ws") + "/api/live";
		const options = this.cloud ? { headers: { authorization: `Bearer ${this.cloud.token}` } } : undefined;
		const ws = this.socket = new WebSocket(url, options as unknown as string[]);
		ws.onmessage = ({ data }) => {
			try {
				if (JSON.parse(data).t === "changed") void this.refresh();
			} catch {}
		};
		ws.onclose = () => { this.socket = undefined; };
	}

	start() {
		this.timer = setInterval(() => {
			if (!this.loading) void this.refresh();
		}, 10000);
		return this.refresh();
	}

	async dispatch(msg: Message) {
		if (msg.op === "refresh") return this.refresh();
		if (typeof msg.tag !== "string") return;
		const reply = { type: "reply", tag: msg.tag };
		try {
			if (msg.op === "desktop" && msg.tag.startsWith("desktop:")) {
				if (msg.action === "lan" && typeof msg.lan === "boolean") await this.phoneAccess(msg.lan);
				if (msg.action === "login" && typeof msg.login === "boolean") launcher(msg.login ? "--start-on-login" : "--stop-on-login");
				const data = await updateCommand(msg);
				const canLan = !this.cloud && this.ownsListener && this.server?.exitCode === null;
				this.send({ ...reply, ok: true, data: { ...data, login: startsOnLogin(), lan: this.lan, canLan } });
				return;
			}
			await this.connect();
			let data: unknown;
			if (msg.op === "history" && /^project:\d+:done$/.test(msg.tag) && typeof msg.slug === "string"
				&& Number.isSafeInteger(msg.limit) && Number(msg.limit) > 0
				&& this.projects?.rows.some(p => (p as Project).slug === msg.slug)) {
				const { ProjectHistory } = await import("./native-agents");
				this.history ??= new ProjectHistory();
				data = await this.history.load((this.items?.rows ?? []) as Item[], msg.slug, Number(msg.limit), path => this.request(path).then(answer));
			} else if (msg.op === "logo" && msg.tag.startsWith("nav:logo:") && typeof msg.slug === "string"
				&& this.projects?.rows.some(p => (p as Project).slug === msg.slug)) {
				const res = await this.request("/api/projects/" + encodeURIComponent(msg.slug) + "/logo");
				if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("image/")) {
					await res.body?.cancel();
					data = null;
				} else {
					data = await imageData(res.body, 2 * 1024 * 1024);
				}
			} else if (msg.op === "image" && Number.isSafeInteger(msg.id) && Number(msg.id) > 0) {
				const res = await this.request(`/api/images/${msg.id}`);
				if (!res.ok) await answer(res);
				if (!res.body || !res.headers.get("content-type")?.startsWith("image/")) {
					await res.body?.cancel();
					throw new Error("Invalid board image.");
				}
				data = msg.tag.startsWith("nav:preview:")
					? await imageData(res.body, 20 * 1024 * 1024)
					: Buffer.from(await res.arrayBuffer()).toString("base64");
			} else if (msg.op === "download" && msg.tag.startsWith("settings:")) {
				if (typeof msg.path !== "string" || !/^\/api\/data\/(export|backups\/workbench-\d{4}-\d{2}-\d{2}-\d{6}\.db)$/.test(msg.path)
					|| typeof msg.destination !== "string" || !isAbsolute(msg.destination)) throw new Error("Invalid export location.");
				const res = await this.request(msg.path);
				if (!res.ok) await answer(res);
				if (!res.body) throw new Error("Export unavailable.");
				const file = await open(msg.destination, "wx", 0o600).catch(err => { void res.body?.cancel(); throw err; });
				try {
					for await (const chunk of res.body) await file.writeFile(chunk);
					await file.sync();
				} catch (error) {
					await unlink(msg.destination).catch(() => {});
					throw error;
				} finally { await file.close(); }
				data = { saved: true };
			} else if (msg.op === "report" && msg.tag.startsWith("reports:")) {
				const { NativeReports } = await import("./native-reports");
				this.reports ??= new NativeReports(async (path, method, body) => {
					await this.connect();
					return this.request(path, method, body);
				}, this.send, !!this.cloud);
				data = await this.reports.open(Number(msg.id));
			} else if (msg.op === "api" && typeof msg.path === "string" && typeof msg.method === "string") {
				if (msg.vaultAuth !== undefined && !msg.tag.startsWith("vault:")) throw new Error("Invalid vault request.");
				const response = await this.request(msg.path, msg.method, msg.body, undefined, msg.vaultAuth);
				if (response.status === 409 && msg.method === "POST" && msg.path === "/api/runs"
					&& msg.body && typeof msg.body === "object" && !("computer" in msg.body)) {
					const conflict = await response.clone().json().catch(() => null);
					const choices = conflict?.computers;
					if (Array.isArray(choices) && choices.length && choices.every(c =>
						typeof c?.device === "string" && c.device && typeof c.name === "string" && c.name)) {
						const computers = choices.map(({ device, name }) => ({ device, name }));
						this.send({ ...reply, ok: false, error: "No computer selected. Agent not started.", data: { computers, run: msg.body } });
						return;
					}
				}
				try {
					data = await answer(response);
				} catch (error) {
					if (![400, 500].includes(response.status) || msg.method !== "GET" || msg.path.split("?")[0] !== "/api/agents"
						|| !/too many SQL variables/i.test(this.message(error))) throw error;
					data = await this.agents(msg.path, msg.tag === "nav:running");
				}
			} else throw new Error("Invalid board command.");
			this.send({ ...reply, ok: true, data, error: "" });
			if (msg.op === "api" && msg.method !== "GET") await this.refresh();
		} catch (error) {
			const message = this.message(error);
			this.send({ ...reply, ok: false, data: null, error: typeof msg.vaultAuth === "string" && msg.vaultAuth
				? message.replaceAll(msg.vaultAuth, "[redacted]") : message });
		}
	}

	close() {
		if (this.stop.signal.aborted) return;
		this.stop.abort();
		if (this.timer) clearInterval(this.timer);
		this.socket?.close();
		this.reports?.close();
		if (this.server?.exitCode === null) this.server.kill();
	}
}

async function main() {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(HOME|USER|PATH|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|GTK_.*|GDK_.*|LD_LIBRARY_PATH|TMPDIR)$/.test(key)));
	const child = Bun.spawn([join(binDir, "workbench-native"), "--live"], {
		env: { ...env, WB_NATIVE_INSTANCE: instanceId(nativeDatabase(), process.env.WB_APP_URL || process.env.WB_PORT) },
		stdin: "pipe", stdout: "pipe", stderr: "inherit",
	});
	const stop = () => child.kill();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let session: NativeSession | undefined;
	try {
		session = new NativeSession((msg) => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.stdin.write(JSON.stringify(msg) + "\n");
			void child.stdin.flush();
		});
		void child.exited.then(() => session?.close());
		let started = false;
		// Project history can involve several independent requests. Serialize pages
		// separately so a slow page never holds up a decision or a navigation action.
		let history = Promise.resolve();
		const decoder = new TextDecoder();
		let pending = "";
		for await (const chunk of child.stdout) {
			pending += decoder.decode(chunk, { stream: true });
			const lines = pending.split("\n");
			pending = lines.pop()!;
			for (const line of lines) {
				if (!line.trim()) continue;
				const msg = JSON.parse(line);
				if (!started && msg.op === "ready") {
					started = true;
					void session.start();
				} else if (started) {
					// The views bound their background reads. Don't block user actions on previews or badges.
					if (msg.op === "logo" || msg.tag === "nav:running" || msg.tag === "nav:jobs" || msg.tag === "nav:trackers"
						|| (msg.op === "image" && msg.tag?.startsWith("nav:preview:"))) void session.dispatch(msg);
					else if (msg.op === "history") history = history.then(() => session!.dispatch(msg));
					else await session.dispatch(msg);
				}
			}
		}
		process.exitCode = await child.exited;
	} finally {
		session?.close();
		if (child.exitCode === null) child.kill();
	}
}

if (import.meta.main) {
	if (Bun.argv[2] === "--launcher") launcher(Bun.argv[3]);
	else if (packaged && Bun.argv[2] === "--server") {
		if (!process.env.WB_DB) throw new Error("Missing packaged server database.");
		// Share the packaged Bun executable with the window's parent process.
		const { serve, serveMoved, exitWhenBoardMoves } = await import("../src/server");
		const synced = readSync();
		exitWhenBoardMoves(synced);
		if (synced) serveMoved(synced);
		else serve({ lan: Bun.argv.includes("--lan") });
	} else await main();
}
