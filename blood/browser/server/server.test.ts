// Start the installed executable as the gateway would. Only synthetic homes,
// fresh loopback ports and databases created by this test are used.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";


const dist = process.env.WB_BROWSER_DIST!;
const native = dist ? test : test.skip;

native("packaged board runs without a worker or JavaScript runtime", async()=>{
    const names=readdirSync(dist);
    for(const obsolete of ["board-js","board.cjs","NODE-LICENSE"]) expect(names).not.toContain(obsolete);
    const home=mkdtempSync(join(tmpdir(),"native-demo-"));
    const child=Bun.spawn([join(dist,"local-server"),"--demo"],{env:{HOME:home,WB_DB:join(home,"demo.db"),WB_PORT:"0",PATH:"/nonexistent"},
        cwd:home,stdin:"pipe",stdout:"pipe",stderr:"pipe"});
    try {
        const {value}=await child.stdout.getReader().read();
        const origin="http://127.0.0.1:"+Number(new TextDecoder().decode(value));
        const ping=await (await fetch(origin+"/api/ping")).json() as {pid:number};
        expect(ping.pid).toBe(child.pid);
        expect((await (await fetch(origin+"/api/items")).json() as unknown[]).length).toBe(2);
        expect(readFileSync("/proc/"+child.pid+"/task/"+child.pid+"/children","utf8").trim()).toBe("");
        expect(readFileSync("/proc/"+child.pid+"/maps","utf8")).not.toMatch(/libnode|libbun|libv8|libjavascriptcore/i);
    } finally {
        child.stdin.end();
        await child.exited;
        rmSync(home,{recursive:true,force:true});
    }
});

async function fixture(isolated=false) {
    const home = mkdtempSync(join(tmpdir(),"local-board-"));
    const db = join(home,"Δοκιμή 'test'.db");
    const temporary = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const origin=temporary.url.origin;
    const env = {HOME:home, WB_SHARE_PROBE:"0", XDG_RUNTIME_DIR:home, WB_DB:db, WB_PORT:String(temporary.port),
        PATH:isolated?home:home+":/usr/bin:/bin", WB_BACKUPS:join(home,"copies"), LANG:"C.UTF-8", WB_RUNS_SCOPE:"0"};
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

async function until(test:()=>boolean|Promise<boolean>) {
    for(let i=0;i<120;i++) {
        if (await test()) return;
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

native("settings, project ordering, local reports and a read-only loopback share",async()=>{
    // Only the fake executable below can be found. Never start a real tunnel.
    const f=await fixture(true);
    let child:ReturnType<typeof f.start>|undefined;
    const address=join(f.home,"share-address");
    writeFileSync(join(f.home,"cloudflared"),'#!/bin/sh\nif [ "$1" = --version ]; then echo "cloudflared version 1.2.3"; exit 0; fi\nprintf "%s" "$4" > "$HOME/share-address"\necho "https://local-test.trycloudflare.com" >&2\nexec /bin/sleep 120\n',{mode:0o700});
    try {
        child=await f.launch();
        expect(await f.json("/api/share/check")).toMatchObject({ok:true,version:"1.2.3"});
        const org=await f.json("/api/orgs",{name:"Example Team"});
        expect(org.slug).toBe("example-team");
        for (const slug of ["one","two"]) await f.json("/api/projects",{slug,name:slug,path:f.home});
        await f.json("/api/projects/one",{org:org.slug},"PATCH");
        expect((await f.json("/api/orgs"))[0].projects).toEqual(["one"]);
        const reordered=await f.json("/api/project-order",{slugs:["two","one"]},"PUT");
        expect(reordered.map((p:any)=>p.slug)).toEqual(["two","one"]);
        const projectInfo=(await f.json("/api/settings/projects"))[0];
        expect(projectInfo.folder.exists).toBeTrue();
        expect(projectInfo).not.toHaveProperty("here");
        expect((await f.json("/api/setup")).projects.active).toBe(2);
        expect((await f.json("/api/settings/health")).board.db).toBe(f.db);
        expect((await f.json("/api/settings/privacy")).lan).toBeFalse();
        expect((await f.json("/api/settings",{name:"Office"},"PATCH")).name).toBe("Office");
        expect((await f.request("/api/settings",{name:"Changed","asks.days":-1},"PATCH")).status).toBe(400);
        expect((await f.json("/api/settings")).name).toBe("Office");
        for(const project of ["one","two"]) await f.json("/api/items",{title:project,project});
        const link=await f.json("/api/links",{url:"https://example.invalid",project:"one",label:"One"});
        expect((await f.json("/api/links/"+link.id,{label:"Renamed"},"PATCH"))[0].label).toBe("Renamed");
        const db=new Database(f.db);
        try {
            db.run("INSERT INTO reports(project,name,title) VALUES('one','demo','Test <script>')");
            db.run("INSERT INTO report_versions(report_id,n,html) VALUES(1,1,'<head></head>First'),(1,2,'Second')");
        } finally { db.close(); }
        expect((await f.json("/api/reports/1")).versions).toHaveLength(2);
        const html=await f.request("/r/1?v=1");
        expect(html.headers.get("content-security-policy")).toContain("sandbox");
        expect(await html.text()).toContain("First");
        await f.json("/api/reports/1/state",[1,2],"PUT");
        expect(await f.json("/api/reports/1/state")).toEqual([1,2]);
        expect((await f.json("/api/reports/1/share",{version:1,hours:1})).status).toBe("starting");
        await until(()=>readdirSync(f.home).includes("share-address"));
        const base=readFileSync(address,"utf8");
        expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/);
        const read=(path:string,method?:string)=>fetch(new URL(path,base),method?
            {method:"POST",body:JSON.stringify({method,args:[]})}:{});
        expect(await (await read("/")).text()).toContain("Test &lt;script&gt;");
        expect(await (await read("/r")).text()).toContain("First");
        expect((await read("/api/items")).status).toBe(404);
        expect((await read("/data","fetch")).status).toBe(400);
        expect((await (await read("/data","items")).json() as any).result.map((i:any)=>i.title)).toEqual(["one"]);
        expect((await (await read("/data","links")).json() as any).result).toEqual([]);
        child.stdin.end(); await child.exited;
        expect((await read("/r")).status).toBe(503);
        child=await f.launch();
        expect(await (await read("/r")).text()).toContain("First");
        await until(async()=>!!(await f.json("/api/shares"))[0]?.url);
        expect((await f.json("/api/shares"))[0]).toMatchObject({url:"https://local-test.trycloudflare.com",version:1});
        expect((await f.json("/api/reports/1/share/extend",{})).version).toBe(1);
        expect(await f.json("/api/shares/stop-all",{})).toEqual([]);
        expect(await read("/r").then(r=>r.status,()=>503)).toBe(503);
    } finally {
        child?.stdin.end();
        await child?.exited;
        f.clear();
    }
},15000);

native("GitHub runs and reviews share bounded repository reads without blocking the board",async()=>{
    const f=await fixture();
    const git=(...args:string[])=>{
        const result=Bun.spawnSync(["git",...args],{cwd:f.home,env:{HOME:f.home,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1"}});
        expect(result.exitCode).toBe(0);
    };
    git("init","-b","main");
    const commit=(subject:string)=>git("-c","user.name=Demo","-c","user.email=d@example.invalid","commit","--allow-empty","-m",subject);
    commit("Base");
    git("checkout","-b","topic"); commit("Feature");
    git("remote","add","origin","https://github.com/example/demo.git");
    const child=await f.launch();
    try {
        await f.json("/api/projects",{slug:"test",name:"Test",path:f.home});
        const db=new Database(f.db);
        db.run("INSERT INTO items(project,title,ref,owner,branch,status,done_at) VALUES('test','Selected','abcd','agent','topic','done',datetime('now'))");
        db.close();
        const ref="wb-"+"abcd";
        const base={workflowName:"Build",headBranch:"topic",headSha:"123456789",displayTitle:"Change "+ref,
            createdAt:"2026-01-01T10:00:00Z",updatedAt:"2026-01-01T10:03:00Z"};
        const jobs=[{...base,databaseId:12,status:"in_progress"},{...base,databaseId:11,status:"completed",conclusion:"success"},
            {...base,databaseId:10,status:"completed",conclusion:"skipped"}];
        const pull={number:31,title:"Test "+ref,state:"OPEN",headRefName:"topic",reviewDecision:"APPROVED",
            statusCheckRollup:[{conclusion:"SUCCESS"}],url:"https://github.com/example/demo/pull/31"};
        writeFileSync(join(f.home,"gh"),`#!/bin/sh
echo "$1 $2" >> "$HOME/calls"
case "$1 $2" in
"run list") sleep 0.4; echo '${JSON.stringify(jobs)}';;
"run view") echo '{"jobs":[{"name":"Compile","steps":[{"status":"completed"},{"status":"in_progress","name":"Link"}]}]}';;
"pr list") echo '${JSON.stringify([pull])}';;
*) exit 1;;
esac
`,{mode:0o700});
        const api="/api/jobs?since=2025-01-01";
        let finished=false;
        const first=f.json(api).then(x=>{finished=true;return x;});
        await until(()=>readdirSync(f.home).includes("calls"));
        const second=f.json(api);
        expect((await f.json("/api/ping")).pid).toBe(child.pid);
        expect(finished).toBeFalse();
        const a=await first;
        expect((await second).github).toEqual(a.github);
        expect(a.github.counts.running).toBe(1);
        expect(a.github.projects[0].running[0]).toMatchObject({status:"running",eta_at:"2026-01-01 10:03:00",eta_from:"history",
            sha:"1234567",item:{title:"Selected"},progress:0.5,step:"Compile · Link"});
        expect(a.github.projects[0].recent.map((r:any)=>r.id)).toEqual([11]);
        const agents=await f.json("/api/agents");
        expect(agents.ready[0].pr).toMatchObject({number:31,review:"APPROVED",checks:"passing"});
        expect(readFileSync(join(f.home,"calls"),"utf8").trim().split("\n")).toEqual(["run list","run view","pr list"]);
    } finally { child.stdin.end(); await child.exited; f.clear(); }
},15000);

native("bookmark icons honor the cache, reset and keep the local network private",async()=>{
    const f=await fixture();
    let hits=0;
    const upstream=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){hits++;return new Response("private");}});
    const child=await f.launch();
    try {
        const {id}=await f.json("/api/links",{label:"Private",url:upstream.url.origin});
        const db=new Database(f.db);
        try {
            const url="/api/links/"+id+"/icon";
            expect((await f.request(url)).status).toBe(404);
            expect(hits).toBe(0);
            expect(db.query("SELECT icon_checked_at FROM links WHERE id=?").get(id)).toMatchObject({icon_checked_at:expect.any(String)});
            db.query("UPDATE links SET icon=?,icon_type='image/svg+xml' WHERE id=?")
                .run(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),id);
            const cached=await f.request(url);
            expect(cached.status).toBe(200);
            expect(cached.headers.get("content-security-policy")).toContain("sandbox");
            expect(cached.headers.get("content-type")).toContain("image/svg+xml");
            expect((await f.json("/api/links/icons/refresh",{}))[0].has_icon).toBe(0);
            expect(db.query("SELECT icon_checked_at FROM links WHERE id=?").get(id)).toMatchObject({icon_checked_at:null});
            await f.json("/api/links/"+id,{icon_url:upstream.url.origin+"/icon"},"PATCH");
            expect((await f.request(url)).status).toBe(404);
            expect(hits).toBe(0);
        } finally { db.close(); }
    } finally { child.stdin.end(); await child.exited; await upstream.stop(true); f.clear(); }
});
