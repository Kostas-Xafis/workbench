// An isolated desktop with no provider credentials. Only the exact
// locally approved mock command can run. No network service is contacted.
import { test, expect } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { open, addProject, addItem } from "../../../src/db";
import { updateSettings } from "../../../src/settings";

const dist=process.env.WB_BROWSER_DIST;
const native=dist ? test : test.skip;
native("local job lifecycle, agent approvals, permissions and durable run output",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-jobs-"));
    const path=join(home,"workbench.db");
    const mock=join(home,"mock-agent");
    writeFileSync(mock,'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","subtype":"success","result":"Synthetic answer","total_cost_usd":0.01}\'\n',{mode:0o700});
    const db=open(path);
    addProject(db,{slug:"demo",name:"Demo",path:home});
    const item=addItem(db,{project:"demo",title:"Test run"});
    updateSettings(db,{"agents.on":true,"agents.command":mock});
    const tmp=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const origin=tmp.url.origin,port=String(tmp.port);
    await tmp.stop(true);
    const app=spawn(join(dist!,"local-server"),["--server"],{
        cwd:home,env:{HOME:home,WB_DB:path,WB_PORT:port,LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,
            PATH:"/usr/bin:/bin",WB_RUNS_SCOPE:"0",WB_HELPER_ASK:"0"},
        stdio:["pipe","ignore","inherit"],
    });
    const exited=once(app,"close");
    try {
        async function api(endpoint:string,status=200,body?:object,method=body?"POST":"GET") {
            const response=await fetch(origin+"/api/"+endpoint,{
                method,headers:{"content-type":"application/json"},
                body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3500),
            });
            const result=await response.json() as any;
            if (response.status!==status) throw Error(endpoint+" "+response.status+" "+JSON.stringify(result).slice(0,200));
            return result;
        }
        for (let k=0;k<100;k++) {
            const ping=await api("ping").catch(()=>null);
            if (ping?.pid===app.pid) break;
            await Bun.sleep(25);
        }
        expect((await api("ping")).pid).toBe(app.pid);
        const j=await api("jobs",201,{title:"Build",item,eta_minutes:"1h10m"});
        expect(j.item.id).toBe(item);
        expect(j.project).toBe("demo");
        expect(j.eta_from).toBe("given");
        expect((await api("jobs")).counts.running).toBe(1);
        const changed=await api("jobs/"+j.id,200,{progress:"50%",eta_minutes:null,note:"first\nhalf"},"PATCH");
        expect(changed.progress).toBe(0.5);
        expect(changed.eta_from).toBe("progress");
        expect(changed.note).toBe("first half");
        expect((await api("jobs/"+j.id+"/end",200,{exit_code:3})).status).toBe("failed");
        expect((await api("jobs/"+j.id+"/end",200,{})).status).toBe("failed");
        expect((await api("jobs")).counts.running).toBe(0);
        expect((await api("agents")).running).toEqual([]);
        expect((await api("runs")).allowed).toBeFalse();
        await api("runs",403,{item});
        const hash=createHash("sha256").update(mock).digest("hex");
        expect((await Bun.file(path+".helper.json").json()).asked[hash].text).toBe(mock);
        writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed:[hash],denied:[]}),{mode:0o600});
        expect((await api("runs")).allowed).toBeTrue();
        const {run}=await api("runs",201,{item});
        expect(run.item_id).toBe(item);
        const {permission}=await api("runs/"+run.id+"/permissions",201,{tool_name:"Read",input:{file_path:"sample"}});
        expect(permission.answer).toBe("");
        expect((await api("permissions")).length).toBe(1);
        const waiting=api("permissions/"+permission.id+"?wait=25");
        await Bun.sleep(20);
        expect((await api("permissions/"+permission.id,200,{answer:"deny"})).permission.answer).toBe("deny");
        expect((await waiting).permission.answer).toBe("deny");
        await api("permissions/"+permission.id,400,{answer:"allow"});
        for (let n=0;n<100;n++) {
            if ((await api("runs/"+run.id)).ended_at) break;
            await Bun.sleep(50);
        }
        const detail=await api("runs/"+run.id+"/events");
        expect(detail.run.status).toBe("done");
        expect(detail.run.result).toBe("Synthetic answer");
        expect(detail.permissions[0].answer).toBe("deny");
        expect((await api("runs?item="+item))[0].id).toBe(run.id);
        expect((await api("runs")).running).toBe(0);
        db.run("UPDATE items SET status='done' WHERE id=?",[item]);
        const next=addItem(db,{project:"demo",title:"Autopilot candidate"});
        db.run("UPDATE items SET member_touched='member' WHERE id=?",[next]);
        const pathAuto="projects/demo/autopilot";
        const paused=await api(pathAuto,200,{on:true},"PUT");
        expect(paused.autopilot.why).toContain("Nothing");
        db.run("UPDATE items SET member_touched='' WHERE id=?",[next]);
        expect((await api("autopilot"))[0].why).toBe("");
        for (let n=0;n<150;n++) {
            if ((await api("runs?item="+next))[0]?.ended_at) break;
            await Bun.sleep(50);
        }
        const automatic=await api("runs?item="+next);
        expect(automatic.length).toBe(1);
        expect(automatic[0].status).toBe("done");
        expect(automatic[0].started_from).toBe("autopilot");
        expect((await api("autopilot"))[0].why).toContain("Nothing");
        await api(pathAuto,200,{on:false},"PUT");
        expect(await api("autopilot")).toEqual([]);
        const git=(...args:string[])=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.invalid",...args],
            {cwd:home,env:{PATH:"/usr/bin:/bin",HOME:home,GIT_CONFIG_NOSYSTEM:"1"},stdio:"pipe"});
        git("init","-b","main");
        git("commit","--allow-empty","-m","fixture");
        git("switch","-c","work");
        git("commit","--allow-empty","-m","agent work");
        git("switch","main");
        db.run("UPDATE items SET branch='work',status='done',done_at=datetime('now')");
        const agents=await api("agents");
        expect(agents.ready).toHaveLength(1);
        expect(agents.ready[0].also).toHaveLength(1);
        expect(agents.ready[0].land.allowed).toBeTrue();
        expect(agents.ready[0].ahead).toBe(1);
    } finally {
        db.close();
        app.stdin.end();
        const cleanup=setTimeout(()=>app.kill("SIGKILL"),1500);
        const [code]=await exited;
        clearTimeout(cleanup);
        rmSync(home,{recursive:true,force:true});
        expect(code).toBe(0);
    }
},15000);
