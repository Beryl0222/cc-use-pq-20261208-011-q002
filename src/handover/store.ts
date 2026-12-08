import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RequestError } from "../ledger/contracts.js";
import { isId } from "../register/registry.js";
import type { JournalEntry, StoredEntry } from "./model.js";

const JOURNAL = "handover.ndjson";

export function chainDigest(previous: string, entry: JournalEntry | StoredEntry): string {
  const { chain: _chain, ...business } = entry as StoredEntry;
  return createHash("sha256").update(previous).update("\0").update(JSON.stringify(business)).digest("hex");
}

function requestKey(shift: string, component: string, key: string): string {
  return `${shift}/${component}/${key}`;
}

interface ReplayResult {
  claims: Map<string, StoredEntry>;
  withdrawn: Set<string>;
  requests: Map<string, StoredEntry>;
  sequence: number;
  lastDigest: string;
  intact: boolean;
}

/** 校验并加载哈希链；发现损坏行（含写入中断留下的半行）时停止重放。 */
async function replayJournal(path: string): Promise<ReplayResult> {
  const claims = new Map<string, StoredEntry>();
  const withdrawn = new Set<string>();
  const requests = new Map<string, StoredEntry>();
  let sequence = 0;
  let previous = "";
  let lines = 0;
  let intact = true;
  try {
    const input = createReadStream(path, { encoding: "utf8" });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        if (line === "") continue;
        let entry: StoredEntry;
        try {
          entry = JSON.parse(line) as StoredEntry;
        } catch {
          intact = false;
          break;
        }
        if (entry.chain.prev !== previous ||
            entry.chain.digest !== chainDigest(previous, entry) ||
            entry.sequence !== lines + 1) {
          intact = false;
          break;
        }
        lines++;
        previous = entry.chain.digest;
        sequence = entry.sequence;
        requests.set(requestKey(entry.shift, entry.component, entry.requestKey), entry);
        if (entry.kind === "claim") claims.set(entry.claimId, entry);
        else withdrawn.add(entry.claimId);
      }
    } finally {
      reader.close();
      input.destroy();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { claims, withdrawn, requests, sequence, lastDigest: previous, intact };
}

export class HandoverStore {
  private readonly directory: string;
  private readonly journalPath: string;
  private handle: Awaited<ReturnType<typeof open>> | null = null;
  private gate: Promise<void> = Promise.resolve();
  private sequence = 0;
  private previous = "";
  private readonly claims = new Map<string, StoredEntry>();
  private readonly withdrawn = new Set<string>();
  private readonly requests = new Map<string, StoredEntry>();

  constructor(root: string) {
    this.directory = join(root, "handover");
    this.journalPath = join(this.directory, JOURNAL);
  }

  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const replayed = await replayJournal(this.journalPath);
    if (!replayed.intact) {
      throw new Error("交班收据链不连续或损坏，拒绝继续写入");
    }
    this.claims.clear();
    this.withdrawn.clear();
    this.requests.clear();
    for (const [key, entry] of replayed.claims) this.claims.set(key, entry);
    for (const id of replayed.withdrawn) this.withdrawn.add(id);
    for (const [key, entry] of replayed.requests) this.requests.set(key, entry);
    this.sequence = replayed.sequence;
    this.previous = replayed.lastDigest;
    this.handle = await open(this.journalPath, "a");
  }

  async close(): Promise<void> {
    await this.handle?.close();
    this.handle = null;
  }

  /** 所有变更串行执行，并发请求拿到确定的认可顺序。 */
  async withLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const predecessor = this.gate;
    let release!: () => void;
    this.gate = new Promise(resolve => { release = resolve; });
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  findRequest(shift: string, component: string, key: string): StoredEntry | undefined {
    if (!isId(key)) {
      throw new RequestError(400, "request_key", "请求编号需为 1 到 64 位的字母数字、下划线或短横");
    }
    return this.requests.get(requestKey(shift, component, key));
  }

  /** 返回该构件当前仍有效的领取；已撤回的不再占用交班名额。 */
  activeClaim(shift: string, component: string): StoredEntry | undefined {
    for (const entry of this.claims.values()) {
      if (entry.kind === "claim" && entry.shift === shift && entry.component === component &&
          !this.withdrawn.has(entry.claimId)) {
        return entry;
      }
    }
    return undefined;
  }

  claimRecord(claimId: string) {
    const entry = this.claims.get(claimId);
    if (!entry || entry.kind !== "claim") return undefined;
    return { entry, withdrawn: this.withdrawn.has(claimId) };
  }

  /** 找到撤回该领取的收据条目；未撤回时返回 undefined。 */
  withdrawalFor(claimId: string): StoredEntry | undefined {
    if (!this.withdrawn.has(claimId)) return undefined;
    for (const entry of this.requests.values()) {
      if (entry.kind === "withdraw" && entry.claimId === claimId) return entry;
    }
    return undefined;
  }

  async append(entry: JournalEntry): Promise<StoredEntry> {
    if (!this.handle) throw new Error("交班存储尚未打开");
    const stored = {
      ...entry,
      chain: {
        prev: this.previous,
        digest: chainDigest(this.previous, entry),
      },
    } as StoredEntry;
    const line = JSON.stringify(stored) + "\n";
    await this.handle.writeFile(line);
    await this.handle.sync();
    this.previous = stored.chain.digest;
    this.sequence = stored.sequence;
    this.requests.set(requestKey(entry.shift, entry.component, entry.requestKey), stored);
    if (entry.kind === "claim") this.claims.set(entry.claimId, stored);
    else this.withdrawn.add(entry.claimId);
    return stored;
  }

  /** 逐条读取收据链，供外部按认可顺序复核。 */
  async *read(): AsyncIterableIterator<StoredEntry> {
    const input = createReadStream(this.journalPath, { encoding: "utf8" });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        if (line !== "") yield JSON.parse(line) as StoredEntry;
      }
    } finally {
      reader.close();
      input.destroy();
    }
  }

  async page(after: number, limit: number): Promise<{ entries: StoredEntry[]; next: number | null }> {
    const entries: StoredEntry[] = [];
    for await (const entry of this.read()) {
      if (entry.sequence <= after) continue;
      if (entries.length === limit) {
        return { entries, next: entries.at(-1)!.sequence };
      }
      entries.push(entry);
    }
    return { entries, next: null };
  }

  /** 返回指定序号条目的链摘要，供分页读取时接续校验；序号不存在时报错。 */
  async digestAt(sequence: number): Promise<string> {
    for await (const entry of this.read()) {
      if (entry.sequence === sequence) return entry.chain.digest;
    }
    throw new RequestError(400, "receipt_cursor", "续页位置不属于已认可的收据序列");
  }

  get lastSequence(): number {
    return this.sequence;
  }
}
