import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { evidenceService } from "../src/service/http.js";
import { Ledger } from "../src/ledger/receive.js";
import { readRegistry } from "../src/register/registry.js";

const tmp = await mkdtemp(join(tmpdir(), "offline-shift-accept-"));
const ledger = new Ledger(await readRegistry("fixtures/registry.json"), tmp);
await ledger.initialize();
const service = evidenceService(ledger);
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address === "object");
const {port} = address;

async function upload(source: string, data: Buffer, width: number) {
  return await new Promise<{status:number;body:any}>((resolve,reject)=>{
    const client = request({port,host:"127.0.0.1",method:"POST",path:"/imports/"+source,
      headers:{"Content-Type":"text/csv"}}, response=>{
      const buffers:Buffer[]=[];
      response.on("data",chunk=>buffers.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode ?? 0,body:JSON.parse(Buffer.concat(buffers).toString())}));
      response.on("error",reject);
    });
    client.on("error",reject);
    for(let index=0;index<data.length;index+=width) client.write(data.subarray(index,index+width));
    client.end();
  });
}

const get = (path: string) => fetch("http://127.0.0.1:"+port+path);
try {
  assert.equal((await (await get("/health")).json()).ready,true);
  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  const first = await upload("field",field,1);
  const second = await upload("desk",desk,11);
  assert.equal(first.status,201);
  assert.equal(second.status,201);
  assert.equal(first.body.manifest.status,"indexed");
  assert.deepEqual((await upload("field",field,4096)).body.manifest,first.body.manifest);
  const good = await (await get("/shifts/day")).json();
  assert.ok(good.complete.length);
  assert.ok(good.components.some((row:{status:string})=>row.status!=="complete"));
  const group = "/imports/field/"+first.body.manifest.digest;
  const entries = await (await get(group+"/rows?limit=2")).json();
  const row = entries.rows[1];
  const range = "/raw/"+row.index+"?start="+row.span.start+"&end="+row.span.end;
  const original = Buffer.from(await (await get(group+range)).arrayBuffer());
  assert.deepEqual(original,field.subarray(row.span.start,row.span.end));
  const audit = await (await get(group+"/verify")).json();
  assert.equal(audit.verified,true);
  const work = await (await get("/shifts/day/desk?limit=1")).json();
  assert.equal(work.components.length,1);
  const broken = await upload("field",Buffer.concat([field,Buffer.from('"unfinished')]),2);
  assert.equal(broken.body.manifest.status,"quarantined");
  const after = await (await get("/shifts/day")).json();
  assert.deepEqual(after.complete,good.complete);
  assert.ok(after.quarantined.some((r:{digest:string})=>r.digest===broken.body.manifest.digest));

  // 交班领取：双份齐套前只供内部查看，齐套后固定原件并开出可复核收据
  const before = await (await get("/handovers/day/packages")).json();
  const waiting = before.packages.find((p:{component:string})=>p.component==="A17");
  assert.equal(waiting.status,"ready");
  assert.deepEqual(waiting.candidate.sources,["desk","field"]);
  const incomplete = before.packages.find((p:{component:string})=>p.component!=="A17");
  assert.equal(incomplete.status,"collecting");
  const claimResponse = await fetch("http://127.0.0.1:"+port+"/handovers/day/packages/A17/claims",{
    method:"POST",headers:{"X-Request-Key":"ACCEPT-CLAIM-1"},
  });
  assert.equal(claimResponse.status,201);
  const claimed = await claimResponse.json();
  assert.equal(claimed.replay,false);
  const claimId = claimed.receipt.claimId;
  const claimRetry = await fetch("http://127.0.0.1:"+port+"/handovers/day/packages/A17/claims",{
    method:"POST",headers:{"X-Request-Key":"ACCEPT-CLAIM-1"},
  });
  assert.equal(claimRetry.status,201);
  assert.equal((await claimRetry.json()).replay,true);
  const conflict = await fetch("http://127.0.0.1:"+port+"/handovers/day/packages/A17/claims",{
    method:"POST",headers:{"X-Request-Key":"ACCEPT-CLAIM-2"},
  });
  assert.equal(conflict.status,409);
  const pinned = claimed.receipt.claim.pins;
  const pinnedRaw = await get("/imports/"+pinned.lift.source+"/"+pinned.lift.digest+
    "/raw/"+pinned.lift.index+"?start="+pinned.lift.span.start+"&end="+pinned.lift.span.end);
  assert.equal(pinnedRaw.status,200);
  const withdrawResponse = await fetch("http://127.0.0.1:"+port+"/handovers/day/packages/A17/withdrawal",{
    method:"POST",headers:{"X-Request-Key":"ACCEPT-WITHDRAW-1"},
  });
  assert.equal(withdrawResponse.status,200);
  const receipts = await (await get("/handovers/day/receipts?limit=20")).json();
  assert.equal(receipts.intact,true);
  assert.deepEqual(receipts.entries.map((e:{kind:string})=>e.kind),["claim","withdraw"]);
  const claimView = await (await get("/handovers/day/claims/"+claimId)).json();
  assert.equal(claimView.claim.status,"withdrawn");
  console.log("交班结果、独立收件、出处回读、分块一致性和损坏件隔离已通过");
  console.log("双份齐备判定、领取固定原件、撤回补发与幂等收据已通过");
} finally {
  service.close();
  await once(service,"close");
  await rm(tmp,{recursive:true,force:true});
}
