// Share the server's ordered model prices without a JavaScript runtime.
import { join } from "node:path";
import { version } from "../../../package.json";
const source = await Bun.file(join(import.meta.dir, "../../../src/usage.ts")).text();
const block = source.split("const PRICES:")[1].split("\n];")[0];
const entries = block.split("\n").filter(l => l.trim().startsWith("[/"));
if (!entries.length) throw Error("No model prices");
const rows = entries.map(line => {
    const m = line.trim().match(/^\[\/(.+)\/, (\[.*\])\],$/);
    if (!m) throw Error("Unknown price format: " + line);
    const prices: number[] = JSON.parse(m[2]);
    if (prices.length !== 5 || !prices.every(Number.isFinite)) throw Error("Invalid price");
    return "{" + JSON.stringify(m[1]) + ", {" + prices.join(",") + "}},";
});
await Bun.write(join(process.argv[2],"version.h"),"#define WB_VERSION " + JSON.stringify(version) + "\n");
await Bun.write(join(process.argv[2],"prices.inc"),rows.join("\n") + "\n");
