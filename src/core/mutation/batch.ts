/**
 * P-11 / C-04 §5 · 写库统一入口 `batchWrite(paths, patch, opts)`。
 *
 * 行为（与卡面目标/边界表逐条对应）：
 * - 每次 `batchWrite` 分配 1 个基 `mutationId`（进程内严格递增），批内逐条写用 `deriveMutationId(base, i)`
 *   派生 `<base>#<i>`，所以 3 次 `processFrontMatter` 的 id 非空且严格递增；
 * - 每批最多 `chunk=100` 条，批间 `await sleep(minGapMs=50)`，起点间隔 ≥50ms（A3 `batches=3/minGapMs≥50`）；
 * - 每批写完只发 1 个 `sunlight:write`（`paths` 与入参逐字相等），并带 `{authorized:true}` 跳过自身回环判定；
 * - 整次调用只入撤销栈 1 条（300 行 = 1 条），`undo()` 一次回退全部（A5）；
 * - `dryRun` 只算 `{willWrite,willSkip}`，不写盘、不发事件；
 * - 0 条路径：`{ok:true,written:0,batches:0}`，不发事件、不写盘；
 * - 只读（EACCES/EPERM/EROFS）：整批失败 `{ok:false,reason:"read-only",written:0}`，不进撤销栈；
 * - 普通写失败：停在首个失败行，已写行保留并整批（成功部分）进撤销栈，返回 `{ok:false,failed:[n],written:n-1}`。
 *
 * 回环抑制：入口先问 `loopGuard.shouldDrop(baseId, now)`；同 id 5 秒内第 2 次调用直接返回
 * `{dropped:true,reason:"loop-guard"}`，**不落盘**（A2 磁盘 mtime 只变 1 次）。
 */
import { deriveMutationId, MUTATION_ID_BASE_RE, nextMutationId } from "./mutation-id";
import { isInvalidVaultPath, writeFrontMatter, type MutationHost } from "./process";
import { EventBus, toIsoTimestamp } from "../event-bus/bus";
import type { LoopGuard } from "../event-bus/loop-guard";
import type { UndoItem, UndoStack } from "../view-kit/undo-stack";

export const DEFAULT_SOURCE = "feature.task-table";
export const BATCH_CHUNK = 100 as const;
export const BATCH_MIN_GAP_MS = 50 as const;
export const BATCH_QUEUE_MAX = 1000 as const;

export interface BatchWriteOptions {
  /** 事件 `source`；默认 `feature.task-table`。 */
  source?: string;
  /** 回环用例把收到的 mutationId 原样传回（A2）。 */
  mutationId?: string;
  bus?: EventBus;
  guard?: LoopGuard;
  undoStack?: UndoStack;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  /** 默认 100（C-04 §5.5 单批 ≤200，卡面「每批 ≤100」更严）。 */
  chunk?: number;
  minGapMs?: number;
  dryRun?: boolean;
}

export interface BatchWriteResult {
  ok: boolean;
  /** 本次调用的基 id；0 条路径/只读失败时为已分配/空串，见各分支。 */
  mutationId: string;
  /** 计划批数（ceil(|paths|/chunk)）；0 条路径为 0。 */
  batches: number;
  written: number;
  /** 1-based 失败行号（对应去重后的入参路径顺序）。 */
  failed: number[];
  willWrite?: string[];
  willSkip?: string[];
  dropped?: true;
  reason?: "loop-guard" | "read-only" | "write-failed" | "invalid-path" | "invalid-mutation-id" | "queue-overflow";
  /** 每批起点（注入时钟的毫秒值）。 */
  batchStarts: number[];
  /** 相邻批起点最小间隔；不足 2 批为 null。 */
  minGapMs: number | null;
  /** 逐条写实际用的派生 mutationId（按发生顺序）。 */
  writeIds: string[];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (!seen.has(path)) {
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

function pickKeys(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    out[key] = source[key];
  }
  return out;
}

function rangeResult(
  base: Partial<BatchWriteResult> & Pick<BatchWriteResult, "ok" | "mutationId">,
): BatchWriteResult {
  return {
    batches: 0,
    written: 0,
    failed: [],
    batchStarts: [],
    minGapMs: null,
    writeIds: [],
    ...base,
  };
}

export async function batchWrite(
  host: MutationHost,
  paths: readonly string[],
  patch: Record<string, unknown>,
  options: BatchWriteOptions = {},
): Promise<BatchWriteResult> {
  const now = options.now ?? (() => Date.now());
  const unique = dedupe(paths);
  const patchKeys = Object.keys(patch);

  if (unique.length === 0) {
    return rangeResult({ ok: true, mutationId: "" });
  }
  if (unique.length > BATCH_QUEUE_MAX) {
    return rangeResult({ ok: false, mutationId: "", reason: "queue-overflow" });
  }
  if (unique.some((path) => isInvalidVaultPath(path))) {
    return rangeResult({ ok: false, mutationId: "", reason: "invalid-path" });
  }

  const mutationId = options.mutationId ?? nextMutationId();
  if (!MUTATION_ID_BASE_RE.test(mutationId)) {
    return rangeResult({ ok: false, mutationId, reason: "invalid-mutation-id" });
  }

  if (options.dryRun === true) {
    const willWrite: string[] = [];
    const willSkip: string[] = [];
    for (const path of unique) {
      const frontmatter = host.metadataCache?.getFileCache({ path })?.frontmatter;
      const skip =
        frontmatter !== undefined &&
        patchKeys.every((key) => sameValue(frontmatter[key], patch[key]));
      if (skip) {
        willSkip.push(path);
      } else {
        willWrite.push(path);
      }
    }
    return rangeResult({ ok: true, mutationId: "", willWrite, willSkip });
  }

  const guard = options.guard ?? options.bus?.guard;
  if (guard !== undefined && guard.shouldDrop(mutationId, now())) {
    return rangeResult({ ok: false, mutationId, dropped: true, reason: "loop-guard" });
  }

  const chunkSize = Math.max(1, Math.min(200, Math.floor(options.chunk ?? BATCH_CHUNK)));
  const gap = Math.max(0, options.minGapMs ?? BATCH_MIN_GAP_MS);
  const sleep = options.sleep ?? defaultSleep;
  const batches = Math.ceil(unique.length / chunkSize);
  const items: UndoItem[] = [];
  const writeIds: string[] = [];
  const batchStarts: number[] = [];
  const failed: number[] = [];
  let written = 0;
  let readOnly = false;

  for (let batchIndex = 0; batchIndex < batches; batchIndex += 1) {
    if (batchIndex > 0) {
      await sleep(gap);
    }
    const batchStart = now();
    batchStarts.push(batchStart);
    const slice = unique.slice(batchIndex * chunkSize, (batchIndex + 1) * chunkSize);
    let writtenInBatch = 0;
    for (let offset = 0; offset < slice.length; offset += 1) {
      const globalIndex = batchIndex * chunkSize + offset;
      const path = slice[offset];
      if (path === undefined) {
        continue;
      }
      const writeId = deriveMutationId(mutationId, globalIndex);
      const result = await writeFrontMatter(host, path, patch, writeId, { now });
      writeIds.push(writeId);
      if (!result.ok) {
        failed.push(globalIndex + 1);
        if (result.reason === "read-only") {
          readOnly = true;
        }
        // 首个失败即停：已落盘行保留，不做整体回滚（边界表第 4 行）。
        break;
      }
      written += 1;
      writtenInBatch += 1;
      if (result.before !== undefined && result.after !== undefined) {
        items.push({
          path,
          before: pickKeys(result.before, patchKeys),
          after: pickKeys(result.after, patchKeys),
        });
      }
    }
    if (writtenInBatch > 0 && options.bus !== undefined) {
      const emittedPaths = slice.slice(0, writtenInBatch);
      options.bus.emit(
        "sunlight:write",
        {
          mutationId,
          source: options.source ?? DEFAULT_SOURCE,
          paths: emittedPaths,
          ts: toIsoTimestamp(now()),
        },
        { authorized: true },
      );
    }
    if (readOnly || failed.length > 0) {
      break;
    }
  }

  // 整次调用只入栈 1 条（A5：一次 undo 回退 300 行；失败时成功部分整批入栈）。
  if (items.length > 0 && !readOnly && options.undoStack !== undefined) {
    options.undoStack.push({ id: mutationId, at: now(), items });
  }

  const executedBatches = batchStarts.length;
  const gaps: number[] = [];
  for (let index = 1; index < batchStarts.length; index += 1) {
    const previous = batchStarts[index - 1];
    const current = batchStarts[index];
    if (previous !== undefined && current !== undefined) {
      gaps.push(current - previous);
    }
  }
  const result: BatchWriteResult = {
    ok: !readOnly && failed.length === 0,
    mutationId,
    batches: executedBatches,
    written,
    failed,
    batchStarts,
    minGapMs: gaps.length === 0 ? null : Math.min(...gaps),
    writeIds,
  };
  if (readOnly) {
    result.reason = "read-only";
  } else if (failed.length > 0) {
    result.reason = "write-failed";
  }
  return result;
}

/* ------------------------------------------------------------------------------------------
 * P-15 / A2 / A6 · 批量改状态的 planner 与真跑入口。
 *
 * 卡面要求「dry-run 与真跑共用同一 planner」「不变式：plan(mode:"apply").planned + skipped.length
 * 恒等于选择集行数」。所以这里只有一份 `plan()`：
 * - 权限判定（失败模式①：只读行必须计入 skipped，不许漏计）与冲突判定（边界表第 5 行：
 *   批量执行中用户手改同一行 → 该行冲突跳过、不覆盖用户值）都在 `plan()` 内部完成；
 * - `runBatch(mode:"dry-run")` 只回 `plan()` 的条数，不写盘、不发事件；
 * - `runBatch(mode:"apply")` 先用**同一个** `plan()` 算出要写的路径，再交给 `batchWrite()` 落盘：
 *   单批 `chunk=200`（C-04 §5.5 单批 ≤200 的上限）→ 200 行 = 1 批 = 1 个 `sunlight:write` 信封（A6）。
 * ---------------------------------------------------------------------------------------- */

/** 200 行一次批量写 = 1 批 = 1 个信封（A6 阈值 1）。 */
export const BATCH_STATUS_CHUNK = 200 as const;

/** 选择集里的一行：`before` 是计划时看到的 frontmatter，`current` 是真跑时再读的当前值。 */
export interface PlanRow {
  path: string;
  before?: Record<string, unknown>;
  current?: Record<string, unknown>;
  /** 调用方判定文件不存在（不参与写）。 */
  missing?: boolean;
}

export type PlanSkipReason = "read-only" | "conflict" | "missing";

export interface PlanSkip {
  path: string;
  reason: PlanSkipReason;
}

export type PlanMode = "dry-run" | "apply";

export interface PlanOptions {
  /** 写权限判定；失败模式①要求它收进 planner，dry-run 与真跑共用同一份。 */
  canWrite?: (path: string) => boolean | Promise<boolean>;
  /** 冲突判定字段（默认 patch 的全部键）。 */
  conflictFields?: readonly string[];
}

export interface PlanResult {
  mode: PlanMode;
  /** 会被写的行数。 */
  planned: number;
  skipped: PlanSkip[];
  /** 真跑顺序（选择集顺序去掉 skipped）。 */
  paths: string[];
  patch: Record<string, unknown>;
}

function rowConflict(
  row: PlanRow,
  fields: readonly string[],
): boolean {
  if (row.before === undefined || row.current === undefined) {
    return false;
  }
  return fields.some((field) => !sameValue(row.before?.[field], row.current?.[field]));
}

/**
 * 选择集分类：`planned + skipped.length` 恒等于 `rows.length`（卡片不变式）。
 * 纯计算 + 可注入的 `canWrite` 探针，不读写磁盘、不发事件。
 */
export async function plan(
  rows: readonly PlanRow[],
  patch: Record<string, unknown>,
  mode: PlanMode,
  options: PlanOptions = {},
): Promise<PlanResult> {
  const fields = [...(options.conflictFields ?? Object.keys(patch))];
  const skipped: PlanSkip[] = [];
  const paths: string[] = [];
  for (const row of rows) {
    if (row.missing === true || isInvalidVaultPath(row.path)) {
      skipped.push({ path: row.path, reason: "missing" });
      continue;
    }
    if (options.canWrite !== undefined && !(await options.canWrite(row.path))) {
      skipped.push({ path: row.path, reason: "read-only" });
      continue;
    }
    if (rowConflict(row, fields)) {
      skipped.push({ path: row.path, reason: "conflict" });
      continue;
    }
    paths.push(row.path);
  }
  return { mode, planned: paths.length, skipped, paths, patch: { ...patch } };
}

export interface RunBatchOptions extends PlanOptions {
  mode?: PlanMode;
  /** 真跑前再读一次每行 frontmatter（冲突判定基线另由 `row.before` 给）。 */
  readRow?: (path: string) => Record<string, unknown> | undefined;
  bus?: EventBus;
  guard?: LoopGuard;
  undoStack?: UndoStack;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  minGapMs?: number;
  chunk?: number;
  source?: string;
}

export interface RunBatchResult extends PlanResult {
  /** 实际写成功的行数（dry-run 恒 0）。 */
  written: number;
  mutationId: string;
  /** 本次调用真实发到总线上的 `sunlight:write` 信封数（A6 读它）。 */
  envelopes: number;
  batch: BatchWriteResult | null;
}

/**
 * dry-run 与真跑的唯一入口：`mode:"dry-run"` 只回条数；`mode:"apply"` 先 `plan()` 再 `batchWrite()`。
 * 返回的 `planned`/`skipped` 就是 banner 上「planned=N skipped=M」的原文来源。
 */
export async function runBatch(
  host: MutationHost,
  rows: readonly PlanRow[],
  patch: Record<string, unknown>,
  options: RunBatchOptions = {},
): Promise<RunBatchResult> {
  const mode: PlanMode = options.mode ?? "apply";
  const withCurrent: PlanRow[] =
    options.readRow === undefined
      ? [...rows]
      : rows.map((row) => ({ ...row, current: options.readRow?.(row.path) }));
  const plannedResult = await plan(withCurrent, patch, mode, options);
  if (mode === "dry-run") {
    return { ...plannedResult, written: 0, mutationId: "", envelopes: 0, batch: null };
  }
  const before = options.bus?.events.filter((event) => event.name === "sunlight:write").length ?? 0;
  const batch = await batchWrite(host, plannedResult.paths, patch, {
    bus: options.bus,
    guard: options.guard,
    undoStack: options.undoStack,
    now: options.now,
    sleep: options.sleep,
    minGapMs: options.minGapMs,
    chunk: options.chunk ?? BATCH_STATUS_CHUNK,
    source: options.source ?? DEFAULT_SOURCE,
  });
  const after = options.bus?.events.filter((event) => event.name === "sunlight:write").length ?? 0;
  return {
    ...plannedResult,
    written: batch.written,
    mutationId: batch.mutationId,
    envelopes: after - before,
    batch,
  };
}
