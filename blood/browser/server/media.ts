// Runtime adapters for the two local-only features used by images.ts and
// share.ts. The board and its HTTP listener remain in the Blood process.
import {spawn} from "node:child_process";
import {dirname, join} from "node:path";
import {Worker} from "node:worker_threads";

function dimensions(data: Buffer) {
	const magic = data.toString("latin1", 0, 4);
	if (magic === "\x89PNG" && data.toString("ascii",12,16) === "IHDR")
		return [data.readUInt32BE(16), data.readUInt32BE(20)];
	if (magic === "GIF8") return [data.readUInt16LE(6), data.readUInt16LE(8)];
	if (magic === "RIFF" && data.toString("ascii",8,12) === "WEBP") {
		switch (data.toString("ascii",12,16)) {
			case "VP8X": return [1+data.readUIntLE(24,3), 1+data.readUIntLE(27,3)];
			case "VP8L": {
				const bits = data.readUInt32LE(21);
				return [1+(bits&16383),1+((bits>>>14)&16383)];
			}
			case "VP8 ": return [data.readUInt16LE(26)&16383,data.readUInt16LE(28)&16383];
		}
	}
	if (data[0]===255 && data[1]===216) {
		let i=2;
		while (i<data.length && data[i]===255) {
			while (data[i]===255) i++;
			const marker=data[i++];
			if (marker===0xda || marker===0xd9) break;
			if (marker>=0xc0 && marker<=0xcf && marker!==0xc4 && marker!==0xc8 && marker!==0xcc)
				return [data.readUInt16BE(i+5),data.readUInt16BE(i+3)];
			const length=data.readUInt16BE(i);
			if (length<2) break;
			i+=length;
		}
	}
	throw Error("Unknown image dimensions");
}

export class Image {
	private width = 0;
	private height = 0;
	private quality = 85;
	constructor(private readonly data: Uint8Array) {}

	metadata() {
		const [width,height]=dimensions(Buffer.from(this.data.buffer,this.data.byteOffset,this.data.byteLength));
		if (!width || !height) throw Error("Invalid image dimensions");
		return {width,height};
	}

	resize(width:number,height:number) {
		this.width=width;
		this.height=height;
		return this;
	}

	webp(options:{quality:number}) {
		this.quality=options.quality;
		return this;
	}

	bytes() {
		const application=join(dirname(process.argv[1]),"local-server");
		return new Promise<Uint8Array>((resolve,reject)=>{
			const child=spawn(application,["--image",String(this.width),String(this.height),String(this.quality)],{
				stdio:["pipe","pipe","ignore"], timeout:15000,
			});
			const parts:Buffer[]=[];
			child.on("error",reject);
			child.stdin.on("error",reject);
			child.stdout.on("data",chunk=>parts.push(chunk));
			child.on("close",status=>{
				if (status!==0 || !parts.length) reject(Error("Cannot resize image"));
				else resolve(Buffer.concat(parts));
			});
			child.stdin.end(this.data);
		});
	}
}


// A report share needs an assigned loopback port synchronously, before
// launching its tunnel. Only the share's own read-only handler gets these
// requests. The listener never receives the board URL or its credentials.
const shareListener = String.raw`
const {parentPort,workerData} = require("node:worker_threads");
const {createServer} = require("node:http");
const sockets = new Map();
let next = 0;
const server = createServer((req,res)=>{
	const {url,method}=req;
	if (!url.startsWith("/") || url.startsWith("//")) return res.writeHead(400).end();
	if (sockets.size >= 32) return res.writeHead(503).end();
	const id=++next;
	sockets.set(id,res);
	res.once("close",()=>sockets.delete(id));
	const parts=[];
	let n=0;
	req.on("error",()=>res.destroy());
	req.on("data",chunk=>{
		if (res.writableEnded) return;
		n+=chunk.length;
		if (n > 4*1024*1024) return res.writeHead(413,{"Connection":"close"}).end();
		parts.push(chunk);
	});
	req.on("end",()=>{
		if (!res.writableEnded && !res.destroyed)
			parentPort.postMessage({id,url,method,body:Buffer.concat(parts)});
	});
});
server.maxConnections=64;
server.requestTimeout=30000;
server.setTimeout(30000);
parentPort.on("message",m=>{
	const res=sockets.get(m.id);
	if (!res || res.destroyed) return;
	res.writeHead(m.status,m.headers).end(Buffer.from(m.body));
});
function ready(port) {
	Atomics.store(workerData.signal,0,port);
	Atomics.notify(workerData.signal,0);
}
server.on("error",()=>ready(-1));
server.listen({port:workerData.port,host:"127.0.0.1",exclusive:true},()=>ready(server.address().port));
`;

type ShareOptions = {
	port:number;
	hostname:string;
	fetch:(req: Request)=>Response|Promise<Response>;
};
type ShareRequest = {id:number; method:string; url:string; body:Uint8Array};

export function serve(options: ShareOptions) {
	if (options.hostname!=="127.0.0.1" || !Number.isInteger(options.port) || options.port<0 || options.port>65535)
		throw Error("Invalid report share listener");
	const signal=new Int32Array(new SharedArrayBuffer(4));
	const worker=new Worker(shareListener,{eval:true,env:{},execArgv:[],workerData:{signal,port:options.port}});
	let running=true;
	function stop() {
		if (!running) return;
		running=false;
		void worker.terminate();
	}
	worker.on("error",stop);
	Atomics.wait(signal,0,0,5000);
	const port=Atomics.load(signal,0);
	if (port<=0) {
		stop();
		throw Error("Cannot open report share listener");
	}
	worker.on("message",async ({id,url,method,body}: ShareRequest)=>{
		if (!running) return;
		try {
			const req=new Request("http://127.0.0.1:"+port+url,{method,body:method==="POST"?Buffer.from(body):undefined});
			const res=await options.fetch(req);
			const data=method==="HEAD"?new ArrayBuffer(0):await res.arrayBuffer();
			if (running) worker.postMessage({id,status:res.status,headers:Object.fromEntries(res.headers),body:data},[data]);
		} catch {
			if (running) worker.postMessage({id,status:500,headers:{},body:new ArrayBuffer(0)});
		}
	});
	return {port,stop};
}
