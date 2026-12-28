// Compile only the shared route logic. The desktop does not load source files
// or look in a checkout when serving the board.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { hashOf } from "../../../src/fresh";
import { UI } from "../../../src/ui";
import type { BoardFile } from "../../../src/routes";

const output = Bun.argv[2];
if (!output) throw new Error("Pass the board.cjs output path.");
const here = import.meta.dir, root = resolve(here, "../../..");
const files: Record<BoardFile,string> = {
	page: "ui/index.html", pair: "ui/pair.html", icon: "ui/icon.svg",
	"icon-256.png": "src-tauri/icons/256x256.png", "icon-512.png": "src-tauri/icons/icon.png",
	"icon-192.png": "ui/icons/icon-192.png", "maskable-192.png": "ui/icons/maskable-192.png",
	"maskable-512.png": "ui/icons/maskable-512.png", "badge-96.png": "ui/icons/badge-96.png",
};
const encoded: Record<string,string> = {};
const versions: Record<string,string> = {};
function add(name:string, path:string) {
	const bytes = readFileSync(path);
	encoded[name] = gzipSync(bytes, {level:9}).toString("base64");
	return hashOf(bytes);
}
for (const [name, path] of Object.entries(files)) add(name, join(root,path));
for (const [name, path] of Object.entries(UI)) versions[name] = add("ui/"+name,path);

const result = await Bun.build({
	entrypoints:[join(here,"worker.ts")],
	target:"node", format:"cjs", minify:true, throw:true,
	// The desktop always supplies WB_DB and app mode. Keep the build host's
	// checkout path out of the source-server fallbacks in the shared modules.
	define:{ "import.meta.dir": '"."', __WB_ASSETS__: JSON.stringify(encoded), __WB_VERSIONS__: JSON.stringify(versions) },
	plugins:[{
		name:"desktop-host",
		setup(build) {
			build.onResolve({filter:/^bun:sqlite$/}, () => ({path:join(here,"sqlite.ts")}));
			// Settings → Data displays commands for stopping and restarting the
			// *server*. The JS worker is a private child. Keep process.pid for
			// modules such as dispatch.ts that must identify their own children.
			build.onLoad({filter:/\/src\/(routes|updates)\.ts$/}, ({path}) => ({
				loader:"ts",
				contents:'import { serverProcess as process } from "../blood/browser/server/identity";\n' + readFileSync(path, "utf8"),
			}));
		},
	}],
});
if (result.outputs.length !== 1) throw Error("The shared routes must be one self-contained bundle.");
const bytes = await result.outputs[0].text();
if (bytes.includes("bun:sqlite")) throw Error("Unresolved Bun SQLite import in desktop worker.");
await Bun.write(output,bytes);
