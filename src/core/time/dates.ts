/**
 * P-24 补建 · C-07 §1/§5 · 本地日历日期工具。
 *
 * 补建原因：卡面前置条件要求 `src/core/time/work-calendar.ts`（及 `dates.ts`）存在，但仓库里
 * `src/core/time/` 整个目录缺失（P-23 的甘特顺延也依赖它）。本卡按 C-07 §1 先补最小实现，
 * 补建记录写在 `QA/P-24/run.log`。P-23 直接复用，不重复补。
 *
 * 口径（C-07 §1）：
 *  1) 日期只存本地日历日 `YYYY-MM-DD`，不带时刻、不带时区；
 *  2) 加减天数只用年/月/日分量运算（内部用 UTC 零点毫秒做整数换算），禁止 `getTime() ± n×86400000`，
 *     因此 DST 日不会漂 1 小时、不会跨日；
 *  3) 纯函数、零 I/O、零 `obsidian` import、不读 `Date.now()`（时钟由调用方注入）。
 */

/** 本地日历日字符串，严格 `YYYY-MM-DD`。 */
export type IsoDate = string;

/** 一天的毫秒数（仅用于 UTC 整数换算，不用于本地时间加减）。 */
export const DAY_MS = 86_400_000;

export interface Ymd {
  year: number;
  month: number;
  day: number;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
  return table[month - 1] ?? 0;
}

/**
 * 严格解析 `YYYY-MM-DD`：拒绝 `2026-2-01`、`2026-02-30`、`2027-02-29` 等。
 * 非法返回 `null`（C-07 T-01：拒绝该值、保原文、不自动改成 02-28）。
 */
export function parseIsoDate(text: string): Ymd | null {
  if (typeof text !== "string") {
    return null;
  }
  const match = ISO_DATE_RE.exec(text);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  return { year, month, day };
}

export function isValidIsoDate(value: unknown): value is IsoDate {
  return typeof value === "string" && parseIsoDate(value) !== null;
}

/** `Ymd` 或合法 `IsoDate` → 规范 `YYYY-MM-DD`；非法抛错（T-01 由调用方决定是否吞）。 */
export function formatIsoDate(value: IsoDate | Ymd): IsoDate {
  const ymd = typeof value === "string" ? parseIsoDate(value) : value;
  if (ymd === null) {
    throw new Error(`T-01 非法日期: ${String(value)}`);
  }
  const year = String(ymd.year).padStart(4, "0");
  const month = String(ymd.month).padStart(2, "0");
  const day = String(ymd.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * 日期 → UTC 零点毫秒。只用作「日期分量」的整数载体：同一 `YYYY-MM-DD` 在任何本地时区都得到同一数，
 * 与 DST 解耦，因此日差恒为整数（C-07 §1 第 2 条 / P-23 深度附录）。
 */
export function ymdToUtc(value: IsoDate | Ymd): number {
  const ymd = typeof value === "string" ? parseIsoDate(value) : value;
  if (ymd === null) {
    throw new Error(`T-01 非法日期: ${String(value)}`);
  }
  return Date.UTC(ymd.year, ymd.month - 1, ymd.day);
}

/**
 * 星期几：`0` = 周日 … `6` = 周六（与 `Date#getDay()` 一致，但纯整数、不看本地时区）。
 * 1970-01-01（epoch 0）是周四，故 `(epochDay + 4) mod 7`。
 */
export function weekdayOf(d: IsoDate): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  const epochDay = Math.floor(ymdToUtc(d) / DAY_MS);
  return ((((epochDay + 4) % 7) + 7) % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

/** 按日历日加减 `n` 天（n 可为负）；DST 日仍只加 1 天，wall-clock 由渲染层处理。 */
export function addDays(d: IsoDate, n: number): IsoDate {
  if (!Number.isInteger(n)) {
    throw new Error(`addDays 的 n 必须是整数: ${String(n)}`);
  }
  const shifted = new Date(ymdToUtc(d) + n * DAY_MS);
  return formatIsoDate({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
}

/**
 * 本地日历日差 `to - from`（整天，`to` 在后为正）。
 * 用 UTC 归一后整除，跨 DST 仍返回整数：`daysBetween('2027-03-14','2027-03-15') === 1`。
 */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  const diffMs = ymdToUtc(to) - ymdToUtc(from);
  return Math.round(diffMs / DAY_MS);
}
