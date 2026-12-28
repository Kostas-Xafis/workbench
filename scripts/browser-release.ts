/** Assemble only the Blood desktop artifacts. Release signing is an explicit build option. */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { chmod, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../package.json";

const out = join(import.meta.dir, "../dist/workbench-browser-linux-x64");
const modules = ["desktop.py", "session.py", "updates.py", "transfers.py", "bridge.js", "transfers.js", "report-transfers.js", "README.md"];
for (const name of ["demo", "publisher.pem", "browser.json"]) await rm(join(out, name), { force: true });
for (const name of modules) await copyFile(join(import.meta.dir, "../blood/browser", name), join(out, name));
await copyFile(join(import.meta.dir, "../src-tauri/icons/128x128.png"), join(out, "icon.png"));
await copyFile(join(import.meta.dir, "../blood/browser/shim.py"), join(out, "workbench-browser"));
await chmod(join(out, "workbench-browser"), 0o755);

const keyFile = process.env.WB_BROWSER_SIGNING_KEY;
if (keyFile) {
	const key = createPrivateKey(await readFile(keyFile));
	if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 PEM key for Blood Browser releases.");
	const files: Record<string, unknown> = {};
	for (const name of [...modules, "icon.png", "workbench-browser", "blood-browser", "gateway", "LICENSE", "NOTICES.txt"]) {
		const file = Bun.file(join(out, name));
		const hash = createHash("sha256");
		for await (const chunk of file.stream()) hash.update(chunk);
		files[name] = { bytes: file.size, sha256: hash.digest("hex") };
	}
	const manifest = JSON.stringify({ product: "workbench-browser", platform: "linux-x64", version, files });
	const signature = sign(null, Buffer.from(manifest), key).toString("base64");
	await writeFile(join(out, "publisher.pem"), createPublicKey(key).export({ type: "spki", format: "pem" }));
	await writeFile(join(out, "browser.json"), JSON.stringify({ manifest, signature }));
}
console.log("Built Workbench · Blood Browser in", out, keyFile ? "(signed)" : "(manual updates)");
