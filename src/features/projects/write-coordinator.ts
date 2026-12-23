/**
 * P-33 · 项目面板写协调器（C-04 §2/§5，复用 F9 既有写通道，不改 core 一行）。
 *
 * 职责边界：
 * - 面板改状态**只调** `core/mutation/process.ts#writeFrontMatter`（与表格/看板/甘特同一个 F9 写通道），
 *   `mutationId` 由 `core/mutation/mutation-id.ts#nextMutationId()` 生成，绝不在面板里自己写文件；
 * - 写成功后才发 1 条 `sunlight:write` 信封（`feature.project-panel`），再让总线广播给表格/看板；
 * - 面板收到 `sunlight:write` 时只刷新自身、不反写；自身回放用 `core/event-bus/loop-guard.ts` 的
 *   5 秒同 `mutationId` 窗口丢弃（`shouldIgnoreEcho`），因此双窗并发 2 次写不会放大成第 3 次。
 *
 * 为什么不在面板里做「写完再刷新表格」：C-04 §2 规定视图层只刷新行、写只经 mutation 层；
 * 让总线把同一条信封派发给三视图，三视图各自只读刷新，写次数恒等于用户动作次数。
 *
 * 本文件不 import obsidian：Node 单测（磁盘宿主）与 Obsidian 渲染进程跑同一份实现。
 */
import { EventBus, toIsoTimestamp } from "../../core/event-bus/bus";
import { LOOP_GUARD_WINDOW_MS, LoopGuard } from "../../core/event-bus/loop-guard";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { writeFrontMatter, type MutationHost } from "../../core/mutation/process";

/** C-01 §2：任务 5 值状态机（面板不改值域，只写既有 5 值）。 */
export const TASK_STATUS_VALUES = ["todo", "doing", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUS_VALUES)[number];

/** C-04 §1：source 必须 `<feature>.<part>` 小写。 */
export const PROJECT_PANEL_SOURCE = "feature.project-panel";

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUS_VALUES as readonly string[]).includes(value);
}

export interface ProjectWriteCoordinatorOptions {
  /** F9 写通道需要的宿主（生产 = `app`；测试 = 磁盘宿主）。 */
  host: MutationHost;
  /** 事件总线；省略时只写库不发事件（单测的写路径用例）。 */
  bus?: EventBus;
  /** 注入时钟（证据/单测用）。 */
  now?: () => number;
  source?: string;
}

export type ProjectWriteCode = "ok" | "invalid-status" | "invalid-path" | "write-failed";

export interface ProjectWriteOutcome {
  ok: boolean;
  code: ProjectWriteCode;
  /** 面板只允许 source="panel"。 */
  source: "panel";
  path: string;
  /** 目标状态；非法输入时保留原文。 */
  next: string;
  /** C-04 信封 id；写失败也返回（用于日志/证据）。 */
  mutationId: string;
  /** 平台真实写入次数：成功 1 / 失败 0。 */
  written: 0 | 1;
  /** 是否发出了 `sunlight:write`（成功且配置了 bus 才是 true）。 */
  emitted: boolean;
  /** 写后是否等到 metadataCache 反映新状态（false = 超时仍广播，事件里会带 cacheLag）。 */
  cacheReady: boolean;
  /** 本次调用耗时（ms，注入时钟口径）。 */
  ms: number;
  error?: string;
}

export interface ProjectWriteRecord {
  path: string;
  status: TaskStatus;
  mutationId: string;
  at: number;
  ms: number;
}

export interface ProjectWriteStats {
  /** 调用次数（含失败/非法状态）。 */
  attempts: number;
  /** 平台成功写库次数（A3/A4 的 `writes` 就是所有面板实例的它之和）。 */
  writes: number;
  /** 发出去的 `sunlight:write` 信封数。 */
  events: number;
  /** 自身回放被 5 秒窗口丢弃的次数。 */
  ignoredEchoes: number;
  /** 外部（表格/看板/自动化）写触发面板刷新的次数。 */
  externalWrites: number;
  lastWrite: ProjectWriteRecord | null;
  lastError: string | null;
}

/**
 * 面板写协调器：一次 `setTaskStatus()` = 一次平台写 + 一条事件（成功时）。
 * 两窗口各自持有一个实例；底层 `nextMutationId()` 的序号在进程内单调，故两个 id 必异。
 */
export class ProjectWriteCoordinator {
  readonly source: string;
  private readonly host: MutationHost;
  private readonly bus: EventBus | undefined;
  private readonly now: () => number;
  /** 只记「我自己写的 mutationId」：5 秒内收到同 id = 自身回放。 */
  private readonly ownGuard: LoopGuard;
  private readonly stats: ProjectWriteStats = {
    attempts: 0,
    writes: 0,
    events: 0,
    ignoredEchoes: 0,
    externalWrites: 0,
    lastWrite: null,
    lastError: null,
  };

  constructor(options: ProjectWriteCoordinatorOptions) {
    this.host = options.host;
    this.bus = options.bus;
    this.now = options.now ?? (() => Date.now());
    this.source = options.source ?? PROJECT_PANEL_SOURCE;
    this.ownGuard = new LoopGuard({ windowMs: LOOP_GUARD_WINDOW_MS });
  }

  get windowMs(): number {
    return LOOP_GUARD_WINDOW_MS;
  }

  /**
   * 面板改一个任务的状态：只走 F9 写通道 `writeFrontMatter`，成功后再发 1 条 `sunlight:write`。
   * 面板**不**在事件回调里反写，也不为刷新再调一次写通道。
   */
  async setTaskStatus(path: string, next: string, source: "panel"): Promise<ProjectWriteOutcome> {
    const startedAt = this.now();
    const mutationId = nextMutationId();
    this.stats.attempts += 1;
    if (source !== "panel") {
      // 接口契约只有 "panel" 一个来源；非法来源按调用方错误处理，不写库。
      return this.fail(startedAt, mutationId, path, next, "invalid-path", "source 只能是 panel");
    }
    if (!isTaskStatus(next)) {
      return this.fail(startedAt, mutationId, path, next, "invalid-status", `非法状态 ${next}（合法值：${TASK_STATUS_VALUES.join("/")}）`);
    }
    const written = await writeFrontMatter(this.host, path, { status: next }, mutationId, { now: this.now });
    if (!written.ok) {
      return this.fail(startedAt, mutationId, path, next, written.reason === "invalid-path" ? "invalid-path" : "write-failed", written.error ?? written.reason ?? "write failed");
    }
    // 平台写成功后 metadataCache 可能还滞后一拍；等它反映新值再广播，
    // 否则订阅同一信封的表格/看板会读到旧 frontmatter（P-26 同源门禁的时序坑）。
    const cacheReady = await this.waitForCache(path, next);
    // 先登记「这是我写的 id」再广播：回调里 shouldIgnoreEcho() 命中即丢弃自身回放。
    this.ownGuard.shouldDrop(mutationId, this.now());
    const record: ProjectWriteRecord = { path, status: next, mutationId, at: this.now(), ms: this.now() - startedAt };
    this.stats.writes += 1;
    this.stats.lastWrite = record;
    let emitted = false;
    if (this.bus !== undefined) {
      const receipt = this.bus.emit("sunlight:write", {
        mutationId,
        source: this.source,
        paths: [path],
        ts: toIsoTimestamp(this.now()),
      });
      emitted = receipt.delivered === true;
      if (emitted) {
        this.stats.events += 1;
      }
    }
    return {
      ok: true,
      code: "ok",
      source: "panel",
      path,
      next,
      mutationId,
      written: 1,
      emitted,
      cacheReady,
      ms: this.now() - startedAt,
    };
  }

  /**
   * 等 metadataCache 的 frontmatter.status 变成刚写入的值（最多 3s 真实时间）。
   *
   * 两个坑（P-33 A3 实测）：
   *  - `getFileCache` 要传平台 TFile，传 `{path}` 在 1.15.1 里查不到缓存 → 永远超时；
   *  - 双窗并发时第一笔写的事件处理会占住主线程 ~1s，metadataCache 的更新被排在后面，
   *    窗口开太短会「写已成功、缓存还旧」就广播，表格/看板随之读到旧值。
   * 只读、无副作用；超时不阻塞写入（返回 false 后照常发事件）。
   */
  private async waitForCache(path: string, expected: TaskStatus): Promise<boolean> {
    const cache = this.host.metadataCache;
    if (cache === undefined) {
      return true;
    }
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        const ref = this.host.vault.getAbstractFileByPath?.(path) ?? { path };
        const frontmatter = cache.getFileCache(ref)?.frontmatter;
        if (frontmatter !== undefined && frontmatter !== null && frontmatter["status"] === expected) {
          return true;
        }
      } catch {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 16));
    }
  }

  /**
   * 收到 `sunlight:write` 时先问一句：是不是我自己 5 秒内写过的那条？
   * true = 丢弃（不刷新、不重绘、不再发事件）；false = 外部写，调用方可以刷新。
   */
  shouldIgnoreEcho(mutationId: string): boolean {
    const dropped = this.ownGuard.shouldDrop(mutationId, this.now());
    if (dropped) {
      this.stats.ignoredEchoes += 1;
    } else {
      this.stats.externalWrites += 1;
    }
    return dropped;
  }

  snapshot(): ProjectWriteStats {
    return {
      ...this.stats,
      lastWrite: this.stats.lastWrite === null ? null : { ...this.stats.lastWrite },
    };
  }

  private fail(
    startedAt: number,
    mutationId: string,
    path: string,
    next: string,
    code: ProjectWriteCode,
    error: string,
  ): ProjectWriteOutcome {
    this.stats.lastError = error;
    return {
      ok: false,
      code,
      source: "panel",
      path,
      next,
      mutationId,
      written: 0,
      emitted: false,
      cacheReady: false,
      ms: this.now() - startedAt,
      error,
    };
  }
}
