/**
 * Sunlight · P-36 · 自写回声守卫（C-04 §5 的 5000ms 窗口 + C-08 §3 的三条判定）
 *
 * 保存钩子的写路径：
 *   `beginWrite(path)` 先登记待发写并分配 mutationId
 *   → `vault.process` / `processFrontMatter` 原子写
 *   → 平台随即对同一 path 发 `modify`（自写回声）
 *   → `consumeSelfWrite(path)` 把这次回声消费掉，不重复格式化、不重复发 `sunlight:write`
 *   → `shouldEmit(mutationId)` 在 5000ms 窗口内对同 id 返回 false（同一次写只发一次事件）
 *
 * 窗口常量直接复用 `core/event-bus/loop-guard.ts` 的 `LOOP_GUARD_WINDOW_MS`（C-08 §9.3：
 * 不得另设第二个 5000ms 值）。本类不替换 loop-guard：task-table 等写路径仍走 LoopGuard，
 * 这里只补「按 path 消费自写回声」这一层。
 */
import { LOOP_GUARD_WINDOW_MS } from "../../core/event-bus/loop-guard";
import { nextMutationId } from "../../core/mutation/mutation-id";

export { LOOP_GUARD_WINDOW_MS };

/** 与 loop-guard 同量级的容量上限，防止长会话 Map 无界增长。 */
export const WRITE_GUARD_MAX_ENTRIES = 1000;

export interface WriteGuardStats {
  issued: number;
  emitted: number;
  dropped: number;
  echoDropped: number;
  cleaned: number;
}

export interface SelfWriteMatch {
  matched: boolean;
  mutationId: string;
}

export interface WriteGuardOptions {
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface PendingWrite {
  mutationId: string;
  ts: number;
}

export class WriteGuard {
  private readonly pending = new Map<string, PendingWrite[]>();
  private readonly emitted = new Map<string, number>();
  private readonly stats: WriteGuardStats = {
    issued: 0,
    emitted: 0,
    dropped: 0,
    echoDropped: 0,
    cleaned: 0,
  };
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;

  constructor(options: WriteGuardOptions = {}) {
    this.windowMs = options.windowMs ?? LOOP_GUARD_WINDOW_MS;
    this.maxEntries = options.maxEntries ?? WRITE_GUARD_MAX_ENTRIES;
    this.clock = options.now ?? (() => Date.now());
  }

  get windowMsValue(): number {
    return this.windowMs;
  }

  /** 登记一次待发写；返回本次写的 mutationId（C-04 §1 形状）。 */
  beginWrite(path: string, now: number = this.clock()): string {
    this.cleanup(now);
    const mutationId = nextMutationId();
    const list = this.pending.get(path) ?? [];
    list.push({ mutationId, ts: now });
    this.pending.set(path, list);
    this.stats.issued += 1;
    this.enforceCapacity();
    return mutationId;
  }

  /** 同 id 在窗口内再次出现 → false（丢弃并计数）；首次出现 → true。 */
  shouldEmit(mutationId: string, now: number = this.clock()): boolean {
    this.cleanup(now);
    const last = this.emitted.get(mutationId);
    if (last !== undefined && now - last < this.windowMs) {
      this.stats.dropped += 1;
      return false;
    }
    this.emitted.delete(mutationId);
    this.emitted.set(mutationId, now);
    this.stats.emitted += 1;
    this.enforceCapacity();
    return true;
  }

  /**
   * 平台 `modify` 到达时调用：该 path 有窗口内的待发写 → 这是自写回声，消费一次并丢弃。
   * 只消费一条（一次写对应一次回声），不会误吞用户 5 秒内的下一次保存。
   */
  consumeSelfWrite(path: string, now: number = this.clock()): SelfWriteMatch {
    this.cleanup(now);
    const list = this.pending.get(path);
    if (list === undefined || list.length === 0) {
      return { matched: false, mutationId: "" };
    }
    const entry = list.shift();
    if (list.length === 0) {
      this.pending.delete(path);
    }
    if (entry === undefined || now - entry.ts > this.windowMs) {
      return { matched: false, mutationId: "" };
    }
    this.stats.echoDropped += 1;
    return { matched: true, mutationId: entry.mutationId };
  }

  /** 写失败/取消时撤销登记，避免把下一次用户保存误判成回声。 */
  abortWrite(path: string, mutationId: string): void {
    const list = this.pending.get(path);
    if (list === undefined) {
      return;
    }
    const next = list.filter((entry) => entry.mutationId !== mutationId);
    if (next.length === 0) {
      this.pending.delete(path);
    } else {
      this.pending.set(path, next);
    }
  }

  /** 当前未消费的待发写条数（证据用）。 */
  pendingCount(): number {
    let total = 0;
    for (const list of this.pending.values()) {
      total += list.length;
    }
    return total;
  }

  snapshot(): WriteGuardStats {
    return { ...this.stats };
  }

  reset(): void {
    this.pending.clear();
    this.emitted.clear();
    this.stats.issued = 0;
    this.stats.emitted = 0;
    this.stats.dropped = 0;
    this.stats.echoDropped = 0;
    this.stats.cleaned = 0;
  }

  private cleanup(now: number): void {
    for (const [path, list] of [...this.pending.entries()]) {
      const kept = list.filter((entry) => now - entry.ts <= this.windowMs);
      this.stats.cleaned += list.length - kept.length;
      if (kept.length === 0) {
        this.pending.delete(path);
      } else {
        this.pending.set(path, kept);
      }
    }
    for (const [id, ts] of [...this.emitted.entries()]) {
      if (now - ts > this.windowMs) {
        this.emitted.delete(id);
        this.stats.cleaned += 1;
      }
    }
  }

  private enforceCapacity(): void {
    while (this.emitted.size > this.maxEntries) {
      const oldest = this.emitted.keys().next();
      if (oldest.done === true) {
        return;
      }
      this.emitted.delete(oldest.value);
      this.stats.cleaned += 1;
    }
  }
}
