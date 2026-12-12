// Runs before every test file (bunfig.toml). db.ts, server.ts and mcp.ts read these at import time, so they are set
// here, to a throwaway folder, before any of them loads. Never point them at the real board.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A folder of this run's own: several runs often share the computer (agents in their own worktrees), and a run that
// emptied a shared folder, or used the same runtime files and port, made the others' tests fail at random. Folders
// of runs that have ended are cleared here (bun gives no reliable "after everything" to clean up in).
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};
for (const name of readdirSync(tmpdir())) {
	const m = name.match(/^wb-test-(\d+)$/);
	if (m && Number(m[1]) !== process.pid && !alive(Number(m[1]))) rmSync(join(tmpdir(), name), { recursive: true, force: true });
}
const dir = join(tmpdir(), `wb-test-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

/** A port nothing listens on now. WB_TEST_PORT picks one by hand. */
function freePort() {
	const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = s.port;
	s.stop(true);
	return String(port);
}

process.env.WB_DB = join(dir, "workbench.db");
process.env.WB_BACKUPS = join(dir, "backups");
process.env.WB_PORT = process.env.WB_TEST_PORT ?? freePort();
process.env.WB_TEST_DIR = dir;
process.env.XDG_RUNTIME_DIR = join(dir, "run");
process.env.WB_SOURCES_KEY = join(dir, "sources.key");

// The real board's database is live: a test must never open it. Everything here lives in the temp folder.
const real = [resolve(import.meta.dir, "..", "workbench.db"), "/home/kostas/Projects/workbench/workbench.db"];
if (real.includes(resolve(process.env.WB_DB)) || !resolve(process.env.WB_DB).startsWith(resolve(tmpdir())))
	throw new Error(`the tests must not use ${process.env.WB_DB}: WB_DB has to be a file in the temp folder`);
