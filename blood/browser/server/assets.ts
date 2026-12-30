// Produce immutable desktop data at build time. The executable never reads
// UI files or server modules from a checkout.
import { readFileSync } from "node:fs";
import { version } from "../../../package.json";
import { UI } from "../../../src/ui";
import { hashOf, versionedPage } from "../../../src/fresh";
import { boardRoutes, type BoardHost } from "../../../src/routes";
import { settingDefs, CODEX_MODELS, CODEX_EFFORTS, CODEX_MODES, AGENT_MODELS, AGENT_EFFORTS, AGENT_MODES, AGENT_KINDS, SHARE_HOURS, SETUP_STEPS } from "../../../src/settings";
import { installGuides } from "../../../src/share";
import { PRESETS } from "../../../src/presets";
import { integratePrompt, RULES_VERSION } from "../../../src/integrate";
import { REPORT_CSP, withBridge } from "../../../src/reports";

const rows:string[] = [];
const versions:Record<string,string> = {};
function add(path:string, type:string, bytes:Buffer) {
    // All paths here are compile-time constants. Split the strings so each
    // individual literal stays well below the C compiler's line limit.
    const wire=bytes.toString("base64").match(/.{1,1024}/g)!.map(x=>JSON.stringify(x)).join("\n");
    rows.push("{" + JSON.stringify(path) + "," + JSON.stringify(type) + ",\n" + wire + "},");
}
for(const [name,path] of Object.entries(UI)) {
    const bytes=readFileSync(path);
    versions[name]=hashOf(bytes);
    add("/ui/"+name,name.endsWith(".css")?"text/css; charset=utf-8":"text/javascript; charset=utf-8",bytes);
}
const page=versionedPage(readFileSync("../../../ui/index.html","utf8"),versions);
add("/","text/html; charset=utf-8",Buffer.from(page));
add("/pair","text/html; charset=utf-8",readFileSync("../../../ui/pair.html"));
add("/favicon.svg","image/svg+xml",readFileSync("../../../ui/icon.svg"));
for(const name of ["icon-192","maskable-192","maskable-512","badge-96","icon-256","icon-512"]) {
    const path=name==="icon-256"?"src-tauri/icons/256x256":name==="icon-512"?"src-tauri/icons/icon":"ui/icons/"+name;
    add("/icons/"+name+".png","image/png",readFileSync("../../../"+path+".png"));
}
// Only call the static manifest handler. No database or live server.
const routes=boardRoutes({gate:{who:()=>({owner:true})}} as unknown as BoardHost);
const manifest=routes["/manifest.webmanifest"] as unknown as (req:Request)=>Promise<Response>;
add("/manifest.webmanifest","application/manifest+json",Buffer.from(await (await manifest(new Request("http://localhost/manifest.webmanifest"))).arrayBuffer()));
const defs=settingDefs();
defs.name.default="Konstantinos";
const choices:Record<string,readonly unknown[]>={
    "agents.kind":AGENT_KINDS,"agents.autopilot-trackers":["bad","warn","off"],
    "agents.codex-model":["",...CODEX_MODELS],"agents.codex-effort":["",...CODEX_EFFORTS],"agents.codex-mode":["",...CODEX_MODES],
    "agents.model":["",...AGENT_MODELS],"agents.effort":["",...AGENT_EFFORTS],"agents.mode":["",...AGENT_MODES],
    "share.default-hours":SHARE_HOURS,"share.max-hours":SHARE_HOURS,"setup.steps":SETUP_STEPS,
};
for (const k of Object.keys(defs)) if(k.startsWith("owner.")) choices[k]=["agent","kostas"];
const presets=Object.fromEntries(Object.entries(PRESETS).map(([k,{read:_,...p}])=>[k,p]));
const meta={id:0,project:"",name:"",title:"",version:0};
const bridge=withBridge("",meta,0).split(JSON.stringify(meta));
if(bridge.length!==2) throw Error("Unexpected report template");
// Only the markup is shared. The native share listener substitutes escaped
// text in these three slots and never evaluates a server script.
const markup=readFileSync("../../../src/share.ts","utf8").split("function wrapper(")[1].split("`")[1];
const wrapper=markup.replaceAll("${esc(title)}","@title@").replaceAll("${esc(project)}","@project@").replaceAll("${version}","@version@");
if(!wrapper.includes("@title@") || wrapper.includes("${")) throw Error("Unexpected report share template");
const literals={share_install:JSON.stringify(installGuides()),rules_prompt:integratePrompt(),rules_version:String(RULES_VERSION),share_template:wrapper,app_version:version,settings_json:JSON.stringify(defs),choices_json:JSON.stringify(choices),
    presets_json:JSON.stringify(presets),report_csp:REPORT_CSP,bridge_start:bridge[0],bridge_end:bridge[1]};
await Bun.write(Bun.argv[2],Object.entries(literals).map(([k,v])=>
    (k==="app_version"?"":"static ")+"const char *"+k+"="+JSON.stringify(v)+";").join("\n")+
    "\nstatic const struct { const char *path,*mime,*data; } files[]={\n"+rows.join("\n")+"\n};\n");
