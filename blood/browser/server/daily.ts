// Keep only the presentation template from the web application. On a
// desktop all data selection, escaping and publication happen natively.
import { dayPage, dayTitle, type DayData } from "../../../src/day";
import { htmlText } from "../../../src/db";
import { settingDefs } from "../../../src/settings";

const sample:DayData={day:"2020-03-01",from:"",to:"",name:"",projects:[],generated:""};
const html=dayPage(sample,"@day-signature@")
    .replace(dayTitle(sample.day),"@day-title@")
    .replace(JSON.stringify(sample),"@day-json@")
    .replace("const NAME = D.name || "+JSON.stringify(settingDefs().name.default),"const NAME = D.name || \"Konstantinos\"");
const parts=html.split(/@day-(?:signature|title|json)@/);
if(parts.length!==4 || !parts[2].endsWith("const D = ")) throw Error("Unexpected day template");
for (const [k,v] of [...parts,htmlText(html)].entries()) {
    const lines=v.split("\n").map((line,i)=>JSON.stringify((i?"\n":"")+line).replaceAll("??","?\"\"?"));
    console.log("static const char day_part_"+k+"[] =\n"+lines.join("\n")+";");
}
console.log("static const char day_version[]="+JSON.stringify(Bun.hash(html).toString(36))+";");
