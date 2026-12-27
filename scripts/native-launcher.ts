/** Install a separate launcher pointing at this checkout or packaged directory. Keep release and nightly entries intact. */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { binDir, packaged } from "./native-config";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const file = "workbench-native.desktop";
const menu = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "applications");
const login = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart");
const marker = "X-Workbench-Native=true";
function entry(folder: string, remove: boolean, update?: string) {
	const path = join(folder, file);
	if (existsSync(path) && !readFileSync(path, "utf8").split("\n").includes(marker))
		throw new Error(`Another launcher already uses ${path}`);
	if (remove) {
		if (existsSync(path)) unlinkSync(path);
		return;
	}
	if (!existsSync(join(update || binDir, "workbench-native"))) throw new Error("Run bun run build:native first.");
	const quote = (s: string) => {
		if (/[\r\n]/.test(s)) throw new Error("Launcher paths cannot contain line breaks.");
		// Desktop Entry escaping is applied before Exec argument quoting.
		return '"' + s.replaceAll("%", "%%").replace(/["$`\\]/g, c => "\\" + c).replaceAll("\\", "\\\\") + '"';
	};
	mkdirSync(folder, { recursive: true });
	writeFileSync(path, [
		"[Desktop Entry]", "Type=Application", "Name=Workbench Native", "Categories=Office;ProjectManagement;",
		"Comment=Work with your board in a native GTK window", "Terminal=false", marker,
		"Icon=" + (packaged || update ? join(update || binDir, "icon.svg") : join(root, "ui/icon.svg")).replaceAll("\\", "\\\\"),
		"Exec=" + quote(update ? join(update, "workbench") : process.execPath) + (packaged || update ? "" : " " + quote(join(root, "scripts/native-session.ts"))), "",
	].join("\n"));
	console.log(path);
}

export function startsOnLogin() {
	const path = join(login, file);
	return existsSync(path) && readFileSync(path, "utf8").split("\n").includes(marker);
}

export function launcher(action?: string, update?: string) {
	switch (action) {
		case undefined: entry(menu, false, update); break;
		case "--start-on-login": entry(menu, false, update); entry(login, false, update); break;
		case "--stop-on-login": entry(login, true); break;
		case "--remove": entry(login, true); entry(menu, true); break;
		default: throw new Error("Expected --start-on-login, --stop-on-login or --remove.");
	}
}

if (import.meta.main) launcher(Bun.argv[2]);
