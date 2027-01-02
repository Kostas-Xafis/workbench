/** Assemble only the Blood desktop artifacts. Release signing is an explicit build option. */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { chmod, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../package.json";
import { browserFiles, modules } from "./browser-files";

const out = process.env.WB_BROWSER_DIST || join(import.meta.dir, "../dist/workbench-blood-linux-x64");
for (const name of ["demo", "publisher.pem", "browser.json"]) await rm(join(out, name), { force: true });
for (const name of modules) await copyFile(join(import.meta.dir, "../blood/browser", name), join(out, name));
if (process.env.WB_FRAME_ENGINE) {
	const bridge = join(out, "bridge.js");
	await writeFile(bridge, (await readFile(bridge, "utf8")).replace("/*SCROLL_MARKS*/false", "true"));
}
await copyFile(join(import.meta.dir, "../ui/icons/128x128.png"), join(out, "icon.png"));
await chmod(join(out, "workbench-browser"), 0o755);

const keyFile = process.env.WB_BROWSER_SIGNING_KEY;
if (keyFile) {
	const key = createPrivateKey(await readFile(keyFile));
	if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 PEM key for Blood Browser releases.");
	const files: Record<string, unknown> = {};
	for (const name of browserFiles) {
		const file = Bun.file(join(out, name));
		const hash = createHash("sha256");
		for await (const chunk of file.stream()) hash.update(chunk);
		files[name] = { bytes: file.size, sha256: hash.digest("hex") };
	}
	const notes = process.env.WB_RELEASE_NOTES ? (await readFile(process.env.WB_RELEASE_NOTES, "utf8")).slice(0, 8000) : "";
	const manifest = JSON.stringify({ notes, pub_date: new Date().toISOString(), product: "workbench-browser", platform: "linux-x64", version, files });
	const signature = sign(null, Buffer.from(manifest), key).toString("base64");
	await writeFile(join(out, "publisher.pem"), createPublicKey(key).export({ type: "spki", format: "pem" }));
	await writeFile(join(out, "browser.json"), JSON.stringify({ manifest, signature }));
}
console.log("Built Workbench · Blood Browser in", out, keyFile ? "(signed)" : "(manual updates)");
