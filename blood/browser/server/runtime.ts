// Narrow adapters for calls made by the unmodified board modules. The main
// server and SQLite connection live in local-server, outside this worker.
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawn as launch, spawnSync as run } from "node:child_process";
import { Readable } from "node:stream";
import { delimiter, join } from "node:path";
import { cacheKey } from "./cache-key";
import { Image, serve } from "./media";

type IO = "ignore"|"pipe"|"inherit";
type Options = { cwd?:string, env?:NodeJS.ProcessEnv, stdin?:IO|Uint8Array, stdout?:IO, stderr?:IO };

function which(tool:string, {PATH=process.env.PATH ?? ""}={}) {
    for (const dir of PATH.split(delimiter)) {
        const path=tool.includes("/") ? tool : join(dir,tool);
        try {
            accessSync(path,constants.X_OK);
            if (statSync(path).isFile()) return path;
        } catch { /* try the next directory */ }
    }
    return null;
}

function spawn([exe,...args]:string[],options:Options={}) {
    const {cwd,env,stdin="ignore",stdout="pipe",stderr="inherit"}=options;
    const pipe = typeof stdin !== "string";
    const p = launch(exe,args,{cwd,env,stdio:[pipe?"pipe":stdin,stdout,stderr]});
    const exited = new Promise<number>(resolve=>{
        p.once("error",()=>resolve(127));
        p.once("exit",code=>resolve(code ?? 1));
    });
    if (pipe && p.stdin) {
        p.stdin.on("error",()=>{}); // Early exit is reported by the child status.
        p.stdin.end(stdin);
    }
    return {
        pid:p.pid, exited, kill:(signal?:NodeJS.Signals)=>p.kill(signal),
        stdout:p.stdout && Readable.toWeb(p.stdout),
        stderr:p.stderr && Readable.toWeb(p.stderr),
    };
}

// Fetch consumes the stream directly for backups, avoiding a full-file copy.
class BoardFile extends Blob {
    constructor(readonly path:string) { super(); }
    get size() { return statSync(this.path).size; }
    async exists() { try { return statSync(this.path).isFile(); } catch { return false; } }
    stream() { return Readable.toWeb(createReadStream(this.path)) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>; }
    async text() { return readFile(this.path,"utf8"); }
    async json() { return JSON.parse(await this.text()); }
    async bytes() { return Uint8Array.from(await readFile(this.path)); }
    async arrayBuffer() { return Uint8Array.from(await this.bytes()).buffer; }
}

const runtime = {
    version: "Blood desktop",
    spawn, which, Image, serve,
    hash:cacheKey,
    file:(path:string)=>new BoardFile(path),
    gc:()=>globalThis.gc?.(),
    sleep:(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)),
    spawnSync([exe,...args]:string[],options:Options={}) {
        const {cwd,env,stdin="ignore",stdout="pipe",stderr="pipe"}=options;
        return run(exe,args,{cwd,env,stdio:[typeof stdin==="string"?stdin:"ignore",stdout,stderr]});
    },
};
Object.assign(globalThis,{Bun:runtime});
