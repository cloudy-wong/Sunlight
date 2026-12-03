/**
 * P-24 · C-07 §3 · 依赖顺延（纯函数、零 I/O、零 `obsidian` import）。
 *
 * 口径（卡面动作 4 + 深度附录「接口契约」）：
 *  - 入参 `order` 是 `topoOrder()` 的拓扑序（前置先出），按序一次扫完，`O(V+E)`；
 *  - `mode = 'workday'`：`start' = max(start, addWorkdays(due(前置), 1))`，跳过周末/假日；
 *  - `mode = 'calendar'`：只按自然日 `start' = max(start, addDays(due(前置), 1))`；
 *  - 前置 `status !== 'done'` 不解锁：后继 `start` 保持原值且 `blocked === true`（A7），
 *    前置改 `done` 后才顺延；
 *  - 顺延值只作为返回值（`Map`），**不写回 frontmatter**（A8 / 被否方案 ③）。
 */

import { addDays, isValidIsoDate, type IsoDate } from "../../../core/time/dates";
import { addWorkdays, type Weekday, type WorkCalendarInput } from "../../../core/time/work-calendar";
import type { Dag } from "./graph";

export interface ShiftOptions {
  /** `workday` = 按工作日历顺延；`calendar` = 只按自然日。 */
  mode: "workday" | "calendar";
  /** 周末下标集合（`Date#getDay()`：0=周日 … 6=周六）；缺省 `{0,6}`。 */
  weekend?: ReadonlySet<number>;
  /** `YYYY-MM-DD` 假日表（C-07 §2）。 */
  holidays?: readonly IsoDate[];
  /** 调休上班日，优先级高于周末/假日（C-07 §3）。 */
  extra_workdays?: readonly IsoDate[];
  /** 连续非工作日上限，缺省 366（C-07 §2）。 */
  max_shift_days?: number;
}

export interface ShiftedStart {
  /** 顺延后的 `start`；被阻塞或原本无值时为原值（可能为空串）。 */
  start: string;
  /** 任一直接前置未 `done`：不解锁，`start` 保持原值。 */
  blocked: boolean;
  /** `start` 是否被顺延改写。 */
  shifted: boolean;
}

const WEEKDAY_BY_INDEX: readonly Weekday[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function weekendFromSet(weekend: ReadonlySet<number> | undefined): Weekday[] {
  const source = weekend ?? new Set<number>([0, 6]);
  const out: Weekday[] = [];
  for (const index of [0, 1, 2, 3, 4, 5, 6]) {
    if (source.has(index)) {
      const weekday = WEEKDAY_BY_INDEX[index];
      if (weekday !== undefined) {
        out.push(weekday);
      }
    }
  }
  return out;
}

function startOf(task: { start?: string } | undefined): string {
  const value = task?.start;
  return typeof value === "string" ? value : "";
}

/**
 * 按拓扑序算出每条任务的 `start`。
 *
 * 返回值覆盖 `dag.nodes` 全量节点：`order` 里的节点按序计算；未出现在 `order` 的节点
 * （异常调用/环未解时）原样返回，避免调用方拿到不完整 Map。
 */
export function shiftByDependencies(
  dag: Dag,
  order: readonly string[],
  options: ShiftOptions = { mode: "workday" },
): Map<string, ShiftedStart> {
  const mode = options.mode;
  const calendar: WorkCalendarInput = {
    weekend: weekendFromSet(options.weekend),
    holidays: [...(options.holidays ?? [])],
    extra_workdays: [...(options.extra_workdays ?? [])],
    max_shift_days: options.max_shift_days ?? 366,
  };

  const result = new Map<string, ShiftedStart>();
  for (const id of order) {
    const task = dag.tasks.get(id);
    if (task === undefined) {
      continue;
    }
    const start = startOf(task);
    const prereqIds = dag.prereqs.get(id) ?? [];
    if (prereqIds.length === 0) {
      result.set(id, { start, blocked: false, shifted: false });
      continue;
    }
    const blocked = prereqIds.some((prereqId) => {
      const prereq = dag.tasks.get(prereqId);
      return prereq === undefined || prereq.status !== "done";
    });
    if (blocked) {
      result.set(id, { start, blocked: true, shifted: false });
      continue;
    }
    let constraint: IsoDate | null = null;
    for (const prereqId of prereqIds) {
      const due = dag.tasks.get(prereqId)?.due;
      if (!isValidIsoDate(due)) {
        continue;
      }
      const candidate = mode === "workday" ? addWorkdays(due, 1, calendar) : addDays(due, 1);
      if (constraint === null || candidate > constraint) {
        constraint = candidate;
      }
    }
    const next = constraint !== null && (start === "" || constraint > start) ? constraint : start;
    result.set(id, { start: next, blocked: false, shifted: next !== start });
  }

  for (const id of dag.nodes) {
    if (!result.has(id)) {
      result.set(id, { start: startOf(dag.tasks.get(id)), blocked: false, shifted: false });
    }
  }
  return result;
}
