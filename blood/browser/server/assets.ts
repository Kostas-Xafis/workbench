import { gunzipSync } from "node:zlib";
import type { BoardFile } from "../../../src/routes";

// These tables are built from the same UI allowlist and content hashes used
// by the web server. A request can never name an arbitrary local file.
declare const __WB_ASSETS__: Record<string,string>;
declare const __WB_VERSIONS__: Record<string,string>;
const packed = __WB_ASSETS__, versions = __WB_VERSIONS__;

function unpack(name:string) {
	return gunzipSync(Buffer.from(packed[name],"base64"));
}
export function file(name:BoardFile) {
	return unpack(name);
}
export async function uiVersions() {
	return versions;
}
export function uiFile(name:string) {
	if (!Object.hasOwn(versions,name)) return new Response("not found",{status:404});
	return new Response(unpack("ui/"+name),{headers:{
		"content-type": name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
		"cache-control": "no-cache",
	}});
}
