/** The live desktop's pipe to the existing board. The native window never needs a database or device token. */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { sqlTime } from "../src/asks";
import { instanceId, localOrigin, nativeDatabase } from "./native-config";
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
			return { id, ref, project, title, kind, status, owner, priority, mine: false };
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

export class NativeSession {
	private readonly db: string;
	private readonly local: string;
	private readonly cloud: { url: string; token: string } | null;
	private readonly stop = new AbortController();
	private server?: Bun.Subprocess;
	private starting?: Promise<void>;
	private timer?: ReturnType<typeof setInterval>;
	private socket?: WebSocket;
	private loading?: Promise<void>;
	private again = false;
	private items?: Rows;
	private projects?: Rows;
	private goals?: Rows;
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
		return true;
	}

	// Only start the existing server when nobody is listening. It also owns the cloud helper.
	private async ensureServer() {
		if (await this.ping()) return;
		if (this.env.WB_APP_URL && (!this.env.WB_APP_DB && !this.env.WB_DB || existsSync(syncFile(this.db))))
			throw new Error("The local test board is unavailable.");
		this.stop.signal.throwIfAborted();
		if (!this.server || this.server.exitCode !== null) {
			this.server = Bun.spawn([process.execPath, join(import.meta.dir, "../src/server.ts")], {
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

	private request(path: string, method = "GET", body?: unknown, etag?: string) {
		const origin = this.cloud?.url || this.local;
		const url = new URL(path, origin);
		if (!path.startsWith("/api/") || !url.pathname.startsWith("/api/") || url.origin !== origin || url.hash
			|| /[\\\r\n]/.test(path) || !["GET", "POST", "PUT", "DELETE", "PATCH"].includes(method))
			throw new Error("Invalid board request.");
		const headers = new Headers();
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

	private async load() {
		try {
			await this.connect();
			if (this.timer && !this.socket) this.listen();
			const [items, projects, goals, devices] = await Promise.all([
				this.rows("/api/items?bodies=open", this.items), this.rows("/api/projects", this.projects),
				this.rows("/api/goals", this.goals),
				this.request("/api/devices").then(answer),
			]);
			const person = devices?.you?.person;
			if (typeof person !== "string") throw new Error("The board did not identify this device.");
			if (this.stop.signal.aborted) return;
			const people = (devices.people ?? []).map(({ id, name }: { id: string; name: string }) => ({ id, name }));
			const names = JSON.stringify(people);
			if (items !== this.items || projects !== this.projects || goals !== this.goals || person !== this.person
				|| this.people !== names || (this.wake && this.wake <= sqlTime(new Date()))) {
				const view = desktopItems(items.rows as Item[], projects.rows as Project[], person);
				this.send({ type: "board", items: view.items, projects: projects.rows, goals: goals.rows, cloud: !!this.cloud, person, people });
				this.people = names;
				this.wake = view.wake;
				this.items = items;
				this.projects = projects;
				this.goals = goals;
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
		if (msg.op === "open") {
			try {
				if (typeof msg.route !== "string" || !msg.route.startsWith("#")) throw new Error("Invalid board route.");
				await this.connect();
				const { openBoard } = await import("./native-open");
				await openBoard(msg.route);
			} catch (error) {
				this.setStatus(this.message(error));
			}
			return;
		}
		if (typeof msg.tag !== "string") return;
		const reply = { type: "reply", tag: msg.tag };
		try {
			await this.connect();
			let data: unknown;
			if (msg.op === "image" && Number.isSafeInteger(msg.id) && Number(msg.id) > 0) {
				const res = await this.request(`/api/images/${msg.id}`);
				if (!res.ok) await answer(res);
				if (!res.headers.get("content-type")?.startsWith("image/")) throw new Error("Invalid board image.");
				data = Buffer.from(await res.arrayBuffer()).toString("base64");
			} else if (msg.op === "api" && typeof msg.path === "string" && typeof msg.method === "string") {
				data = await answer(await this.request(msg.path, msg.method, msg.body));
			} else throw new Error("Invalid board command.");
			this.send({ ...reply, ok: true, data, error: "" });
			if (msg.op === "api" && msg.method !== "GET") await this.refresh();
		} catch (error) {
			this.send({ ...reply, ok: false, data: null, error: this.message(error) });
		}
	}

	close() {
		if (this.stop.signal.aborted) return;
		this.stop.abort();
		if (this.timer) clearInterval(this.timer);
		this.socket?.close();
		if (this.server?.exitCode === null) this.server.kill();
	}
}

async function main() {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(HOME|USER|PATH|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|GTK_.*|GDK_.*|LD_LIBRARY_PATH|TMPDIR)$/.test(key)));
	const child = Bun.spawn([join(import.meta.dir, "../dist/workbench-native"), "--live"], {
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
				} else if (started) await session.dispatch(msg);
			}
		}
		process.exitCode = await child.exited;
	} finally {
		session?.close();
		if (child.exitCode === null) child.kill();
	}
}

if (import.meta.main) await main();
