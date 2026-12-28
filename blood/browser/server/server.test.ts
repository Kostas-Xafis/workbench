// Start the installed executable as the gateway would. Only synthetic homes,
// fresh loopback ports and databases created by this test are used.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cacheKey } from "./cache-key";

const dist = process.env.WB_BROWSER_DIST!;
const native = dist ? test : test.skip;

test("existing share and day-page filenames are stable",()=>{
    for (let i=0;i<200;i++) {
        const path = "/home/demo/φ/α".repeat(20).slice(0,i);
        expect(cacheKey(path)).toBe(Bun.hash(path));
    }
});

async function fixture() {
    const home = mkdtempSync(join(tmpdir(),"local-board-"));
    const db = join(home,"Δοκιμή 'test'.db");
    const temporary = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const origin=temporary.url.origin;
    const env = {HOME:home, XDG_RUNTIME_DIR:home, WB_DB:db, WB_PORT:String(temporary.port),
        PATH:"/usr/bin:/bin", WB_BACKUPS:join(home,"copies"), LANG:"C.UTF-8", WB_RUNS_SCOPE:"0"};
    await temporary.stop(true);
    function start(path=db) {
        return Bun.spawn([join(dist,"local-server"),"--server"],{env:{...env,WB_DB:path},cwd:home,stdin:"pipe",stdout:"ignore",stderr:"pipe"});
    }
    const request=(path:string,data?:unknown,method="POST")=>fetch(origin+path,{
        signal:AbortSignal.timeout(6000),
        ...(data===undefined?{}:{method,body:JSON.stringify(data),headers:{"content-type":"application/json"}})
    });
    async function json(path:string,data?:unknown,method?:string) {
        const res = await request(path,data,method);
        if (!res.ok) throw Error(path+" HTTP "+res.status+" "+(await res.text()).slice(0,200));
        return await res.json() as any;
    }
    async function launch() {
        const child=start();
        for (let i=0;i<120;i++) {
            if (child.exitCode!==null) break;
            const ping=await json("/api/ping").catch(()=>null);
            if (ping?.pid===child.pid) return child;
            await Bun.sleep(25);
        }
        child.kill();
        await child.exited;
        throw Error("No board ping. "+(await new Response(child.stderr).text()).slice(-400));
    }
    return {start,launch,home,db,origin,json,request,clear(){rmSync(home,{recursive:true,force:true});}};
}

async function until(test:()=>boolean) {
    for(let i=0;i<120;i++) {
        if (test()) return;
        await Bun.sleep(25);
    }
    throw Error("Timed out waiting for the local server");
}

native("persisted local edits, external SQLite writes, live updates, streamed backup and restart",async()=>{
    const f=await fixture();
    let child:ReturnType<typeof f.start>|undefined;
    let ws:WebSocket|undefined;
    try {
        child=await f.launch();
        expect(readlinkSync("/proc/"+child.pid+"/exe")).toBe(join(dist,"local-server"));
        expect(await f.json("/api/ping")).toMatchObject({app:"workbench",db:f.db,lan:false});
        await f.json("/api/projects",{slug:"test",name:"Δοκιμή",path:f.home});
        const item=await f.json("/api/items",{title:"First item",project:"test",kind:"task"});
        const path="/api/items/"+item.id;
        const events:string[]=[];
        ws=new WebSocket(f.origin.replace("http","ws")+"/api/live");
        ws.onmessage=e=>events.push(JSON.parse(e.data).t);
        await until(()=>events.includes("presence"));
        await f.json(path,{title:"Local edit 🔖"},"PATCH");
        await until(()=>events.includes("changed"));
        events.length=0;
        const other=new Database(f.db,{strict:true});
        try {
            expect(other.query("SELECT title FROM items WHERE id=?").get(item.id)).toEqual({title:"Local edit 🔖"});
            other.query("UPDATE items SET title=? WHERE id=?").run("From CLI",item.id);
        } finally { other.close(); }
        await until(()=>events.includes("changed"));
        expect((await f.json(path)).title).toBe("From CLI");
        const png=readFileSync(join(dist,"icon.png"));
        const saved=await f.json(path+"/images",{data:png.toString("base64"),caption:"Δοκιμή"});
        const image=await (await f.request("/api/images/"+saved.images[0].id)).arrayBuffer();
        expect(Buffer.compare(png,Buffer.from(image))).toBe(0);
        const exported=await f.request("/api/data/export");
        expect(exported.ok).toBeTrue();
        expect(await exported.text()).toContain("From CLI");
        // Backup names have one-second resolution. Get a distinct copy from
        // the one made before first use.
        await Bun.sleep(1050);
        const backup=await f.json("/api/data/backups",{});
        const download=await f.request("/api/data/backups/"+backup.name);
        const bytes=Buffer.from(await download.arrayBuffer());
        expect(Buffer.compare(bytes,readFileSync(join(f.home,"copies",backup.name)))).toBe(0);
        const restored=join(f.home,"restored.db");
        writeFileSync(restored,bytes);
        const copy=new Database(restored,{readonly:true});
        try {
            expect(copy.query("PRAGMA quick_check").get()).toEqual({quick_check:"ok"});
            expect(copy.query("PRAGMA foreign_key_check").all()).toEqual([]);
            expect(copy.query("SELECT title FROM items").get()).toEqual({title:"From CLI"});
        } finally { copy.close(); }
        ws.close();
        child.stdin.end();
        await until(()=>child?.exitCode!==null);
        expect(child.exitCode).toBe(0);
        child=await f.launch();
        expect((await f.json(path)).title).toBe("From CLI");
        expect(readdirSync(f.home).filter(file=>file.includes(".before-upgrade-"))).toEqual([]);
        writeFileSync(f.db+".sync.json","{}");
        await until(()=>child?.exitCode!==null);
        expect(child.exitCode).toBe(75);
    } finally {
        ws?.close();
        if (child?.exitCode===null) child.kill();
        await child?.exited;
        f.clear();
    }
},20000);

native("an unavailable recovery path cancels the real server upgrade", async()=>{
    const f=await fixture();
    // On Linux the DB, WAL, SHM and pairing names fit NAME_MAX. A new
    // .before-upgrade-XXXXXX file cannot be created, even as root.
    const path=join(f.home,"x".repeat(240));
    let child:ReturnType<typeof f.start>|undefined;
    try {
        child=await f.launch();
        await f.json("/api/projects",{slug:"test",name:"Test",path:f.home});
        child.stdin.end();
        expect(await child.exited).toBe(0);
        const old=new Database(f.db);
        old.run("ALTER TABLE projects DROP COLUMN remote");
        old.run("VACUUM INTO ?",[path]);
        old.close();
        child=f.start(path);
        const stderr=new Response(child.stderr).text();
        await until(()=>child?.exitCode!==null);
        expect(child.exitCode).toBe(1);
        const diagnostic=await stderr;
        expect(diagnostic.length).toBeLessThan(2048);
        expect(diagnostic).toContain("Could not create the pre-upgrade backup");
        const copy=new Database(path,{readonly:true});
        try {
            expect(copy.query("SELECT name FROM projects").get()).toEqual({name:"Test"});
            expect(copy.query("SELECT name FROM pragma_table_info('projects') WHERE name='remote'").get()).toBeNull();
            expect(copy.query("PRAGMA integrity_check").get()).toEqual({integrity_check:"ok"});
        } finally { copy.close(); }
    } finally {
        if (child?.exitCode===null) child.kill();
        await child?.exited;
        f.clear();
    }
},15000);

native("a pairing marker prevents SQLite creation and foreign databases are left intact",async()=>{
    const f=await fixture();
    try {
        writeFileSync(f.db+".sync.json","invalid");
        expect(await f.start().exited).not.toBe(0);
        expect(readdirSync(f.home)).toEqual([f.db.split("/").pop()+".sync.json"]);
        unlinkSync(f.db+".sync.json");
        const foreign=new Database(f.db,{create:true});
        foreign.run("CREATE TABLE unrelated(id INTEGER PRIMARY KEY)");
        foreign.close();
        const original=readFileSync(f.db);
        expect(await f.start().exited).not.toBe(0);
        expect(Buffer.compare(readFileSync(f.db),original)).toBe(0);
    } finally { f.clear(); }
},10000);
