// Real HTTP requests against a new disposable board. The original driver
// independently checks the verifier and imports the native server's export.
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { open, vaultAuthOk } from "../../../src/db";
import { localTarget, importExport } from "../../../src/export";

const dist=process.env.WB_BROWSER_DIST;
const native=dist ? test : test.skip;

native("local vault setup, atomic rekey, history, data controls and native export round trip",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-data-"));
    const path=join(home,"demo.db");
    const app=spawn(join(dist!,"local-server"),["--demo"],{
        cwd:home,env:{HOME:home,WB_DB:path,WB_PORT:"0",LANG:"C.UTF-8",XDG_RUNTIME_DIR:home,PATH:"/usr/bin:/bin"},
        stdio:["pipe","pipe","inherit"],
    });
    const exited=once(app,"close");
    const auth="1".repeat(64),next="2".repeat(64);
    try {
        const [port]=await once(createInterface({input:app.stdout}),"line",{signal:AbortSignal.timeout(5000)});
        const origin="http://127.0.0.1:"+Number(port);
        async function api(endpoint:string,status=200,token=auth,body?:object,method=body?"POST":"GET") {
            const response=await fetch(origin+"/api/"+endpoint,{
                method,headers:{"x-vault-auth":token,"content-type":"application/json"},
                body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3500),
            });
            expect(response.status).toBe(status);
            return await response.json() as any;
        }
        expect(await api("vault")).toBeNull();
        const setup={auth,salt:"ABCDEFGHIJKLMNOP",iterations:120000};
        await api("vault",201,"",setup);
        await api("vault",400,"",setup);
        await api("secrets",401,"");
        await api("secrets",400,auth,{meta:"plaintext",value:"plaintext"});
        const a={project:"notes",meta:"AAA.BBB",value:"AAA.CCC"};
        const b={project:"notes",meta:"DDD.EEE",value:"DDD.FFF"};
        const {id}=await api("secrets",201,auth,a);
        const other=await api("secrets",201,auth,b);
        expect((await api("secrets"))[0]).not.toHaveProperty("value");
        const update={...setup,auth:next};
        await api("vault/rekey",400,auth,{...update,secrets:[{id,...b},{id,...a}]});
        expect(await api("secrets/"+id)).toEqual({value:a.value});
        await api("vault/rekey",200,auth,{...update,secrets:[{id,...b},{id:other.id,...a}]});
        await api("secrets",401,auth);
        expect(await api("secrets/"+id,200,next)).toEqual({value:b.value});
        const client=open(path);
        try {
            expect(vaultAuthOk(client,auth)).toBeFalse();
            expect(vaultAuthOk(client,next)).toBeTrue();
            client.run("INSERT INTO vault_access(what,secrets,outcome) VALUES('values','[1]','given')");
            client.run("INSERT INTO links(label,url,icon) VALUES('x','https://example.invalid/',?)",[Buffer.alloc(500000,25)]);
        } finally { client.close(); }
        expect((await api("vault/access",200,next))[0].secrets).toEqual([1]);
        await api("secrets/"+id,200,next,{value:a.value},"PATCH");
        await api("secrets/"+other.id,200,next,{},"DELETE");
        await api("data/tidy?keep.closed-items-days=2",400);
        const preview=await api("data/tidy?keep.closed-items-days=90");
        expect(preview.keep.closedItemsDays).toBe(90);
        const overview=await api("data");
        expect(overview.db.items.n).toBe(2);
        expect(overview.keep.closedItemsDays).toBe(0);
        const link="workbench-2000-01-01-000001.db";
        symlinkSync(path,join(home,"backups",link));
        await api("data/backups/"+link,404);
        const head=await fetch(origin+"/api/data/backups/"+overview.backups.list[0].name,{method:"HEAD"});
        expect(head.status).toBe(200);
        expect(await head.text()).toBe("");
        await api("data/tidy",200,"",{});
        await api("data/compact",200,"",{});
        const download=await fetch(origin+"/api/data/export");
        expect(download.status).toBe(200);
        const lines=(await download.text()).trim().split("\n");
        const restored=open(":memory:");
        try {
            const result=await importExport(lines,localTarget(restored),{schema:restored});
            expect(result.left).toEqual([]);
            expect(result.rows).not.toHaveProperty("devices");
            expect(result.rows.secrets).toBe(1);
            expect(vaultAuthOk(restored,next)).toBeTrue();
            expect(restored.query("SELECT length(icon) n FROM links").get()).toEqual({n:500000});
            expect(restored.query("PRAGMA foreign_key_check").all()).toEqual([]);
        } finally { restored.close(); }
    } finally {
        app.stdin.end();
        const cleanup=setTimeout(()=>app.kill("SIGKILL"),1500);
        const [code]=await exited;
        clearTimeout(cleanup);
        rmSync(home,{recursive:true,force:true});
        expect(code).toBe(0);
    }
},15000);
