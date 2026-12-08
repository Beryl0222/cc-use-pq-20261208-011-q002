import type { Stage } from "../register/registry.js";
import type { Reference } from "../register/intake.js";

/** 现场渠道负责的工序：吊装登记、状态观察。 */
export const FIELD_HALF: readonly Stage[] = ["lift", "observe"];
/** 复核台渠道负责的工序：对位检查、焊后复核。 */
export const DESK_HALF: readonly Stage[] = ["align", "weld"];

export type Half = "field" | "desk";

export interface HalfCoverage {
  half: Half;
  stages: Stage[];
  /** 该半套每道工序是否都有对应渠道归档的原件。 */
  covered: boolean;
  /** 尚未由对应渠道交到的工序。 */
  missingStages: Stage[];
}

export type PackageReason =
  | { code: "not_complete"; findings: string[] }
  | { code: "intake_pending"; half: Half; missingStages: Stage[] };

export interface PinnedSet {
  /** 领取时固定下来的、每道工序使用的那组原件。 */
  originals: Record<Stage, Reference>;
  /** 固定原件中出现的归档来源，按字典序排列。 */
  sources: string[];
}

export type ClaimStatus = "active" | "withdrawn";

export interface ClaimRecord {
  id: string;
  sequence: number;
  requestKey: string;
  shift: string;
  component: string;
  ticket: string;
  status: ClaimStatus;
  pins: Record<Stage, Reference>;
  createdAt: string;
  withdrawal?: {
    sequence: number;
    requestKey: string;
    at: string;
  };
}

export type PackageStatus = "collecting" | "ready" | "claimed";

export interface HandoverPackage {
  shift: string;
  component: string;
  ticket: string;
  status: PackageStatus;
  reasons: PackageReason[];
  halves: { field: HalfCoverage; desk: HalfCoverage };
  /** 成套到齐后可固定的原件组；仍在收集或被阻断时为空。 */
  candidate: PinnedSet | null;
  claim: ClaimRecord | null;
}

export interface ClaimEntry {
  kind: "claim";
  sequence: number;
  requestKey: string;
  shift: string;
  component: string;
  ticket: string;
  claimId: string;
  pins: Record<Stage, Reference>;
  at: string;
  status: 201;
}

export interface WithdrawEntry {
  kind: "withdraw";
  sequence: number;
  requestKey: string;
  shift: string;
  component: string;
  claimId: string;
  at: string;
  status: 200;
}

export type JournalEntry = ClaimEntry | WithdrawEntry;

/** 落盘条目，附带哈希链，便于按实际认可顺序复核。 */
export interface ChainLink {
  prev: string;
  digest: string;
}

export type StoredEntry =
  | (ClaimEntry & { chain: ChainLink })
  | (WithdrawEntry & { chain: ChainLink });
