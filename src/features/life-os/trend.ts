/**
 * P-63 / C-07 §1 · Life OS 30／60／90 天趋势。
 *
 * 算法（卡片「算法」段）：
 *  - `buildSeries(today, N)`：`start = addDays(today, -(N-1))`，再循环 `i = 0…N-1` 用
 *    `addDays(start, i)` 生成本地日键 —— O(N)，不碰 `Date.now()`、不用毫秒数加减，
 *    因此 DST 日（如 `2026-03-08`）只出现一次、前后日连续。
 *  - 记录索引用一次 `Map<date, …>` 构建（O(M)），再遍历 N 个日键取值（O(N)），总 O(N+M)；
 *    `missing = N - count`、均值分母只数有值天数（`null` 不计入分子也不计入分母）。
 *
 * 边界（卡片「边界表」）：
 *  - 同一天两条 journal：按 `date` 去重，`mtime` 较新者参与趋势，另一条只计入 `dupes`，字段不合并；
 *  - ledger 缺 `date`：归 `undated` 桶，不进趋势、不抛异常；
 *  - 窗口内一条都没有：`series` 仍是 N 行 `null`，`avg`/`p50` 为 `null` 而不是 0；
 *  - 跨币种：只汇总 `CNY`，`USD`/`EUR` 行计入 `excluded` 并记 `FX-UNCONVERTED`，不跨币种相加、汇率不参与；
 *  - 金额一律先转「分」整数再求和，输出两位小数（`0.1+0.2` 不会出现 14 位小数）。
 *
 * 纯函数、零 I/O、零 `obsidian` import；`localDate` 来自 `core/time/dates.ts`（P-73b 前复用
 * `features/journal/date.ts`，造成 life-os → journal 跨域 import），不重写。
 */

import { addDays, localDate, type IsoDate } from "../../core/time/dates";
import { amountToCents, centsToAmount } from "./schema";

/** 卡片只允许三个窗口；`trend()` 拒绝其它值，`buildSeries()` 保持通用。 */
export const TREND_WINDOWS = [30, 60, 90] as const;
export type TrendWindowDays = (typeof TREND_WINDOWS)[number];

export type TrendMetric = "sleep_hours" | "exercise_min" | "spend";

export interface SeriesPoint {
  readonly date: IsoDate;
  value: number | null;
}

export interface TrendSummary {
  readonly avg: number | null;
  readonly sum: number;
  readonly count: number;
  readonly missing: number;
  readonly p50: number | null;
}

/** 趋势输入：journal 记录与 ledger 记录共用一个宽松形态，按 metric 取各自字段。 */
export interface TrendRecord {
  path?: string;
  date?: string | null;
  mtime?: number;
  sleep_hours?: unknown;
  exercise_min?: unknown;
  amount?: unknown;
  currency?: unknown;
  direction?: unknown;
}

export interface TrendExcluded {
  readonly date: IsoDate | null;
  readonly currency: string;
  readonly amount: number;
  readonly reason: "FX-UNCONVERTED";
  readonly path?: string;
}

export interface TrendResult {
  readonly metric: TrendMetric;
  readonly windowDays: number;
  readonly today: IsoDate;
  readonly series: SeriesPoint[];
  readonly summary: TrendSummary;
  /** 同一天被去重掉的 journal 条数。 */
  readonly dupes: number;
  /** 缺 `date`（或日期非法）的 ledger 条数。 */
  readonly undated: number;
  /** 窗口内被排除的非 CNY 支出。 */
  readonly excluded: TrendExcluded[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isValidWindow(windowDays: number): boolean {
  return Number.isInteger(windowDays) && windowDays > 0;
}

/** `Ymd` 窗口起点：`addDays(today, -(N-1))`；30 天窗口的起点是 today-29。 */
export function windowStart(today: IsoDate, windowDays: number): IsoDate {
  if (!isValidWindow(windowDays)) {
    throw new RangeError(`windowDays 必须是正整数（收到 ${String(windowDays)}）`);
  }
  return addDays(today, -(windowDays - 1));
}

/**
 * 生成本地日键序列（全部 `value: null`）。`series.length === windowDays` 恒成立。
 */
export function buildSeries(today: IsoDate, windowDays: number): SeriesPoint[] {
  const start = windowStart(today, windowDays);
  const points: SeriesPoint[] = [];
  for (let i = 0; i < windowDays; i += 1) {
    points.push({ date: addDays(start, i), value: null });
  }
  return points;
}

/**
 * 汇总一条序列：分母只数有值天数；`missing = series.length - count`；`p50` 取排序后中位。
 * 金额类（`spend`）以「分」求和后输出两位小数。
 */
export function summarize(series: readonly SeriesPoint[], metric: TrendMetric): TrendSummary {
  const values: number[] = [];
  for (const point of series) {
    if (point.value !== null) {
      values.push(point.value);
    }
  }
  const count = values.length;
  const missing = series.length - count;
  if (count === 0) {
    return { avg: null, sum: 0, count, missing, p50: null };
  }

  let sum: number;
  if (metric === "spend") {
    let cents = 0;
    for (const value of values) {
      cents += amountToCents(value);
    }
    sum = centsToAmount(cents);
  } else {
    let total = 0;
    for (const value of values) {
      total += value;
    }
    sum = round2(total);
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);

  return {
    avg: round2(sum / count),
    sum,
    count,
    missing,
    p50: round2(median),
  };
}

interface Joined {
  readonly dupes: number;
  readonly undated: number;
  readonly excluded: TrendExcluded[];
}

function joinJournal(
  series: SeriesPoint[],
  records: readonly TrendRecord[],
  metric: "sleep_hours" | "exercise_min",
): Joined {
  const index = new Map<string, SeriesPoint>();
  for (const point of series) {
    index.set(point.date, point);
  }

  // date → 胜出记录；mtime 大者胜，相等时先出现者保留。整条记录胜出，字段不合并。
  const winners = new Map<string, { mtime: number; record: TrendRecord }>();
  let dupes = 0;
  let undated = 0;

  for (const record of records) {
    const date = typeof record.date === "string" ? record.date : null;
    if (date === null) {
      // 边界表：缺 date 归 undated 桶，不进趋势、不抛异常。
      undated += 1;
      continue;
    }
    if (!index.has(date)) {
      // 有合法 date 但在窗口外：只忽略，不算 undated。
      continue;
    }
    const mtime = toFiniteNumber(record.mtime) ?? 0;
    const previous = winners.get(date);
    if (previous === undefined) {
      winners.set(date, { mtime, record });
    } else {
      dupes += 1;
      if (mtime > previous.mtime) {
        winners.set(date, { mtime, record });
      }
    }
  }

  for (const [date, winner] of winners) {
    const value = toFiniteNumber(winner.record[metric]);
    if (value === null) {
      continue;
    }
    const point = index.get(date);
    if (point !== undefined) {
      point.value = value;
    }
  }
  return { dupes, undated, excluded: [] };
}

function joinSpend(
  series: SeriesPoint[],
  records: readonly TrendRecord[],
): Joined {
  const index = new Map<string, SeriesPoint>();
  for (const point of series) {
    index.set(point.date, point);
  }
  const centsByDate = new Map<string, number>();
  const excluded: TrendExcluded[] = [];
  let undated = 0;

  for (const record of records) {
    const amount = toFiniteNumber(record.amount);
    if (amount === null) {
      continue;
    }
    const date = typeof record.date === "string" ? record.date : null;
    if (date === null) {
      // 边界表：ledger 缺 date 归 undated 桶，不进趋势、不抛异常。
      undated += 1;
      continue;
    }
    if (!index.has(date)) {
      // 有合法 date 但在窗口外：只忽略，不算 undated。
      continue;
    }
    // 支出只看 direction=out；in 是收入，不进支出趋势。
    if (record.direction !== "out") {
      continue;
    }
    const currency = typeof record.currency === "string" ? record.currency : "";
    if (currency !== "CNY") {
      // 边界表：不跨币种相加；汇率不参与计算，USD/EUR 原样计入 excluded。
      excluded.push({
        date,
        currency,
        amount,
        reason: "FX-UNCONVERTED",
        ...(typeof record.path === "string" ? { path: record.path } : {}),
      });
      continue;
    }
    centsByDate.set(date, (centsByDate.get(date) ?? 0) + amountToCents(amount));
  }

  for (const [date, cents] of centsByDate) {
    const point = index.get(date);
    if (point !== undefined) {
      point.value = centsToAmount(cents);
    }
  }
  return { dupes: 0, undated, excluded };
}

/**
 * `trend(metric, windowDays, today?, records?)` —— 接口契约主入口。
 *
 * `today` 缺省取运行设备本地日（`localDate(new Date())`，P-39）；证据脚本一律显式传
 * `today=2026-11-30`，保证可复算。`series.length === windowDays`、`count + missing === windowDays`。
 */
export function trend(
  metric: TrendMetric,
  windowDays: number,
  today: IsoDate = localDate(new Date()),
  records: readonly TrendRecord[] = [],
): TrendResult {
  if (!(TREND_WINDOWS as readonly number[]).includes(windowDays)) {
    throw new RangeError(`windowDays 只允许 ${TREND_WINDOWS.join("/")}（收到 ${String(windowDays)}）`);
  }
  const series = buildSeries(today, windowDays);
  const joined =
    metric === "spend" ? joinSpend(series, records) : joinJournal(series, records, metric);
  return {
    metric,
    windowDays,
    today,
    series,
    summary: summarize(series, metric),
    dupes: joined.dupes,
    undated: joined.undated,
    excluded: joined.excluded,
  };
}
