import { test, expect } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { instanceId } from "../../../scripts/native-config";
import { ACCESS } from "../../../src/access";
import { desktopOrigin, startGateway } from "../../../scripts/browser-gateway";

const native = test.skipIf(process.env.WB_TEST_COMPILED_GATEWAY !== "1");

async function fixture() {
    const home = mkdtempSync(join(tmpdir(), "gateway-native-"));
    const db = join(home, "Δοκιμή \"one\".db");
    const socket = join(home, "gateway.sock");
    const device = "δοκιμή 🔄";
    const status: any[] = [];
    const download = new Uint8Array(2 * 1024 * 1024 + 17);
    for (let i=0; i<download.length; i++) download[i] = i % 251;
    const upstream = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        async fetch(req) {
            const path = new URL(req.url).pathname;
            if (path === "/api/ping") return Response.json({ app: "workbench", db });
            if (path === "/api/data/export") return new Response(download, {
                headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=demo.zip" },
            });
            if (req.method === "HEAD") return new Response(null, {status: 204});
            const query = new URL(req.url).searchParams.get("q");
            return Response.json({method: req.method, path, query, received: (await req.bytes()).length});
        },
    });
    const origin = upstream.url.origin;
    const env = { HOME: home, WB_APP_DB: db, WB_PORT: String(upstream.port) };
    const sync = (token: string) => writeFileSync(db + ".sync.json", JSON.stringify({ url: origin, token, device }));
    sync("test-only");
    const gateway = await startGateway({socket,env,status: value => status.push(value)}).catch(async error => {
        await upstream.stop(true);
        rmSync(home,{recursive:true,force:true});
        throw error;
    });
    return {
        gateway, home, db, env, socket, status, origin, device, sync, download,
        send: (path: string, init?: RequestInit) => fetch(desktopOrigin + path, { ...init, unix: socket }),
        async close() {
            await gateway.close();
            await upstream.stop(true);
            rmSync(home, {recursive:true,force:true});
        }
    };
}

native("the native gateway preserves existing profile identities and streams binary exports", async () => {
    const f = await fixture();
    try {
        expect(f.gateway.address().profile).toBe(instanceId(f.db, JSON.stringify([f.origin,f.device])));
        expect(statSync(f.socket).mode & 0o777).toBe(0o600);
        const res = await f.send("/api/data/export");
        expect(res.headers.get("content-disposition")).toContain("demo.zip");
        expect(Buffer.compare(Buffer.from(await res.bytes()), Buffer.from(f.download))).toBe(0);
        const body = JSON.stringify({ text: "é".repeat(90000) });
        const response = await f.send("/api/items/1", {method:"PATCH", headers:{"content-type":"application/json"}, body});
        expect(await response.json()).toMatchObject({received:Buffer.byteLength(body)});
        const query = "δοκιμή & café?#";
        const path = "/api/items/" + encodeURIComponent("Δοκιμή");
        const result = await f.send(path + "?q=" + encodeURIComponent(query));
        expect(await result.json()).toMatchObject({path, query});
        expect((await f.send("/api/items", {method:"HEAD"})).status).toBe(204);
        expect((await f.send("/api/live")).status).toBe(426);
        for (const path of ["/api/items/1%2fother","/api/items/a%5Cb","/api/items/a%00","/api/items//notes"]) {
            expect((await f.send(path)).status).toBe(403);
        }
    } finally { await f.close(); }
});

native("the generated page allowlist tracks every eligible route", async () => {
    const f = await fixture();
    try {
        for (const key of Object.keys(ACCESS)) {
            const [verb, pattern] = key.split(" ");
            if (!pattern.startsWith("/api/") || ["/api/live", "/api/pair", "/api/sync/join"].includes(pattern)) continue;
            const path = pattern.replace(/:[a-z]+/gi, "123");
            const response = await f.send(path, {
                method: verb === "*" ? "POST" : verb,
                headers: {"content-type": "application/json"},
            });
            expect(response.status, key).toBe(200);
            await response.bytes();
        }
    } finally { await f.close(); }
}, 12000);

native("a second pairing change during confirmation never authorizes a restart", async () => {
    const f = await fixture();
    try {
        f.sync("replacement");
        expect((await f.send("/api/items")).status).toBe(409);
        f.sync("unstable");
        for (let n=0; n<70 && f.status.length < 2; n++) await Bun.sleep(50);
        expect(f.status).toEqual([
            expect.objectContaining({ changed:true, switching:true }),
            expect.objectContaining({ changed:true, error:expect.any(String) }),
        ]);
        expect(f.status[1].restart).toBeUndefined();
    } finally { await f.close(); }
}, 6000);

// Exercise the real child lifecycle with loopback-only doubles, independent of
// the operator's active computer helper or real phone-access preference.
for (const paired of [true,false]) native(paired ? "paired mode only spawns the helper and stops it on EOF" :
    "only the owned server can switch and persist phone access", async () => {
    const home = mkdtempSync(join(tmpdir(),"gateway-child-"));
    const db = join(home,"demo.db"), socket = join(home,"board.sock");
    const free = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const port = String(free.port);
    await free.stop(true);
    if (paired) writeFileSync(db+".sync.json", JSON.stringify({url:"https://example.invalid",token:"fixture",device:"test"}));
    const binary = join(home,"gateway");
    copyFileSync(join(process.env.WB_BROWSER_DIST!, "gateway"), binary);
    const child = join(home,paired ? "helper" : "local-server");
    writeFileSync(child, '#!/bin/sh\nexec "$BUN" "$HOME/server.ts" "$@"\n', {mode:0o700});
    writeFileSync(join(home,"server.ts"), `
        import {writeFileSync} from "node:fs";
        const env = process.env;
        if (env.WB_BROWSER_SOCKET || env.WB_APP !== "1") process.exit(1);
        const args = Bun.argv.slice(2);
        const ping = {app:"workbench", pid:process.pid, db:env.WB_DB, lan:args.includes("--lan"), args};
        process.on("SIGTERM",()=>{ writeFileSync(env.HOME+"/stopped",String(process.pid));process.exit(0) });
        Bun.serve({ hostname:"127.0.0.1",port:Number(env.WB_PORT),fetch:()=>Response.json(ping) });
    `);
    const host = spawn(binary, ["--live"], {
        env: {HOME:home, XDG_CONFIG_HOME:home, WB_PORT:port, WB_DB:db, WB_BROWSER_SOCKET:socket, BUN:process.execPath},
        stdio: ["pipe","pipe","inherit"],
    });
    const exited = once(host,"close");
    const lines = createInterface({input:host.stdout})[Symbol.asyncIterator]();
    const next = async () => {
        const line = await lines.next();
        if (line.done) throw Error("Gateway closed before the status update");
        return JSON.parse(line.value);
    };
    const ping = async () => await (await fetch("http://127.0.0.1:"+port+"/api/ping")).json() as {pid:number,args:string[]};
    try {
        const ready = await next();
        expect(ready.server).toBe(paired ? "cloud" : "owned");
        const info = await ping();
        expect(info.args).toEqual(paired ? [] : ["--server"]);
        if (paired) {
            host.stdin.end();
            await exited;
            expect(readFileSync(join(home,"stopped"),"utf8")).toBe(String(info.pid));
        } else {
            const pref = join(home,"workbench-browser","phone-"+instanceId(db));
            expect(ready.profile).toBe(instanceId(db,JSON.stringify([ready.origin,null])));
            for (const lan of [true,false]) {
                host.stdin.write(JSON.stringify({lan})+"\n");
                expect(await next()).toEqual({server:"owned",lan});
                expect((await ping()).args).toEqual(lan ? ["--server","--lan"] : ["--server"]);
                expect(existsSync(pref)).toBe(lan);
            }
        }
    } finally {
        host.stdin.end();
        await exited;
        rmSync(home,{recursive:true,force:true});
    }
}, 10000);
