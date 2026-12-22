/**
 * Sunlight · P-36 · 保存钩子（C-08 §3.3「写后 5 秒无二次写」+ §4 格式化与 `last-updated`）
 *
 * 链路：`vault.on("modify")` → 自写回声守卫 → 预算检查 → 单遍格式化 → 条件写 `last-updated`。
 *
 * 关键口径：
 * - 格式化写一次 `vault.process`（原子），`WriteGuard.shouldEmit()` 为真才发 `sunlight:write`；
 * - `last-updated` 走 `fileManager.processFrontMatter`（不整文件重写），且**不发** `sunlight:write`
 *   （只发 `sunlight:last-updated` 证据行），所以一次保存的写事件恒为 1；
 * - 自己的两次写各产生一次平台 `modify` 回声：`WriteGuard.consumeSelfWrite(path)` 各消费一次，
 *   不重复格式化、不重复发事件（C-04 §5 / C-08 §3.3b）；
 * - `last-updated` 距上次值 < 60 秒 → 本次不写，计 `suppressed`（AU06）；
 * - 10k 行文件预估 > 200ms → 放弃格式化、只写 `last-updated`，计 `skipped_budget`，保存本身不失败。
 */
import type { App, EventRef } from "obsidian";
import { toIsoTimestamp } from "../../core/event-bus/bus";
import { t } from "../../core/i18n/index";
import { appendEvent, type AutomationEventLine } from "./events";
import {
  LAST_UPDATED_KEY,
  LAST_UPDATED_WINDOW_MS,
  estimateFormatMs,
  formatNote,
  stripLastUpdatedLine,
  type FormatResult,
} from "./format-rules";
import { WriteGuard } from "./write-guard";
import { processFrontMatterSafely } from "../../core/mutation/process";

export const SAVE_HOOK_SOURCE = "feature.automation.save-hook";
const UTF8_BOM = "\uFEFF";

/** 平台 `cachedRead` 会剥 BOM，但 `vault.process` 回调拿到的是原始文本（含 BOM）。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 保存钩子只声明本卡用到的平台面；单测用 mock 实现同一形状。 */
export interface SaveFileLike {
  path: string;
}

export interface SaveVaultLike {
  cachedRead(file: SaveFileLike): Promise<string>;
  read?(file: SaveFileLike): Promise<string>;
  adapter?: { read?(path: string): Promise<string> };
  process(file: SaveFileLike, fn: (data: string) => string): Promise<string>;
}

export interface FrontMatterLike {
  processFrontMatter(
    file: SaveFileLike,
    fn: (frontmatter: Record<string, unknown>) => void,
  ): Promise<void>;
}

export interface SaveHookSettings {
  formatOnSave: boolean;
  updateLastModified: boolean;
}

export interface SaveHookClock {
  now(): number;
  iso(ms: number): string;
}

export interface SaveHookStats {
  processed: number;
  wrote: number;
  lastUpdated: number;
  suppressed: number;
  skippedFence: number;
  skippedBudget: number;
  echoDropped: number;
  errors: number;
  codes: Record<string, number>;
  lastStatusLine: string;
}

export interface SaveHookResult {
  path: string;
  /** 格式化改写/删除的行数（逐字相同 = 0，A5 口径）。 */
  changed: number;
  /** 是否发生正文原子写（= 1 次 `sunlight:write`）。 */
  wrote: boolean;
  mutationId: string;
  lastUpdatedWritten: boolean;
  /** 0/1：本次因 60 秒窗口跳过 `last-updated`（AU06）。 */
  suppressed: number;
  skippedFence: number;
  skippedBudget: number;
  /** 本次 modify 是自写回声（已丢弃，不算一次保存）。 */
  echo: boolean;
  durationMs: number;
  code?: "AU02" | "AU06" | "skipped_budget";
}

export interface SaveHookDeps {
  vault: SaveVaultLike;
  settings: () => SaveHookSettings;
  fileManager?: FrontMatterLike;
  clock?: SaveHookClock;
  emit?: (line: AutomationEventLine) => void;
  guard?: WriteGuard;
  /** 记住每个 path 上次格式化后的正文，用来判断「内容是否变化」；默认 1000 条 LRU。 */
  contentCacheLimit?: number;
}

export interface SaveHookSnapshot {
  stats: SaveHookStats;
  last: SaveHookResult | null;
  guard: ReturnType<WriteGuard["snapshot"]>;
  /** 未消费的自写回声条数（GUI 探针等 echo 用）。 */
  pending: number;
  /** path → 上次 `last-updated` 写入的毫秒时刻（GUI 探针算 60 秒窗口用）。 */
  lastUpdatedAt: Record<string, number>;
}

export interface SaveHook {
  handleModify(file: SaveFileLike): Promise<SaveHookResult>;
  last(): SaveHookResult | null;
  stats(): SaveHookStats;
  snapshot(): SaveHookSnapshot;
  reset(): void;
}

/** 证据行多带几个字段；`events.ts` 的公共接口不动，用交叉类型局部扩展。 */
type SaveEventLine = AutomationEventLine & {
  changed?: number;
  skipped_fence?: number;
  skipped_budget?: number;
  suppressed?: number;
  last_updated?: number;
  mutation_id?: string;
};

export const contentCacheLimitDefault = 1000;

const systemClock: SaveHookClock = {
  now: () => Date.now(),
  iso: (ms: number) => toIsoTimestamp(ms),
};

function classifyWriteError(error: unknown): "AU02" | "AU06" {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /EACCES|EPERM|EROFS|read-only|readonly|权限/i.test(text) ? "AU02" : "AU06";
}

function emptyStats(): SaveHookStats {
  return {
    processed: 0,
    wrote: 0,
    lastUpdated: 0,
    suppressed: 0,
    skippedFence: 0,
    skippedBudget: 0,
    echoDropped: 0,
    errors: 0,
    codes: {},
    lastStatusLine: "",
  };
}

export function createSaveHook(deps: SaveHookDeps): SaveHook {
  const clock = deps.clock ?? systemClock;
  const guard = deps.guard ?? new WriteGuard({ now: () => clock.now() });
  const emit = deps.emit ?? appendEvent;
  const contentCacheLimit = deps.contentCacheLimit ?? contentCacheLimitDefault;
  const stats = emptyStats();
  const lastContent = new Map<string, string>();
  const lastUpdatedAt = new Map<string, number>();
  let lastResult: SaveHookResult | null = null;

  const log = (line: SaveEventLine): void => {
    try {
      emit(line);
    } catch {
      // 事件日志是证据侧能力，失败不影响保存结果。
    }
  };

  const record = (code: string): void => {
    stats.codes[code] = (stats.codes[code] ?? 0) + 1;
  };

  const status = (line: string): void => {
    stats.lastStatusLine = line;
  };

  const remember = (path: string, content: string): void => {
    lastContent.delete(path);
    lastContent.set(path, content);
    while (lastContent.size > contentCacheLimit) {
      const oldest = lastContent.keys().next();
      if (oldest.done === true) {
        return;
      }
      lastContent.delete(oldest.value);
    }
  };

  const finish = (result: SaveHookResult, startedAt: number): SaveHookResult => {
    const withDuration: SaveHookResult = {
      ...result,
      durationMs: Number((clock.now() - startedAt).toFixed(3)),
    };
    // 自写回声不是一次保存：不覆盖 `last()`，GUI 探针读到的是最近一次真实保存的结果。
    if (!withDuration.echo) {
      lastResult = withDuration;
    }
    return withDuration;
  };

  const skipResult = (path: string, code?: SaveHookResult["code"]): SaveHookResult => ({
    path,
    changed: 0,
    wrote: false,
    mutationId: "",
    lastUpdatedWritten: false,
    suppressed: 0,
    skippedFence: 0,
    skippedBudget: 0,
    echo: false,
    durationMs: 0,
    ...(code === undefined ? {} : { code }),
  });

  async function handleModify(file: SaveFileLike): Promise<SaveHookResult> {
    const startedAt = clock.now();
    const path = typeof file?.path === "string" ? file.path : "";
    if (!path.toLowerCase().endsWith(".md")) {
      return finish(skipResult(path), startedAt);
    }

    // 0) 自写回声：平台 modify 由我们自己的写触发 → 消费并丢弃，不重复格式化/发事件。
    const self = guard.consumeSelfWrite(path);
    if (self.matched) {
      stats.echoDropped += 1;
      log({
        name: "sunlight:echo-dropped",
        mutationId: self.mutationId,
        source: SAVE_HOOK_SOURCE,
        path,
        ts: clock.iso(clock.now()),
        dropped: 1,
        echo_dropped: 1,
      });
      return finish({ ...skipResult(path), echo: true, mutationId: self.mutationId }, startedAt);
    }

    // 1) 读当前正文。读不到（文件已删/只读）→ 记一次错误，不让保存流程崩。
    let before: string;
    try {
      before = stripBom(await deps.vault.cachedRead(file));
    } catch (error) {
      stats.errors += 1;
      record("AU02");
      status(t("features.automation.1adf2e58", { v0: String(error) }));
      return finish(skipResult(path, "AU02"), startedAt);
    }

    const settings = deps.settings();
    const estimate = estimateFormatMs(before);
    const previous = lastContent.get(path);
    // last-updated 的写入会让磁盘内容变化，但「用户内容」没变：比较前先摘掉该行。
    const contentChanged =
      previous === undefined || stripLastUpdatedLine(previous) !== stripLastUpdatedLine(before);

    // 2) 预算检查：预估 > 200ms → 放弃格式化（保存本身不失败）。
    let formatted: FormatResult = {
      text: before,
      changed: 0,
      skipped_fence: 0,
      lines_in: estimate.lines,
      lines_out: estimate.lines,
    };
    let skippedBudget = false;
    if (settings.formatOnSave) {
      if (estimate.over_budget) {
        skippedBudget = true;
        stats.skippedBudget += 1;
        record("skipped_budget");
        status(t("features.automation.09cef17e", { v0: estimate.estimate_ms, v1: estimate.lines }));
      } else {
        formatted = formatNote(before);
        if (formatted.skipped_fence > 0) {
          stats.skippedFence += 1;
          status(t("features.automation.cf7917f5"));
        }
      }
    }

    // 3) 正文写一次（原子），写成功且 id 首次出现才发 `sunlight:write`。
    let wrote = false;
    let mutationId = "";
    let after = formatted.text;
    if (settings.formatOnSave && !skippedBudget && formatted.text !== before) {
      mutationId = guard.beginWrite(path);
      try {
        after = await deps.vault.process(file, (data) => {
          const bom = data.charCodeAt(0) === 0xfeff ? UTF8_BOM : "";
          const current = stripBom(data);
          if (current === before) {
            return `${bom}${formatted.text}`;
          }
          // 读与写之间文件又被改过：以最新内容为准再格式化一次（仍 O(L)）。
          const latest = formatNote(current);
          formatted = latest;
          return `${bom}${latest.text}`;
        });
        wrote = stripBom(after) !== before;
      } catch (error) {
        guard.abortWrite(path, mutationId);
        const code = classifyWriteError(error);
        stats.errors += 1;
        record(code);
        status(t("features.automation.ca893d05", { v0: code, v1: String(error) }));
        return finish(skipResult(path, code), startedAt);
      }
      if (!wrote) {
        guard.abortWrite(path, mutationId);
      }
    }

    if (wrote && guard.shouldEmit(mutationId)) {
      stats.wrote += 1;
      log({
        name: "sunlight:write",
        mutationId,
        source: SAVE_HOOK_SOURCE,
        path,
        ts: clock.iso(clock.now()),
        dropped: 0,
        echo_dropped: 0,
        changed: formatted.changed,
        writes: 1,
      });
    } else if (wrote) {
      stats.wrote += 1;
    }

    // 4) `last-updated`：60 秒窗口内不写（AU06）；否则内容有变/预算放弃时写一次。
    let suppressed = 0;
    let lastUpdatedWritten = false;
    if (settings.updateLastModified) {
      const nowMs = clock.now();
      const lastTs = lastUpdatedAt.get(path);
      if (lastTs !== undefined && nowMs - lastTs < LAST_UPDATED_WINDOW_MS) {
        suppressed = 1;
        stats.suppressed += 1;
        record("AU06");
        log({
          name: "sunlight:last-updated-skipped",
          mutationId,
          source: SAVE_HOOK_SOURCE,
          path,
          ts: clock.iso(nowMs),
          dropped: 0,
          echo_dropped: 0,
          suppressed: 1,
          writes: 0,
          code: "AU06",
        });
      } else if (contentChanged || skippedBudget) {
        if (deps.fileManager === undefined) {
          stats.errors += 1;
          record("AU06");
          status(t("features.automation.554c9086"));
        } else {
          const id = guard.beginWrite(path, nowMs);
          try {
            await processFrontMatterSafely(
              { vault: deps.vault, fileManager: deps.fileManager },
              file,
              (frontmatter) => {
                frontmatter[LAST_UPDATED_KEY] = clock.iso(nowMs);
              },
            );
            lastUpdatedWritten = true;
            stats.lastUpdated += 1;
            lastUpdatedAt.set(path, nowMs);
            guard.shouldEmit(id);
            log({
              name: "sunlight:last-updated",
              mutationId: id,
              source: SAVE_HOOK_SOURCE,
              path,
              ts: clock.iso(nowMs),
              dropped: 0,
              echo_dropped: 0,
              writes: 1,
              last_updated: 1,
            });
          } catch (error) {
            guard.abortWrite(path, id);
            stats.errors += 1;
            const code = classifyWriteError(error);
            record(code);
            status(t("features.automation.e322d48b", { v0: code, v1: String(error) }));
          }
        }
      }
    }

    remember(path, wrote ? stripBom(after) : before);
    stats.processed += 1;
    log({
      name: "sunlight:format",
      mutationId,
      source: SAVE_HOOK_SOURCE,
      path,
      ts: clock.iso(clock.now()),
      dropped: 0,
      echo_dropped: 0,
      changed: formatted.changed,
      skipped_fence: formatted.skipped_fence,
      skipped_budget: skippedBudget ? 1 : 0,
      suppressed,
      last_updated: lastUpdatedWritten ? 1 : 0,
      writes: wrote ? 1 : 0,
      ...(skippedBudget ? { code: "skipped_budget" } : {}),
    });

    return finish(
      {
        path,
        changed: formatted.changed,
        wrote,
        mutationId,
        lastUpdatedWritten,
        suppressed,
        skippedFence: formatted.skipped_fence,
        skippedBudget: skippedBudget ? 1 : 0,
        echo: false,
        durationMs: 0,
        ...(skippedBudget ? { code: "skipped_budget" as const } : {}),
      },
      startedAt,
    );
  }

  const last = (): SaveHookResult | null => (lastResult === null ? null : { ...lastResult });
  const statsSnapshot = (): SaveHookStats => ({ ...stats, codes: { ...stats.codes } });

  return {
    handleModify,
    last,
    stats: statsSnapshot,
    snapshot() {
      return {
        stats: statsSnapshot(),
        last: last(),
        guard: guard.snapshot(),
        pending: guard.pendingCount(),
        lastUpdatedAt: Object.fromEntries(lastUpdatedAt),
      };
    },
    reset(): void {
      lastContent.clear();
      lastUpdatedAt.clear();
      lastResult = null;
      Object.assign(stats, emptyStats());
      guard.reset();
    },
  };
}

// ---------------------------------------------------------------- 装配

export interface SaveHookHost {
  app: App;
  settings: { automation: SaveHookSettings };
  registerEvent(eventRef: EventRef): void;
}

export interface SaveHookAttachment {
  hook: SaveHook;
  flush(): Promise<void>;
}

/**
 * main.ts 只调这一处：`vault.on("modify")` 逐个串行处理（同类文件不并发格式化）。
 * 串行链保证 A5 的「再按一次 Ctrl+S」不会与上一次写交错。
 */
export function attachSaveHook(host: SaveHookHost): SaveHookAttachment {
  const hook = createSaveHook({
    vault: host.app.vault as unknown as SaveVaultLike,
    fileManager: host.app.fileManager as unknown as FrontMatterLike,
    settings: () => host.settings.automation,
    clock: systemClock,
    emit: appendEvent,
  });

  let chain: Promise<unknown> = Promise.resolve();
  const schedule = (file: SaveFileLike): void => {
    if (typeof file?.path !== "string") {
      return;
    }
    chain = chain
      .then(() => hook.handleModify(file))
      .catch(() => undefined);
  };

  host.registerEvent(
    host.app.vault.on("modify", (file) => {
      schedule(file as unknown as SaveFileLike);
    }),
  );

  (globalThis as Record<string, unknown>)["__SL_SAVE__"] = {
    hook,
    last: () => hook.last(),
    snapshot: () => hook.snapshot(),
    flush: () => chain.then(() => undefined),
  };

  return { hook, flush: () => chain.then(() => undefined) };
}
