// Feed HTTP envelopes to a real worker over anonymous pipes. This exercises
// remote-device policy without enabling a public listener on the test host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { UI } from "../../../src/ui";
import { hashOf } from "../../../src/fresh";
import { SYNC_FORMAT } from "../../../src/sync";

const [work,dist] = process.argv.slice(2);
const db = join(work,"demo.db");
const host = "127.0.0.1:4141";
const remote = "192.0.2.3";
const env = {
	HOME:work,PATH:work+":/usr/bin:/bin",XDG_RUNTIME_DIR:work,
	WB_DB:db,WB_SERVER_DEMO:"1",WB_SERVER_LAN:"0",WB_SERVER_PID:"1003",WB_APP:"1",WB_PORT:"4141",
};
const app = spawn(join(work,"host"),[join(dist,"board.cjs")],{cwd:work,env,stdio:["pipe","pipe","inherit"]});
const closed = once(app,"close");
const lines = createInterface({input:app.stdout})[Symbol.asyncIterator]();
function send(data:object) {
	app.stdin.write(JSON.stringify(data)+"\n");
}
async function read() {
	const line = await lines.next();
	if (line.done) throw Error("Unexpected route worker exit");
	return JSON.parse(line.value);
}
const notifications:{t:string,id:number}[] = [];
async function reply(id:number) {
	for (;;) {
		const msg = await read();
		if (msg.t==="send" || msg.t==="close") notifications.push(msg);
		else {
			assert.equal(msg.id,id);
			return msg;
		}
	}
}
type Options = {body?:object, method?:string, ip?:string, headers?:Record<string,string>, upgrade?:boolean, stream?:boolean};
let sequence = 0;
async function request(path:string,status:number,options:Options={}) {
	const id = ++sequence;
	const {ip="127.0.0.1",method="GET",body,headers={},upgrade=false} = options;
	send({t:"request",id,method,ip,url:"http://"+host+path,upgrade,
		body:body?Buffer.from(JSON.stringify(body)).toString("base64"):"",
		headers:Object.entries({host,"content-type":"application/json",...headers})});
	const response = await reply(id);
	if (status===101) assert.equal(response.t,"upgrade");
	else assert.equal(response.status,status,method+" "+path);
	const parts = [];
	if (response.t==="stream") {
		if (!options.stream) {
			for (;;) {
				send({t:"pull",id});
				const next = await reply(id);
				if (next.t==="end") break;
				assert.equal(next.t,"chunk");
				parts.push(Buffer.from(next.body,"base64"));
			}
		}
	} else if (response.body) parts.push(Buffer.from(response.body,"base64"));
	const data = Buffer.concat(parts);
	return {id,t:response.t,headers:new Headers(response.headers),data,json:()=>JSON.parse(data.toString())};
}

// Use a second SQLite connection to observe whether the export still holds
// a snapshot after the client disconnects. All writes target the test home.
function sqlite(statement:string) {
	const proc = Bun.spawnSync(["/usr/bin/python3","-B","-c",
		"import sqlite3,sys\ndb=sqlite3.connect(sys.argv[1],timeout=0)\n"+statement,db],{cwd:work,env});
	assert.equal(proc.exitCode,0,proc.stderr.toString());
	return proc.stdout.toString().trim();
}
try {
	assert.deepEqual(await read(),{t:"ready"});
	send({t:"maintenance",job:"backup"});
	assert.equal((await request("/api/ping",200)).json().pid,1003);
	const html = (await request("/",200)).data.toString();
	for (const [name,path] of Object.entries(UI)) {
		const bytes = readFileSync(path);
		const link = "/ui/"+name;
		const hashed = link+"?v="+hashOf(bytes);
		if (html.includes('"'+link)) assert.ok(html.includes('"'+hashed+'"'),"Versioned "+name);
		const asset = await request(hashed,200);
		assert.deepEqual(asset.data,bytes,name);
		assert.match(asset.headers.get("cache-control")!,/immutable/);
	}
	await request("/ui/constructor",404);
	const items = await request("/api/items",200);
	const cached = await request("/api/items",304,{headers:{"if-none-match":items.headers.get("etag")!}});
	assert.equal(cached.data.length,0);
	assert.equal((await request("/api/items",200,{method:"HEAD"})).data.length,0);
	const backup = readdirSync(join(work,"backups")).find(n=>n.endsWith(".db"))!;
	const path = "/api/data/backups/"+backup;
	assert.deepEqual((await request(path,200)).data,readFileSync(join(work,"backups",backup)));
	const commands = (await request(path+"/restore",200)).data.toString();
	assert.ok(commands.includes("1003") && commands.includes("local-server") && !commands.includes("board.cjs"));

	// Neither a Host header nor a forwarded IP can impersonate a local peer.
	await request("/api/items",401,{ip:remote,headers:{"x-forwarded-for":"127.0.0.1"}});
	await request("/api/live",401,{ip:remote,upgrade:true,headers:{upgrade:"websocket"}});
	await request("/api/live",403,{upgrade:true,headers:{upgrade:"websocket",origin:"http://example.invalid"}});
	await request("/api/data",403,{headers:{host:"example.invalid"}});
	await request("/api/data",403,{headers:{"sec-fetch-site":"cross-site"}});
	await request("/api/settings",403,{method:"PATCH",body:{name:"Other"},headers:{origin:"http://example.invalid"}});
	await request("/api/sync/join",403,{method:"POST",body:{},headers:{"sec-fetch-site":"cross-site"}});
	await request("/api/sync/join",400,{method:"POST",body:{link:""}});
	await request("/pair",200,{ip:remote});
	const {pairing} = (await request("/api/devices/pairing",201,{method:"POST",body:{}})).json();
	const phone = await request("/api/pair",201,{ip:remote,method:"POST",body:{code:pairing.code,name:"Test device"}});
	const cookie = phone.headers.get("set-cookie")!.split(";")[0];
	const mobile = {ip:remote,headers:{cookie}};
	await request("/api/items",200,mobile);
	await request("/api/data",403,mobile);
	const live = await request("/api/live",101,{...mobile,upgrade:true,headers:{cookie,upgrade:"websocket"}});
	send({t:"open",id:live.id});
	await request("/api/devices/"+phone.json().device.id,200,{method:"DELETE",body:{}});
	await request("/api/items",401,mobile);
	assert.ok(notifications.some(m=>m.id===live.id && m.t==="close"));

	sqlite('db.execute("UPDATE items SET body=? WHERE id=1",("x"*1500000,));db.commit()');
	const exp = await request("/api/data/export",200,{stream:true});
	assert.equal(exp.t,"stream");
	send({t:"pull",id:exp.id});
	assert.equal((await reply(exp.id)).t,"chunk");
	const checkpoint = 'print(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0])';
	assert.equal(sqlite('db.execute("UPDATE items SET body=? WHERE id=1",("y",));db.commit()\n'+checkpoint),"1");
	send({t:"abort",id:exp.id});
	await request("/api/ping",200);
	assert.equal(sqlite(checkpoint),"0");

	// Join an isolated member board with no upload. Return that HTTP answer
	// and refuse any further writes before the native listener shuts down.
	const upstream = Bun.serve({
		hostname:"127.0.0.1",port:0,
		fetch(req) {
			switch (new URL(req.url).pathname) {
				case "/api/ping": return Response.json({app:"workbench",cloud:true,sync:SYNC_FORMAT});
				case "/api/pair": return Response.json({device:{id:"local"}},{headers:{"set-cookie":"wb_device=sample; Path=/"}});
				case "/api/devices":
					if (req.headers.get("authorization")==="Bearer sample") return Response.json({you:{owner:false}});
			}
			return new Response(null,{status:403});
		},
	});
	try {
		const origin = upstream.url.origin;
		const joined = await request("/api/sync/join",201,{method:"POST",body:{link:origin+"/pair?code=DEMO"}});
		assert.equal(joined.json().joined,origin);
		assert.equal(joined.json().uploaded,false);
		assert.equal(JSON.parse(readFileSync(db+".sync.json","utf8")).url,origin);
	} finally { await upstream.stop(true); }
	await request("/api/items/1",409,{method:"PATCH",body:{body:"changed"}});
	assert.equal(sqlite('print(db.execute("SELECT body FROM items WHERE id=1").fetchone()[0])'),"y");
	console.log("Verified",Object.keys(UI).length,"UI assets, ETags, mobile pairing, gates, revocation, snapshot cancellation and handover.");
} finally {
	app.stdin.end();
	const [code] = await closed;
	assert.equal(code,0);
}
