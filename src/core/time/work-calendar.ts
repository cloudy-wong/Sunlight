/**
 * P-24 补建 · C-07 §2/§3/§5 · 工作日历与顺延（最小实现）。
 *
 * 补建原因：卡面前置条件要求 `src/core/time/work-calendar.ts` 导出 `isWeekend` 与 `addWorkdays`，
 * 但 `src/core/time/` 目录缺失。本卡按 C-07 §2/§3 先补最小实现，P-23 直接复用；
 * 补建记录（原因 + API）写在 `QA/P-24/run.log`。
 *
 * 优先级（C-07 §3 唯一规则）：`extra_workdays`（调休上班）> `holidays` / `weekend`。
 * `shift = "calendar"` 时只跳过假日、不跳周末（C-07 §2 字段表）。
 * 纯函数、零 I/O、零 `obsidian` import；时钟不入参（日期都是本地日历日）。
 */

import { addDays, formatIsoDate, type IsoDate, weekdayOf } from "./dates";

export type Weekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

/** C-07 §2 `calendar.json` 字段（与 data.json 同级，不进笔记库）。 */
export interface WorkCalendar {
  schemaVersion: 1;
  weekend: Weekday[];
  holidays: IsoDate[];
  extra_workdays: IsoDate[];
  shift: "workday" | "calendar";
  max_shift_days: number;
}

/** 调用方只关心部分字段时用；缺省值见 `DEFAULT_WORK_CALENDAR`。 */
export type WorkCalendarInput = Partial<Omit<WorkCalendar, "schemaVersion">>;

/** C-07 §2 默认值（只读；调用方要改请自建对象）。 */
export const DEFAULT_WORK_CALENDAR: Readonly<WorkCalendar> = {
  schemaVersion: 1,
  weekend: ["SA", "SU"],
  holidays: [],
  extra_workdays: [],
  shift: "workday",
  max_shift_days: 366,
};

/** `Date#getDay()` 下标 → C-07 星期缩写。 */
const WEEKDAY_BY_INDEX: readonly Weekday[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** 数组包含判断（不建 Set：顺延热路径每次只查很小的表，避免逐日分配）。 */
function containsDate(values: readonly IsoDate[] | undefined, d: IsoDate): boolean {
  if (values === undefined) {
    return false;
  }
  for (const value of values) {
    if (value === d) {
      return true;
    }
  }
  return false;
}

function maxShiftDays(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value <= 0) {
    return DEFAULT_WORK_CALENDAR.max_shift_days;
  }
  return value;
}

/** 星期几是否落在周末集合里（只看 `weekend`，不看调休/假日）。 */
export function isWeekend(d: IsoDate, weekend: readonly Weekday[] = DEFAULT_WORK_CALENDAR.weekend): boolean {
  const weekday = WEEKDAY_BY_INDEX[weekdayOf(d)] ?? "SU";
  return weekend.includes(weekday);
}

/**
 * C-07 §3：`isWorkday(x) = x ∈ extra_workdays ? true : (x ∉ weekend ∧ x ∉ holidays)`。
 * `shift = "calendar"` 时只看假日（周末不阻断）。
 */
export function isWorkday(d: IsoDate, cal: WorkCalendarInput = {}): boolean {
  if (containsDate(cal.extra_workdays, d)) {
    return true;
  }
  const shift = cal.shift ?? DEFAULT_WORK_CALENDAR.shift;
  if (shift === "workday" && isWeekend(d, cal.weekend ?? DEFAULT_WORK_CALENDAR.weekend)) {
    return false;
  }
  return !containsDate(cal.holidays, d);
}

/**
 * 从 `d` 的**次日**起算 `n` 个工作日（`n` 可为负表示向前）；`n = 0` 返回 `d`。
 * 起始日不算（P-24 失败模式 ②：`addWorkdays` 把起始日算进去会让跨周末顺延差一天）。
 * 连续非工作日超过 `max_shift_days` 时原样返回 `d`（C-07 T-03 的降级口径，不无限循环）。
 */
export function addWorkdays(d: IsoDate, n: number, cal: WorkCalendarInput = {}): IsoDate {
  if (!Number.isInteger(n)) {
    throw new Error(`addWorkdays 的 n 必须是整数: ${String(n)}`);
  }
  if (n === 0) {
    return formatIsoDate(d);
  }
  const dir: 1 | -1 = n > 0 ? 1 : -1;
  const limit = maxShiftDays(cal.max_shift_days) + 1;
  let remaining = Math.abs(n);
  let guard = 0;
  let cursor = formatIsoDate(d);
  while (remaining > 0) {
    cursor = addDays(cursor, dir);
    guard += 1;
    if (guard > limit * 2) {
      return formatIsoDate(d);
    }
    if (isWorkday(cursor, cal)) {
      remaining -= 1;
    }
  }
  return cursor;
}

/**
 * C-07 §3：`cand = d`；循环 `cand = addDays(cand, dir)`，直到 `isWorkday(cand)`；
 * 超过 `max_shift_days` 返回 `{code:'T-03'}`（调用方保留原日期并标 `unshiftable`）。
 */
export function shiftToWorkday(
  d: IsoDate,
  dir: 1 | -1,
  cal: WorkCalendarInput = {},
): { date: IsoDate } | { code: "T-03" } {
  const limit = maxShiftDays(cal.max_shift_days);
  let candidate = formatIsoDate(d);
  for (let step = 1; step <= limit; step += 1) {
    candidate = addDays(candidate, dir);
    if (isWorkday(candidate, cal)) {
      return { date: candidate };
    }
  }
  return { code: "T-03" };
}
