// Synchronous subset of bun:sqlite used by the shared board functions.
// Only the Blood host owns SQLite handles. Its inherited socket is blocking
// and private, with exactly one request in flight (including for snapshots).
import { readSync, writeSync } from "node:fs";
import { Buffer } from "node:buffer";

const channel = 3;
const scratch = Buffer.allocUnsafe(64 * 1024);
let failed = false;

type Reply = { active?: boolean; error?: string; errno?: number; result?: unknown };
type Info = { changes: number; lastInsertRowid: number };
type Row = Record<string, unknown>;

function request(data: object): Reply {
    if (failed) throw Error("Storage channel already closed.");
    const wire = Buffer.from(JSON.stringify(data) + "\n");
    try {
        for (let offset=0;offset<wire.length;) {
            const n = writeSync(channel,wire,offset,wire.length-offset);
            if (!n) throw Error("Storage channel closed during write.");
            offset += n;
        }
        const chunks: Buffer[] = [];
        for (;;) {
            const n = readSync(channel,scratch,0,scratch.length,null);
            if (!n) throw Error("Storage channel closed during read.");
            if (scratch[n-1] !== 10) {
                chunks.push(Buffer.from(scratch.subarray(0,n)));
                continue;
            }
            const last = scratch.subarray(0,n-1);
            const json = (chunks.length ? Buffer.concat([...chunks,last]) : last).toString("utf8");
            if (!json.includes('"$binary":') && !json.includes('"$real":')) return JSON.parse(json);
            return JSON.parse(json,(_,v) => {
                if (v && typeof v.$binary === "string" && Object.keys(v).length===1) return Buffer.from(v.$binary,"base64");
                if (v && typeof v.$real === "string" && Object.keys(v).length===1) return Number(v.$real);
                return v;
            });
        }
    } catch (e) {
        failed = true; // Never let an interrupted exchange serve a later request.
        throw e;
    }
}

function cell(v: unknown) {
    if (ArrayBuffer.isView(v)) return {bytes:Buffer.from(v.buffer,v.byteOffset,v.byteLength).toString("base64")};
    if (v instanceof ArrayBuffer) return {bytes:Buffer.from(v).toString("base64")};
    if (v===undefined || Number.isNaN(v)) return null;
    // JSON normally loses the sign of -0 and encodes large integer Numbers
    // without a decimal point. Preserve SQLite's REAL type in both cases.
    if (typeof v === "number") {
        if (Object.is(v,-0)) return {real:"-0"};
        if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) return {real:String(v)};
    }
    if (typeof v === "bigint") return {integer:String(v)};
    return v;
}

function bindings(args: unknown[]) {
    const first = args[0];
    if (args.length===1 && first && typeof first==="object" && !(first instanceof ArrayBuffer) && !ArrayBuffer.isView(first)) {
        return Object.fromEntries(Object.entries(first).map(([k,v])=>[k,cell(v)]));
    }
    return args.map(cell);
}

export class Database {
    readonly filename: string;
    #id = 0;
    #active = false;
    #serial = 0;

    constructor(file: string, options: {create?: boolean; readonly?: boolean; strict?: boolean} = {}) {
        this.filename = file;
        this.#id = this.#call("open",{file,create:options.create!==false,readonly:!!options.readonly}) as number;
    }

    #call(op: string, data: object = {}) {
        if (!this.#id && op!=="open") throw Error("Database is closed.");
        const reply = request({op,db:this.#id,...data});
        this.#active = !!reply.active;
        if (reply.error) throw Object.assign(Error(reply.error),{errno:reply.errno});
        return reply.result;
    }

    close() {
        if (this.#id) this.#call("close");
        this.#id = 0;
    }

    get inTransaction() { return this.#active; }

    query(sql: string) {
        const invoke = (op:string, args:unknown[])=>this.#call(op,{sql,args:bindings(args)});
        return {
            get:(...args:unknown[])=>invoke("get",args) as Row | null,
            all:(...args:unknown[])=>invoke("all",args) as Row[],
            values:(...args:unknown[])=>invoke("values",args) as unknown[][],
            run:(...args:unknown[])=>invoke("run",args) as Info
        };
    }

    prepare(sql: string) { return this.query(sql); }

    run(sql: string, ...args: unknown[]) {
        return args.length ? this.query(sql).run(...args) : this.#call("exec",{sql}) as Info;
    }

    exec(sql: string) { return this.run(sql); }

    transaction<A extends unknown[],T>(fn:(...args:A)=>T) {
        const wrap = (mode:string)=>(...args:A):T=>{
            const nested = this.inTransaction;
            const label = "board_" + (++this.#serial);
            this.run(nested ? "SAVEPOINT "+label : "BEGIN "+mode);
            try {
                const value = fn(...args);
                if (value instanceof Promise) throw Error("A database transaction must be synchronous.");
                this.run(nested ? "RELEASE "+label : "COMMIT");
                return value;
            } catch (e) {
                if (this.inTransaction) this.run(nested ? "ROLLBACK TO "+label+"; RELEASE "+label : "ROLLBACK");
                throw e;
            }
        };
        const deferred = wrap("DEFERRED");
        return Object.assign(deferred,{deferred,immediate:wrap("IMMEDIATE"),exclusive:wrap("EXCLUSIVE")});
    }

    // Blood keeps the writer lock through the schema callback, makes the
    // recovery copy when necessary and commits only after verification.
    migrate(fn:()=>void) {
        this.#call("beginMigration");
        try {
            fn();
            return this.#call("applyMigration") as string|null;
        } catch (e) {
            if (this.inTransaction) this.run("ROLLBACK");
            throw e;
        }
    }
}
