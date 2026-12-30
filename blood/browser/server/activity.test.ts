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

type Call = (endpoint:string,status?:number,body?:object,method?:string)=>Promise<any>;
type Wait = (predicate:()=>Promise<boolean>)=>Promise<void>;
async function fixture(home:string,path:string,check:(api:Call,until:Wait)=>Promise<void>) {
    const tmp=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const origin=tmp.url.origin,port=String(tmp.port);
    await tmp.stop(true);
    const app=spawn(join(dist!,"local-server"),["--server"],{
        cwd:home,env:{HOME:home,WB_DB:path,WB_PORT:port,LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,
            PATH:home+":/usr/bin:/bin",WB_RUNS_SCOPE:"0",WB_HELPER_ASK:"0"},
        stdio:["pipe","ignore","inherit"],
    });
    const exited=once(app,"close");
    try {
        async function api(endpoint:string,status=200,body?:object,method=body?"POST":"GET") {
            const response=await fetch(origin+"/api/"+endpoint,{
                method,headers:{"content-type":"application/json"},
                body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(6000),
            });
            const result=await response.json() as any;
            if (response.status!==status) throw Error(endpoint+" "+response.status+" "+JSON.stringify(result).slice(0,200));
            return result;
        }
        async function until(fn:()=>Promise<boolean>) {
            for(let i=0;i<180;i++) {
                if (await fn()) return;
                await Bun.sleep(50);
            }
            throw Error("Timed out waiting for fixture");
        }
        await until(async()=> (await api("ping").catch(()=>null))?.pid===app.pid);
        await check(api,until);
    } finally {
        app.stdin.end();
        const cleanup=setTimeout(()=>app.kill("SIGKILL"),1500);
        const [code]=await exited;
        clearTimeout(cleanup);
        expect(code).toBe(0);
    }
}
native("local job lifecycle, agent approvals, permissions and durable run output",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-jobs-"));
    const path=join(home,"workbench.db");
    const mock=join(home,"mock-agent");
    writeFileSync(mock,'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","subtype":"success","result":"Synthetic answer","total_cost_usd":0.01}\'\n',{mode:0o700});
    const db=open(path);
    addProject(db,{slug:"demo",name:"Demo",path:home});
    const item=addItem(db,{project:"demo",title:"Test run"});
    updateSettings(db,{"agents.kind":"claude","agents.on":true,"agents.command":mock});
    try {
        await fixture(home,path,async(api,until)=>{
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
            expect((await api("runs/test",403,{command:mock})).error).toContain("wb helper allow");
            await api("runs",403,{item});
            const hash=createHash("sha256").update(mock).digest("hex");
            expect((await Bun.file(path+".helper.json").json()).asked[hash].text).toBe(mock);
            writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed:[hash],denied:[]}),{mode:0o600});
            expect((await api("runs")).allowed).toBeTrue();
            const {run}=await api("runs",201,{item});
            expect(run.item_id).toBe(item);
            expect(run.provider).toBe("claude");
            expect(run.computer.length).toBeGreaterThan(0);
            expect(db.query("SELECT run_id FROM work_attempts WHERE item_id=? AND ended_at IS NULL").get(item)).toEqual({run_id:run.id});
            await api("items/"+item+"/take",400,{over:true});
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
            expect(detail.run.incomplete).toBe(1);
            expect(db.query("SELECT run_id FROM work_attempts WHERE item_id=? AND ended_at IS NULL").get(item)).toBeNull();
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
            expect(automatic[0].incomplete).toBe(1);
            expect(automatic[0].started_from).toBe("autopilot");
            db.run("UPDATE items SET updated_at=datetime('now','+1 minute') WHERE id=?",[next]);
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
        });
    } finally {
        db.close();
        rmSync(home,{recursive:true,force:true});
    }
},25000);

native("safe choices, atomic handoffs, spending caps, live and queued chat, and desktop transfer",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-controls-"));
    const path=join(home,"workbench.db");
    const mock=join(home,"mock-agent");
    writeFileSync(mock,[
        "#!/bin/sh",
        'printf "%s\\n" "$@" > "$HOME/args-$WB_RUN"',
        'printf "%s\\n" "$WB_PROMPT" > "$HOME/prompt-$WB_RUN"',
        'if test -n "$WB_RUN_IN"; then',
        '  read -r first; read -r line; printf "%s\\n" "$line" > "$HOME/message-$WB_RUN"',
        'elif test "$WB_TITLE" = "Hand off"; then sleep 5;',
        'elif test "$WB_TITLE" = "Which?" && test -z "$WB_RESUME"; then',
        '  i=0; while test ! -f "$HOME/queued" && test "$i" -lt 100; do sleep .05; i=$((i+1)); done; fi',
        'printf "%s\\n" \'{"type":"result","subtype":"success","result":"Synthetic explanation","total_cost_usd":0.25}\'',
    ].join("\n")+"\n",{mode:0o700});
    writeFileSync(join(home,"xdg-open"),'#!/bin/sh\nprintf "%s" "$1" > "$HOME/opened"\n',{mode:0o700});
    const command=mock+' --model haiku -w --session-id "$WB_SESSION"';
    const interactive=mock+' -p --allowedTools mcp__wb --output-format stream-json --session-id "$WB_SESSION"';
    const db=open(path);
    addProject(db,{slug:"demo",name:"Demo",path:home});
    const choice=addItem(db,{project:"demo",title:"Which?",kind:"decision",owner:"kostas",options:["Red","Blue"]});
    const idea=addItem(db,{project:"demo",title:"New direction",kind:"idea",owner:"kostas"});
    const handoff=addItem(db,{project:"demo",title:"Hand off"});
    updateSettings(db,{"agents.kind":"claude","agents.on":true,"agents.command":command,"agents.model":"opus","agents.day-dollars":1,"agents.per-day":20});
    const allowed=[command,interactive].map(s=>createHash("sha256").update(s).digest("hex"));
    writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed,denied:[]}),{mode:0o600});
    try {
        await fixture(home,path,async(api,until)=>{
            const info=await api("runs");
            expect(info.desktop).toBeTrue();
            expect(info.starts.command.model).toBe("haiku");
            expect(info.starts.splits).toBeTrue();
            expect(info.continueCommand).toContain('--resume "$WB_RESUME"');
            const launch={item:choice,answer:"2"};
            await api("runs",400,{...launch,take:true});
            await api("runs",400,{...launch,choices:{model:"opus; false"}});
            await api("runs",403,{...launch,choices:{mode:"bypassPermissions"}});
            expect((await api("items/"+choice)).answer).toBe("");
            expect((await api("runs?item="+choice))).toHaveLength(0);
            await api("items/"+choice+"/agent",200,{model:"sonnet",mode:"plan"},"PUT");
            const sent=await api("runs",201,{...launch,choices:{effort:"high",model:"fable"}});
            expect(sent.item.answer).toBe("Blue");
            expect(sent.item.owner).toBe("agent");
            expect(sent.run.command).toContain("--model fable");
            expect(sent.run.uses).toBe("Fable · high · Plan only");
            expect(JSON.parse(sent.run.choices)).toEqual({model:"fable",effort:"high",mode:"plan"});
            const path1="runs/"+sent.run.id;
            await api(path1+"/continue",400,{message:"busy"});
            await api(path1+"/desktop",400,{});
            expect((await api(path1+"/tell",202,{message:"one"})).queued).toBeTrue();
            await api(path1+"/tell",202,{message:"two"});
            updateSettings(db,{"agents.kind":"dsh"});
            writeFileSync(join(home,"queued"),"ready");
            await until(async()=> (await api("runs?item="+choice))[0]?.continues===sent.run.id);
            const resumed=(await api("runs?item="+choice))[0];
            expect(resumed.provider).toBe("claude");
            expect(resumed.computer).toBe(sent.run.computer);
            updateSettings(db,{"agents.kind":"claude"});
            expect(resumed.command).toContain("--model sonnet");
            expect(resumed.command).not.toContain("-w ");
            expect(resumed.session).toBe(sent.run.session);
            expect((await api(path1)).queued).toBe("");
            expect((await api("runs/"+resumed.id+"/events")).events[0].text).toBe("one\n\ntwo");
            await until(async()=> !!(await api("runs/"+resumed.id)).ended_at);
            const explanation=await api("runs",201,{item:idea,explain:true});
            expect(explanation.run.kind).toBe("explain");
            expect(explanation.run.command).not.toContain("-w ");
            await until(async()=> !!(await api("runs/"+explanation.run.id)).ended_at);
            const unchanged=await api("items/"+idea);
            expect(unchanged.owner).toBe("kostas");
            expect(unchanged.notes.some((n:any)=>n.author==="agent" && n.text==="Synthetic explanation")).toBeTrue();
            const taken=await api("runs",201,{item:idea,take:true});
            expect(taken.item.kind).toBe("task");
            expect(taken.item.owner).toBe("agent");
            await until(async()=> !!(await api("runs/"+taken.run.id)).ended_at);
            expect((await api("runs")).spent).toBe(1);
            expect((await api("runs")).limited).toBeTrue();
            await api("runs",400,{item:handoff});
            await api(path1+"/continue",400,{message:"over budget"});
            updateSettings(db,{"agents.day-dollars":0});
            const moving=(await api("runs",201,{item:handoff})).run;
            const path2="runs/"+moving.id;
            await until(()=>Bun.file(join(home,"args-"+moving.id)).exists());
            const moved=await api(path2+"/move",200,{});
            expect(moved.moved).toBe(1);
            expect(moved.status).toBe("stopped");
            expect(moved.desktop).toBe("claude://resume?session="+moving.session);
            await api(path2+"/desktop",200,{});
            await until(()=>Bun.file(join(home,"opened")).exists());
            expect(await Bun.file(join(home,"opened")).text()).toBe(moved.desktop);
            updateSettings(db,{"agents.command":interactive});
            const conversation=await api(path1+"/tell",201,{message:"Resume this"});
            expect(conversation.continued).toBeTrue();
            expect(conversation.run.live).toBe("ask,tell");
            await until(()=>Bun.file(join(home,"args-"+conversation.run.id)).exists());
            const active="runs/"+conversation.run.id;
            await api(active+"/tell",200,{message:"Follow up"});
            await until(async()=> !!(await api(active)).ended_at);
            expect((await Bun.file(join(home,"message-"+conversation.run.id)).json()).message.content).toBe("Follow up");
        });
    } finally {
        db.close();
        rmSync(home,{recursive:true,force:true});
    }
},40000);

native("answer and send starts the released task exactly once and undo flags a running task for review",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-send-"));
    const path=join(home,"workbench.db");
    const mock=join(home,"mock-agent");
    writeFileSync(mock,'#!/bin/sh\nprintf "%s\\n" "$WB_TITLE" >> "$HOME/start-log"\nsleep 1\n',{mode:0o700});
    const db=open(path);
    addProject(db,{slug:"demo",name:"Demo",path:home});
    updateSettings(db,{"agents.kind":"claude","agents.on":true,"agents.command":mock,"agents.unblocked":"send"});
    const allowed=[createHash("sha256").update(mock).digest("hex")];
    writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed,denied:[]}),{mode:0o600});
    try {
        const waiting=addItem(db,{project:"demo",title:"Build the export",status:"waiting"});
        const question=addItem(db,{project:"demo",title:"Which format?",kind:"decision",options:["PDF","PNG"]});
        db.run("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)",[waiting,question]);
        await fixture(home,path,async(api,until)=>{
            await api("runs",400,{item:question,answer:"PNG",shortcut:true});
            expect((await api("items/"+question)).answer).toBe("");
            const sent=await api("runs",201,{item:question,answer:"PNG"});
            expect(sent.item.id).toBe(question);
            expect(sent.run.item_id).toBe(waiting);
            expect((await api("items/"+question)).status).toBe("done");
            expect(await api("runs?item="+question)).toHaveLength(0);
            expect(db.query("SELECT state FROM resume_requests WHERE item_id=?").get(waiting)).toEqual({state:"claimed"});
            await api("items/"+question+"/reopen",200,{});
            expect(await api("items/"+waiting)).toMatchObject({needs_review:1,waiting_on:1});
            expect((await api("items/"+question+"/answer",200,{answer:"PDF"})).status).toBe("done");
            expect(await api("items/"+waiting)).toMatchObject({needs_review:0,waiting_on:0});
            await until(async()=> !!(await api("runs/"+sent.run.id)).ended_at);
            expect(await api("runs?item="+waiting)).toHaveLength(1);
            expect(await Bun.file(join(home,"start-log")).text()).toBe("Build the export\n");
        });
    } finally {db.close(); rmSync(home,{recursive:true,force:true});}
},15000);

native("autopilot consent stays with the approved board and unblocked work is sent once",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-automatic-"));
    const path=join(home,"workbench.db");
    const mock=join(home,"mock-agent");
    writeFileSync(mock,'#!/bin/sh\nprintf "%s\\n" "$WB_TITLE" >> "$HOME/start-log"\n',{mode:0o700});
    const db=open(path);
    addProject(db,{slug:"demo",name:"Demo",path:home});
    updateSettings(db,{"agents.kind":"claude","agents.on":true,"agents.command":mock,"agents.unblocked":"send"});
    db.run("UPDATE projects SET autopilot=1 WHERE slug='demo'");
    const allowed=[createHash("sha256").update(mock).digest("hex")];
    writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed,denied:[]}),{mode:0o600});
    try {
        await fixture(home,path,async(api,until)=>{
            expect((await api("autopilot"))[0].why).toContain("locally");
            await api("projects/demo/autopilot",200,{on:true},"PUT");
        });
        // The CLI rewrites this file when local command approvals change.
        writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed,denied:[]}),{mode:0o600});
        const automatic=addItem(db,{project:"demo",title:"Autopilot after restart"});
        await fixture(home,path,async(api,until)=>{
            await until(async()=> !!(await api("runs?item="+automatic))[0]?.ended_at);
            expect((await api("runs?item="+automatic))[0]?.started_from).toBe("autopilot");
            await api("projects/demo/autopilot",200,{on:false},"PUT");
            const waiting=addItem(db,{project:"demo",title:"Unblocked",status:"waiting"});
            const changed=addItem(db,{project:"demo",title:"Needs approval",status:"waiting"});
            const noteOnly=addItem(db,{project:"demo",title:"A note is not a request"});
            const question=addItem(db,{project:"demo",title:"Choose a colour",kind:"decision",options:["Red","Blue"]});
            db.run("UPDATE items SET member_touched='member' WHERE id=?",[changed]);
            db.run("INSERT INTO notes(item_id,author,text) VALUES(?,'workbench','Unblocked: test')",[noteOnly]);
            for(const id of [waiting,changed])
                db.run("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)",[id,question]);
            expect((await api("items/"+question+"/answer",200,{answer:"Blue"})).status).toBe("done");
            await until(async()=> !!(await api("runs?item="+waiting))[0]?.ended_at);
            const runs=await api("runs?item="+waiting);
            expect(runs).toHaveLength(1);
            expect(runs[0]?.started_from).toBe("unblocked");
            expect(await api("runs?item="+changed)).toHaveLength(0);
            expect(await api("runs?item="+question)).toHaveLength(0);
            expect(await api("runs?item="+noteOnly)).toHaveLength(0);
            expect(db.query("SELECT state,auto FROM resume_requests WHERE item_id=?").get(waiting)).toEqual({state:"claimed",auto:1});
            expect(await Bun.file(join(home,"start-log")).text()).toBe("Autopilot after restart\nUnblocked\n");
        });
    } finally {
        db.close();
        rmSync(home,{recursive:true,force:true});
    }
},30000);

native("quiet assignments, live runs, interrupted work and blockers stay distinct",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-quiet-"));
    const path=join(home,"workbench.db");
    const db=open(path);
    try {
        addProject(db,{slug:"demo",name:"Demo",path:home});
        const item=(title:string,status:"doing"|"waiting"|"todo"="doing")=>addItem(db,{project:"demo",title,status,owner:"agent"});
        for (const age of ["-1 minute","-6 minutes","-23 hours","-25 hours"]) {
            const id=item(age);
            db.query("UPDATE items SET updated_at=datetime('now',?), alive_at=datetime('now',?) WHERE id=?").run(age,age,id);
            db.query("UPDATE notes SET at=datetime('now',?) WHERE item_id=?").run(age,id);
        }
        const blocked=item("Blocked","waiting"), ask=addItem(db,{project:"demo",title:"Try the update",kind:"check",owner:"kostas"});
        db.query("INSERT INTO item_links(item_id,blocker_id) VALUES(?,?)").run(blocked,ask);
        item("Waiting","waiting");
        const unfinished=item("Unfinished","todo");
        db.query("INSERT INTO runs (item_id,project,status,ended_at,incomplete) VALUES (?,'demo','done',datetime('now'),1)").run(unfinished);
        await fixture(home,path,async(api)=>{
            const data=await api("agents");
            expect(data.counts).toMatchObject({running:1,quiet:2,stuck:2,waits_on_you:1,blocked:1});
            expect(data.running[0].item.title).toBe("-1 minute");
            expect(data.quiet.map((x:any)=>x.item.title).sort()).toEqual(["-23 hours","-6 minutes"]);
            expect(data.stuck.map((x:any)=>x.reason).sort()).toEqual(["incomplete","no-sign-of-life"]);
            expect(data.waits_on_you[0].blocker.id).toBe(ask);
        });
    } finally {
        db.close();
        rmSync(home,{recursive:true,force:true});
    }
});

native("Codex uses Astra by default and resumes UUID threads without Claude Desktop",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-codex-"));
    const path=join(home,"workbench.db");
    const db=open(path);
    const session=crypto.randomUUID();
    const command=join(home,"wb")+" codex -w";
    writeFileSync(join(home,"wb"),`#!/bin/sh
test "$1" = codex || exit 1
echo '{"type":"system","subtype":"init","session_id":"${session}"}'
echo '{"type":"result","subtype":"success","result":"Finished"}'
`,{mode:0o700});
    addProject(db,{slug:"demo",name:"Demo",path:home});
    const item=addItem(db,{project:"demo",title:"Codex task"});
    updateSettings(db,{"agents.on":true,"agents.codex-command":command,"agents.mode":"plan"});
    const allowed=[createHash("sha256").update(command).digest("hex")];
    writeFileSync(path+".helper.json",JSON.stringify({asked:{},allowed,denied:[]}),{mode:0o600});
    try {
        await fixture(home,path,async(api,until)=>{
            const info=await api("runs");
            expect(info.kind).toBe("codex");
            expect(info.starts.board.model).toBe("gpt-6.3-astra");
            const {run}=await api("runs",201,{item});
            expect(run.command).toBe(join(home,"wb")+" codex --model gpt-6.3-astra -w");
            await until(async()=>!!(await api("runs/"+run.id)).ended_at);
            const first=await api("runs/"+run.id);
            expect(first.session).toBe(session);
            expect(first.desktop).toBe("");
            await api("runs/"+run.id+"/desktop",400,{});
            updateSettings(db,{"agents.kind":"claude"});
            await api("runs/"+run.id+"/continue",201,{message:"More"});
            const next=(await api("runs?item="+item))[0];
            expect(next.provider).toBe("codex");
            expect(next.command).toContain('codex --model gpt-6.3-astra --resume "$WB_RESUME"');
            await until(async()=>!!(await api("runs/"+next.id)).ended_at);
        });
    } finally { db.close(); rmSync(home,{recursive:true,force:true}); }
});
