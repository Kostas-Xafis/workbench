// Exercise both packaged services against a loopback-only device endpoint.
// No personal profile, inherited command approvals, CLI credentials or real agents.
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { fixture, until } from "./fixture";
import { join } from "node:path";

const dist = process.env.WB_BROWSER_DIST;
const native = dist ? test : test.skip;
const ref = "a3bz";

native("paired gateway launches the Blood helper and serves local jobs over a device WebSocket", async()=>{
    const f=await fixture(dist!);
    const {dir,git,project,projects,job}=f;
    try {
        expect(await f.hello()).toMatchObject({folders:[dir],found:[{folder:dir,slug:"demo",how:"same"}]});
        const ping=await f.ping();
        expect(ping).toMatchObject({app:"workbench",moved:f.origin,helper:true});
        expect(readlinkSync("/proc/"+ping.pid+"/exe")).toBe(join(dist!,"helper"));
        await f.reconnect();
        expect((await job("constructor")).error).toContain("Unknown");
        git("init","-b","main");
        git("config","user.name","Test");
        git("config","user.email","test@example.invalid");
        writeFileSync(join(dir,"logo.svg"),"<svg/>");
        git("add","."); git("commit","-m","Initial");
        git("switch","-c","feature");
        writeFileSync(join(dir,"test"),"hello\n");
        git("add","."); git("commit","-m","Δοκιμή [wb-"+ref+"]");
        expect((await job("projects",{paths:[dir]})).ok[dir].agents.state).toBe("none");
        expect((await job("folders")).ok).toEqual([]);
        expect((await job("logo",{project})).ok).toMatchObject({type:"image/svg+xml"});
        expect((await job("git")).ok[0]).toMatchObject({ok:true,branch:"feature",base:"main",unmerged:[{name:"feature",ahead:1}]});
        expect((await job("code")).ok[ref].commits[0].subject).toContain("Δοκιμή");
        expect((await job("ghruns")).ok[0]).toMatchObject({project:"demo",runs:[]});
        expect((await job("diffstat",{project,branch:"feature"})).ok).toMatchObject({added:1,files:[{path:"test",added:1,removed:0}]});
        expect((await job("diffstat",{project,branch:"--help"})).error).toBeString();
        const ask={projects:[{...project,want:[{ref,branch:"feature"}],own:["feature"]}]};
        expect((await job("landing",ask)).ok[0].items[0]).toMatchObject({where:"local",ahead:1,files:1,landed:null,clean:true});
        git("switch","main"); git("merge","--ff-only","feature");
        expect((await job("landing",ask)).ok[0].items[0].landed).toMatchObject({by:"branch",into:"main"});
        const revision=(await job("git")).ok[0].tips.feature;
        expect(revision).toMatch(/^[a-f0-9]{40,64}$/);
        git("branch","-d","feature");
        expect((await job("landing",ask)).ok[0].items[0].landed).toBeNull();
        const proof={projects:[{...project,want:[{ref,branch:"feature",revision}]}]};
        expect((await job("landing",proof)).ok[0].items[0]).toMatchObject({verifiedRevision:revision,landed:{by:"ref",into:"main"}});
        expect((await job("tell",{id:123,text:"Καλημέρα"})).ok).toBe("gone");
        expect((await job("git",{projects})).ok[0].dirty).toEqual([]);
    } finally { await f.close(); }
},25000);

native("socket refusal falls back to polling, usage matches the server, unpair ends the helper",async()=>{
    const f=await fixture(dist!,true);
    try {
        expect((await f.hello()).caps).toContain("ghruns");
        const claude=join(f.env.CLAUDE_CONFIG_DIR,"projects","demo"), codex=join(f.env.CODEX_HOME,"sessions");
        mkdirSync(claude,{recursive:true}); mkdirSync(codex,{recursive:true});
        const file=join(claude,"test.jsonl"), timestamp="2026-03-04T15:40:00.000Z";
        const row=(n:number)=>JSON.stringify({type:"assistant",gitBranch:"main",sessionId:"alpha",timestamp,cwd:f.dir,
            message:{id:"msg",model:"claude-sonnet-4-5",usage:{input_tokens:1000,output_tokens:n}}});
        writeFileSync(file,row(10)+"\n"+row(100));
        writeFileSync(join(codex,"rollout-demo.jsonl"),[
            {type:"session_meta",payload:{id:"beta",cwd:f.dir,model:"gpt-5.4",timestamp}},
            {type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{input_tokens:300000,cached_input_tokens:100,output_tokens:500,total_tokens:300500}}}}
        ].map(x=>JSON.stringify({...x,timestamp})).join("\n")+"\n");
        const scan=async()=> (await f.job("usage",{projects:f.projects,fresh:true})).ok;
        expect((await scan()).rows[0][11]).toBe(10);
        appendFileSync(file,"\n");
        const oracle=Bun.spawnSync([process.execPath,"-e",
            'import {usageData,sessionsCost} from "./src/usage"; console.log(JSON.stringify([await usageData(JSON.parse(process.env.PROJECTS)),Object.fromEntries(await sessionsCost(["alpha","beta"]))]))'],
            {env:{...f.env,PROJECTS:JSON.stringify(f.projects),WB_USAGE_HELPER:"0"}});
        if (!oracle.success) throw Error(oracle.stderr.toString());
        const [usage,costs]=JSON.parse(oracle.stdout.toString());
        expect(usage.rows).toHaveLength(2);
        expect({...await scan(),generated:0}).toEqual({...usage,generated:0});
        expect((await f.job("costs",{sessions:["alpha","beta"],since:0})).ok).toEqual(costs);
        writeFileSync(file,"\uFEFF"+row(4)+"\n");
        expect((await scan()).rows.some((x:number[])=>x[11]===4)).toBe(true);
        unlinkSync(f.db+".sync.json");
        await until(()=>f.child.exitCode!==null,"unpair");
        expect(f.child.exitCode).toBe(75);
    } finally { await f.close(); }
},25000);
