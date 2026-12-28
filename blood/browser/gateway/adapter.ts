// Reuse the TypeScript gateway contract tests with the actual packaged process.
// Only the test target imports this adapter. Native code never imports Bun.
import { mock } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { once } from "node:events";

export const desktopOrigin = "http://127.0.0.1:24812";
type Options = { socket: string; port?: number; env: NodeJS.ProcessEnv; status?: (value: any) => void };
type Address = { server: string; lan: boolean; port: number; profile: string; origin: string };
export function startGateway({socket, port, env, status}: Options) {
    if (!process.env.WB_BROWSER_DIST) throw new Error("Pass an isolated Workbench package to test.sh.");
    const executable = join(process.env.WB_BROWSER_DIST, "gateway");
    const child = spawn(executable, port ? ["--port", String(port)] : ["--live"], {
        env: { ...env, WB_BROWSER_SOCKET: socket }, stdio: ["pipe", "pipe", "inherit"],
    });
    let pending: { resolve: () => void; reject: (error: Error) => void } | undefined;
    let address: Address | undefined;
    const exited = once(child, "close");
    const gateway = {
        address: () => ({ ...address! }),
        phoneAccess: (lan: boolean) => new Promise<void>((resolve, reject) => {
            pending = { resolve, reject };
            child.stdin.write(JSON.stringify({lan}) + "\n");
        }),
        async close() {
            child.stdin.end();
            await exited;
        },
    };
    return new Promise<typeof gateway>((resolve, reject) => {
        child.on("error", reject);
        const lines = createInterface({input: child.stdout});
        lines.on("line", line => {
            const msg = JSON.parse(line);
            if (!address) {
                if (!msg.ready) return reject(new Error(msg.error));
                address = msg;
                resolve(gateway);
                return;
            }
            if (msg.server) Object.assign(address, { server: msg.server, lan: msg.lan });
            // A phoneAccess call consumes its control reply. Only unsolicited
            // state changes are delivered via the JS gateway status callback.
            if (pending && msg.server) {
                if (msg.error) pending.reject(new Error(msg.error));
                else pending.resolve();
                pending = undefined;
            } else status?.(msg);
        });
        exited.then(() => {
            const error = new Error("Gateway exited before sending a reply");
            pending?.reject(error);
            reject(error);
        }, reject);
    });
}

mock.module(join(import.meta.dir, "../../../scripts/browser-gateway.ts"), () => ({ desktopOrigin, startGateway }));
