/** Only accept signed manifests from the publisher pinned in the installed
 * bundle. Stage into a new private folder, validate every byte before making
 * it executable, then switch the user's shortcuts. Never overwrite a running build. */
import { createHash, createPublicKey, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { version } from "../package.json";
import { binDir, packaged } from "./native-config";
import { launcher, startsOnLogin } from "./native-launcher";

export const artifacts = ["workbench", "workbench-native", "workbench-report", "icon.svg"];
export const platform = "linux-" + process.arch;
type Release = { product: string; version: string; platform: string; files: Record<string, { bytes: number; sha256: string }> };
const plainVersion = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

async function source(base: string, name: string) {
	if (isAbsolute(base)) return Bun.file(join(base, name)).stream();
	const url = new URL(base);
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
		throw new Error("Choose a local folder or an HTTPS release directory.");
	const response = await fetch(new URL(name, base.replace(/\/*$/, "/")), {
		redirect: "error", signal: AbortSignal.timeout(180000),
	});
	if (!response.ok || !response.body) throw new Error(`Could not download ${name} (HTTP ${response.status}).`);
	return response.body;
}

export async function inspectRelease(base: string, publicKey: string, current = version) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const part of await source(base, "native.json")) {
		if ((size += part.length) > 65536) throw new Error("Oversized release manifest.");
		chunks.push(part);
	}
	const { manifest, signature } = JSON.parse(Buffer.concat(chunks).toString());
	const key = createPublicKey(publicKey);
	if (key.asymmetricKeyType !== "ed25519" || typeof manifest !== "string" || typeof signature !== "string"
		|| !verify(null, Buffer.from(manifest), key, Buffer.from(signature, "base64")))
		throw new Error("The publisher signature could not be verified.");
	const release: Release = JSON.parse(manifest);
	if (release.product !== "workbench-native" || release.platform !== platform || !plainVersion.test(release.version)
		|| !plainVersion.test(current) || Bun.semver.order(release.version, current) <= 0)
		throw new Error("This release is not a newer Workbench Native build for this computer.");
	for (const name of artifacts) {
		const f = release.files?.[name];
		if (!f || !Number.isSafeInteger(f.bytes) || f.bytes < 1 || f.bytes > 512 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(f.sha256))
			throw new Error("Incomplete release manifest.");
	}
	return release;
}

export async function stageRelease(base: string, publicKey: string, target: string, expected: string) {
	const release = await inspectRelease(base, publicKey);
	if (release.version !== expected) throw new Error("Release changed. Check for updates again.");
	await mkdir(target, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(target, release.version + "-"));
	try {
		for (const name of artifacts) {
			const info = release.files[name];
			const file = await open(join(dir, name), "wx", 0o600);
			const hash = createHash("sha256");
			let length = 0;
			try {
				for await (const part of await source(base, name)) {
					if ((length += part.length) > info.bytes) throw new Error(`Unexpected size for ${name}.`);
					hash.update(part);
					await file.writeFile(part);
				}
				if (length !== info.bytes || hash.digest("hex") !== info.sha256) throw new Error(`Invalid contents for ${name}.`);
				await file.sync();
			} finally { await file.close(); }
		}
		await writeFile(join(dir, "publisher.pem"), publicKey, { mode: 0o600 });
		for (const name of artifacts) if (name !== "icon.svg") await chmod(join(dir, name), 0o700);
		return dir;
	} catch (error) {
		await rm(dir, { recursive: true });
		throw error;
	}
}

export async function updateCommand(msg: Record<string, unknown>) {
	const key = join(binDir, "publisher.pem");
	const info = { version, packaged, signed: packaged && existsSync(key), feed: process.env.WB_NATIVE_FEED || "" };
	if (msg.action !== "install" && msg.action !== "check") return info;
	if (!info.signed) throw new Error("This build has no pinned native publisher. Update it from source.");
	const base = typeof msg.source === "string" ? msg.source : info.feed;
	const publicKey = await readFile(key, "utf8");
	if (msg.action === "check") return { ...info, available: (await inspectRelease(base, publicKey)).version };
	const folder = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "workbench-native", "versions");
	const dir = await stageRelease(base, publicKey, folder, String(msg.version));
	launcher(startsOnLogin() ? "--start-on-login" : undefined, dir);
	return { ...info, installed: msg.version };
}
