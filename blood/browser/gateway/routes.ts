// The board classifies every route centrally. Only page routes are visible to
// this desktop, which never exposes the command line or device-claim API.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESS } from "../../../src/access";
import { version } from "../../../package.json";

const dir = Bun.argv[2];
const tests: string[] = [];
for (const key of Object.keys(ACCESS)) {
    const [method, path] = key.split(" ");
    if (!path.startsWith("/api/") || path === "/api/pair") continue;
    const parts = path.split("/");
    const checks = [`parts.len() == ${parts.length}`];
    if (method !== "*") checks.push(`method == ${JSON.stringify(method)}`);
    for (let i = 2; i < parts.length; i++) {
        const part = parts[i];
        if (/^:[a-z]+$/i.test(part)) checks.push(`parts[${i}] != ""`);
        else {
            if (!/^[\w.-]+$/.test(part)) throw new Error(`Unsupported desktop route: ${key}`);
            checks.push(`parts[${i}] == ${JSON.stringify(part)}`);
        }
    }
    tests.push(`    if ${checks.join(" && ")} { return true }`);
}
if (!tests.length) throw new Error("Missing board routes");
appendFileSync(join(dir, "main.blood"), `
fn api_route(method: str, parts: Vec<str>) -> bool {
${tests.join("\n")}
    false
}
`);
writeFileSync(join(dir, "version.h"), `#define BOARD_VERSION ${JSON.stringify(version)}\n`);
