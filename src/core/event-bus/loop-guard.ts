/**
 * P-11 / C-04 §5 · 回环守卫（5 秒同 id 丢弃 + 次级回声丢弃）。
 *
 * 数据结构：
 * - `seen: Map<mutationId, lastTsMs>` —— 同 id 窗口；键统一用 `string`（禁止 `String(id)` 与数字混用，
 *   失败模式①）。窗口用注入的单调时钟 `now` 算，不用墙钟；
 * - `echo: Map<source, Map<path, lastTsMs>>` —— C-04 §5.3 次级回声：同 source + 至少一个相同 path
 *   在 5000ms 内再次出现即丢弃并计入 `echoDropped`；
 * - 每 60 秒清一次过期键（卡面「Map 每 60 秒清一次过期键防止无界增长」），容量上限 1000（C-04 §5.1），
 *   超限先淘汰最旧项。
 */

export const LOOP_GUARD_WINDOW_MS = 5000 as const;
export const LOOP_GUARD_CLEANUP_MS = 60000 as const;
export const LOOP_GUARD_MAX_ENTRIES = 1000 as const;

export interface LoopGuardStats {
  /** 同 id 窗口丢弃次数（A2 的 droppedCount 就是它）。 */
  dropped: number;
  /** 次级回声丢弃次数。 */
  echoDropped: number;
  /** 被清理/淘汰的键数。 */
  cleaned: number;
}

export interface LoopGuardOptions {
  windowMs?: number;
  maxEntries?: number;
  cleanupIntervalMs?: number;
}

export class LoopGuard {
  private readonly seen = new Map<string, number>();
  private readonly echo = new Map<string, Map<string, number>>();
  private readonly stats: LoopGuardStats = { dropped: 0, echoDropped: 0, cleaned: 0 };
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly cleanupIntervalMs: number;
  private lastCleanup = Number.NEGATIVE_INFINITY;

  constructor(options: LoopGuardOptions = {}) {
    this.windowMs = options.windowMs ?? LOOP_GUARD_WINDOW_MS;
    this.maxEntries = options.maxEntries ?? LOOP_GUARD_MAX_ENTRIES;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? LOOP_GUARD_CLEANUP_MS;
  }

  /** A2 的 droppedCount。 */
  get droppedCount(): number {
    return this.stats.dropped;
  }

  get echoDroppedCount(): number {
    return this.stats.echoDropped;
  }

  get size(): number {
    return this.seen.size;
  }

  snapshot(): LoopGuardStats {
    return { ...this.stats };
  }

  /**
   * 同 id 判定：`now - lastTs < windowMs` → 丢弃（计数 +1，不刷新 ts）；
   * 否则放行并刷新 ts。返回 true = 应丢弃。
   *
   * 半开区间来自 C-04 §5.2（`dt < 5000` 才丢，恰好 5000ms 放行）：P-26 OPEN-24(d) 把原
   * `<=` 改为 `<`；`shouldDropEcho` 仍是 C-04 §5.3 的「5000ms 内」语义，保持不变。
   */
  shouldDrop(id: string, now: number): boolean {
    this.maybeCleanup(now);
    const key = String(id);
    const last = this.seen.get(key);
    if (last !== undefined && now - last < this.windowMs) {
      this.stats.dropped += 1;
      return true;
    }
    // 刷新 ts 并把键挪到 Map 尾部，淘汰时先丢最旧。
    this.seen.delete(key);
    this.seen.set(key, now);
    this.enforceCapacity();
    return false;
  }

  /**
   * 次级回声判定：同 source 且至少一个相同 path 在窗口内已出现 → 丢弃（计数 +1）。
   * 首次出现（或窗口过期）则刷新该批 path 的 ts 并放行。
   */
  shouldDropEcho(source: string, paths: readonly string[], now: number): boolean {
    this.maybeCleanup(now);
    let byPath = this.echo.get(source);
    if (byPath !== undefined) {
      for (const path of paths) {
        const last = byPath.get(path);
        if (last !== undefined && now - last <= this.windowMs) {
          this.stats.echoDropped += 1;
          return true;
        }
      }
    }
    if (byPath === undefined) {
      byPath = new Map<string, number>();
      this.echo.set(source, byPath);
    }
    for (const path of paths) {
      byPath.set(path, now);
    }
    return false;
  }

  /** 清理窗口外的过期键；返回清理条数。 */
  cleanup(now: number): number {
    let removed = 0;
    for (const [id, ts] of [...this.seen.entries()]) {
      if (now - ts > this.windowMs) {
        this.seen.delete(id);
        removed += 1;
      }
    }
    for (const [source, byPath] of [...this.echo.entries()]) {
      for (const [path, ts] of [...byPath.entries()]) {
        if (now - ts > this.windowMs) {
          byPath.delete(path);
          removed += 1;
        }
      }
      if (byPath.size === 0) {
        this.echo.delete(source);
      }
    }
    this.stats.cleaned += removed;
    return removed;
  }

  /** 只清内存，不重置计数（测试/证据用）。 */
  reset(): void {
    this.seen.clear();
    this.echo.clear();
    this.stats.dropped = 0;
    this.stats.echoDropped = 0;
    this.stats.cleaned = 0;
    this.lastCleanup = Number.NEGATIVE_INFINITY;
  }

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanup < this.cleanupIntervalMs) {
      return;
    }
    this.lastCleanup = now;
    this.cleanup(now);
  }

  private enforceCapacity(): void {
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (oldest.done === true) {
        return;
      }
      this.seen.delete(oldest.value);
      this.stats.cleaned += 1;
    }
  }
}
