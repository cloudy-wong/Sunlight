// Sunlight · P-37 · dry-run 报告与证据落盘（C-08 §5 / §6）
//
// 两种产物：
// - `planReport()`：纯计划，`mode:"dry-run"`、`writes=0`（C-08 §5 的 8 个固定键）；
// - `reportFromApplied()`：一次真实套用的回放，`mode:"apply"`、`writes=1`，
//   供 `QA/P-37/dry-run.json` 记录 A5 的实际结果；`warnings` 是证据侧附加字段，
//   记录 AU04 未识别占位（8 个契约键保持原样）。
//
// 模块只读入参、不读库；写盘失败不抛错（证据能力，不影响插件）。
import type {
  ApplyOutcome,
  AutomationClock,
  AutomationSettingsLike,
  AutomationTrigger,
  DryRunReport,
} from "./folder-templates";
import { plan } from "./folder-templates";

export interface DryRunEvidence extends DryRunReport {
  /** 证据侧附加：本次保留的未识别占位（AU04）。 */
  warnings: string[];
}

export interface AppliedRowLike {
  trigger: string;
  path: string;
  template: string;
  automation_id: string;
  writes: number;
  deduped: number;
  ts: string;
}

/** C-08 §5：8 个固定键 + warnings。 */
export function planReport(
  path: string,
  trigger: AutomationTrigger,
  settings: AutomationSettingsLike,
  cal: AutomationClock,
): DryRunEvidence {
  return { ...plan(path, trigger, settings, cal), warnings: [] };
}

/** 把引擎的一次真实 ApplyOutcome 转成同构报告（A5 用）。 */
export function reportFromOutcome(outcome: ApplyOutcome): DryRunEvidence {
  return {
    mode: "apply",
    trigger: outcome.trigger === "skip" ? "create" : outcome.trigger,
    path: outcome.path,
    template: outcome.template,
    automation_id: outcome.automation_id,
    actions: outcome.actions.map((action) => ({ ...action })),
    writes: outcome.writes,
    deduped: outcome.deduped,
    warnings: [...outcome.warnings],
  };
}

/** 从 `snapshot().applied` 的最后一行回放报告（create 事件路径没有返回值时用）。 */
export function reportFromApplied(row: AppliedRowLike, warnings: string[] = []): DryRunEvidence {
  return {
    mode: "apply",
    trigger: row.trigger === "rename" ? "rename" : "create",
    path: row.path,
    template: row.template,
    automation_id: row.automation_id,
    actions: [
      { kind: "apply-template", would_write: row.writes > 0 },
      { kind: "format", would_write: false },
      { kind: "last-updated", would_write: false },
    ],
    writes: row.writes,
    deduped: row.deduped,
    warnings: [...warnings],
  };
}

export interface NodeFsWriteLike {
  writeFileSync(path: string, data: string, encoding?: string): void;
}

function nodeFs(): NodeFsWriteLike | null {
  const globals = globalThis as unknown as {
    require?: (id: string) => unknown;
    process?: { getBuiltinModule?: (id: string) => unknown };
  };
  const getBuiltin = globals.process?.getBuiltinModule;
  if (typeof getBuiltin === "function") {
    try {
      return getBuiltin("fs") as NodeFsWriteLike;
    } catch {
      return null;
    }
  }
  if (typeof globals.require === "function") {
    try {
      return globals.require("fs") as NodeFsWriteLike;
    } catch {
      return null;
    }
  }
  return null;
}

/** 报告落盘路径：优先 `SUNLIGHT_DRY_RUN_OUT`，否则不写。 */
export function dryRunReportPath(): string | null {
  if (typeof process === "undefined" || process.env === undefined) {
    return null;
  }
  const value = process.env["SUNLIGHT_DRY_RUN_OUT"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 写 `QA/P-37/dry-run.json`（UTF-8，单对象）；成功返回路径，失败返回 null。 */
export function writeDryRunReport(report: DryRunEvidence, outPath: string | null = dryRunReportPath()): string | null {
  if (outPath === null) {
    return null;
  }
  const fs = nodeFs();
  if (fs === null) {
    return null;
  }
  try {
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return outPath;
  } catch {
    return null;
  }
}
