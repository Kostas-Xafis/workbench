/** Produce a movable Linux directory. Signing is explicit, never generated on an end user's machine. */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { artifacts, platform } from "./native-update";

const build = join(import.meta.dir, "../dist");
const out = resolve(process.env.WB_NATIVE_DIST || build, "workbench-native-" + platform);
await mkdir(out, { recursive: true });
for (const name of ["native.json", "publisher.pem"]) await rm(join(out, name), { force: true });
for (const name of ["workbench-native", "workbench-report"]) await copyFile(join(build, name), join(out, name));
await copyFile(join(import.meta.dir, "../ui/icon.svg"), join(out, "icon.svg"));
const proc = Bun.spawn([process.execPath, "build", "--compile", "--minify", "scripts/native-session.ts", "--outfile", join(out, "workbench")], {
	cwd: join(import.meta.dir, ".."), stdout: "inherit", stderr: "inherit",
});
if (await proc.exited) throw new Error("Could not compile the Workbench launcher and server.");

const keyFile = process.env.WB_NATIVE_SIGNING_KEY;
if (keyFile) {
	const key = createPrivateKey(await readFile(keyFile));
	if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 PEM key for native releases.");
	const files: Record<string, unknown> = {};
	for (const name of artifacts) {
		const file = Bun.file(join(out, name));
		const hash = createHash("sha256");
		for await (const chunk of file.stream()) hash.update(chunk);
		files[name] = { bytes: file.size, sha256: hash.digest("hex") };
	}
	const manifest = JSON.stringify({ product: "workbench-native", platform, version, files });
	const signature = sign(null, Buffer.from(manifest), key).toString("base64");
	await writeFile(join(out, "publisher.pem"), createPublicKey(key).export({ type: "spki", format: "pem" }));
	await writeFile(join(out, "native.json"), JSON.stringify({ manifest, signature }));
}
console.log("Workbench Native built in", out, keyFile ? "(signed)" : "(unsigned)");
