// Compile the shared list at build time. An absent rule denies access.
import {ACCESS} from "../../../src/access";
import {NOT_MOVED, SYNC_FORMAT, tableOrder, columnsOf} from "../../../src/sync";
import {PART_CHARS, createSchema} from "../../../src/db";
import {Database} from "bun:sqlite";

const db=new Database(":memory:",{strict:true});
createSchema(db);
const quote=(value:string)=>JSON.stringify(value);
console.log("#ifdef SYNC_RULES");
console.log("#define SYNC_FORMAT",SYNC_FORMAT);
console.log("#define PART_CHARS",PART_CHARS);
console.log("static const struct {const char *name,*columns;} tables[]={");
for (const name of tableOrder(db)) {
    if (NOT_MOVED.has(name)) throw Error("local tables must stay local");
    const columns=columnsOf(db,name);
    if (![name,...columns].every(v=>/^[a-zA-Z0-9_]+$/.test(v))) throw Error("Unsupported table name");
    console.log("    {"+quote(name)+","+quote(columns.join(","))+"},");
}
console.log("};\n#else\nstatic const Rule rules[]={");
for (const [key,rule] of Object.entries(ACCESS)) {
    const [method,path]=key.split(" ");
    console.log("    {"+[method,path,rule.cls,rule.id??"",rule.out??""].map(quote).join(",")+","+
        [+!!rule.guest,+!!rule.raw,+(rule.body==="required")].join(",")+"},");
}
console.log("};\n#endif");
db.close();
