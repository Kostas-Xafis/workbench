// Compare paired services alone on the same simulated board, without a UI.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fixture } from "./fixture";

const builds = process.argv.slice(2).map(p=>resolve(p));
if (builds.length !== 2) throw Error("Pass the previous and current desktop package directories.");
const ticks = Number(Bun.spawnSync(["getconf","CLK_TCK"]).stdout.toString());
function snapshot(pid:number) {
    const stat = readFileSync("/proc/"+pid+"/stat","utf8").split(" ");
    const mem = readFileSync("/proc/"+pid+"/smaps_rollup","utf8");
    return {pss:Number(mem.match(/Pss:\s+(\d+)/)![1])/1024, cpu:Number(stat[13])+Number(stat[14])};
}
console.log("build,gateway_pss_mib,helper_pss_mib,gateway_cpu_ms,helper_cpu_ms");
for (const index of [0,1,1,0,0,1]) {
    const f = await fixture(builds[index]);
    try {
        await f.hello();
        await Bun.sleep(2000);
        const pids = [f.child.pid,(await f.ping()).pid];
        const before = pids.map(snapshot);
        const samples: ReturnType<typeof snapshot>[][] = [];
        for (let j=0;j<10;j++) {
            await Bun.sleep(1000);
            samples.push(pids.map(snapshot));
        }
        const median = (n:number)=>samples.map(t=>t[n].pss).sort((a,b)=>a-b)[4].toFixed(2);
        const cpu = (n:number)=>(samples[9][n].cpu-before[n].cpu)*1000/ticks;
        console.log([index?"current":"previous",median(0),median(1),cpu(0),cpu(1)].join(","));
    } finally { await f.close(); }
}
