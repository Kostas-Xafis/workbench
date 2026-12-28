// Private route worker. Only the Blood process accepts connections, performs
// upgrades, owns database handles and schedules maintenance. A request on stdin
// is an envelope from that process, never an address or SQL supplied by a page.
import "./runtime";
import { createInterface } from "node:readline";
import { lstatSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Console } from "node:console";
import { version } from "../../../package.json";
import { compile, dispatch } from "../../../worker/src/router";
import { Database } from "./sqlite";
import { serverProcess } from "./identity";
import { file, uiFile, uiVersions } from "./assets";
import { addItem, addProject, backup, createSchema, DB_PATH, listBackups, pruneDayVersions, tidy, type Db } from "../../../src/db";
import { useLocalFolders } from "../../../src/folders";
import { deviceCookie, listDevices, Pairing, phoneGate } from "../../../src/devices";
import { updateSettings } from "../../../src/settings";
import { publishDays } from "../../../src/day";
import { applyDue } from "../../../src/asks";
import { lanUrls } from "../../../src/health";
import { startUpdateChecks } from "../../../src/updates";
import { resumeShares } from "../../../src/share";
import { pollRuns, sendUnblocked } from "../../../src/dispatch";
import { runAutopilot } from "../../../src/autopilot";
import { refreshAnalytics } from "../../../src/analytics";
import { refreshUsage } from "../../../src/usage";
import { runDue } from "../../../src/trackers";
import { landingNightly } from "../../../src/landing";
import { boardRoutes, PAIR_OPEN, type BoardHost } from "../../../src/routes";
import { linkCode, readSync, syncFile, syncOn } from "../../../src/sync";
import { LIVE_PATH, LOOK_MS, Pulse, readFromPage, type Peer } from "../../../src/pulse";

type HeadersList = [string,string][];
type Incoming = {t:"request", id:number, method:string, url:string, headers:HeadersList, body?:string, ip:string, upgrade:boolean};
type Event = Incoming | {t:"open"|"close"|"message"|"pull"|"abort", id:number, text?:string} | {t:"maintenance",job:string};
type Server = Parameters<BoardHost["loopback"]>[1];
type Channel = { peer?:Peer, read?:ReadableStreamDefaultReader<Uint8Array>, rest?:Uint8Array, controller:AbortController };
const channels = new Map<number,Channel>();
const peers = new Map<number,Peer>();

// Keep stdout framed even if a shared maintenance routine logs something.
Object.assign(globalThis,{console:new Console(process.stderr,process.stderr)});
// Node's default fatal diagnostic includes the entire failing source line.
// In the packaged worker that line can contain megabytes of inlined assets.
process.once("uncaughtException", error=>{
	try { writeSync(2,"Local board: "+String(error).slice(0,1024)+"\n"); }
	finally { process.exit(1); }
});
function send(data:object) {
	process.stdout.write(JSON.stringify(data)+"\n");
}
process.stdout.on("error", () => process.exit(1));

const port = Number(process.env.WB_PORT);
const lan = process.env.WB_SERVER_LAN === "1";
const demo = process.env.WB_SERVER_DEMO === "1";
const home = process.env.HOME;
if (!process.env.WB_DB || !isAbsolute(DB_PATH) || !Number.isInteger(port) || port < 1 || port > 65535 ||
	!Number.isInteger(serverProcess.pid) || serverProcess.pid <= 1) throw Error("Invalid standalone server configuration.");
if (demo && (!home || DB_PATH !== join(home,"demo.db") || lan)) throw Error("Invalid demo profile.");
function moved() {
	return !!lstatSync(syncFile(),{throwIfNoEntry:false});
}
if (moved()) process.exit(75);

const storage = new Database(DB_PATH,{create:true,strict:true});
const db = storage as unknown as Db;
storage.migrate(() => {
	createSchema(db);
	if (!demo) return;
	if (db.query("SELECT 1 FROM projects LIMIT 1").get()) throw Error("The demo needs a fresh board.");
	updateSettings(db,{name:"Demo owner"});
	addProject(db,{slug:"notes",name:"Notebook",path:home!});
	addItem(db,{project:"notes",kind:"decision",title:"When should the morning digest arrive?",
		body:"Choose the time that works best for you.",options:["Morning","Evening"],recommended:"Morning"});
	addItem(db,{project:"notes",title:"Review the inbox design"});
});
useLocalFolders(db);

const pulse = new Pulse(db, () => [...peers.values()], (peer,msg) => {
	send({t:"send",id:Number(peer.id),text:JSON.stringify(msg)});
});
let looking:ReturnType<typeof setInterval> | undefined;
// Presence is calculated from each peer's current device. Close removed
// devices before recalculating it, including on an external CLI commit.
function dropRevoked() {
	if (![...peers.values()].some(p=>p.device)) return;
	const allowed = new Set(listDevices(db).map(d=>d.id));
	for (const [id,p] of peers) {
		if (!p.device || allowed.has(p.device)) continue;
		peers.delete(id);
		channels.delete(id);
		send({t:"close",id});
	}
	if (!peers.size) {
		clearInterval(looking);
		looking = undefined;
	}
}
function externalStamp() {
	return (db.query("PRAGMA data_version").get() as {data_version:number}).data_version;
}
function joined(id:number, ch:Channel) {
	if (!ch.peer || peers.has(id)) return;
	peers.set(id,ch.peer);
	dropRevoked();
	if (!peers.has(id)) return;
	if (!looking) {
		let stamp = externalStamp();
		looking = setInterval(() => {
			if (moved()) return;
			const next = externalStamp();
			if (next !== stamp) {
				stamp = next;
				dropRevoked();
				pulse.changed();
				pulse.moved();
			}
		},LOOK_MS);
	}
	pulse.joined(ch.peer);
}
function cancel(id:number, ch:Channel) {
	channels.delete(id);
	ch.controller.abort();
	void ch.read?.cancel().catch(() => {});
	if (peers.delete(id)) {
		if (!peers.size) {
			clearInterval(looking);
			looking = undefined;
		}
		if (!moved()) pulse.moved();
	}
}

const loopback:BoardHost["loopback"] = (req,srv) => ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(srv.requestIP(req)?.address ?? "");
function local(req:Request,srv:Server) {
	return loopback(req,srv) && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.get("host") ?? "");
}
const localRead:BoardHost["localRead"] = (req,srv) => {
	const site = req.headers.get("sec-fetch-site");
	return local(req,srv) && (!site || site==="same-origin" || site==="none");
};
const boardOnly:BoardHost["boardOnly"] = (req,srv) => {
	const site = req.headers.get("sec-fetch-site"), origin = req.headers.get("origin");
	return local(req,srv) && (!site || site==="same-origin") &&
		(!origin || origin==="http://"+req.headers.get("host")) && (req.headers.get("content-type") ?? "").startsWith("application/json");
};

const gate = phoneGate(db,{port,loopback,open:PAIR_OPEN});
const routes = boardRoutes({
	db,compiled:true,cloud:false,lan,port,gate,loopback,localRead,boardOnly,pairing:new Pairing(),
	file,uiFile,uiVersions,pairUrls:()=>lanUrls(port),cookie:token=>deviceCookie(port,token),sleep:Bun.sleep,
	ping:()=>({app:"workbench",version,db:DB_PATH,pid:serverProcess.pid,lan}),
	live(req,srv,device) {
		const {id,upgrade} = (srv as unknown as {request:Incoming}).request;
		const ch = channels.get(id);
		if (!ch || !upgrade || req.method !== "GET" || new URL(req.url).pathname !== LIVE_PATH)
			return Response.json({error:"not a WebSocket"},{status:400});
		ch.peer = {id:String(id),device,item:null};
		return undefined;
	},
});

// Only local boards can offer this transition. The Blood host watches
// the pairing file and shuts the listener down once the board moves.
const denied = () => Response.json({error:"a board is joined only from the board's own page on this computer"},{status:403});
const joinRoute = {
	GET:(req:Request,srv:Server)=>localRead(req,srv) ?
		Response.json({joined:readSync()?.url ?? ""},{headers:{"cache-control":"no-store"}}) : denied(),
	async POST(req:Request,srv:Server) {
		if (!boardOnly(req,srv)) return denied();
		try {
			const {link,name} = await req.json() as {link?:unknown,name?:unknown};
			if (typeof link !== "string" || !link.trim()) throw Error("paste the pairing link from a device that's on the board (Settings → Data → Add a device)");
			if (!linkCode(link)) throw Error("That address has no pairing code in it. Copy the whole link from Add a device: it ends in /pair?code=…");
			const said:string[] = [];
			const result = await syncOn(link.trim(),{name:typeof name==="string" && name.trim() ? name.trim().slice(0,60):undefined,log:l=>said.push(l)});
			return Response.json({joined:result.cfg.url,uploaded:result.uploaded,said},{status:201});
		} catch(e) {
			return Response.json({error:(e as Error).message},{status:400});
		}
	},
};
const match = compile(gate.routes({...routes,"/api/sync/join":joinRoute}));

// Backups and exports can outgrow a single IPC message by orders of
// magnitude. Read only on a native pull and release snapshots on abort.
const CHUNK = 256*1024;
async function pull(id:number,ch:Channel) {
	let part = ch.rest;
	if (!part) {
		const next = await ch.read!.read();
		if (!channels.has(id)) return;
		if (next.done) {
			channels.delete(id);
			send({t:"end",id});
			return;
		}
		part = next.value;
	}
	ch.rest = part.length > CHUNK ? part.subarray(CHUNK) : undefined;
	send({t:"chunk",id,body:Buffer.from(part.subarray(0,CHUNK)).toString("base64")});
}
async function respond(e:Incoming,ch:Channel,res:Response) {
	if (!channels.has(e.id)) {
		await res?.body?.cancel();
		return;
	}
	const id = e.id;
	if (!res && ch.peer) {
		send({t:"upgrade",id});
		return;
	}
	const headers:HeadersList = [...res.headers];
	const status = res.status;
	if (e.method==="HEAD" || !res.body) {
		await res.body?.cancel();
	} else if (res.headers.has("content-disposition")) {
		ch.read = res.body.getReader();
		send({t:"stream",id,status,headers});
		return;
	} else {
		const data = Buffer.from(await res.arrayBuffer());
		if (!channels.has(id)) return;
		if (data.length > CHUNK) {
			ch.read = new Response(data).body!.getReader();
			send({t:"stream",id,status,headers});
			return;
		}
		channels.delete(id);
		send({t:"response",id,status,headers,body:data.toString("base64")});
		return;
	}
	channels.delete(id);
	send({t:"response",id,status,headers,body:""});
}
async function request(e:Incoming) {
	const ch:Channel = {controller:new AbortController()};
	channels.set(e.id,ch);
	let req:Request;
	try {
		req = new Request(e.url,{method:e.method,headers:e.headers,signal:ch.controller.signal,
			body:e.body && e.method!=="GET" && e.method!=="HEAD" ? Buffer.from(e.body,"base64"):undefined});
	} catch {
		return respond(e,ch,new Response("bad request",{status:400}));
	}
	const srv = {request:e,requestIP:()=>({address:e.ip})} as unknown as Server;
	const found = match(new URL(req.url).pathname);
	const res = found ? await dispatch(found,req,srv) : gate.check(req,srv) ?? new Response("not found",{status:404});
	// A successful join installed the pairing file. Do not query SQLite
	// again while the native host drains that last response.
	if (!["GET","HEAD"].includes(req.method) && res.ok && !moved()) {
		dropRevoked();
		pulse.changed();
	}
	return respond(e,ch,res);
}

let landingAt = 0, first = true;
const jobs = {
	backup() {
		const last = listBackups()[0];
		if (!last || Date.now()-last.at.getTime() >= 23*3600000) {
			backup(db);
			void refreshAnalytics(db).catch(e=>console.error("Analytics refresh failed",e));
			tidy(db);
		}
		if (first) {
			first = false;
			pruneDayVersions(db);
		}
	},
	async landing() { await landingNightly(db,{get:()=>landingAt,set:ms=>{landingAt=ms;}}); },
	async days() { await publishDays(db); },
	async trackers() { for (const t of await runDue(db)) if (t.error) console.error(t.error); },
	asks() { if (applyDue(db).length) pulse.changed(); },
	async agents() {
		pollRuns(db);
		await sendUnblocked(db);
		await runAutopilot(db);
	},
};
const running = new Set<string>();
async function maintain(name:string) {
	if (!Object.hasOwn(jobs,name) || running.has(name) || moved()) return;
	running.add(name);
	try { await jobs[name as keyof typeof jobs](); }
	catch(e) { console.error(name+" failed",e); }
	finally { running.delete(name); }
}

async function event(e:Event) {
	if (e.t==="maintenance") return maintain(e.job);
	if (e.t==="request") {
		if (moved()) return send({t:"response",id:e.id,status:409,headers:[],body:""});
		return request(e);
	}
	if (moved()) return;
	const ch = channels.get(e.id);
	if (!ch) return;
	switch (e.t) {
		case "open": joined(e.id,ch); break;
		case "message": {
			dropRevoked();
			const peer = peers.get(e.id), m = readFromPage(e.text);
			if (peer && m) {
				peer.item = m.item;
				pulse.moved();
			}
			break;
		}
		case "abort": case "close": cancel(e.id,ch); break;
		case "pull": return pull(e.id,ch);
	}
}

const input = createInterface({input:process.stdin,crlfDelay:Infinity});
input.on("line",line=>{
	const e:Event = JSON.parse(line);
	void event(e).catch(err=>{
		console.error("Local board request failed",err);
		if (e.t==="maintenance") return;
		const ch = channels.get(e.id);
		if (ch) cancel(e.id,ch);
		if (e.t==="request") send({t:"response",id:e.id,status:500,headers:[],body:""});
		else send({t:"abort",id:e.id});
	});
});
input.on("close",()=>process.exit(0));
if (moved()) process.exit(75);
send({t:"ready"});
if (!demo) {
	resumeShares(db);
	startUpdateChecks(db);
	void refreshUsage().catch(e=>console.error("Usage scan failed",e));
}
