// Extract the protocol data from the shared server, including its non-lean
// validation schemas. Only these JSON constants are linked into local-server.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const entry=join(import.meta.dir,"../../../src/mcp.ts");
const bundle=await Bun.build({
    target:"bun",entrypoints:[entry],throw:true,
    plugins:[{name:"mcp-tables",setup(b) {
        b.onLoad({filter:/\/src\/mcp\.ts$/},async({path})=>({
            loader:"ts", contents:(await readFile(path,"utf8"))+`
export const tables={
    tools: [...TOOL.values()].map(t=>toolDef(t,{version:MODERN,modern:true})),
    schemas: Object.fromEntries([...TOOL.entries()].map(([k,t])=>[k,t.input])),
    aliases:ALIASES, templates:TEMPLATES, versions:SUPPORTED, prompts:PROMPTS,
    tracking:TRACKING, info:SERVER_INFO, capabilities:CAPABILITIES, instructions:INSTRUCTIONS,
    presets:Object.entries(PRESETS).map(([k,p])=>k+": "+p.about+". params: "+
        Object.entries(p.options).map(([o,d])=>o+" ("+d.about+")").join("; ")).join("\\n")
};
`}));
    }}],
});
const code=await bundle.outputs[0]!.text();
const {tables}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
tables.info.websiteUrl="";
// Keep the shared session budget even with the longer desktop display name.
tables.instructions=tables.instructions.replace(/^- Items are .*$/m,
    "- For wb-xxxx, get_item first and read its brief and notes. Find work with list_items q, then start_item or add_item. Use finish_item with the result and branch even before merge. The board detects merges. Never wait for merge, PR or CI. File separate items for {{name}}.")
    .replace(/^- Blocked on .*$/m,
    "- Blocked on {{name}}? Use add_item with blocks or wait_item with on. Answers unblock work automatically. Never poll. Ask on the board, never in chat. Agents never start agents.");
for(const [key,value] of Object.entries(tables)){
    console.log("static const char meta_"+key+"[] = "+JSON.stringify(JSON.stringify(value))+";");
}
