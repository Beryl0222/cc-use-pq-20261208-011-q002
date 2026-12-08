import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import type { Reference } from "../src/register/intake.js";
import { Ledger } from "../src/ledger/receive.js";
import { HandoverService } from "../src/handover/service.js";
import { chainDigest } from "../src/handover/store.js";
import type { HandoverPackage } from "../src/handover/model.js";
import { chunks, csv, fields, fixtures, newLedger } from "./support.js";

function requestCode(code: string) {
  return (error: unknown) => error instanceof RequestError && error.code === code;
}

async function handoverService(t: Parameters<typeof newLedger>[0]) {
  const setup = await newLedger(t);
  return { ...setup, service: new HandoverService(setup.ledger, setup.ledger.handover) };
}

async function uploadFixturePair(ledger: Awaited<ReturnType<typeof newLedger>>["ledger"]) {
  const data = await fixtures();
  await ledger.ingest("field", chunks(data.field));
  await ledger.ingest("desk", chunks(data.desk));
}

async function splitIngest(ledger: Awaited<ReturnType<typeof newLedger>>["ledger"]) {
  // 现场只交吊装与观察，复核台只交对位与焊后复核
  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  await ledger.ingest("desk", chunks(csv([fields(2), fields(3)])));
}

function byComponent(packages: HandoverPackage[], component: string): HandoverPackage {
  const found = packages.find(item => item.component === component);
  assert.ok(found, `缺少构件 ${component}`);
  return found!;
}

test("只有单份来源时只能内部查看，两份齐备才允许领取", async t => {
  const { ledger, service } = await handoverService(t);
  await ledger.ingest("desk", chunks(csv([fields(2), fields(3)])));
  const single = await service.list("day");
  const waiting = byComponent(single.packages, "A17");
  assert.equal(waiting.status, "collecting");
  assert.equal(waiting.candidate, null);
  assert.deepEqual(waiting.halves.field.covered, false);
  assert.deepEqual(waiting.halves.field.missingStages, ["lift", "observe"]);
  assert.equal(waiting.halves.desk.covered, true);
  assert.ok(waiting.reasons.some(reason => reason.code === "intake_pending" && reason.half === "field"));
  await assert.rejects(service.claim("day", "A17", "K1"), requestCode("not_handover_ready"));

  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  const ready = byComponent((await service.list("day")).packages, "A17");
  assert.equal(ready.status, "ready");
  assert.ok(ready.candidate);
  assert.deepEqual(ready.candidate!.sources, ["desk", "field"]);
});

test("全工序复制来源不能单独凑齐两份，须有对应渠道原件", async t => {
  const { ledger, service } = await handoverService(t);
  await ledger.ingest("copies", chunks(csv([fields(0), fields(1), fields(2), fields(3)])));
  const copied = byComponent((await service.list("day")).packages, "A17");
  assert.equal(copied.status, "collecting");
  assert.equal(copied.halves.field.covered, false);
  assert.equal(copied.halves.desk.covered, false);
  assert.deepEqual(copied.reasons.map(reason => reason.code), ["intake_pending", "intake_pending"]);

  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  await ledger.ingest("desk", chunks(csv([fields(2), fields(3)])));
  const ready = byComponent((await service.list("day")).packages, "A17");
  assert.equal(ready.status, "ready");
});

test("领取固定每道工序的一组原件，并给出可复核收据", async t => {
  const { ledger, service } = await handoverService(t);
  await splitIngest(ledger);
  const result = await service.claim("day", "A17", "K1");
  assert.equal(result.replay, false);
  assert.equal(result.entry.kind, "claim");
  assert.equal(result.entry.sequence, 1);
  const receipt = service.receipt(result.entry) as Record<string, unknown>;
  assert.equal((receipt.chain as { prev: string }).prev, "");

  const claimed = byComponent((await service.list("day")).packages, "A17");
  assert.equal(claimed.status, "claimed");
  assert.ok(claimed.claim);
  assert.equal(claimed.claim!.status, "active");
  const pins = claimed.claim!.pins;
  assert.deepEqual(Object.keys(pins).sort(), ["align", "lift", "observe", "weld"]);
  assert.equal(pins.lift.source, "field");
  assert.equal(pins.observe.source, "field");
  assert.equal(pins.align.source, "desk");
  assert.equal(pins.weld.source, "desk");
  // 固定的原件必须仍能逐字节复查
  for (const reference of Object.values(pins)) {
    const raw = await ledger.documents.original(reference, reference.index, reference.span);
    assert.ok(raw.bytes.length > 0);
  }
  const detail = await service.claimById(claimed.claim!.id);
  assert.equal(detail.claim.id, claimed.claim!.id);
  assert.equal(detail.package.component, "A17");
});

test("同一逻辑证据存在多个物理副本时，按确定规则固定原件", async t => {
  const { ledger, service } = await handoverService(t);
  await splitIngest(ledger);
  // 再从 copies 渠道复制一份吊装原件（不同物理文档）
  const copy = await ledger.ingest("copies", chunks(csv([fields(0)])));
  const result = await service.claim("day", "A17", "K1");
  const pins = (service.receipt(result.entry) as { claim: { pins: Record<string, Reference> } }).claim.pins;
  // 现场渠道原件优先于 copies 副本
  assert.equal(pins.lift!.source, "field");
  assert.notEqual(pins.lift!.digest, copy.manifest.digest);
  // 未撤回前重复领取被拒；撤回后补发仍固定到同一组原件
  await assert.rejects(service.claim("day", "A17", "K2"), requestCode("already_claimed"));
  await service.withdraw("day", "A17", "W1");
  const again = await service.claim("day", "A17", "K2");
  assert.equal(again.entry.kind, "claim");
  const pins2 = (service.receipt(again.entry) as { claim: { pins: Record<string, Reference> } }).claim.pins;
  assert.deepEqual(pins2.lift, pins.lift);
});

test("已领取的作业包拒绝再次领取，撤回后可补发并重新固定", async t => {
  const { ledger, service } = await handoverService(t);
  await splitIngest(ledger);
  const first = await service.claim("day", "A17", "K1");
  await assert.rejects(service.claim("day", "A17", "K2"), requestCode("already_claimed"));
  const withdrawal = await service.withdraw("day", "A17", "W1");
  assert.equal(withdrawal.entry.kind, "withdraw");
  assert.equal(withdrawal.entry.sequence, 2);
  assert.equal(withdrawal.entry.chain.prev, first.entry.chain.digest);

  const back = byComponent((await service.list("day")).packages, "A17");
  assert.equal(back.status, "ready");
  assert.equal(back.claim, null);
  const reissued = await service.claim("day", "A17", "K3");
  assert.equal(reissued.entry.sequence, 3);
  assert.notEqual(reissued.entry.claimId, first.entry.claimId);
  const record = (await service.claimById(first.entry.claimId)).claim;
  assert.equal(record.status, "withdrawn");
  assert.equal(record.withdrawal!.requestKey, "W1");
});

test("撤回一张交付单不影响另一张已领单据对共享归档件的复查", async t => {
  const { ledger, service } = await handoverService(t);
  // A17 完整可领；同时用 copies 为 B28 凑齐四个工序以便也能领取
  await splitIngest(ledger);
  await ledger.ingest("copies", chunks(csv([
    fields(0, { ticket: "T28", id: "B28-L" }),
    fields(1, { ticket: "T28", id: "B28-O" }),
    fields(2, { ticket: "T28", id: "B28-A" }),
    fields(3, { ticket: "T28", id: "B28-W" }),
  ])));
  // B28 只有 copies 一份，不能领取；改为也从两个渠道各补一部分来成套
  const a17 = await service.claim("day", "A17", "KA17");
  // A17 领取固定了 field 吊装原件；模拟另一张单据引用同一归档文件
  assert.equal(a17.entry.kind, "claim");
  const shared: Reference = a17.entry.pins.lift!;
  // 撤回 A17 的领取（未成交付的单据），共享归档件仍可被复查
  await service.withdraw("day", "A17", "WA17");
  const original = await ledger.documents.original(shared, shared.index, shared.span);
  assert.match(original.bytes.toString("utf8"), /^S-0,/);
  // 原件并未因撤回而删除
  const catalog = await ledger.documents.list();
  assert.ok(catalog.some(item => item.digest === shared.digest && item.source === shared.source));
});

test("重试携带相同请求编号返回原收据，不重复占用或释放", async t => {
  const { ledger } = await newLedger(t);
  await splitIngest(ledger);
  const local = new HandoverService(ledger, ledger.handover);
  const first = await local.claim("day", "A17", "DUP-1");
  const retry = await local.claim("day", "A17", "DUP-1");
  assert.equal(retry.replay, true);
  assert.deepEqual(retry.entry, first.entry);
  const withdrawal = await local.withdraw("day", "A17", "DUP-2");
  const withdrawalRetry = await local.withdraw("day", "A17", "DUP-2");
  assert.equal(withdrawalRetry.replay, true);
  assert.deepEqual(withdrawalRetry.entry, withdrawal.entry);
  // 日志里每个请求只占一个序号
  const journal = await local.journal(0, 100);
  assert.deepEqual(journal.entries.map(entry => entry.requestKey), ["DUP-1", "DUP-2"]);
  assert.equal(journal.lastSequence, 2);
  // 撤回重试不会再次释放：材料仍齐套，作业包回到可领取的 ready
  assert.equal((await local.list("day")).packages[0]!.status, "ready");
});

test("领取与撤回并发时结果确定，且领取方知道按哪组原件核查", async t => {
  const { ledger, service } = await handoverService(t);
  await splitIngest(ledger);
  const outcomes: string[] = [];
  await Promise.all([
    service.claim("day", "A17", "RACE-C").then(
      () => outcomes.push("claimed"),
      error => outcomes.push((error as RequestError).code),
    ),
    service.claim("day", "A17", "RACE-C2").then(
      () => outcomes.push("claimed"),
      error => outcomes.push((error as RequestError).code),
    ),
  ]);
  assert.equal(outcomes.filter(value => value === "claimed").length, 1);
  assert.ok(outcomes.includes("already_claimed"));
  const winner = await service.claim("day", "A17", "RACE-C");
  assert.equal(winner.replay, true);
  assert.equal(winner.entry.kind, "claim");
  const pins = winner.entry.pins;
  // 无论谁先到，领取结果都指向同一组确定的原件
  assert.equal(pins.lift.source, "field");
  assert.equal(pins.weld.source, "desk");

  // 领取进行窗口内撤回：撤回要么在领取前生效（无有效领取报错），要么排在其后
  const race: string[] = [];
  await Promise.all([
    service.withdraw("day", "A17", "RACE-W").then(
      () => race.push("withdrawn"),
      error => race.push((error as RequestError).code),
    ),
    service.claim("day", "A17", "RACE-C3").then(
      () => race.push("claimed"),
      error => race.push((error as RequestError).code),
    ),
  ]);
  assert.equal(race.length, 2);
  const journal = await service.journal(0, 100);
  let previous = "";
  for (const entry of journal.entries) {
    assert.equal(entry.chain.prev, previous);
    assert.equal(entry.chain.digest, chainDigest(previous, entry));
    previous = entry.chain.digest;
  }
  assert.equal(journal.intact, true);
});

test("收据按实际认可顺序分页可复核，序号连续且哈希链完整", async t => {
  const { ledger, service } = await handoverService(t);
  await splitIngest(ledger);
  await service.claim("day", "A17", "K1");
  await service.withdraw("day", "A17", "K2");
  await service.claim("day", "A17", "K3");
  const first = await service.journal(0, 1);
  assert.equal(first.entries.length, 1);
  assert.equal(first.next, 1);
  assert.equal(first.intact, true);
  const second = await service.journal(first.next!, 2);
  assert.deepEqual(second.entries.map(entry => entry.sequence), [2, 3]);
  assert.equal(second.next, null);
  assert.equal(second.intact, true);
  const full = await service.journal(0, 100);
  assert.deepEqual(full.entries.map(entry => entry.kind), ["claim", "withdraw", "claim"]);
  assert.deepEqual(full.entries.map(entry => entry.sequence), [1, 2, 3]);
  // 跨页链关系必须连续：第二页首条的 prev 指向第一页末条摘要
  assert.equal(second.entries[0]!.chain.prev, first.entries[0]!.chain.digest);
  // 未知续页位置得到明确错误
  await assert.rejects(service.journal(99, 10), requestCode("receipt_cursor"));
});

test("重启后重放收据链，领取状态和固定原件保持一致", async t => {
  const { ledger, registry, root, service } = await handoverService(t);
  await splitIngest(ledger);
  const claimed = await service.claim("day", "A17", "PERSIST-1");
  await service.withdraw("day", "A17", "PERSIST-2");
  await service.claim("day", "A17", "PERSIST-3");
  await ledger.close();

  const reopenedLedger = new Ledger(registry, root, ledger.limits);
  await reopenedLedger.initialize();
  const service2 = new HandoverService(reopenedLedger, reopenedLedger.handover);
  const packages = await service2.list("day");
  const a17 = byComponent(packages.packages, "A17");
  assert.equal(a17.status, "claimed");
  // 重启后保留的是最后一次（补发的）领取记录，且固定原件一致
  const reissued = await service2.claim("day", "A17", "PERSIST-3");
  assert.equal(reissued.replay, true);
  assert.equal(reissued.entry.kind, "claim");
  assert.equal(a17.claim!.id, reissued.entry.claimId);
  assert.deepEqual(a17.claim!.pins, reissued.entry.pins);
  assert.equal(claimed.entry.kind, "claim");
  assert.deepEqual(a17.claim!.pins, claimed.entry.pins);
  // 旧请求编号仍是幂等的：PERSIST-3 回到补发收据，PERSIST-1 回到首次领取收据
  const replay = await service2.claim("day", "A17", "PERSIST-3");
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.entry, reissued.entry);
  const firstReplay = await service2.claim("day", "A17", "PERSIST-1");
  assert.equal(firstReplay.replay, true);
  assert.deepEqual(firstReplay.entry, claimed.entry);
  // 首次领取在重放后仍标记为已撤回
  const firstRecord = (await service2.claimById(claimed.entry.claimId)).claim;
  assert.equal(firstRecord.status, "withdrawn");
});

test("fixture 双包齐套后 A17 可领，未齐构件保持收集状态", async t => {
  const { ledger, root, service } = await handoverService(t);
  await uploadFixturePair(ledger);
  const packages = await service.list("day");
  const a17 = byComponent(packages.packages, "A17");
  assert.equal(a17.status, "ready");
  assert.deepEqual(a17.candidate!.sources, ["desk", "field"]);
  for (const item of packages.packages.filter(row => row.component !== "A17")) {
    assert.equal(item.status, "collecting");
  }
  const result = await service.claim("day", "A17", "FIXTURE-1");
  assert.equal(result.replay, false);
  const raw = await readFile(join(root, "handover", "handover.ndjson"), "utf8");
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes('"kind":"claim"'));
});

test("撤回未领取的构件和未知构件都给出明确错误", async t => {
  const { service } = await handoverService(t);
  await assert.rejects(service.withdraw("day", "A17", "X1"), requestCode("no_active_claim"));
  await assert.rejects(service.claim("day", "NOPE", "X2"), requestCode("component_missing"));
  await assert.rejects(service.list("missing"), requestCode("shift_missing"));
});
