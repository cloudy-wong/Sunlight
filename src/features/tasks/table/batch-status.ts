/**
 * P-15 / 动作 4 · 批量改状态（选中 N 行 → 先出 `planned=N skipped=M` 条数 → 再落盘）。
 *
 * 卡片目标：选中 200 行批量改 `status` 时先出 `planned=200 skipped=0` 的 dry-run 条数再执行。
 * - dry-run 与真跑都走 `core/mutation/batch.ts` 的同一个 `plan()`（卡面「共用同一 planner」）；
 * - 真跑单批 200 条 → 200 行只发 1 个 `sunlight:write` 信封（A6 阈值 1）；
 * - 只读行（边界表第 2 行：200 行中 3 行无写权限 → `planned=197 skipped=3`）与
 *   执行中被用户手改的行（边界表第 5 行：冲突跳过、不覆盖用户值）都进 `skipped`，并计入 banner。
 */
import type { EventBus } from "../../../core/event-bus/bus";
import {
  plan,
  runBatch,
  type BatchWriteResult,
  type PlanRow,
  type PlanSkip,
  type RunBatchOptions,
} from "../../../core/mutation/batch";
import type { MutationHost } from "../../../core/mutation/process";
import type { UndoStack } from "../../../core/view-kit/undo-stack";
import { validateCellValue, type TaskStatus } from "./edit-cell";

export interface BatchStatusHost extends MutationHost {
  bus?: EventBus;
  undoStack?: UndoStack;
  now?: () => number;
}

export interface BatchStatusOptions extends RunBatchOptions {
  source?: string;
}

export interface BatchStatusResult {
  mode: "dry-run" | "apply";
  /** banner 原文，逐字即卡面要求的 `planned=200 skipped=0` 形态。 */
  banner: string;
  planned: number;
  skipped: PlanSkip[];
  paths: string[];
  written: number;
  mutationId: string;
  envelopes: number;
  batch: BatchWriteResult | null;
}

/** 卡面人机交接②「先看到 `planned=5 skipped=0` 的提示条」：条数文本的唯一来源。 */
export function statusBanner(planned: number, skipped: readonly unknown[]): string {
  return `planned=${planned} skipped=${skipped.length}`;
}

/** 从 `{path, frontmatter}` 行造选择集（`before` 留作冲突基线）。 */
export function makeSelection(
  files: readonly { path: string; frontmatter?: Record<string, unknown> }[],
  limit?: number,
): PlanRow[] {
  const rows: PlanRow[] = files.map((file) => ({
    path: file.path,
    before: file.frontmatter === undefined ? undefined : { ...file.frontmatter },
  }));
  return limit === undefined ? rows : rows.slice(0, Math.max(0, limit));
}

function shape(
  mode: "dry-run" | "apply",
  planned: number,
  skipped: PlanSkip[],
  paths: string[],
  written: number,
  mutationId: string,
  envelopes: number,
  batch: BatchWriteResult | null,
): BatchStatusResult {
  return {
    mode,
    banner: statusBanner(planned, skipped),
    planned,
    skipped,
    paths,
    written,
    mutationId,
    envelopes,
    batch,
  };
}

/** 只算条数：不写盘、不发事件、不动撤销栈。 */
export async function dryRunStatus(
  _host: BatchStatusHost,
  rows: readonly PlanRow[],
  status: string,
  options: BatchStatusOptions = {},
): Promise<BatchStatusResult> {
  const checked = validateCellValue("status", status);
  if (!checked.ok) {
    throw new Error(`${checked.code}: ${checked.message}`);
  }
  const result = await plan(rows, { status: checked.value }, "dry-run", options);
  return shape("dry-run", result.planned, result.skipped, result.paths, 0, "", 0, null);
}

/** 真跑：先过同一个 planner，再把 planned 路径交给 batchWrite（单批 200 → 1 个信封）。 */
export async function applyStatus(
  host: BatchStatusHost,
  rows: readonly PlanRow[],
  status: string,
  options: BatchStatusOptions = {},
): Promise<BatchStatusResult> {
  const checked = validateCellValue("status", status);
  if (!checked.ok) {
    throw new Error(`${checked.code}: ${checked.message}`);
  }
  const result = await runBatch(host, rows, { status: checked.value }, {
    ...options,
    mode: "apply",
    bus: options.bus ?? host.bus,
    undoStack: options.undoStack ?? host.undoStack,
    now: options.now ?? host.now,
    source: options.source ?? "feature.task-table",
    // 真跑时再读一次每行 frontmatter：执行中被用户手改的行按冲突跳过（边界表第 5 行）。
    readRow:
      options.readRow ?? ((path: string) => host.metadataCache?.getFileCache({ path })?.frontmatter),
  });
  return shape(
    "apply",
    result.planned,
    result.skipped,
    result.paths,
    result.written,
    result.mutationId,
    result.envelopes,
    result.batch,
  );
}

/** UI 的「批量改状态」两步：先 dry-run 出条数，再 apply；返回值带上两段 banner 便于提示条展示。 */
export async function batchStatusFlow(
  host: BatchStatusHost,
  rows: readonly PlanRow[],
  status: TaskStatus,
  options: BatchStatusOptions = {},
): Promise<{ dryRun: BatchStatusResult; applied: BatchStatusResult }> {
  const dryRun = await dryRunStatus(host, rows, status, options);
  const applied = await applyStatus(host, rows, status, options);
  return { dryRun, applied };
}
