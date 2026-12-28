import { createInterface } from "node:readline";
import { once } from "node:events";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
const binaryPath=process.env.WB_TEST_HTTP;
const transportTest=binaryPath ? test : test.skip;

transportTest("native listener preserves HTTP, streaming and authorized live updates",async()=>{
    const host=spawn(binaryPath!,[], {stdio:["pipe","pipe","inherit"]});
    const exited=once(host,"close");
    const lines=createInterface({input:host.stdout})[Symbol.asyncIterator]();
    const send=(event:any)=>host.stdin.write(JSON.stringify(event)+"\n");
    const next=async () => {
        const {value,done}=await lines.next();
        if (done) throw Error("No control message");
        return JSON.parse(value);
    };
    const port=await next(),base="http://127.0.0.1:"+port;

    const response=(id:number,status:number,body="",headers:string[][]=[])=>send({t:"response",id,status,headers,body});
    const path="/api/hello%20world?x=a%2Bb%25&y=%2F";
    try {
        const binary=Buffer.alloc(50000,16);
        binary[0]=0;
        binary[42]=255;
        const pending=fetch(base+path,{method:"PATCH",headers:{"x-forwarded-for":"192.0.2.1","x-vault-auth":"test","content-type":"application/octet-stream"},body:binary});
        const req=await next();

        assert.equal(req.url,base+path);
        assert.equal(req.ip,"127.0.0.1");
        assert.equal(req.method,"PATCH");
        assert.equal(req.body,binary.toString("base64"));
        const h=new Headers(req.headers);
        assert.equal(h.get("host"),"127.0.0.1:"+port);
        assert.equal(h.get("x-vault-auth"),"test");
        response(req.id,201,req.body,[["Content-Type","application/octet-stream"],["ETag","bar"],["Set-Cookie","foo=1"],["Set-Cookie","bar=2"]]);
        const created=await pending;
        assert.equal(created.status,201);
        assert.equal(created.headers.get("ETag"),"bar");
        assert.equal(created.headers.getSetCookie().length,2);
        assert.equal(Buffer.compare(binary,Buffer.from(await created.arrayBuffer())),0);
        for (const [method,status] of [["HEAD",200],["GET",304],["DELETE",204]] as const) {
            const waiter=fetch(base,{method});
            const req=await next();
            assert.equal(req.method,method);
            response(req.id,status,"YWJjZA==",[["content-length","4"]]);
            const r=await waiter;
            assert.equal(r.status,status);
            if (method==="HEAD") assert.equal(r.headers.get("content-length"),"4");
            assert.equal(await r.text(),"");
        }
        const exportClient=fetch(base+"/api/data/export");
        const x=await next();
        send({t:"stream",id:x.id,status:200,headers:[["Content-Type","application/zip"],["Content-Disposition","attachment; filename=test.zip"]]});
        const chunk=Buffer.alloc(65536,126);
        for(let i=0;i<32;i++) {
            assert.deepEqual(await next(),{t:"pull",id:x.id});
            send({t:"chunk",id:x.id,body:chunk.toString("base64")});
        }
        assert.deepEqual(await next(),{t:"pull",id:x.id});
        send({t:"end",id:x.id});
        const out=await exportClient;
        assert.equal(out.status,200);
        assert.equal(out.headers.get("content-type"),"application/zip");
        assert.deepEqual(Buffer.from(await out.arrayBuffer()),Buffer.alloc(65536*32,126));
        const responses = [0,1,2,3].map(n=>fetch(base+"/api/task/"+n));
        const reqs=[];
        while (reqs.length<4) reqs.push(await next());
        for(const req of reqs.reverse()) response(req.id,200,Buffer.from(req.url).toString("base64"));
        for(const [i,promise] of responses.entries()) assert.equal(await (await promise).text(),base+"/api/task/"+i);
        const rejected=new WebSocket(base.replace("http","ws")+"/api/live");
        rejected.onerror=()=>{};
        const denied=await next();
        assert.equal(denied.upgrade,true);
        const refused=new Promise(r=>rejected.onclose=r);
        response(denied.id,401);
        await refused;
        const ws=new WebSocket(base.replace("http","ws")+"/api/live");
        const ask=await next();
        assert.equal(ask.upgrade,true);
        const opened=new Promise(r=>ws.onopen=r);
        send({t:"upgrade",id:ask.id});
        await opened;
        assert.deepEqual(await next(),{t:"open",id:ask.id});
        const text=JSON.stringify({name:"Δοκιμή 🧑‍💻"});
        ws.send(text);
        assert.deepEqual(await next(),{t:"message",id:ask.id,text});
        const got=new Promise(r=>ws.onmessage=e=>r(e.data));
        send({t:"send",id:ask.id,text});
        assert.equal(await got,text);
        ws.close();
        assert.deepEqual(await next(),{t:"close",id:ask.id});
        const disallowed = await fetch(base+"/api/live", {
            headers: {Upgrade:"websocket",Connection:"Upgrade",Origin:"https://other.invalid",
                "Sec-WebSocket-Key":"dGhlIHNhbXBsZSBub25jZQ==","Sec-WebSocket-Version":"13"}
        });
        assert.equal(disallowed.status,403);
        const a=fetch(base);
        const last=await next();
        response(last.id,200);
        assert.equal((await a).status,200);
    } finally {
        host.stdin.end();
        assert.equal((await exited)[0],0);
    }
},12000);
