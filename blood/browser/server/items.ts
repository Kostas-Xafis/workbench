// Reuse the board's vocabulary without bundling the JavaScript matcher.
// Validate the source shape at build time so an upstream change is visible.
import { THRESHOLD, words } from "../../../src/rulings";
const source = await Bun.file(new URL("../../../src/rulings.ts",import.meta.url)).text();
const expression=source.match(/const STOP = new Set\(\s*\(([\s\S]*?)\)\s*\.split\(/)?.[1];
const stem=source.match(/const STEM = (\d+);/)?.[1];
if(!expression || !stem || !/^(?:\s*"(?:[^"\\]|\\.)*"\s*\+?)+$/.test(expression)) throw Error("Unexpected ruling vocabulary");
const stop=Array.from(expression.matchAll(/"(?:[^"\\]|\\.)*"/g),m=>JSON.parse(m[0])).join("").split(/\s+/).filter(Boolean);
if(stop.length<100 || stop.filter(w=>/^[a-z]+$/.test(w)).some(w=>words(w).length>0)) throw Error("Inconsistent stop words");
console.log("#define WORD_STEM",Number(stem));
console.log("#define RULING_THRESHOLD",THRESHOLD);
console.log("static const char *stop_words[] = {"+stop.map(w=>JSON.stringify(w)).join(",")+"};");
