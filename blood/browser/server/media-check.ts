// Run against the packaged image converter and a loopback-only fake share.
// No report is published, nor does the test attempt to start a tunnel.
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {Image,serve} from "./media";

async function check() {
	const png = new Image(readFileSync(process.argv[2]));
	assert.deepEqual(png.metadata(), {width:128,height:128});
	const webp = await png.resize(64,48).webp({quality:85}).bytes();
	assert.equal(Buffer.from(webp).toString("ascii",8,12), "WEBP");
	assert.deepEqual(new Image(webp).metadata(), {width:64,height:48});
	const small = await new Image(webp).resize(32,24).webp({quality:85}).bytes();
	assert.deepEqual(new Image(small).metadata(), {width:32,height:24});
	await assert.rejects(png.resize(2001,10).bytes());
	await assert.rejects(new Image(Buffer.from("<svg/>")).resize(12,12).bytes());

	const options={
		hostname:"127.0.0.1",
		port:0,
		async fetch(request:Request) {
			const path = new URL(request.url).pathname;
			if (path==="/health") return new Response("ok", {headers:{"cache-control":"no-store"}});
			if (path==="/data" && request.method==="POST") return Response.json(await request.json());
			return new Response("not found",{status:404});
		}
	};
	assert.throws(()=>serve({...options,hostname:"0.0.0.0"}));
	const share = serve(options);
	try {
		assert.ok(share.port>0);
		assert.throws(()=>serve({...options,port:share.port}));
		const base = "http://127.0.0.1:"+share.port;
		const healthy=await fetch(base+"/health");
		assert.equal(await healthy.text(),"ok");
		assert.equal(healthy.headers.get("cache-control"),"no-store");
		assert.equal((await fetch(base+"/api/items")).status,404);
		const payload={method:"items",args:["Ελληνικά 🔄"]};
		const reply=await fetch(base+"/data",{method:"POST",body:JSON.stringify(payload)});
		assert.deepEqual(await reply.json(),payload);
	} finally { share.stop(); }
	console.log("Verified image metadata, WebP conversion and isolated loopback report sharing.");
}

check().catch(e=>{ console.error(e); process.exitCode=1; });
