// Feed remote addresses only to the non-listening fixture executable.
// All phone tokens, pairing links, credentials and profiles are synthetic.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { addSource, givenKeyring, useKeyring, currentKeyring, cloudKeyring, resealSources } from "../../../src/sources";
import { writeFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { tableInfo, SYNC_FORMAT } from "../../../src/sync";

const work=process.argv[2]!;
const home=mkdtempSync(join(work,"scope."));
const dbPath=join(home,"demo.db");
const app=spawn(join(work,"local-server"),["--demo"],{
    cwd:home, stdio:["pipe","pipe","inherit"],
    env:{HOME:home,PATH:"/usr/bin:/bin",WB_SOURCES_KEY:join(home,"source.key"),WB_DB:dbPath,WB_PORT:"0",XDG_RUNTIME_DIR:home},
});
const done=once(app,"close");
const lines=createInterface({input:app.stdout})[Symbol.asyncIterator]();
let sequence=0;
const mobile="192.0.2.13";
async function request(path:string,status:number,method="GET",body={},cookie="",ip="",extra={}) {
    app.stdin.write(JSON.stringify({
        t:"request",id:++sequence,url:"http://localhost:4141"+path,method,
        ip:ip || (cookie?mobile:"127.0.0.1"),
        headers:Object.entries({host:"localhost:4141","content-type":"application/json",cookie,...extra}),
        body:Buffer.from(JSON.stringify(body)).toString("base64"),
    })+"\n");
    const line=await lines.next();
    assert(!line.done,"Peer process exited");
    const data=JSON.parse(line.value);
    const text=Buffer.from(data.body,"base64").toString();
    assert.equal(data.status,status,method+" "+path+" "+data.status+" "+text.slice(0,200));
    return {headers:new Headers(data.headers),text,read:()=>JSON.parse(text)};
}

try {
    const ready=await lines.next();
    assert(!ready.done);
    assert.equal(JSON.parse(ready.value).t,"ready");
    const db=new Database(dbPath);
    db.run("INSERT INTO orgs(slug,name) VALUES ('public','Public')");
    db.run("INSERT INTO projects(slug,name,path,org) VALUES ('team','Team','/private/team','public')");
    const visible=(await request("/api/items",201,"POST",{project:"team",title:"Visible"})).read();
    const settings=(await request("/api/people",201,"POST",{name:"Maria",orgs:["public"],invite:true})).read();
    const code=settings.invites[0].code;
    const phone=await request("/api/pair",201,"POST",{name:"Phone",code},"",mobile);
    const cookie=phone.headers.get("set-cookie")!.split(";")[0]!;
    assert(cookie.startsWith("wb_phone_4141="));
    await request("/api/pair",400,"POST",{code},"",mobile);
    for(let n=0;n<4;n++) await request("/api/pair",400,"POST",{code:"wrong"},"",mobile);
    await request("/api/pair",429,"POST",{code:"wrong"},"",mobile);
    const settingsView=(await request("/api/settings",200,"GET",{},cookie)).read();
    assert("agents.phone" in settingsView && !("agents.command" in settingsView));
    await request("/api/projects/team/report-order",200,"PUT",{groups:["Roadmap"]},cookie);
    await request("/api/projects/notes/report-order",404,"PUT",{groups:["Private"]},cookie);
    await request("/api/projects/team/autopilot",403,"PUT",{on:true},cookie);
    await request("/api/project-order",403,"PUT",{slugs:["team"]},cookie);
    const items=(await request("/api/items",200,"GET",{},cookie)).read();
    assert.deepEqual(items.map((r:{title:string})=>r.title),["Visible"]);
    const projects=(await request("/api/projects",200,"GET",{},cookie)).read();
    assert.deepEqual(projects.map((r:{slug:string})=>r.slug),["team"]);
    assert(!JSON.stringify(projects).includes("/private/team"));
    await request("/api/items/1",404,"GET",{},cookie);
    await request("/api/items/1",404,"PATCH",{title:"No"},cookie);
    await request("/api/items?project=notes",404,"GET",{},cookie);
    await request("/api/devices",403,"GET",{},cookie);
    await request("/api/data/export",403,"GET",{},cookie);
    // Both project-scoped objects and an embedded reference to a private item
    // must be checked, even when the containing project is visible.
    const secret=(db.query("SELECT ref FROM items WHERE id=1").get() as {ref:string}).ref;
    db.run("UPDATE items SET title='HIDDEN', owner='agent', status='doing' WHERE id=1");
    db.query("INSERT INTO notes(item_id,author,text) VALUES(?,'agent',?)").run(visible.id,"wb-"+secret+" HIDDEN");
    db.run("INSERT INTO reports(id,project,name,title) VALUES(801,'notes','private','HIDDEN'),(802,'team','visible','Shown')");
    db.query("INSERT INTO report_versions(report_id,n,html,text) VALUES(801,1,'HIDDEN','HIDDEN'),(802,1,?,?)").run(
        "<main>Shown</main>\n<p>wb-"+secret+" HIDDEN</p>\n<script>const d=[\"Shown\",\"wb-"+secret+" HIDDEN\"]</script>",
        "Shown\nwb-"+secret+" HIDDEN");
    db.run("INSERT INTO jobs(id,device,project,item_id,title,command) VALUES(801,'HIDDEN','notes',1,'HIDDEN','HIDDEN'),(802,'Phone','team',?,'Shown','HIDDEN')",visible.id);
    db.run("INSERT INTO runs(id,item_id,project,command,session,result) VALUES(801,1,'notes','HIDDEN','HIDDEN','HIDDEN'),(802,?,'team','HIDDEN','HIDDEN','Shown')",visible.id);
    db.run("INSERT INTO run_permissions(id,run_id,tool) VALUES(801,801,'HIDDEN'),(802,802,'Shown')");
    const memberRead=async(path:string)=>{
        const page=await request(path,200,"GET",{},cookie);
        assert(!page.text.includes("HIDDEN"),"Private data in "+path);
        return page;
    };
    for (const path of ["/api/reports","/r/802","/api/reports/802","/api/jobs","/api/jobs/802",
        "/api/runs","/api/runs/802","/api/runs/802/events","/api/permissions","/api/permissions/802"])
        assert((await memberRead(path)).text.includes("Shown"),path);
    await memberRead("/api/agents");
    await memberRead("/api/items/"+visible.id);
    assert.deepEqual((await memberRead("/api/items?q=HIDDEN")).read(),[]);
    assert.deepEqual((await memberRead("/api/search?q=HIDDEN")).read(),{items:[],links:[],goals:[],reports:[],rulings:[]});
    assert.equal((await memberRead("/api/search?q=shown")).read().reports[0].snippet,"Shown");
    assert.equal((await memberRead("/api/search?q=visible")).read().items[0].title,"Visible");
    assert.equal((await memberRead("/api/jobs")).read().counts.running,1);
    assert.equal((await memberRead("/api/runs")).read().running,1);
    await request("/api/sources",403,"GET",{},cookie);
    await request("/mcp?project=team",403,"POST",{jsonrpc:"2.0",method:"tools/call",id:9,params:{name:"get_item",arguments:{ref:secret}}},cookie);
    await request("/api/reports/802/fetch",403,"POST",{source:"private"},cookie);
    await request("/api/analytics/refresh",403,"POST",{project:"team"},cookie);
    for (const path of ["/api/reports/801","/r/801","/api/reports/801/state","/api/jobs/801",
        "/api/runs/801","/api/runs/801/events","/api/permissions/801"])
        await request(path,404,"GET",{},cookie);
    for (const extra of [{item:"wb-"+secret},{blocks:[visible.id,1]},{refs:[secret]},
        {item_id:"#1"},{report_id:801},{run:801},{project:"notes"}])
        await request("/api/items/"+visible.id,404,"PATCH",{title:"Denied",...extra},cookie);
    assert.deepEqual(db.query("SELECT title FROM items WHERE id=?").get(visible.id),{title:"Visible"});
    await request("/api/jobs",404,"POST",{title:"Denied",project:"team",item:secret},cookie);
    db.run("DELETE FROM runs WHERE id IN (801,802)");
    db.run("DELETE FROM jobs WHERE id IN (801,802)");
    console.log("Verified member redaction across report pages, agents, runs, jobs, permissions and owner-only sources and MCP.");
    await request("/api/settings",403,"PATCH",{name:"Test"},cookie);
    await request("/api/items/"+visible.id,403,"PATCH",{branch:"other"},cookie);
    await request("/api/items/"+visible.id,404,"PATCH",{project:"notes"},cookie);
    await request("/api/items/"+visible.id,200,"PATCH",{title:"Changed"},cookie);
    await request("/api/people/"+settings.added,200,"PATCH",{guest:true});
    await request("/api/items/"+visible.id,403,"PATCH",{title:"Denied"},cookie);
    await request("/api/items/"+visible.id+"/notes",200,"POST",{text:"Allowed"},cookie);
    assert.deepEqual(db.query("SELECT author FROM notes WHERE text='Allowed'").get(),{author:"Maria"});
    await request("/api/people/"+settings.added+"/orgs",200,"PUT",{orgs:[]});
    await request("/api/items/"+visible.id,404,"GET",{},cookie);
    await request("/api/people/"+settings.added,200,"DELETE");
    await request("/api/items",401,"GET",{},cookie);

    // The local MCP route follows the same gate as the board. Even a valid
    // tool cannot mutate an arbitrary extra field of an item.
    const rpc=async(method:string,params={})=>
        (await request("/mcp?project=team",200,"POST",{jsonrpc:"2.0",id:1,method,params},"","",{"mcp-protocol-version":"2025-06-18"})).read();
    const call=async(name:string,args={})=>(await rpc("tools/call",{name,arguments:args})).result;
    await request("/mcp",403,"POST",{jsonrpc:"2.0",id:1,method:"ping"},"","",{host:"example.invalid"});
    await request("/mcp",202,"POST",{jsonrpc:"2.0",method:"notifications/initialized"});
    assert.deepEqual((await rpc("ping")).result,{});
    assert.equal((await rpc("initialize",{protocolVersion:"2025-06-18"})).result.protocolVersion,"2025-06-18");
    const tools=(await rpc("tools/list")).result.tools;
    assert(tools.some((t:{name:string})=>t.name==="get_item"));
    const added=(await call("add_item",{title:"MCP fixture",kind:"task"})).structuredContent.item;
    assert.equal(added.project,"team");
    const ref=added.ref;
    const started=(await call("start_item",{ref,branch:"test"})).structuredContent;
    assert.equal(started.item.status,"doing");
    assert(started.attempt);
    assert.equal((await call("add_note",{ref,text:"Test",branch:"other"})).isError,true);
    assert.equal((await call("add_note",{ref,text:"Progress"})).structuredContent.item.branch,"test");
    assert.equal((await call("finish_item",{ref,note:"Another client"})).isError,true);
    const complete=(await call("finish_item",{ref,attempt:started.attempt,note:"Done"})).structuredContent.item;
    assert.equal(complete.status,"done");
    const read=(await call("get_item",{ref})).structuredContent.item;
    assert(read.notes.some((n:{text:string,author:string})=>n.text==="Done" && n.author==="agent"));
    assert.equal((await call("list_items")).structuredContent.total,1);
    console.log("Verified local MCP handshake, argument checks and item operations.");

    // Empty cloud boards alone may be initialized. Reject an incompatible
    // table list before sending anything. Then verify all eligible rows.
    const large="z".repeat(999999)+"🍉Last";
    db.run("INSERT INTO report_versions(id,report_id,n,html) VALUES(900,802,2,?)",[large]);
    db.run("INSERT INTO report_parts(version_id,i,html) VALUES(900,1,' part')");
    const sourceKey=randomBytes(32).toString("base64");
    writeFileSync(join(home,"source.key"),sourceKey,{mode:0o600});
    const old=currentKeyring();
    try {
        useKeyring(givenKeyring(sourceKey));
        addSource(db,{project:"team",name:"usage",base_url:"https://example.invalid",write:false,
            headers:{Authorization:"Bearer demo"}});
    } finally { useKeyring(old); }
    const transferred=new Database(":memory:");
    transferred.run("CREATE TABLE sources(project TEXT,name TEXT,headers TEXT)");
    let secured=false;
    const expected=tableInfo(db);
    expected.find(t=>t.name==="report_parts")!.rows++;
    const pieces:string[]=[];
    const schema=expected.map(t=>({...t,rows:0}));
    let compatible=false,wipes=0,revocations=0;
    const upstream=Bun.serve({port:0,hostname:"127.0.0.1",async fetch(req){
        const path=new URL(req.url).pathname;
        if(path==="/api/ping") return Response.json({app:"workbench",cloud:true,sync:SYNC_FORMAT});
        if(path==="/api/pair") return Response.json({device:{id:"local"}},{headers:{"set-cookie":"wb_device=fake; Path=/"}});
        if(req.headers.get("authorization")!=="Bearer fake") return new Response(null,{status:401});
        if(path==="/api/devices") return Response.json({you:{owner:true}});
        if(path==="/api/devices/local") { revocations++; return Response.json({}); }
        if(path==="/api/sync/tables") return Response.json(compatible?schema:[]);
        if(path==="/api/sync/wipe") { wipes++; return Response.json({}); }
        if(path==="/api/sync/sources/reseal") {
            const {key}=await req.json() as {key:string};
            assert.notEqual(key,sourceKey);
            const result=resealSources(transferred,givenKeyring(key),cloudKeyring("temporary board"));
            secured=result.failed.length===0 && result.resealed.length===1 && result.resealed[0]!.headers.startsWith("c1.");
            return Response.json(result);
        }
        if(path==="/api/sync/rows") {
            const {table,rows}=await req.json() as {table:string,rows:unknown[][]};
            const destination=schema.find(t=>t.name===table)!;
            if(table==="report_versions" || table==="report_parts") {
                for (const row of rows) {
                    if(row[destination.columns.indexOf(table==="report_versions"?"id":"version_id")]===900)
                        pieces.push(row[destination.columns.indexOf("html")] as string);
                }
            }
            if(table==="sources") for(const row of rows) {
                const col=(s:string)=>String(row[destination.columns.indexOf(s)]);
                assert(!JSON.stringify(row).includes("Bearer demo"));
                transferred.query("INSERT INTO sources VALUES (?,?,?)").run(col("project"),col("name"),col("headers"));
            }
            destination.rows+=rows.length;
            return Response.json({});
        }
        return new Response(null,{status:403});
    }});
    try {
        const link=upstream.url.origin+"/pair?code=DEMO";
        await request("/api/sync/join",400,"POST",{link});
        assert.equal(revocations,1);
        assert.equal(wipes,0);
        compatible=true;
        const joined=await request("/api/sync/join",201,"POST",{link});
        assert.equal(joined.read().uploaded,true);
        assert.equal(wipes,1);
        assert(secured);
        assert.equal(resealSources(db,givenKeyring(sourceKey),cloudKeyring("test"),false).resealed.length,1);
        transferred.close();
        assert.deepEqual(schema,expected);
        assert.equal(pieces.length,3);
        assert(pieces.join("")===large+" part");
        assert.equal(statSync(dbPath+".sync.json").mode & 0o777,0o600);
    } finally { db.close(); await upstream.stop(true); }
    console.log("Verified member scope, guest writes, pairing limits, revocation and isolated owner upload.");
} finally {
    app.stdin.end();
    await done;
    rmSync(home,{recursive:true,force:true});
}
