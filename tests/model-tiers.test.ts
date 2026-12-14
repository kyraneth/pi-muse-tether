import { it, expect, afterEach, vi } from "vitest";
import { createMuseProvider } from "../src/provider.js";
import { museModelRoute } from "../src/model-route.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { calculateCost } from "@earendil-works/pi-ai";
import { fixtureState, openFixtureHost } from "./fixture-host.js";
const providers:any[]=[];
afterEach(async()=>{for(const p of providers) await p.retireAll();providers.length=0;fixtureState.opens=[];fixtureState.events=[];fixtureState.raw="success";fixtureState.coding="normal";vi.unstubAllEnvs();});
const user=(content:string)=>({role:"user",content});
const tools=[{name:"read",description:"fixture",parameters:{type:"object",properties:{path:{type:"string"}}}}];
for (const id of ["muse-wonder-1.0", "muse-wonder-1.0-contributor", "muse-wonder-full-1.0", "muse-wonder-full-1.0-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor", "muse-ember-1.1", "muse-spark-1.2", "muse-spark-1.2-contributor"]) {
 it(`${id} sends selected native model and tier through coding AND raw completion`,async()=>{
  vi.stubEnv("PI_MUSE_TETHER_LIVE","1");
  const opened:any[]=[];
  const p=createMuseProvider({openHost:async options=>{opened.push(options);return openFixtureHost({...options,echo:true});},promptModes:["replace"],promptMode:"replace",instructionMechanisms:["fixture"],rawCompletion:true,toolBatches:false});providers.push(p);
  p.setSessionManager({getSessionId:()=>"owner",getSessionFile:()=>"fixture",getBranch:()=>[]});
  const model={id,provider:"pi-muse-tether"};
  const first:any=await p.streamViaMuse(model,{messages:[user("one")],tools,systemPrompt:"PI"},{reasoning:"high"}).result();
  expect(first.stopReason,first.errorMessage).toBe("stop");
  const raw:any=await p.streamViaMuse(model,{messages:[user("summary")],tools:[],systemPrompt:"SUMMARY"},{reasoning:"high"}).result();
  expect(raw.stopReason,raw.errorMessage).toBe("stop");
  expect(opened.map(o=>({modelId:o.model,contributorMode:o.contributorMode}))).toEqual([museModelRoute(id),museModelRoute(id)]);
  for(const output of [first,raw]) {
   expect(output.contributorMode).toBe(museModelRoute(id)?.contributorMode);
   const route = museModelRoute(id)!;
   expect(output.responseModel).toBe(route.contributorMode === "on" ? `${route.modelId}-contributor` : route.modelId);
   expect(output.responseModelSource).toMatch(/^derived:/);
   expect(output.usage.transport.basis).toBe("msp:session/tokenUsage");
   const reference = getBuiltinModels("meta").find(m => m.id === output.responseModel);
   if (reference) {
    const cost = calculateCost(reference, {...output.usage, cost: {...output.usage.cost}});
    expect(output.usage.cost.total).toBe(cost.total);
    expect(output.usage.cost.basis).toBe("list-price-estimate");
    expect(output.usage.transport.reconciliation.priceTable).toEqual({ source: "pi-catalog", provider: "meta", model: reference.id });
    // Fixture reports complete spend but no separate reasoning split.
    expect(output.usage.transport.reason).toMatch(/reasoning not reported separately/);
   } else {
    expect(output.usage.cost.total).toBeNull();
    expect(output.usage.transport.reason).toMatch(/unknown:no-applicable-price-table/);
   }
  }
  // A tier switch is a new host, never reuse a parked opposite-tier process.
  if(id.includes("wonder")&&!id.endsWith("-contributor")) {
   const second:any=await p.streamViaMuse({...model,id:`${id}-contributor`},{messages:[user("one"),first,user("two")],tools,systemPrompt:"PI"},{reasoning:"high"}).result();
   expect(second.stopReason,second.errorMessage).toBe("stop");
   expect(opened).toHaveLength(3);expect(opened[2].contributorMode).toBe("on");
   expect(fixtureState.opens[0].closed).toBe(true);
  }
 });
}
