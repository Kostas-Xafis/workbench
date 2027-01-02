#!/usr/bin/env bun
// Build from the current checkout without editing its version or changing the installed desktop.
import { $ } from "bun";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";

const data = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
const home = join(data, "workbench-nightly");
const out = join(home, "browser");
const db = join(home, "workbench.db");
const real = process.env.WB_APP_DB || process.env.WB_DB || join(homedir(), "Projects/workbench/workbench.db");
const launcher = join(home, "start");
const fresh = process.argv.includes("--fresh-data");
const launch = !process.argv.includes("--no-launch");
if (existsSync(db + ".sync.json")) throw Error("Nightly requires an unpaired local copy.");
if ((fresh || !existsSync(db)) && !existsSync(real)) throw Error("Set WB_DB to the board to copy.");
await mkdir(home, { recursive: true, mode: 0o700 });
const rev = (await $`git rev-parse --short HEAD`.text()).trim();
await $`bun run build:browser`.env({ ...process.env, WB_BROWSER_DIST: out, WB_BROWSER_SIGNING_KEY: "" });
if (fresh || !existsSync(db)) {
	// Keep the old copy intact until a fresh snapshot is ready. Never replace a live database.
	if (existsSync(db + "-wal") || existsSync(db + "-shm") || existsSync(db + "-journal"))
		throw Error("Quit Nightly and checkpoint its database before refreshing the copy.");
	const source = new Database(real, { readonly: true });
	const snapshot = db + ".new-" + process.pid;
	try { source.run("VACUUM INTO ?", [snapshot]); }
	finally { source.close(); }
	await rename(snapshot, db);
}
await writeFile(launcher, `#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset WB_APP_URL WB_APP_LAN
export XDG_CONFIG_HOME="$PWD/config" XDG_DATA_HOME="$PWD/data" WB_BACKUPS="$PWD/backups"
export WB_APP_DB="$PWD/workbench.db" WB_DB="$PWD/workbench.db" WB_PORT=4322
test ! -e "$WB_DB.sync.json"
exec "$PWD/browser/workbench-browser" --live
`, { mode: 0o755 });
await mkdir(join(data, "applications"), { recursive: true });
await writeFile(join(data, "applications/workbench-nightly.desktop"), `[Desktop Entry]
Type=Application
Name=Workbench Nightly
Exec="${launcher}"
Icon=${out}/icon.png
Terminal=false
Categories=Office;Development;
X-Workbench-Version=${version}-nightly.${rev}
`);
console.log("Built Workbench Nightly", version, rev, "using", db);
if (launch) Bun.spawn([launcher], { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
