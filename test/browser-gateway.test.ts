import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { desktopOrigin, startGateway } from "../scripts/browser-gateway";
import { addItem, addProject, open } from "../src/db";

const secret = "local-fixture-token";

// The compiled gateway writes status on a pipe, independently of the HTTP
// response socket. Give the reader a bounded chance to receive that event.
async function waitForStatus(events: unknown[]) {
	for (let n = 0; !events.length && n < 50; n++) await Bun.sleep(10);
}

async function fixture(cloud = true) {
	const home = mkdtempSync(join(tmpdir(), "gateway-test-"));
	const db = join(home, "board.db");
	const socket = join(home, "gateway.sock");
	const requests: { path: string, method: string, headers: Headers, text: string }[] = [];
	const server = { db, paired: true, revoked: false };
	const status: unknown[] = [];
	const upstream = Bun.serve({
		port: 0, hostname: "127.0.0.1",
		async fetch(req, srv) {
			const url = new URL(req.url);
			const path = url.pathname + url.search;
			if (path === "/api/ping") return Response.json({ app: "workbench", db: server.db, version: "1.0", cloud });
			requests.push({ path, method: req.method, headers: req.headers, text: await req.text() });
			if (path === "/api/live") {
				if (srv.upgrade(req)) return;
				return new Response("no upgrade", { status: 400 });
			}
			if (path === "/r/3?v=1") return new Response("example", { headers: { "content-security-policy": "sandbox allow-scripts" } });
			if (server.revoked) return new Response("no device", { status: 401, headers: { "x-wb-pair": "1" } });
			if (path === "/" && !server.paired) return Response.redirect(url.origin + "/pair?next=incorrect");
			if (path === "/api/usage") return Response.redirect(url.origin + "/api/target");
			if (path === "/api/goals") return new Response(null, { status: 304, headers: { etag: '"1"' } });
			if (path === "/api/images/5") return new Response(Uint8Array.of(0, 255, 31), { headers: { "content-type": "image/png" } });
			if (path === "/") return new Response("<html data-cloud>Board</html>", {
				headers: { "set-cookie": "wb_device=" + secret, "x-untrusted": secret, "content-type": "text/html" },
			});
			return Response.json({ ok: true }, { headers: { etag: '"2"', "x-wb-delta": "1" } });
		},
		websocket: {
			message(ws, data) {
				if (data === "ping") ws.sendText('{"t":"changed"}');
			},
		},
	});
	const origin = upstream.url.origin;
	const sync = (token: string) => writeFileSync(db + ".sync.json", JSON.stringify({ url: origin, token, device: "test" }));
	sync(secret); // Even a paired computer may select a separate local test server.
	const env = { HOME: home, WB_DB: db, WB_PORT: String(upstream.port) };
	const gateway = await startGateway({ socket, env, port: cloud ? undefined : upstream.port, status: value => status.push(value) });
	const send = (path: string, init?: RequestInit) => fetch(desktopOrigin + path, { ...init, unix: socket, redirect: "manual" });
	return {
		origin, requests, send, gateway, socket, sync, env, server, status,
		async close() {
			await gateway.close();
			await upstream.stop(true);
			rmSync(home, { recursive: true, force: true });
		},
	};
}

test("cloud gateway carries page permissions, edits, ETags, downloads and images without exposing the device cookie", async () => {
	const f = await fixture();
	try {
		const info = f.gateway.address();
		expect(info.origin).toBe(f.origin);
		expect(info.server).toBe("cloud");
		expect(JSON.stringify(info)).not.toContain(secret);
		const page = await f.send("/", { headers: { cookie: "forged", authorization: "Bearer forged" } });
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("data-cloud");
		expect(page.headers.get("set-cookie")).toBeNull();
		expect(page.headers.get("x-untrusted")).toBeNull();
		expect(f.requests[0].headers.get("cookie")).toBe("wb_device=" + secret);
		expect(f.requests[0].headers.get("authorization")).toBeNull();
		const data = JSON.stringify({ title: "Test edit" });
		const write = await f.send("/api/items/51?field=title", {
			method: "PATCH", headers: { origin: desktopOrigin, "content-type": "application/json" }, body: data,
		});
		expect(await write.json()).toEqual({ ok: true });
		expect(f.requests[1].method).toBe("PATCH");
		expect(f.requests[1].path).toBe("/api/items/51?field=title");
		expect(f.requests[1].headers.get("origin")).toBe(f.origin);
		expect(f.requests[1].text).toBe(data);
		const delta = await f.send("/api/items?bodies=open", { headers: { "if-none-match": '"1"', "x-wb-delta": '"1"' } });
		expect(delta.headers.get("etag")).toBe('"2"');
		expect(delta.headers.get("x-wb-delta")).toBe("1");
		expect(f.requests[2].headers.get("if-none-match")).toBe('"1"');
		expect(f.requests[2].headers.get("x-wb-delta")).toBe('"1"');
		expect((await f.send("/api/goals")).status).toBe(304);
		expect(await (await f.send("/api/images/5")).bytes()).toEqual(Uint8Array.of(0, 255, 31));
		expect((await f.send("/api/data/export")).ok).toBeTrue();
		expect((await f.send("/r/3?v=1")).headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect((await f.send("/ui/core.js?v=1")).ok).toBeTrue();
		const preview = await f.send("/api/usage?fresh=1", { headers: { "x-wb-preview": "1" } });
		expect(preview.status).toBe(200);
		expect(f.requests.at(-1)!.headers.get("x-wb-preview")).toBe("1");
	} finally {
		await f.close();
	}
});

test("the board's JSON uploads, vault header, settings and device routes keep their normal semantics", async () => {
	const f = await fixture();
	try {
		const headers = { "content-type": "application/json; charset=utf-8", "x-vault-auth": "fake-auth" };
		const body = JSON.stringify({ data: "data:image/png;base64,abc=", caption: "Καλημέρα" });
		expect((await f.send("/api/items/1/images", { method: "POST", headers, body })).status).toBe(200);
		expect(f.requests[0].text).toBe(body);
		expect(f.requests[0].headers.has("x-vault-auth")).toBeFalse();
		expect((await f.send("/api/secrets/1", { headers })).ok).toBeTrue();
		expect(f.requests[1].headers.get("x-vault-auth")).toBe("fake-auth");
		expect((await f.send("/api/settings", { method: "PATCH", headers, body: "{}" })).ok).toBeTrue();
		expect((await f.send("/api/devices/pairing", { method: "POST", headers, body: "{}" })).ok).toBeTrue();
		expect((await f.send("/api/devices/pairing", { method: "DELETE", headers })).ok).toBeTrue();
		expect((await f.send("/api/devices/pairing", { method: "POST", body: new FormData() })).status).toBe(403);
		expect((await f.send("/api/unknown")).status).toBe(403);
		f.server.paired = false;
		const problem = await f.send("/");
		expect(problem.status).toBe(502);
		expect(problem.headers.get("location")).toBeNull();
		expect(await problem.text()).toContain("Try again");
	} finally {
		await f.close();
	}
});

test("do not relay credentials across redirects, origins, command endpoints or device changes", async () => {
	const f = await fixture();
	try {
		for (const path of ["/login", "/pair", "/api/pair", "/api/sync/ticket", "/api/sync/join", "/api/sync/cli", "/api/helper",
			"/api/helper/socket", "/api/push", "/api/%73ync/wipe", "/api/sync%2Frows", "/mcp", "//other.invalid/api/items"]) {
			expect((await f.send(path)).status).toBe(403);
		}
		for (const headers of [{ origin: "null" }, { origin: "https://foreign.invalid" }, { "sec-fetch-site": "cross-site" }] as HeadersInit[])
			expect((await f.send("/api/items", { headers })).status).toBe(403);
		expect((await f.send("/api/items", { method: "POST", body: "test" })).status).toBe(403);
		expect(f.requests).toHaveLength(0);
		expect((await f.send("/api/usage")).status).toBe(502);
		expect(f.requests).toHaveLength(1);
		f.sync("different-device");
		expect((await f.send("/api/items")).status).toBe(409);
		f.sync(secret);
		expect((await f.send("/api/items")).status).toBe(409);
		expect(f.requests).toHaveLength(1);
		await waitForStatus(f.status);
		expect(f.status).toEqual([expect.objectContaining({ changed: true })]);
	} finally {
		await f.close();
	}
});

test("revoked cloud sessions tell the desktop to discard the stale view", async () => {
	const f = await fixture();
	try {
		f.server.revoked = true;
		expect((await f.send("/api/projects")).ok).toBeFalse();
		await waitForStatus(f.status);
		expect(f.status).toEqual([expect.objectContaining({ changed: true, switching: false })]);
		expect((await f.send("/api/items")).status).toBe(409);
		expect(f.requests).toHaveLength(1);
	} finally {
		await f.close();
	}
});

test("port mode never uses device tokens, starts a helper, or changes the existing server", async () => {
	const f = await fixture(false);
	try {
		expect(f.gateway.address().server).toBe("attached");
		const page = await f.send("/");
		expect(page.headers.get("set-cookie")).toBeNull();
		expect(f.requests[0].headers.has("cookie")).toBeFalse();
		expect(f.requests[0].headers.has("authorization")).toBeFalse();
		await expect(f.gateway.phoneAccess(true)).rejects.toThrow("Only the app");
		expect((await f.send("/api/sync/join")).ok).toBeTrue();
		f.server.db += "-different-board";
		expect((await f.send("/api/items/1", { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(502);
		expect(f.requests).toHaveLength(2);
		await waitForStatus(f.status);
		expect(f.status).toEqual([expect.objectContaining({ changed: true })]);
	} finally {
		await f.close();
	}
});

test("unreadable sync files fail closed and occupied sockets stay intact", async () => {
	const f = await fixture();
	try {
		await expect(startGateway({ socket: f.socket, env: f.env })).rejects.toThrow("private");
		f.sync("");
		await expect(startGateway({ socket: f.socket + ".other", env: f.env })).rejects.toThrow("cloud connection");
	} finally {
		await f.close();
	}
});

test("live mode takes over a stopped local server with the same database and edits in both directions", async () => {
	const home = mkdtempSync(join(tmpdir(), "gateway-owned-"));
	const socket = join(home, "board.sock");
	const path = join(home, "test.db");
	const db = open(path);
	addProject(db, { slug: "demo", name: "Demo", path: home });
	const id = addItem(db, { project: "demo", title: "Initial title" });
	db.close();
	const borrowed = Bun.serve({
		port: 0, hostname: "127.0.0.1",
		fetch: () => Response.json({ app: "workbench", db: path }),
	});
	const status: unknown[] = [];
	const env = { WB_APP_DB: path, WB_PORT: String(borrowed.port), HOME: home, CODEX_HOME: home,
		CLAUDE_CONFIG_DIR: home, XDG_RUNTIME_DIR: home, PATH: process.env.PATH };
	const gateway = await startGateway({ socket, env, status: value => status.push(value) });
	const route = "/api/items/" + id;
	const local = gateway.address().origin + route;
	const through = desktopOrigin + route;
	const edit = (title: string) => ({ method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
	try {
		expect(gateway.address().server).toBe("attached");
		await borrowed.stop(true);
		expect(await (await fetch(through, { unix: socket })).json()).toMatchObject({ title: "Initial title" });
		await waitForStatus(status);
		expect(gateway.address().server).toBe("owned");
		expect(status).toEqual([{ server: "owned", lan: false }]);
		expect((await fetch(through, { ...edit("Desktop edit"), unix: socket })).ok).toBeTrue();
		expect(await (await fetch(local)).json()).toMatchObject({ title: "Desktop edit" });
		expect((await fetch(local, edit("Browser edit"))).ok).toBeTrue();
		expect(await (await fetch(through, { unix: socket })).json()).toMatchObject({ title: "Browser edit" });
	} finally {
		await gateway.close();
		rmSync(home, { recursive: true, force: true });
	}
}, 12000);

for (const cloud of [true, false]) test(`${cloud ? "Cloud" : "Local"} WebSocket subscription delivers live changes`, async () => {
	const f = await fixture(cloud);
	const peer = createConnection(f.socket);
	try {
		await new Promise<void>((resolve, reject) => {
			peer.on("error", reject);
			peer.setTimeout(2500, () => reject(new Error("No board change arrived")));
			peer.write(["GET /api/live HTTP/1.1", "Host: " + new URL(desktopOrigin).host, "Origin: " + desktopOrigin,
				"Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"));
			let received = "";
			peer.on("data", bytes => {
				received += bytes.toString();
				if (received.startsWith("HTTP/1.1 101") && received.includes("\r\n\r\n")) {
					received = "";
					// WebSocket text message "ping" with a deterministic mask.
					peer.write(Buffer.from([0x81, 0x84, 1, 2, 3, 4, 112 ^ 1, 105 ^ 2, 110 ^ 3, 103 ^ 4]));
				}
				if (received.includes('{"t":"changed"}')) resolve();
			});
		});
		expect(f.requests[0].path).toBe("/api/live");
		expect(f.requests[0].headers.get("cookie")).toBe(cloud ? "wb_device=" + secret : null);
	} finally {
		peer.destroy();
		await f.close();
	}
});
