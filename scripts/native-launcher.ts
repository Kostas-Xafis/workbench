/** Install a separate launcher pointing at this checkout. Keep release and nightly entries intact. */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const file = "workbench-native.desktop";
const menu = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "applications");
const login = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart");
const marker = "X-Workbench-Native=true";
function launcher(folder: string, remove: boolean) {
	const path = join(folder, file);
	if (existsSync(path) && !readFileSync(path, "utf8").split("\n").includes(marker))
		throw new Error(`Another launcher already uses ${path}`);
	if (remove) {
		if (existsSync(path)) unlinkSync(path);
		return;
	}
	if (!existsSync(join(root, "dist/workbench-native"))) throw new Error("Run bun run build:native first.");
	const quote = (s: string) => {
		if (/[\r\n]/.test(s)) throw new Error("Launcher paths cannot contain line breaks.");
		// Desktop Entry escaping is applied before Exec argument quoting.
		return '"' + s.replaceAll("%", "%%").replace(/["$`\\]/g, c => "\\" + c).replaceAll("\\", "\\\\") + '"';
	};
	mkdirSync(folder, { recursive: true });
	writeFileSync(path, [
		"[Desktop Entry]", "Type=Application", "Name=Workbench Native", "Categories=Office;ProjectManagement;",
		"Comment=Work with your board in a native GTK window", "Terminal=false", marker,
		"Icon=" + join(root, "ui/icon.svg").replaceAll("\\", "\\\\"),
		"Exec=" + quote(process.execPath) + " " + quote(join(root, "scripts/native-session.ts")), "",
	].join("\n"));
	console.log(path);
}

switch (Bun.argv[2]) {
	case undefined: launcher(menu, false); break;
	case "--start-on-login": launcher(menu, false); launcher(login, false); break;
	case "--stop-on-login": launcher(login, true); break;
	case "--remove": launcher(login, true); launcher(menu, true); break;
	default: throw new Error("Expected --start-on-login, --stop-on-login or --remove.");
}
