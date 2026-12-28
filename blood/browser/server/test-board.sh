#!/bin/sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh build.sh "$work" --fixture
timeout 35s bun board-check.ts "$work"
timeout 35s bun access-check.ts "$work"
# Route only the test entry's two imports through the native transport.
export WB_MCP_FIXTURE="$work"
bun -e '
const entry=process.cwd()+"/../../../test/mcp.test.ts";
const result=await Bun.build({
    target:"bun",entrypoints:[entry],throw:true,external:["bun:test"],
    plugins:[{name:"native-mcp",setup(b){
        b.onResolve({filter:/^(\.\.\/src\/mcp|\.\/helpers)$/},args=>{
            if(args.importer.endsWith("/test/mcp.test.ts")) return {path:process.cwd()+"/mcp-fixture.ts"};
        });
    }}]
});
await Bun.write(process.env.WB_MCP_FIXTURE+"/mcp.test.js",result.outputs[0]);'
timeout 35s bun test "$work/mcp.test.js"
