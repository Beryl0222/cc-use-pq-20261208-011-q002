import { createHash } from "node:crypto";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { reviewShift } from "../shift/review.js";
import { evaluateShift } from "./readiness.js";
import { HandoverStore, chainDigest } from "./store.js";
import type {
  ClaimEntry,
  ClaimRecord,
  HandoverPackage,
  StoredEntry,
  WithdrawEntry,
} from "./model.js";

interface ReplayResult<T extends StoredEntry> {
  replay: boolean;
  status: number;
  entry: T;
}

function claimId(shift: string, component: string, sequence: number): string {
  const digest = createHash("sha256")
    .update(`${shift}/${component}/${sequence}`)
    .digest("hex")
    .slice(0, 16);
  return `CL-${digest}`;
}

function toClaimRecord(
  entry: ClaimEntry,
  withdrawal?: { sequence: number; requestKey: string; at: string },
): ClaimRecord {
  const record: ClaimRecord = {
    id: entry.claimId,
    sequence: entry.sequence,
    requestKey: entry.requestKey,
    shift: entry.shift,
    component: entry.component,
    ticket: entry.ticket,
    status: "active",
    pins: entry.pins,
    createdAt: entry.at,
  };
  if (withdrawal) {
    record.status = "withdrawn";
    record.withdrawal = withdrawal;
  }
  return record;
}

function receiptOf(store: HandoverStore, entry: StoredEntry): unknown {
  if (entry.kind === "claim") {
    return {
      sequence: entry.sequence,
      kind: entry.kind,
      requestKey: entry.requestKey,
      claimId: entry.claimId,
      shift: entry.shift,
      component: entry.component,
      ticket: entry.ticket,
      pins: entry.pins,
      at: entry.at,
      chain: entry.chain,
      claim: buildClaim(store, entry),
    };
  }
  return {
    sequence: entry.sequence,
    kind: entry.kind,
    requestKey: entry.requestKey,
    shift: entry.shift,
    component: entry.component,
    claimId: entry.claimId,
    at: entry.at,
    chain: entry.chain,
  };
}

function buildClaim(store: HandoverStore, entry: ClaimEntry): ClaimRecord {
  const note = store.withdrawalFor(entry.claimId);
  const withdrawal = note && note.kind === "withdraw"
    ? { sequence: note.sequence, requestKey: note.requestKey, at: note.at }
    : undefined;
  return toClaimRecord(entry, withdrawal);
}

export class HandoverService {
  constructor(
    private readonly ledger: Ledger,
    private readonly store: HandoverStore,
  ) {}

  private requireComponent(shiftId: string, component: string): void {
    const shift = this.ledger.registry.shift(shiftId);
    if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
    if (!shift.components.includes(component)) {
      throw new RequestError(404, "component_missing", "该构件不属于此交班范围");
    }
  }

  /** 单份仍在收的构件只出现在内部视图里；成套到齐才允许领取。 */
  async list(shiftId: string): Promise<{ shift: string; packages: HandoverPackage[] }> {
    const review = await reviewShift(this.ledger, shiftId);
    const evaluated = evaluateShift(this.ledger.registry, review);
    const packages: HandoverPackage[] = evaluated.map(base => {
      const { ready, ...rest } = base;
      const active = this.store.activeClaim(shiftId, base.component);
      if (active && active.kind === "claim") {
        return { ...rest, status: "claimed", claim: buildClaim(this.store, active) };
      }
      return { ...rest, status: ready ? "ready" : "collecting", claim: null };
    });
    return { shift: shiftId, packages };
  }

  async package(shiftId: string, component: string): Promise<HandoverPackage> {
    const result = await this.list(shiftId);
    const found = result.packages.find(item => item.component === component);
    if (!found) throw new RequestError(404, "component_missing", "该构件不属于此交班范围");
    return found;
  }

  async claim(shiftId: string, component: string, requestKey: string): Promise<ReplayResult<StoredEntry>> {
    this.requireComponent(shiftId, component);
    return await this.store.withLock(async () => {
      const existing = this.store.findRequest(shiftId, component, requestKey);
      if (existing) return { replay: true, status: existing.status, entry: existing };
      const current = await this.package(shiftId, component);
      const active = this.store.activeClaim(shiftId, component);
      if (active) {
        throw new RequestError(409, "already_claimed", "该作业包已被领取，须先撤回才能再次领取");
      }
      if (current.status !== "ready" || !current.candidate) {
        throw new RequestError(409, "not_handover_ready", "现场与复核台两份未齐，暂不允许领取");
      }
      const sequence = this.store.lastSequence + 1;
      const entry: ClaimEntry = {
        kind: "claim",
        sequence,
        requestKey,
        shift: shiftId,
        component,
        ticket: current.ticket,
        claimId: claimId(shiftId, component, sequence),
        pins: current.candidate.originals,
        at: new Date().toISOString(),
        status: 201,
      };
      const stored = await this.store.append(entry);
      return { replay: false, status: 201, entry: stored };
    });
  }

  async withdraw(shiftId: string, component: string, requestKey: string): Promise<ReplayResult<StoredEntry>> {
    this.requireComponent(shiftId, component);
    return await this.store.withLock(async () => {
      const existing = this.store.findRequest(shiftId, component, requestKey);
      if (existing) return { replay: true, status: existing.status, entry: existing };
      const active = this.store.activeClaim(shiftId, component);
      if (!active) {
        throw new RequestError(409, "no_active_claim", "该作业包没有可撤回的有效领取");
      }
      const entry: WithdrawEntry = {
        kind: "withdraw",
        sequence: this.store.lastSequence + 1,
        requestKey,
        shift: shiftId,
        component,
        claimId: active.claimId,
        at: new Date().toISOString(),
        status: 200,
      };
      const stored = await this.store.append(entry);
      return { replay: false, status: 200, entry: stored };
    });
  }

  async claimById(claimId: string): Promise<{ claim: ClaimRecord; package: HandoverPackage }> {
    const found = this.store.claimRecord(claimId);
    if (!found || found.entry.kind !== "claim") {
      throw new RequestError(404, "claim_missing", "未找到对应的领取记录");
    }
    const claim = buildClaim(this.store, found.entry);
    const current = await this.package(claim.shift, claim.component);
    return { claim, package: { ...current, claim } };
  }

  receipt(entry: StoredEntry): unknown {
    return receiptOf(this.store, entry);
  }

  /** 按实际认可顺序复核收据，并重新校验哈希链；分页时从 after 处的链接关系续验。 */
  async journal(after: number, limit: number): Promise<{
    entries: StoredEntry[];
    next: number | null;
    intact: boolean;
    lastSequence: number;
  }> {
    const page = await this.store.page(after, limit);
    let expectedPrev = after === 0 ? "" : await this.store.digestAt(after);
    let intact = true;
    for (const entry of page.entries) {
      if (entry.chain.prev !== expectedPrev ||
          entry.chain.digest !== chainDigest(expectedPrev, entry)) {
        intact = false;
        break;
      }
      expectedPrev = entry.chain.digest;
    }
    return { ...page, intact, lastSequence: this.store.lastSequence };
  }
}
