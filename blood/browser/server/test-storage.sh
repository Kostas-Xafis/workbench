#!/bin/sh
set -eu
cd "$(dirname "$0")"
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
export HOME="$home" WB_DB="$home/board.db" WB_BACKUPS="$home/board's backups"
export XDG_RUNTIME_DIR="$home" WB_STORAGE_TEST="$home"
unset NODE_OPTIONS BUN_OPTIONS WB_STORAGE_INVALID

# Target node so the bundler resolves bun:sqlite through our adapter.
build_storage_test() {
    WB_SUITE="$1" bun -e '
    const suite=process.env.WB_SUITE;
    let aliased=false;
    const result = await Bun.build({
        target:"node", external:["bun:test","bun"], format:suite?"esm":"cjs", throw:true,
        entrypoints:[suite?"../../../test/"+suite+".test.ts":"./storage-check.ts"],
        plugins:[{name:"storage-suite", setup(b){
            b.onResolve({filter:/^bun:sqlite$/},()=>{
                aliased=true;
                return {path:process.cwd()+"/sqlite.ts"};
            });
        }}]
    });
    const code = await result.outputs[0].text();
    if (!aliased || result.outputs.length!==1 || code.includes("bun:sqlite"))
        throw Error("The shared tests must use the desktop SQL adapter.");
    await Bun.write(process.env.HOME+(suite?"/fixture.test.js":"/storage-check.cjs"),code);'
}
build_storage_test ""
sh fixtures/build.sh "$home/check"

# Start from an actual board written by the previous runtime, with a pre-upgrade
# schema (remove a recent column) and an item that has to survive the migration.
bun -e '
import { open, addProject, addItem } from "../../../src/db";
const db = open();
addProject(db,{slug:"demo",name:"Demo",path:process.env.HOME});
addItem(db,{project:"demo",title:"Existing item"});
db.run("ALTER TABLE projects DROP COLUMN remote");
db.close();'
"$home/check" "$home/storage-check.cjs"

# Verify both backups independently using the original SQLite driver. Reopen
# the migrated file with it too, including after an uncommitted disconnect.
bun -e '
import { Database } from "bun:sqlite";
import { open, listBackups, getItem } from "../../../src/db";
import { readdirSync, copyFileSync } from "node:fs";
import assert from "node:assert/strict";
const dir=process.env.HOME;
const recovery=readdirSync(dir).filter(n=>n.startsWith("board.db.before-upgrade-"));
assert.equal(recovery.length,1);
const old=new Database(dir+"/"+recovery[0],{readonly:true});
assert.equal(old.query("SELECT title FROM items").get().title,"Existing item");
assert(!old.query("PRAGMA table_info(projects)").all().some(col=>col.name==="remote"));
old.close();
const saved=listBackups();
assert.equal(saved.length,1);
copyFileSync(saved[0].file,dir+"/restored.db");
for(const file of [process.env.WB_DB,dir+"/restored.db"]){
    const db=open(file);
    assert.equal(getItem(db,1).title,"Existing item");
    assert.equal(getItem(db,2).title,"Καλημέρα 🌐");
    assert.equal(db.query("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(db.query("PRAGMA foreign_key_check").all(),[]);
    db.close();
}'
echo 'Verified native SQLite upgrades, rollback, snapshots, BLOBs, export, backup and recovery.'

# A damaged file or unrelated SQLite database must not receive the schema.
bun -e '
import { Database } from "bun:sqlite";
const db = new Database(process.env.HOME+"/other.db");
db.run("CREATE TABLE unrelated(n INTEGER)");
db.close();'
printf 'broken file' > "$home/broken.db"
for file in other broken; do
    cp "$home/$file.db" "$home/original"
    WB_DB="$home/$file.db" WB_STORAGE_INVALID=1 "$home/check" "$home/storage-check.cjs"
    cmp "$home/original" "$home/$file.db"
done

# Run each existing suite unmodified in a new process and socket.
export WB_TEST_DIR="$home" TMPDIR="$home"
unset WB_TEST_SQL
for suite in db links orgs people queue today export; do
    build_storage_test "$suite"
    echo "Desktop SQLite suite $suite"
    (cd "$home"; ./check --fixture ./fixture.test.js)
done
