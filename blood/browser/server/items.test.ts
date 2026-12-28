// Real standalone HTTP transactions on a disposable board.
import { test, expect } from "bun:test";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";

const dist=process.env.WB_BROWSER_DIST;
const native=dist ? test : test.skip;

async function fixture() {
    const home=mkdtempSync(join(tmpdir(),"items-"));
    const path=join(home,"demo.db");
    const app=spawn(join(dist!,"local-server"),["--demo"],{
        cwd:home,env:{HOME:home,WB_DB:path,WB_PORT:"0",LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin"},
        stdio:["pipe","pipe","inherit"],
    });
    const exited=once(app,"close");
    async function close() {
        app.stdin.end();
        await exited;
        rmSync(home,{recursive:true,force:true});
    }
    const ready=once(createInterface({input:app.stdout}),"line",{signal:AbortSignal.timeout(5000)});
    const [port]=await ready.catch(async err=>{await close(); throw err;});
    const origin="http://127.0.0.1:"+Number(port);
    async function api(endpoint:string,body?:object,method=body?"POST":"GET",status=200) {
        const response=await fetch(origin+"/api/"+endpoint,{
            method,headers:{"content-type":"application/json"},
            body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3500),
        });
        const json=await response.json() as any;
        if(response.status!==status) throw Error(method+" "+endpoint+" returned "+response.status+" "+JSON.stringify(json).slice(0,200));
        return json;
    }
    return {home,path,api,close};
}

native("queue, goal, decision, undo, failed check with photo and automatic unblocking",async()=>{
    const {api,path,close}=await fixture();
    try {
        const project="notes";
        const [goal]=await api("goals",{project,title:"Ανάπτυξη",active:true},"POST",201);
        const {id}=await api("items",{project,title:"Select several",kind:"decision",pick:"many",goal_id:goal.id,options:["First","Next","Third"]},"POST",201);
        const initial=await api("items/"+id);
        expect((await api("goals/items"))[initial.ref]).toMatchObject({goal_id:goal.id,active:true});
        expect((await api("search?q=several")).items[0].id).toBe(id);
        const item="items/wb-"+initial.ref;
        await api(item,{priority:6},"PATCH",400);
        expect((await api(item)).priority).toBe(2);
        await api(item+"/defer",{until:"tomorrow"});
        expect((await api("queue")).deferred[0].id).toBe(id);
        await api(item+"/defer",{until:"none"});
        await api(item+"/answer",{answer:["1","bad"]},"POST",400);
        const answer=await api(item+"/answer",{answer:["1","Next"]});
        expect(answer.answer).toBe("First; Next");
        expect(JSON.parse(answer.picks)).toEqual(["First","Next"]);
        expect((await api("rulings"))[0]).toMatchObject({item_id:id,drafted:1});
        expect((await api(item+"/reopen",{})).answer).toBe("");
        expect((await api("rulings"))[0].retired_at).toBeTruthy();
        expect((await api(item+"/answer",{answer:"1, 3"})).answer).toBe("First; Third");
        const check=await api("items",{project,kind:"check",title:"Save and reopen",body:"## Brief\n\n![pic](url)\n\nLook closely.\n\n1. Save\n2. Reopen\n**Right:** visible\n**Wrong:** missing\n**Where:** phone\n**Takes:** about 2–5 minutes"},"POST",201);
        expect((await api("queue")).items.find((it:any)=>it.id===check.id)).toMatchObject({where:"phone",minutes:5,summary:"Look closely.",more:true});
        const run="items/"+check.id+"/check";
        expect((await api(run)).steps).toHaveLength(2);
        await api(run+"/steps/1",{result:"pass"},"PUT");
        await api(run+"/finish",{},"POST",400);
        await api(run+"/steps/2",{result:"fail"},"PUT",400);
        const data=readFileSync(join(dist!,"icon.png")).toString("base64");
        await api(run+"/steps/2/photos",{data},"POST",201);
        await api(run+"/steps/2",{result:"fail"},"PUT");
        const done=await api(run+"/finish",{});
        expect(done.item.status).toBe("waiting");
        expect(done.bugs).toHaveLength(1);
        const bug="items/"+done.bugs[0].id;
        expect((await api(bug)).image_count).toBe(1);
        await api(bug,{status:"done"},"PATCH");
        expect((await api("items/"+check.id)).status).toBe("todo");
        expect((await api(run)).started).toBeFalse();
        const db=new Database(path,{readonly:true});
        try { expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]); }
        finally { db.close(); }
    } finally { await close(); }
},12000);

native("manual trackers calculate levels and retain distinct readings across updates",async()=>{
    const {api,close}=await fixture();
    try {
        const input={project:"notes",name:"quota",title:"Storage",max:100,unit:"GB"};
        const {id}=await api("trackers",input,"POST",201);
        const tracker="trackers/"+id;
        expect((await api(tracker+"/reading",{text:"Disk 95"})).level).toBe("bad");
        await api(tracker+"/reading",{text:"Disk 95"});
        expect((await api(tracker)).history).toHaveLength(1);
        const next=await api(tracker+"/reading",{reading:{meters:[{label:"Disk",value:77}]}});
        expect(next.reading.meters[0]).toMatchObject({unit:"GB",max:100,value:77,left:23,pct:77,level:"warn"});
        await api(tracker,{warn:">90%",bad:"<10%"},"PATCH",400);
        expect((await api(tracker,{warn:"80%",bad:"95%"},"PATCH")).level).toBe("ok");
        expect((await api(tracker)).history).toHaveLength(2);
        await api(tracker,{},"DELETE");
        expect((await api("trackers?project=notes"))).toEqual([]);
    } finally { await close(); }
},12000);

native("Git status, per-item code and branch diff leave an isolated repository untouched",async()=>{
    const {api,path,home,close}=await fixture();
    try {
        const git=(...args:string[])=>{
            const result=Bun.spawnSync(["git",...args],{cwd:home,env:{HOME:home,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1"}});
            if(!result.success) throw Error(result.stderr.toString());
            return result.stdout.toString().trim();
        };
        git("init","-b","main","project");
        const project=join(home,"project");
        const at=(...args:string[])=>git("-C",project,...args);
        at("config","user.name","Test");
        at("config","user.email","test@localhost");
        at("commit","--allow-empty","-m","Initial");
        const db=new Database(path);
        try {
            db.run("UPDATE projects SET path=? WHERE slug='notes'",[project]);
            db.run("DELETE FROM project_folders WHERE project='notes'");
        } finally { db.close(); }
        const item=await api("items",{title:"Review changes",owner:"agent",project:"notes",branch:"feature"},"POST",201);
        const {ref}=await api("items/"+item.id);
        at("switch","-c","feature");
        writeFileSync(join(project,"example.txt"),"One\nTwo\n");
        at("add","example.txt");
        at("commit","-m","New lines [wb-"+ref+"]");
        at("switch","main");
        const before=at("show-ref");
        const state=await api("git?project=notes");
        expect(state).toHaveLength(1);
        expect(state[0]).toMatchObject({ok:true,project:"notes",base:"main",branch:"main"});
        expect(state[0].unmerged[0].name).toBe("feature");
        await api("code",undefined,"GET",404);
        await api("code?project=missing",undefined,"GET",404);
        const code=await api("code?item=wb-"+ref);
        expect(Object.keys(code)).toEqual([ref]);
        expect(code[ref].commits[0].subject).toBe("New lines [wb-"+ref+"]");
        expect(await api("items/"+item.id+"/diff")).toMatchObject({branch:"feature",base:"main",added:2,removed:0});
        await api("items/"+item.id+"/land",{},"POST",403);
        expect(at("show-ref")).toBe(before);
        expect(at("status","--porcelain")).toBe("");
    } finally { await close(); }
},12000);
