import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Database } from "./sqlite";
import { addItem, backup, compactDb, createSchema, DB_PATH, getItem, open, snapshotOf, type Db } from "../../../src/db";
import { addImage, imageData } from "../../../src/images";
import { exportLines } from "../../../src/export";

const home = process.env.WB_STORAGE_TEST;
assert(home && home === process.env.HOME);
if (process.env.WB_STORAGE_INVALID==="1") {
    assert([join(home,"other.db"),join(home,"broken.db")].includes(DB_PATH));
    assert.throws(()=>open(),/not a readable Workbench database/);
    process.exit(0);
}
assert.equal(DB_PATH,join(home,"board.db"));
assert.throws(()=>new Database(join(home,"elsewhere.db"),{create:true}));
assert(!existsSync(join(home,"elsewhere.db")));

const db = new Database(DB_PATH,{create:true,strict:true});
const board = db as unknown as Db;
assert.deepEqual(db.query("PRAGMA journal_mode").values(),[["wal"]]);
assert.equal(db.query("PRAGMA foreign_keys").get()?.foreign_keys,1);
assert.equal(db.query("PRAGMA busy_timeout").get()?.timeout,5000);
assert.throws(()=>db.migrate(()=>{
    createSchema(board);
    throw Error("simulated failure");
}),/simulated failure/);
assert(!db.query("PRAGMA table_info(projects)").all().some(c=>c.name==="remote"));
const recovery = db.migrate(()=>createSchema(board));
assert(recovery && (statSync(recovery).mode & 0o777)===0o600);
assert.equal(db.migrate(()=>createSchema(board)),null);
assert.equal(getItem(board,1)?.title,"Existing item");

const q = db.prepare("SELECT $text AS t, $num + $num AS n, $empty AS e, $none AS nul, $bool AS ok");
const args = {text:"\0é\n' / 🎨",num:1.75,empty:Buffer.alloc(0),none:null,bool:true};
assert.deepEqual(q.values(args),[[args.text,3.5,args.empty,null,1]]);
assert.throws(()=>q.all({text:"missing values"}));
assert.deepEqual(q.get(args),{t:args.text,n:3.5,e:args.empty,nul:null,ok:1});
const types = db.query("SELECT typeof(?), ?");
for (const n of [0,42,Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER])
    assert.deepEqual(types.values(n,n),[["integer",n]]);
for (const n of [-0,1.25,2**53,1e20,Infinity,-Infinity])
    assert.deepEqual(types.values(n,n),[["real",n]]);
assert.deepEqual(types.values(42n,42n),[["integer",42]]);
assert.deepEqual(types.values(NaN,undefined),[["null",null]]);
assert.throws(()=>db.query("SELECT ?").get());
assert.throws(()=>db.query("SELECT 1; SELECT 2").all());
assert.equal(db.query("SELECT 1 WHERE FALSE").get(),null);
assert.throws(()=>db.query("INSERT INTO notes(item_id,text) VALUES(?,?)").run(-1,"invalid"),/foreign key/i);

const writer = open();
const snapshot = snapshotOf(board);
assert(snapshot);
assert.equal((snapshot.query("SELECT COUNT(*) AS n FROM items").get() as {n:number}).n,1);
const stamp = db.query("PRAGMA data_version").get()?.data_version;
const id = addItem(writer,{project:"demo",title:"Καλημέρα 🌐"});
assert.equal(id,2);
assert.notEqual(db.query("PRAGMA data_version").get()?.data_version,stamp);
assert.equal(getItem(snapshot,id),undefined);
assert.throws(()=>snapshot.run("DELETE FROM items"));
snapshot.close();
writer.close();

const rename = db.query("UPDATE items SET title=? WHERE id=?");
db.transaction(()=>{
    assert.equal(rename.run("intermediate",id).changes,1);
    assert.throws(()=>db.transaction(()=>{
        rename.run("rolled back",id);
        throw Error("inner");
    }).immediate(),/inner/);
    assert.equal(getItem(board,id)?.title,"intermediate");
    rename.run("Καλημέρα 🌐",id);
})();
const bytes=Buffer.alloc(320_000);
for (let i=0;i<bytes.length;i++) bytes[i]=i%256;
const photo=addImage(board,id,{data:bytes,type:"image/png",width:100,height:800},"Sample");
assert.deepEqual(imageData(board,photo)?.data,bytes);
assert([...exportLines(board)].some(line=>line.includes("Καλημέρα")));
assert(backup(board).startsWith(process.env.WB_BACKUPS!));
compactDb(board);
db.run("BEGIN IMMEDIATE");
rename.run("uncommitted",id);
// The harness disconnects here. No explicit rollback or close.
