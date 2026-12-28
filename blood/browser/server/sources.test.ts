// Real HTTP and encrypted headers with a single disposable loopback upstream.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { addSource, givenKeyring, useKeyring, currentKeyring } from "../../../src/sources";

const dist=process.env.WB_BROWSER_DIST;
const native=dist?test:test.skip;
native("report source restrictions, encrypted headers and anonymous analytics refresh",async()=>{
    const home=mkdtempSync(join(tmpdir(),"source-demo-"));
    const path=join(home,"demo.db"),key=join(home,"key");
    const app=spawn(join(dist!,"local-server"),["--demo"],{
        cwd:home,env:{HOME:home,WB_DB:path,WB_SOURCES_KEY:key,WB_PORT:"0",LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin"},
        stdio:["pipe","pipe","inherit"],
    });
    const exited=once(app,"close");
    const requests:string[]=[];
    const today=new Date().toISOString().slice(0,10);
    const upstream=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req) {
        const url=new URL(req.url);
        requests.push(url.pathname);
        if (req.headers.get("authorization")!=="Bearer fixture") return new Response(null,{status:403});
        if(url.pathname==="/v1/redirect") return new Response("",{status:302,headers:{location:"/other"}});
        if(url.pathname==="/v1/test") return Response.json({q:url.searchParams.get("q")});
        if(url.pathname==="/daily") return Response.json([{date:today,visits:45}]);
        if(url.pathname==="/api/admin/users") return Response.json({total:1,users:[{createdAt:today+" 12:00:00",plan:"paid",name:"Private"}]});
        return new Response(null,{status:404});
    }});
    let db:Database|undefined;
    try {
        const [port]=await once(createInterface({input:app.stdout}),"line",{signal:AbortSignal.timeout(6000)});
        const origin="http://127.0.0.1:"+Number(port);
        async function api(endpoint:string,body?:object,status=200,extra={}) {
            const res=await fetch(origin+"/api/"+endpoint,{
                method:body?"POST":"GET",headers:{"content-type":"application/json",...extra},
                body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3000),
            });
            expect(res.status).toBe(status);
            return await res.json() as any;
        }
        db=new Database(path,{strict:true});
        db.run("INSERT INTO reports(id,project,name,title) VALUES(1,'notes','users','Users')");
        db.run("INSERT INTO projects(slug,name) VALUES('private','Private')");
        const b64=randomBytes(32).toString("base64");
        writeFileSync(key,b64+"\n",{mode:0o600});
        const ring=currentKeyring();
        try {
            useKeyring(givenKeyring(b64));
            addSource(db,{project:"private",name:"other",base_url:upstream.url.origin+"/v1",write:false,headers:{Authorization:"Bearer fixture"}});
            for(const [name,route] of Object.entries({test:"/v1",analytics:"/daily",admin:"/api/admin"}))
                addSource(db,{project:"notes",name,base_url:upstream.url.origin+route,write:false,headers:{Authorization:"Bearer fixture"}});
        } finally { useKeyring(ring); }
        const report="reports/1/fetch";
        await api(report,{name:"test",path:"test"},403,{origin:"http://example.invalid"});
        expect((await api(report,{name:"other",project:"private",path:"test"})).ok).toBeFalse();
        for (const path of ["../","/%2e%2e/test","/%252e%252e/test","//example.invalid","https://example.invalid","dir%2fother"])
            expect((await api(report,{name:"test",path})).ok).toBeFalse();
        expect((await api(report,{name:"test",path:"test",opts:{method:"POST"}})).ok).toBeFalse();
        expect(requests).toEqual([]);
        const res=await api(report,{name:"test",path:"test",opts:{query:{q:"Hello there!"}}});
        expect(res).toMatchObject({status:200,ok:true,json:{q:"Hello there!"}});
        expect(await api(report,{name:"test",path:"redirect"})).toMatchObject({status:302,ok:false,location:"/other"});
        expect(requests).toEqual(["/v1/test","/v1/redirect"]);
        const project="notes";
        await api("analytics",{project,rows:[{date:today,visits:99},{date:today,users:1}]},400);
        expect((await api("analytics")).rows).toEqual([]);
        await api("analytics",{project,rows:[{date:today,revenue:10.5,currency:"EUR"}]});
        const data=await api("analytics/refresh",{});
        expect(data.errors).toEqual([]);
        expect(data.rows.at(-1)).toMatchObject({date:today,signups:1,users:1,paying:1,visits:45,revenue:10.5,currency:"EUR"});
        expect(JSON.stringify(data)).not.toContain("Private");
        expect(JSON.stringify(data)).not.toContain("Bearer fixture");
        chmodSync(key,0o644);
        expect((await api(report,{name:"test",path:"test"})).ok).toBeFalse();
        expect(requests.length).toBe(4);
    } finally {
        db?.close();
        await upstream.stop(true);
        app.stdin.end();
        await exited;
        rmSync(home,{recursive:true,force:true});
    }
},15000);
