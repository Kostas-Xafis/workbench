// Transport for the shared MCP contract tests. Keep all assertions in the
// upstream suite and send its actual client address through the fixture.
import { afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

const work=process.env.WB_MCP_FIXTURE!;
const home=mkdtempSync(join(work,"mcp."));
const path=join(home,"demo.db");
const app=spawn(join(work,"local-server"),["--demo"],{
    cwd:home,stdio:["pipe","pipe","inherit"],
    env:{HOME:home,WB_DB:path,WB_PORT:"0",PATH:"/nonexistent",XDG_RUNTIME_DIR:home},
});
const closed=once(app,"close");
const lines=createInterface({input:app.stdout})[Symbol.asyncIterator]();
const first=await lines.next();
if(first.done || JSON.parse(first.value).t!=="ready") throw Error("No board");
const db=new Database(path);
db.run("INSERT INTO projects(slug,name,path) VALUES ('demo','Demo','')");
export const freshDb=()=>db;
let id=0;
export async function mcpHttp(req:Request,_db:Database,options:{loopback:boolean}) {
    app.stdin.write(JSON.stringify({
        t:"request",id:++id,url:req.url,method:req.method,
        ip:options.loopback?"127.0.0.1":"192.0.2.31",
        headers:[...req.headers],body:Buffer.from(await req.arrayBuffer()).toString("base64"),
    })+"\n");
    const line=await lines.next();
    if(line.done) throw Error("No reply");
    const reply=JSON.parse(line.value);
    if(reply.id!==id) throw Error("Unexpected exchange");
    return new Response(reply.body?Buffer.from(reply.body,"base64"):null,{status:reply.status,headers:reply.headers});
}
afterAll(async()=>{db.close();app.stdin.end();await closed;rmSync(home,{recursive:true,force:true});});
