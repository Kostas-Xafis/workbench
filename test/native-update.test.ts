import { test, expect } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { artifacts, inspectRelease, platform, stageRelease } from "../scripts/native-update";

test("staging a signed native release requires the pinned publisher, newer platform build and matching files", async () => {
	const base = mkdtempSync(join(process.env.WB_TEST_DIR!, "release-"));
	const out = join(base, "installed");
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
	const files = Object.fromEntries(artifacts.map(name => {
		const contents = name === "workbench-native" ? name.repeat(100000) : name;
		writeFileSync(join(base, name), contents);
		return [name, { bytes: contents.length, sha256: createHash("sha256").update(contents).digest("hex") }];
	}));
	const manifest = JSON.stringify({ product: "workbench-native", platform, version: "98.0.0", files });
	const signature = sign(null, Buffer.from(manifest), privateKey).toString("base64");
	writeFileSync(join(base, "native.json"), JSON.stringify({ manifest, signature }));
	await expect(inspectRelease(base, other)).rejects.toThrow("signature");
	await expect(inspectRelease(base, pem, "98.0.0")).rejects.toThrow("newer");
	await expect(stageRelease(base, pem, out, "99.0.0")).rejects.toThrow("changed");
	const installed = await stageRelease(base, pem, out, "98.0.0");
	expect(readFileSync(join(installed, "workbench-native"), "utf8") === "workbench-native".repeat(100000)).toBe(true);
	expect(readFileSync(join(installed, "workbench"), "utf8")).toBe("workbench");
	writeFileSync(join(base, "workbench"), "mismatch!");
	await expect(stageRelease(base, pem, out, "98.0.0")).rejects.toThrow("Invalid contents");
	expect(readdirSync(out)).toHaveLength(1);
	expect(readFileSync(join(installed, "workbench"), "utf8")).toBe("workbench");
});
