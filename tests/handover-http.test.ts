import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { evidenceService } from "../src/service/http.js";
import type { Server } from "node:http";
import { chunks, csv, fields, newLedger } from "./support.js";

async function startService(t: Parameters<typeof newLedger>[0]) {
  const setup = await newLedger(t);
  const server: Server = evidenceService(setup.ledger);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => { server.close(); });
  return { ...setup, port: address.port };
}

async function call(
  port: number,
  path: string,
  method: string,
  requestKey?: string,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: requestKey ? { "X-Request-Key": requestKey } : undefined,
  });
  return { status: response.status, body: await response.json() };
}

test("交班 HTTP：未齐拒绝领取，齐套后领取并可按收据链复核", async t => {
  const { ledger, port } = await startService(t);
  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  const blocked = await call(port, "/handovers/day/packages/A17/claims", "POST", "H1");
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "not_handover_ready");

  const missingKey = await call(port, "/handovers/day/packages/A17/claims", "POST");
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.body.code, "request_key");

  await ledger.ingest("desk", chunks(csv([fields(2), fields(3)])));
  const claimed = await call(port, "/handovers/day/packages/A17/claims", "POST", "H2");
  assert.equal(claimed.status, 201);
  assert.equal(claimed.body.replay, false);
  assert.equal(claimed.body.receipt.kind, "claim");
  assert.ok(claimed.body.receipt.claimId);
  const claimId = claimed.body.receipt.claimId as string;

  // 分块/重试语义由 X-Request-Key 保证：相同编号返回原收据
  const retry = await call(port, "/handovers/day/packages/A17/claims", "POST", "H2");
  assert.equal(retry.status, 201);
  assert.equal(retry.body.replay, true);
  assert.deepEqual(retry.body.receipt, claimed.body.receipt);

  const duplicate = await call(port, "/handovers/day/packages/A17/claims", "POST", "H3");
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "already_claimed");

  const view = await call(port, "/handovers/day/packages", "GET");
  assert.equal(view.status, 200);
  const a17 = view.body.packages.find((item: any) => item.component === "A17");
  assert.equal(a17.status, "claimed");
  assert.equal(a17.claim.id, claimId);

  const detail = await call(port, `/handovers/day/packages/A17`, "GET");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.claim.id, claimId);

  const withdrawn = await call(port, "/handovers/day/packages/A17/withdrawal", "POST", "H4");
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.receipt.kind, "withdraw");
  const withdrawnRetry = await call(port, "/handovers/day/packages/A17/withdrawal", "POST", "H4");
  assert.equal(withdrawnRetry.body.replay, true);

  const receipts = await call(port, "/handovers/day/receipts?limit=10", "GET");
  assert.equal(receipts.status, 200);
  assert.equal(receipts.body.intact, true);
  assert.deepEqual(receipts.body.entries.map((entry: any) => entry.requestKey), ["H2", "H4"]);
  assert.deepEqual(receipts.body.entries.map((entry: any) => entry.sequence), [1, 2]);

  const claimDetail = await call(port, `/handovers/day/claims/${claimId}`, "GET");
  assert.equal(claimDetail.status, 200);
  assert.equal(claimDetail.body.claim.status, "withdrawn");
});

test("交班 HTTP：未知入口和错误方法得到规范错误", async t => {
  const { port } = await startService(t);
  const unknown = await call(port, "/handovers/day/unknown", "GET");
  assert.equal(unknown.status, 404);
  const badShift = await call(port, "/handovers/missing/packages", "GET");
  assert.equal(badShift.status, 404);
  const methodNotAllowed = await fetch(`http://127.0.0.1:${port}/handovers/day/receipts`, { method: "POST" });
  assert.equal(methodNotAllowed.status, 405);
});
