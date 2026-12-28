// Completely isolated device, test credentials, private folders and a
// simulated cloud. Deliberately omit credentials and settings from the parent.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function until<T>(check: () => T, name: string) {
    for (let i=0;i<350;i++) {
        const value = check();
        if (value) return value;
        await Bun.sleep(20);
    }
    throw Error("No " + name);
}
export async function fixture(dist: string, poll = false) {
    const home = mkdtempSync(join(tmpdir(), "companion-"));
    const db = join(home, "board.db");
    const dir = join(home,"Projects","Δοκιμή");
    mkdirSync(dir, {recursive:true});
    const project = { slug:"demo", name:"Δοκιμή", path:dir };
    const projects = [project];
    const pending: unknown[] = [], messages: any[] = [];
    let socket: {send: (body: string) => unknown, close: () => void} | null = null;
    let denied = 0, connections = 0;
    const cloud = Bun.serve({
        hostname:"127.0.0.1",port:0,
        async fetch(req, server) {
            if (req.headers.get("authorization") !== "Bearer test-only") {
                denied++;
                return new Response(null,{status:401});
            }
            switch (new URL(req.url).pathname) {
                case "/api/projects": return Response.json(projects);
                case "/api/settings": return Response.json({});
                case "/api/trackers": return Response.json([]);
                case "/api/helper/ws":
                    if (!poll && server.upgrade(req)) return;
                    return new Response(null,{status:503});
                case "/api/helper/poll": {
                    const {hello} = await req.json() as any;
                    messages.push(hello);
                    await Bun.sleep(50);
                    return Response.json({msgs:pending.splice(0)});
                }
                case "/api/helper/call":
                    messages.push(...(await req.json() as any).msgs);
                    return Response.json({msgs:[]});
            }
            return new Response(null,{status:404});
        },
        websocket:{
            open(ws) { connections++; socket=ws; },
            message(ws,body) {
                if (body==="ping") return void ws.send("pong");
                messages.push(JSON.parse(String(body)));
            },
            close(ws){ if (socket===ws) socket=null; }
        }
    });
    const origin=cloud.url.origin;
    writeFileSync(db+".sync.json",JSON.stringify({url:origin,token:"test-only",device:"local"}));
    const dummy=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
    const port=String(dummy.port);
    await dummy.stop(true);
    const env={ HOME:home, XDG_RUNTIME_DIR:home, WB_RUNS_DIR:join(home,"runs"), PATH:"/usr/bin:/bin", WB_DB:db, WB_PORT:port, LANG:"C.UTF-8",
        WB_BROWSER_SOCKET:join(home,"socket"), WB_HELPER_ASK:"0", WB_RUNS_SCOPE:"0",
        CLAUDE_CONFIG_DIR:join(home,".claude"), CODEX_HOME:join(home,".codex") };
    const child=Bun.spawn([join(dist,poll?"helper":"gateway"),...(poll?[]:["--live"])],
        {env,stdin:"pipe",stdout:"pipe",stderr:"inherit"});
    let id=0;
    async function job(kind:string,payload:unknown={projects}) {
        const msg={t:"job",kind,id:++id,payload};
        if (socket) socket.send(JSON.stringify(msg));
        else pending.push(msg);
        return until(()=>messages.find(m=>m.t==="done" && m.id===msg.id),kind);
    }
    function git(...argv:string[]) {
        const res=Bun.spawnSync(["/usr/bin/git",...argv],{env,cwd:dir});
        if (!res.success) throw Error(res.stderr.toString());
    }
    return {
        env,dir,project,projects,db,origin,child,job,git,
        ping:async()=> await (await fetch("http://127.0.0.1:"+port+"/api/ping")).json() as any,
        async reconnect(){
            const before=connections;
            socket?.close();
            await until(()=>socket && connections>before,"WebSocket reconnect");
        },
        hello:()=>until(()=>messages.find(m=>m.t==="hello"),"hello"),
        async close(){
            child.stdin.end();
            if (child.exitCode===null) child.kill();
            await child.exited;
            await cloud.stop(true);
            rmSync(home,{recursive:true,force:true});
            if (denied) throw Error("Unexpected request without the test credential");
        }
    };
}
