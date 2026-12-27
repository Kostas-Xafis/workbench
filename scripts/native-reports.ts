/** HTML lives in one disposable GTK/WebKit process per open report. Board
 * credentials and configurable API paths stay in this parent process. */
import { dirname, join } from "node:path";
import type { Report, ReportVersion } from "../src/db";

type Message = Record<string, unknown>;
type Request = (path: string, method?: string, body?: unknown) => Promise<Response>;
type ReportInfo = Report & { versions: ReportVersion[] };

function positive(n: unknown): n is number {
	return Number.isSafeInteger(n) && Number(n) > 0;
}

async function json(request: Request, path: string, method = "GET", body?: unknown) {
	const res = await request(path, method, body);
	const value = await res.json().catch(() => undefined);
	if (!res.ok || value === undefined) throw new Error(value?.error || `Board request failed (${res.status})`);
	return value;
}

/** Mirror the public window.wb interface. Never forward a page-supplied endpoint or
 * scope a state or data-source call to the ID claimed by the iframe. */
export async function reportCall(report: Pick<Report, "id" | "project">, msg: Message, request: Request, open: (id: number) => void) {
	if (msg.report !== report.id || !Array.isArray(msg.args)) throw new Error("Invalid report message.");
	const [arg, path, opts] = msg.args;
	const base = `/api/reports/${report.id}`;
	const project = typeof arg === "string" ? arg : report.project;
	switch (msg.method) {
		case "items": {
			const f = arg ?? {};
			const p = new URLSearchParams();
			const slug = f.project ?? report.project;
			if (slug && slug !== "*") p.set("project", slug);
			if (f.status) p.set("status", f.status === "open" ? "todo,doing,waiting" : [f.status].flat().join(","));
			for (const name of ["kind", "owner", "q"]) if (f[name]) p.set(name, f[name]);
			return json(request, "/api/items?" + p);
		}
		case "open":
		case "item": {
			if (!positive(arg) && !(typeof arg === "string" && /^(?:[1-9]\d*|(?:wb-)?[a-z0-9]{4})$/.test(arg)))
				throw new Error("Invalid item reference.");
			const item = await json(request, "/api/items/" + arg);
			if (msg.method === "item") return item;
			if (!positive(item?.id)) throw new Error("Item unavailable.");
			open(item.id);
			return true;
		}
		case "git": return (await json(request, "/api/git?project=" + encodeURIComponent(project)))[0] ?? null;
		case "projects": return json(request, "/api/projects");
		case "links": {
			const links = await json(request, "/api/links");
			return project === "*" ? links : links.filter((l: { project: string }) => !l.project || l.project === project);
		}
		case "reports":
		case "trackers": return json(request, "/api/" + msg.method + (project === "*" ? "" : "?project=" + encodeURIComponent(project)));
		case "stateGet": return json(request, base + "/state");
		case "stateSet": {
			if (typeof arg !== "string" || Buffer.byteLength(arg) > 256 * 1024) throw new Error("Invalid or oversized report state.");
			const value = JSON.parse(arg);
			if (!value || typeof value !== "object") throw new Error("State must be an object or array.");
			await json(request, base + "/state", "PUT", value);
			return true;
		}
		case "stateClear": await json(request, base + "/state", "DELETE"); return true;
		case "fetch": {
			const res = await request(base + "/fetch", "POST", { name: arg, path, opts });
			return res.json().catch(() => ({ ok: false, status: 0, error: `Board request failed (${res.status})` }));
		}
		default: throw new Error("Unknown report operation.");
	}
}

const renderer = import.meta.dir.startsWith("/$bunfs")
	? join(dirname(process.execPath), "workbench-report")
	: join(import.meta.dir, "../dist/workbench-report");

function spawnReader() {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(HOME|USER|PATH|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|GTK_.*|GDK_.*|LD_LIBRARY_PATH|TMPDIR)$/.test(key)));
	return Bun.spawn([renderer], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
}

type Reader = ReturnType<typeof spawnReader>;
export class NativeReports {
	private windows = new Map<number, Reader>();
	private closed = false;

	constructor(private request: Request, private send: (msg: Message) => void, private cloud: boolean) {}

	close() {
		this.closed = true;
		for (const reader of this.windows.values()) reader.stdin.end();
		this.windows.clear();
	}

	async open(id: number) {
		if (!positive(id) || this.closed) throw new Error("Invalid report.");
		const existing = this.windows.get(id);
		if (existing && existing.exitCode === null) {
			existing.stdin.write('{"type":"present"}\n');
			void existing.stdin.flush();
			return true;
		}
		const base = `/api/reports/${id}`;
		const info: ReportInfo = await json(this.request, base);
		if (this.closed || info.id !== id || !positive(info.version)) throw new Error("Report unavailable.");
		const reader = spawnReader();
		this.windows.set(id, reader);
		void this.serve(reader, info).catch(() => {
			if (!this.closed) this.send({ type: "reply", tag: "reports:open", ok: false, error: "Could not run the report reader." });
		}).finally(() => {
			if (this.windows.get(id) === reader) this.windows.delete(id);
			if (reader.exitCode === null) reader.kill();
		});
		return true;
	}

	private async serve(reader: Reader, initial: ReportInfo) {
		const id = initial.id;
		const base = `/api/reports/${id}`;
		let info = initial, shown = 0;
		const send = async (value: Message) => {
			if (reader.exitCode !== null || this.closed) return;
			reader.stdin.write(JSON.stringify(value) + "\n");
			await reader.stdin.flush();
		};
		const readInfo = async () => {
			const next: ReportInfo = await json(this.request, base);
			if (next.id !== id || next.project !== initial.project) throw new Error("Reopen the report to continue.");
			info = next;
		};
		const dispatch = async (msg: Message) => {
			switch (msg.type) {
				case "ready":
				case "version": {
					const v = msg.type === "ready" ? info.version : msg.version;
					if (!positive(v) || !info.versions.some(r => r.n === v)) throw new Error("Version unavailable.");
					const res = await this.request(`/r/${id}?v=${v}`);
					if (!res.ok || !res.headers.get("content-type")?.startsWith("text/html")) throw new Error("Could not load this report.");
					const html = await res.text();
					shown = v;
					await send({ type: "page", info, version: v, html, local: !this.cloud });
					return;
				}
				case "refresh":
					await readInfo();
					await send({ type: "refresh", latest: info.version });
					return;
				case "call": {
					if (!shown || msg.version !== shown || !positive(msg.id)) return;
					const result = await reportCall(initial, msg, this.request, item => {
						if (!this.closed) this.send({ type: "reply", ok: true, tag: "reports:item", data: { id: item } });
					});
					await send({ type: "result", id: msg.id, generation: msg.generation, result });
					return;
				}
				case "sharing": {
					if (this.cloud || !shown) throw new Error("Sharing requires a local board.");
					switch (msg.action) {
						case "start":
							if (![1, 2, 4, 8, 12, 24].includes(Number(msg.hours))) throw new Error("Choose a link duration.");
							await json(this.request, base + "/share", "POST", { version: shown, hours: Number(msg.hours) });
							break;
						case "extend": await json(this.request, base + "/share/extend", "POST"); break;
						case "stop": await json(this.request, base + "/share", "DELETE"); break;
						case "status": break;
						default: throw new Error("Unknown sharing action.");
					}
					const share = (await json(this.request, "/api/shares")).find((s: { report: number }) => s.report === id);
					const check = !share || share.status === "failed" ? await json(this.request, "/api/share/check") : null;
					const settings = check?.ok ? await json(this.request, "/api/settings") : null;
					await send({ type: "sharing", share, check, max: settings?.["share.max-hours"], hours: settings?.["share.default-hours"] });
					return;
				}
			}
		};
		let pending = "";
		for await (const part of reader.stdout.pipeThrough(new TextDecoderStream())) {
			const lines = (pending + part).split("\n");
			pending = lines.pop()!;
			for (const line of lines) {
				if (!line || this.closed) continue;
				const msg: Message = JSON.parse(line);
				try {
					await dispatch(msg);
				} catch (e) {
					const error = (e as Error).message;
					if (msg.type === "call") await send({ type: "result", id: msg.id, generation: msg.generation, error });
					else await send({ type: "error", error });
				}
			}
		}
		if (await reader.exited) throw new Error("Reader closed unexpectedly.");
	}
}
