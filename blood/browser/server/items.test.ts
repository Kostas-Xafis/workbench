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
        cwd:home,env:{HOME:home,TZ:Intl.DateTimeFormat().resolvedOptions().timeZone,WB_DB:path,WB_PORT:"0",LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin"},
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

native("explicit decisions reject shortcuts, close once and restore the same dependency on undo",async()=>{
    const {api,path,close}=await fixture();
    const db=new Database(path);
    try {
        const {id}=await api("items",{project:"notes",title:"Publish to Google Play?",kind:"decision",approval:"routine",
            options:["Yes","No"],recommended:"Yes",default_answer:"Yes",decide_by:"1h"},"POST",201);
        const item="items/"+id;
        expect(await api(item)).toMatchObject({approval:"explicit",decide_by:null,default_answer:""});
        const task=await api("items",{project:"notes",title:"Prepare the release",status:"waiting"},"POST",201);
        db.run("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)",[task.id,id]);
        await api(item+"/answer",{answer:"Yes",shortcut:true},"POST",400);
        await api(item,{answer:"Yes",answer_source:"human"},"PATCH",400);
        await api(item,{status:"done"},"PATCH",400);
        expect((await api("items/"+task.id)).status).toBe("waiting");
        expect(await api(item+"/answer",{answer:"No"})).toMatchObject({status:"done",answer_source:"human"});
        await api(item+"/answer",{answer:"Yes"},"POST",400);
        expect((await api("items/"+task.id)).status).toBe("todo");
        const requests=()=>db.query("SELECT state,auto FROM resume_requests WHERE item_id=? ORDER BY id").all(task.id);
        expect(requests()).toEqual([{state:"pending",auto:0}]);
        expect(await api(item+"/reopen",{})).toMatchObject({answer:"",answer_source:""});
        expect((await api("items/"+task.id)).waits_on[0].id).toBe(id);
        expect(requests()).toEqual([{state:"cancelled",auto:0}]);
        await api(item+"/answer",{answer:"Yes"});
        db.run("UPDATE items SET status='doing' WHERE id=?",[task.id]);
        await api(item+"/reopen",{});
        expect(await api("items/"+task.id)).toMatchObject({needs_review:1,status:"doing",waiting_on:1});
        await api("items/"+task.id,{status:"done"},"PATCH",400);
        expect((await api(item+"/answer",{answer:"No"})).status).toBe("done");
        expect(await api("items/"+task.id)).toMatchObject({needs_review:0,status:"doing",waiting_on:0});
        expect(requests()).toHaveLength(2);
    } finally {db.close(); await close();}
},8000);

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

import { buildQueue } from "../../../src/queue";
import { nextUp } from "../../../src/plan";
import { runState } from "../../../src/checkruns";
import type { Db } from "../../../src/db";

native("queue matches the shared priority, project TF-IDF, area, deadline, notice and device rules",async()=>{
    const {api,path,close}=await fixture();
    const db=new Database(path) as Db;
    try {
        const project="notes";
        await api("settings",{name:"Konstantinos"},"PATCH");
        const add=(title:string,more:object={})=>api("items",{kind:"check",owner:"kostas",project,title,...more},"POST",201);
        const first=await add("Decide which tab extras to build");
        await add("Open the folder on Linux",{priority:1,body:"Within about 5 minutes, refresh."});
        await add("Decide which menu extras to build",{priority:3});
        await add("Ἀκολουθίες ἁγίων ἱερέων",{body:"**Where:** someone else\n**Takes:** half an hour"});
        await add("Choose the layout",{kind:"decision",decide_by:"1h",priority:3});
        await add("ακολουθιες αγιων ιερεων",{body:"1. Step\n  - detail\n2) [x] More\n\nThen finish."});
        await add("Review licensing",{kind:"notice",area:"legal"});
        await add("Build finished",{kind:"notice",area:"legal"});
        await add("Review licensing",{kind:"decision",area:"legal",priority:1});
        await add("Review licensing",{kind:"decision",area:"legal"});
        await add("Choose the icon",{body:"1. Check\n2. Save\n\nWhere: Phone\nTakes: 2–5 minutes"});
        for(let i=0;i<10;i++) await add("Check "+i,{area:"account"});
        const deferred=await add("Return later");
        await api("items/"+deferred.id+"/defer",{until:"1w"});
        const waiting=await add("Blocked",{owner:"agent",status:"waiting",kind:"task"});
        db.query("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)").run(waiting.id,first.id);
        const queue=await api("queue");
        const expected={...buildQueue(db,{person:"kostas"}),next:nextUp(db)};
        expect(queue.items.map((i:any)=>[i.id,i.group])).toEqual(expected.items.map(i=>[i.id,i.group]));
        expect(queue.items.some((i:any)=>i.group?.why==="similar titles")).toBeTrue();
        expect(queue.items.some((i:any)=>i.group?.size===8)).toBeTrue();
        expect(queue).toEqual(expected);
    } finally { db.close(); await close(); }
},12000);

native("check Markdown and run summaries match the shared parser, including nested lists and code",async()=>{
    const {api,path,close}=await fixture();
    const db=new Database(path,{readonly:true}) as Db;
    try {
        const bodies=[
            "## Setup\n1) Read [the setup](https://example.test/) and **confirm** this long text\n   - nested bullet\n   1. nested step\n\n2) Begin\n\n**What to check:**\n1. Turn it off\n   \x60\x60\x60\n   3. code, not a step\n   \x60\x60\x60\n2. Turn it on\n\n**What right looks like:**\n- Hello\n- World\n## Wrong\nSomething else\n\nIgnore.",
            "No numbered list.\r\n\r\n__Right__: ✅\r\nWrong: 🔥",
            "Wrong button\n\n1. Save\n   Right side\n2. Check\n> a quote\n\n**Wrong:** blank\n\nWrong: stuck",
        ];
        for(const body of bodies) {
            const {id}=await api("items",{kind:"check",project:"notes",title:"Try it",body},"POST",201);
            const route="items/"+id+"/check";
            const initial=await api(route);
            expect(initial).toEqual(runState(db,id));
            expect(await api(route+"/reset",{})).toEqual(initial);
            for(const step of initial.steps) {
                const state=await api(route+"/steps/"+step.n,{result:"pass"},"PUT");
                expect(state).toEqual(runState(db,id));
            }
            const result=await api(route+"/finish",{});
            expect(result).toEqual(runState(db,id));
        }
    } finally { db.close(); await close(); }
});

import { addItem, addProject, open, updateItem } from "../../../src/db";

native("a removed branch requires a verified revision for each item",async()=>{
    const home=mkdtempSync(join(tmpdir(),"landing-"));
    const path=join(home,"board.db");
    const db=open(path);
    const tmp=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const origin=tmp.url.origin,port=String(tmp.port);
    await tmp.stop(true);
    const git=(...args:string[])=>{
        const result=Bun.spawnSync(["git",...args],{cwd:home,env:{HOME:home,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1"}});
        if(!result.success) throw Error(result.stderr.toString());
    };
    try {
        git("init","-b","main");
        git("config","user.name","Test");
        git("config","user.email","test@localhost");
        addProject(db,{slug:"one",name:"One",path:home});
        addProject(db,{slug:"two",name:"Two",path:home});
        const finish=(project:string,title:string)=>{
            const id=addItem(db,{project,title,kind:"task",owner:"agent",branch:"squashed"});
            updateItem(db,id,{status:"done"});
            return id;
        };
        const a=finish("one","Mentioned"),b=finish("one","Together"),c=finish("one","Later"),d=finish("two","Outside");
        db.query("UPDATE items SET done_at=datetime('now','+2 hours') WHERE id=?").run(c);
        const {ref}=db.query("SELECT ref FROM items WHERE id=?").get(a) as {ref:string};
        git("commit","--allow-empty","-m","Combined change [wb-"+ref+"]");
        const revision=Bun.spawnSync(["git","rev-parse","HEAD"],{cwd:home}).stdout.toString().trim();
        db.query("UPDATE items SET revision=? WHERE id=?").run(revision,b);
        const app=spawn(join(dist!,"local-server"),["--server"],{
            cwd:home,env:{HOME:home,WB_DB:path,WB_PORT:port,LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin",
                WB_RUNS_SCOPE:"0",WB_HELPER_ASK:"0"},stdio:["pipe","ignore","inherit"],
        });
        const exited=once(app,"close");
        try {
            const notes=db.query("SELECT item_id FROM notes WHERE author='workbench' AND text LIKE 'Landed: found in main as %' ORDER BY item_id");
            for(let i=0;i<60;i++) {
                const r=await fetch(origin+"/api/agents").catch(()=>null);
                if(r) { await r.arrayBuffer(); if(notes.all().length) break; }
                await Bun.sleep(50);
            }
            expect(notes.all()).toEqual([{item_id:b}]);
            const v=await (await fetch(origin+"/api/agents")).json() as {finished: {item:{id:number},merged:boolean|null}[]};
            expect(v.finished.find(f=>f.item.id===a)?.merged).toBeNull();
            expect(v.finished.find(f=>f.item.id===b)?.merged).toBeTrue();
            expect(notes.all()).not.toContainEqual({item_id:c});
            expect(notes.all()).not.toContainEqual({item_id:d});
        } finally {app.stdin.end(); await exited;}
    } finally {db.close(); rmSync(home,{recursive:true,force:true});}
},12000);

import { dayLabel, parseDecideBy } from "../../../src/asks";
import { parseDeferUntil } from "../../../src/queue";
import { draftText } from "../../../src/rulings";

native("multi-select semicolons, deadline wording, review approval and notice objections",async()=>{
    const {api,close}=await fixture();
    try {
        const project="notes";
        const title="Choose whether to use the new navigation";
        const options=["Home and End jump; double-click selects a word","No","Third"];
        const {id}=await api("items",{kind:"decision",approval:"routine",pick:"many",title,project,options,
            recommended:["1, 3",options[0]],default_answer:["1","3","1"],decide_by:"2098-09-11 13:15"},"POST",201);
        const item="items/"+id;
        const before=await api(item);
        expect(JSON.parse(before.recommended)).toEqual([options[0],"Third"]);
        expect(JSON.parse(before.default_answer)).toEqual([options[0],"Third"]);
        expect(before.decide_by).toEqual(parseDecideBy("2098-09-11 13:15"));
        const change=await api(item,{decide_by:"2098-09-12 03:34:12"},"PATCH");
        expect(change.decide_by).toBe("2098-09-12 03:34:12");
        expect(change.notes.at(-1).text).toBe("deadline: "+dayLabel(change.decide_by));
        const deferred=await api(item+"/defer",{until:"2098-09-11 07:25:40"});
        expect(deferred.deferred_until).toBe(parseDeferUntil("2098-09-11 07:25:40"));
        expect(deferred.notes.at(-1).text).toBe("Deferred until "+dayLabel(deferred.deferred_until));
        expect((await api(item+"/defer",{until:"now"})).deferred_until).toBeNull();
        const answer=await api(item+"/answer",{answer:options[0]+"; Third"});
        expect(JSON.parse(answer.picks)).toEqual([options[0],"Third"]);
        expect((await api("rulings"))[0].text).toBe(draftText(title,answer.answer));
        await api(item+"/reopen",{});
        await api(item+"/reopen",{});
        const none=await api(item+"/answer",{answer:[]});
        expect(none).toMatchObject({picks:"[]",answer:"None of them"});
        const review=await api("items",{project,title:"Review",kind:"review",default_answer:"No objections"},"POST",201);
        const reviewed=await api("items/"+review.id+"/ack",{});
        expect(reviewed).toMatchObject({status:"done",decide_by:null});
        expect(reviewed.notes.some((n:any)=>n.text==="No objections")).toBeTrue();
        const notice=await api("items",{project,title:"Notice",kind:"notice"},"POST",201);
        const selected="items/"+notice.id;
        expect((await api(selected)).decide_by).toBeTruthy();
        await api(selected+"/object",{text:"  "},"POST",400);
        const objected=await api(selected+"/object",{text:"Please keep this setting."});
        expect(objected).toMatchObject({owner:"agent",status:"todo",decide_by:null});
        expect(objected.notes.some((n:any)=>n.text==="Objection: Please keep this setting.")).toBeTrue();
    } finally { await close(); }
});

import { applyDue } from "../../../src/asks";

native("expired multi-select, review and notice defaults on startup match the shared board",async()=>{
    const home=mkdtempSync(join(tmpdir(),"defaults-"));
    const path=join(home,"board.db");
    const db=open(path);
    try {
        const project="demo";
        addProject(db,{slug:project,name:"Demo",path:home});
        addItem(db,{project,title:"Choose whether to use the first option",kind:"decision",approval:"routine",pick:"many",
            options:["Yes","Sometimes","No"],default_answer:["1","2"]});
        addItem(db,{project,title:"Review",kind:"review",default_answer:"No objections"});
        addItem(db,{project,title:"Read",kind:"notice"});
        addItem(db,{project,title:"Must wait",kind:"decision"});
        db.run("UPDATE items SET default_answer='yes' WHERE title='Must wait'");
        db.run("UPDATE items SET decide_by='2020-09-11 13:15:00'");
        const expected=Database.deserialize(db.serialize()) as Db;
        const rows=(database:Db)=>({
            items:database.query("SELECT owner,status,answer,answer_source,picks,decide_by FROM items ORDER BY id").all(),
            deadlines:database.query("SELECT item_id,text FROM notes WHERE text LIKE 'No answer by %' ORDER BY item_id").all(),
            rulings:database.query("SELECT item_id,text,question,from_answer,drafted FROM rulings ORDER BY item_id").all(),
        });
        expect(applyDue(expected)).toHaveLength(3);
        const snapshot=rows(expected);
        expected.close();
        const tmp=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
        const port=String(tmp.port);
        await tmp.stop(true);
        const app=spawn(join(dist!,"local-server"),["--server"],{
            cwd:home,env:{HOME:home,TZ:Intl.DateTimeFormat().resolvedOptions().timeZone,WB_DB:path,WB_PORT:port,
                LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin",WB_RUNS_SCOPE:"0",WB_HELPER_ASK:"0"},
            stdio:["pipe","ignore","inherit"],
        });
        const exited=once(app,"close");
        try {
            for(let i=0;i<60 && rows(db).deadlines.length<3;i++) await Bun.sleep(50);
            expect(rows(db)).toEqual(snapshot);
        } finally {app.stdin.end(); await exited;}
    } finally {db.close(); rmSync(home,{recursive:true,force:true});}
},8000);
