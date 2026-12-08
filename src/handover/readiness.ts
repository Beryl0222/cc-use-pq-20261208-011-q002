import { STAGES } from "../register/registry.js";
import type { Registry, Stage } from "../register/registry.js";
import type { Reference } from "../register/intake.js";
import type { ComponentReview, ShiftReview } from "../shift/review.js";
import { DESK_HALF, FIELD_HALF } from "./model.js";
import type { Half, HalfCoverage, HandoverPackage, PackageReason, PinnedSet } from "./model.js";

type SourceClass = Half | "copy";

/**
 * 按登记的工序范围区分来源渠道：
 * 含吊装而不含焊后复核的是现场渠道，反之是复核台渠道；
 * 覆盖全工序的复制来源不单独构成任何一份，只能作为副本。
 */
function sourceClass(registry: Registry, sourceId: string): SourceClass {
  const source = registry.source(sourceId);
  if (!source) return "copy";
  const hasLift = source.stages.includes("lift");
  const hasWeld = source.stages.includes("weld");
  if (hasLift && !hasWeld) return "field";
  if (hasWeld && !hasLift) return "desk";
  return "copy";
}

function referenceKey(reference: Reference): string {
  return `${reference.source}.${reference.digest}.${reference.index}`;
}

function compareReference(left: Reference, right: Reference): number {
  const byKey = referenceKey(left).localeCompare(referenceKey(right), "en");
  if (byKey !== 0) return byKey;
  return left.span.start - right.span.start;
}

function originalsOf(row: ComponentReview, stage: Stage): Reference[] {
  const collected: Reference[] = [];
  for (const version of row.stages[stage]) collected.push(...version.originals);
  return collected;
}

function coverage(
  registry: Registry,
  row: ComponentReview,
  half: Half,
  stages: readonly Stage[],
): HalfCoverage {
  const missingStages: Stage[] = [];
  for (const stage of stages) {
    const present = originalsOf(row, stage).some(reference =>
      sourceClass(registry, reference.source) === half);
    if (!present) missingStages.push(stage);
  }
  return { half, stages: [...stages], covered: missingStages.length === 0, missingStages };
}

/** 每道工序固定一个物理原件：优先对应渠道的原件，其次按身份顺序取第一个副本。 */
function pinReference(
  registry: Registry,
  row: ComponentReview,
  stage: Stage,
  half: Half,
): Reference | null {
  const all = originalsOf(row, stage);
  const preferred = all.filter(reference => sourceClass(registry, reference.source) === half);
  const pool = preferred.length ? preferred : all;
  if (!pool.length) return null;
  return [...pool].sort(compareReference)[0]!;
}

function ticketOf(row: ComponentReview): string {
  for (const stage of STAGES) {
    const version = row.stages[stage][0];
    if (version) return version.evidence.ticket;
  }
  return "";
}

export interface EvaluatedPackage {
  shift: string;
  component: string;
  ticket: string;
  reasons: PackageReason[];
  halves: { field: HalfCoverage; desk: HalfCoverage };
  candidate: PinnedSet | null;
}

export function evaluatePackage(
  registry: Registry,
  review: ShiftReview,
  row: ComponentReview,
): EvaluatedPackage {
  const halves = {
    field: coverage(registry, row, "field", FIELD_HALF),
    desk: coverage(registry, row, "desk", DESK_HALF),
  };
  const reasons: PackageReason[] = [];
  if (row.status !== "complete") {
    reasons.push({ code: "not_complete", findings: row.findings.map(finding => finding.code) });
  }
  // 半套覆盖独立检查：即使整套尚未齐，仍在内部视图里说明缺哪一份。
  for (const halfCoverage of [halves.field, halves.desk]) {
    if (!halfCoverage.covered) {
      reasons.push({
        code: "intake_pending",
        half: halfCoverage.half,
        missingStages: halfCoverage.missingStages,
      });
    }
  }
  const pins = {} as Record<Stage, Reference>;
  let pinnable = true;
  for (const stage of STAGES) {
    const half: Half = FIELD_HALF.includes(stage) ? "field" : "desk";
    const pinned = pinReference(registry, row, stage, half);
    if (!pinned) {
      pinnable = false;
      break;
    }
    pins[stage] = pinned;
  }
  let candidate: PinnedSet | null = null;
  if (pinnable && reasons.length === 0) {
    const sources = [...new Set(Object.values(pins).map(reference => reference.source))].sort();
    candidate = { originals: pins, sources };
  }
  return {
    shift: review.shift,
    component: row.component,
    ticket: ticketOf(row),
    reasons,
    halves,
    candidate,
  };
}

export function evaluateShift(
  registry: Registry,
  review: ShiftReview,
): Array<Omit<HandoverPackage, "status" | "claim"> & { ready: boolean }> {
  return review.components.map(row => {
    const evaluated = evaluatePackage(registry, review, row);
    return { ...evaluated, ready: evaluated.candidate !== null };
  });
}
