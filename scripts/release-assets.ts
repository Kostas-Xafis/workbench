// Stage only files from this build. The separate web server keeps its existing CLI.
import { $ } from "bun";
import { createHash, verify } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { browserFiles, executables } from "./browser-files";

if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw Error("Invalid release version");
const dist = resolve(import.meta.dir, "../dist");
const folder = "workbench-blood-linux-x64";
const source = resolve(process.env.WB_BROWSER_DIST || join(dist, folder));
const signed = await Bun.file(join(source, "browser.json")).exists();
if (!signed && (process.env.WB_BROWSER_SIGNING_KEY || process.env.GITHUB_REF_TYPE === "tag"))
	throw Error("Release builds require a signed browser.json");
const notes = process.env.WB_RELEASE_NOTES ? (await Bun.file(process.env.WB_RELEASE_NOTES).text()).slice(0, 8000) : "";
const tmp = await mkdtemp(join(dist, ".package-"));
const out = join(tmp, "release");
const tree = join(tmp, folder);
const deb = join(tmp, "deb");
async function digest(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
	return hash.digest("hex");
}
try {
	await mkdir(out);
	await mkdir(tree);
	for (const name of browserFiles) {
		const path = join(tree, name);
		await copyFile(join(source, name), path);
		await chmod(path, executables.includes(name) ? 0o755 : 0o644);
	}
	// The package manager owns system files. Only portable installs self-update.
	await $`mkdir -p ${deb}/usr/lib ${deb}/usr/bin ${deb}/usr/share/applications ${deb}/DEBIAN`;
	await $`cp -R ${tree} ${deb}/usr/lib/workbench`;
	// Ubuntu's graphical package installer needs this value in KiB.
	const installedKiB = Number.parseInt(await $`du -sk ${deb}/usr`.text(), 10);
	if (!(installedKiB > 0)) throw Error("Missing Debian installation size");
	await writeFile(join(deb, "DEBIAN/control"), `Package: workbench
Version: ${version.replace("-", "~")}
Architecture: amd64
Installed-Size: ${installedKiB}
Maintainer: Workbench <noreply@github.com>
Depends: libc6 (>= 2.39), libgtk-3-0t64, libsoup-3.0-0, libjson-c5, libssl3t64, libsqlite3-0 (>= 3.38), bubblewrap, socat, xdg-utils
Recommends: libayatana-appindicator3-1, libwebp7, libqrencode4, zenity, git
Description: Workbench desktop for Linux x86-64 with AVX2
`);
	await writeFile(join(deb, "usr/bin/workbench-app"), '#!/bin/sh\nexec /usr/lib/workbench/workbench-browser --live "$@"\n', { mode: 0o755 });
	await writeFile(join(deb, "usr/share/applications/Workbench.desktop"), `[Desktop Entry]
Type=Application
Name=Workbench
Exec=workbench-app
Icon=/usr/lib/workbench/icon.png
Terminal=false
Categories=Office;ProjectManagement;
`);
	await $`dpkg-deb --root-owner-group -Zxz -z3 --build ${deb} ${out}/Workbench_${version}_amd64.deb`;
	if (signed) {
		const envelope = await Bun.file(join(source, "browser.json")).json();
		const pem = await Bun.file(join(source, "publisher.pem")).text();
		if (!verify(null, Buffer.from(envelope.manifest), pem, Buffer.from(envelope.signature, "base64")))
			throw Error("Invalid release signature");
		const manifest = JSON.parse(envelope.manifest);
		if (manifest.version !== version || manifest.product !== "workbench-browser" || manifest.platform !== "linux-x64" ||
			Object.keys(manifest.files).length !== browserFiles.length) throw Error("Wrong release manifest");
		for (const name of browserFiles) {
			const path = join(tree, name);
			const file = manifest.files[name];
			if (file?.sha256 !== await digest(path) || file.bytes !== Bun.file(path).size) throw Error("Invalid release file " + name);
			await copyFile(path, join(out, name));
		}
		await writeFile(join(tree, "publisher.pem"), pem);
		await copyFile(join(source, "browser.json"), join(tree, "browser.json"));
		await copyFile(join(tree, "browser.json"), join(out, "browser.json"));
	}
	await $`tar -C ${tmp} -czf ${out}/workbench-blood_${version}_linux_x86_64.tar.gz ${folder}`;
	const server = join(out, `workbench-server_${version}_linux_x86_64`);
	await copyFile(join(dist, "workbench-server"), server);
	await chmod(server, 0o755);
	await writeFile(join(out, "latest.json"), JSON.stringify({ version, notes, pub_date: new Date().toISOString() }) + "\n");
	const sums = [];
	for (const name of (await readdir(out)).sort()) sums.push(await digest(join(out, name)) + "  " + name);
	await writeFile(join(out, "SHA256SUMS"), sums.join("\n") + "\n");
	const dest = join(dist, "release");
	await rm(dest, { recursive: true, force: true });
	await rename(out, dest);
	console.log("Release files in", dest);
} finally {
	await rm(tmp, { recursive: true, force: true });
}
