// Real packaged executable, synthetic demo database and loopback clients only.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpHttp } from "../../../src/mcp";
const dist=process.env.WB_BROWSER_DIST!;
const native=dist?test:test.skip;
const protocol="2025-06-18";
const modern="2026-07-28";
const headers={"content-type":"application/json","mcp-protocol-version":protocol};

native("standalone MCP protocol, shared schemas, item dependencies and every tool family",async()=>{
    const home=mkdtempSync(join(tmpdir(),"board-mcp-"));
    const path=join(home,"demo.db");
    const app=Bun.spawn([join(dist,"local-server"),"--demo"],{
        cwd:home,stdin:"pipe",stdout:"pipe",stderr:"inherit",
        env:{HOME:home,WB_DB:path,WB_PORT:"0",LANG:"C.UTF-8",PATH:"/nonexistent",XDG_RUNTIME_DIR:home}
    });
    try {
        const {value}=await app.stdout.getReader().read();
        const url="http://127.0.0.1:"+Number(new TextDecoder().decode(value))+"/mcp?project=notes";
        const send=(v:unknown,extra={})=>fetch(url,{method:"POST",headers:{...headers,...extra},body:JSON.stringify(v)});
        const rpc=async(method:string,params={},extra={})=>(await (await send({jsonrpc:"2.0",method,id:4,params},extra)).json()) as any;
        const call=async(name:string,args={},extra={})=>{
            const {result,error}=await rpc("tools/call",{name,arguments:args},extra);
            if(error||result.isError) throw new Error(name+": "+JSON.stringify(error??result));
            return result;
        };
        const data=async(name:string,args={})=>(await call(name,args)).structuredContent;
        const db=new Database(path);
        try {
            db.query("UPDATE projects SET path=? WHERE slug='notes'").run(home);
            db.run("INSERT OR REPLACE INTO settings(key,value) VALUES ('name','\"Ada\"')");
            for(const method of ["tools/list","prompts/list","resources/templates/list"]) {
                for(const version of ["2024-11-05",protocol]) {
                    const h={"mcp-protocol-version":version};
                    const expected=await mcpHttp(new Request(url,{method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:4,method}),headers:{...headers,...h,host:new URL(url).host}}),db,{loopback:true});
                    expect(await rpc(method,{},h)).toEqual(await expected.json());
                }
            }
            expect((await rpc("initialize",{protocolVersion:protocol})).result.instructions).toContain("Ada");
            const meta={_meta:{"io.modelcontextprotocol/protocolVersion":modern}};
            const discovery=(await rpc("server/discover",meta,{"mcp-protocol-version":modern,"mcp-method":"server/discover"})).result;
            expect(discovery.ttlMs).toBe(300000);
            expect(discovery.capabilities).toHaveProperty("resources");
            expect((await rpc("tools/call",{...meta,name:"list_projects"},{"mcp-protocol-version":modern,"mcp-method":"tools/call","mcp-name":"other"})).error.code).toBe(-32020);
            expect((await rpc("tools/call",{name:"permission"})).error.code).toBe(-32602);
            expect((await rpc("tools/list",{},{"x-wb-run":"8"})).result.tools.at(-1).name).toBe("permission");
            expect((await rpc("tools/call",{name:"add_item",arguments:{title:"Invalid",priority:4}})).result.isError).toBe(true);
            await expect((await send([{jsonrpc:"2.0",id:1,method:"ping"},{jsonrpc:"2.0",method:"initialized"}])).json()).resolves.toEqual([{jsonrpc:"2.0",id:1,result:{}}]);
            const stream=await send({jsonrpc:"2.0",method:"subscriptions/listen",id:7});
            expect(stream.headers.get("content-type")).toContain("text/event-stream");
            const reader=stream.body!.getReader();
            expect(new TextDecoder().decode((await reader.read()).value)).toContain("notifications/subscriptions/acknowledged");
            await reader.cancel();

            expect((await data("list_projects")).projects[0].current).toBe(true);
            const goal=(await data("add_goal",{title:"MCP parity"})).goal;
            await call("update_goal",{goal:goal.id,active:true,description:"Synthetic"});
            expect((await data("list_goals",{action:"add",title:"Not added"})).goals.length).toBe(1);
            const body="The local demo needs sample content to verify that this workflow behaves as expected.";
            const work=await data("add_item",{title:"Read the brief",body,goal:goal.id});
            const ref=work.item.ref;
            expect(ref).toMatch(/^wb-[a-z0-9]{4}$/);
            await call("start_item",{ref,branch:"feature"},{"x-wb-session":"test"});
            const decision=await data("add_item",{title:"Choose a colour",body,options:["Red","Blue"],recommended:"Blue",blocks:ref});
            expect((await data("get_item",{ref})).item.waits_on[0].ref).toBe(decision.item.ref);
            await call("answer_decision",{ref:decision.item.ref,answer:"2"});
            expect((await data("get_item",{ref})).item.status).toBe("todo");
            await call("update_item",{ref,title:"New title"});
            await call("wait_item",{ref,reason:"Waiting for a package"});
            await call("add_note",{ref,text:"Progress"});
            expect((await data("list_items",{status:["waiting"],limit:1,goal:"MCP parity"})).total).toBe(1);
            expect((await data("search",{q:"New title"})).items[0].ref).toBe(ref);
            const rule=await data("add_ruling",{text:"Use red for warnings"});
            await call("update_ruling",{id:rule.ruling.id,text:"Use blue for links"});
            expect((await data("list_rulings",{q:"blue"})).rulings.length).toBeGreaterThan(0);
            expect((await call("retire_ruling",{id:rule.ruling.id})).content[0].text).toContain("Retired");
            const img=join(home,"shot.png");
            writeFileSync(img,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"));
            await call("attach_image",{ref,path:img,caption:"Look at this"});
            const id=(await data("get_item",{ref})).item.images[0].id;
            expect((await call("get_image",{id})).content[1].mimeType).toBe("image/png");
            await call("remove_image",{id});
            await call("add_link",{label:"Example",url:"https://example.invalid",group:"Group"});
            const page={name:"sample",html:"<title>Title</title><b>Text</b>",icon:"🟢"};
            const report=await data("publish_report",page);
            expect((await data("publish_report",page)).changed).toBe(false);
            expect((await call("read_report",{report:"sample"})).content[0].text).toContain("Text");
            await call("set_report_icon",{report:report.id,icon:"🔴"});
            expect((await data("list_reports")).reports[0].id).toBe(report.id);
            await call("define_tracker",{name:"health",kind:"manual"});
            await call("record_tracker",{tracker:"health",reading:"12/15"});
            expect((await data("get_tracker",{tracker:"health"})).history).toHaveLength(1);
            expect((await data("list_trackers",{action:"remove",tracker:"health"})).trackers).toHaveLength(1);
            const job=(await data("job",{action:"start",ref,title:"Demo job"})).job;
            await call("job",{action:"update",id:job.id,progress:50});
            expect((await data("job",{action:"finish",id:job.id})).job.status).toBe("done");
            for(const name of ["vault_list","vault_get"]) {
                const args={reason:"No real vault",...(name==="vault_get"?{names:["EXAMPLE"]}:{})};
                expect((await rpc("tools/call",{name,arguments:args})).result.isError).toBe(true);
            }
            expect((await call("integration_guide")).content[0].text).toContain(home);
            expect((await call("project_overview")).content[0].text).toContain("New title");
            for(const name of ["work-on","status","next","today","integrate"])
                expect((await rpc("prompts/get",{name,arguments:{ref}})).result.messages[0].role).toBe("user");
            for(const uri of ["wb://projects","wb://item/"+ref,"wb://trackers","wb://rulings/notes","wb://project/notes","wb://report/"+report.id])
                expect((await rpc("resources/read",{uri})).result.contents[0].uri).toBe(uri);
            expect((await rpc("resources/list")).result.resources.some((v:{uri:string})=>v.uri==="wb://item/"+ref)).toBe(true);
            expect((await rpc("completion/complete",{ref:{type:"ref/prompt"},argument:{name:"ref",value:ref}})).result.completion.values).toEqual([ref]);
            const run=db.query("INSERT INTO runs(item_id,project) SELECT id,project FROM items WHERE ref=? RETURNING id").get(ref.slice(3)) as {id:number};
            const input={value:42};
            const pending=call("permission",{tool_name:"Demo",input},{"x-wb-run":String(run.id)});
            const lookup=db.query("SELECT id FROM run_permissions WHERE run_id=?");
            for(let i=0;i<60&&!lookup.get(run.id);i++) await Bun.sleep(20);
            const permission=lookup.get(run.id) as {id:number};
            const answer=await fetch(new URL("/api/permissions/"+permission.id,url),{method:"POST",headers,body:JSON.stringify({answer:"allow"})});
            expect(answer.status).toBe(200);
            expect(JSON.parse((await pending).content[0].text)).toEqual({behavior:"allow",updatedInput:input});
            await call("remove_tracker",{tracker:"health"});
            await call("finish_item",{ref,note:"Done"});
            await call("drop_item",{ref:decision.item.ref,reason:"Replaced"});
        } finally { db.close(); }
    } finally { app.stdin.end(); await app.exited; rmSync(home,{recursive:true,force:true}); }
},15000);
