/**
 * P-39 / C-01 §2 `journal.date` / C-07 §1 · 日记的本地日历日。
 *
 * 口径（卡面「算法」与「被否方案①」）：
 *  - 「今天是哪天」只看运行设备的**本地**年月日，用 `getFullYear/getMonth/getDate` 取三段后补零；
 *    禁止 `toISOString().slice(0, 10)`——UTC 与本地差 8 小时，上海 00:00–08:00 会写成前一天；
 *  - `parseDateField` 只认 `YYYY-MM-DD` 一种写法，且必须是真实日历日（`2026-02-30`、`2026-13-45` 返回
 *    `null`，不自动改成月末/次月，对应 `C-07` T-01 的「保原文、不猜」）；
 *  - 加减天数只动日分量（`Date#setDate`），DST 切换日仍是「加 1 天」而不是「加 24 小时」，
 *    加后再减回到原值（卡面 A2）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：Node 单测、证据脚本、Obsidian 渲染进程共用同一份实现。
 */

/** 本地日历日字符串，严格 `YYYY-MM-DD`（`C-01` §1.3）。 */
export type IsoDate = string;

/** 唯一的日期写法；`journal.dateFormat` 的默认值（`C-03` §7.2）。 */
export const JOURNAL_DATE_FORMAT = "YYYY-MM-DD" as const;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 四位数年份补零；0001–9999 之外由 `parseDateField` 拒绝。 */
function pad4(value: number): string {
  return String(value).padStart(4, "0");
}

/**
 * `Date` → 本地日历日 `YYYY-MM-DD`。
 *
 * 只读本地三段，绝不做 UTC 换算（失败模式①：同一时刻两台机器必须得到各自的「本地日」）。
 */
export function localDate(d: Date): IsoDate {
  if (Number.isNaN(d.getTime())) {
    throw new RangeError("localDate: 非法 Date");
  }
  return `${pad4(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * 严格解析 `YYYY-MM-DD` 为本地零点 `Date`。
 *
 * 用 `new Date(s + "T00:00:00")` 再回读三段比对（卡面指定算法），因此：
 *  - `2026-2-01` / `2026-02-1` / `2026/02/01` → `null`（只认一种写法）；
 *  - `2026-02-30`（回读成 03-02）、`2026-13-45`（非法 Date 或回读不等）→ `null`；
 *  - `2024-02-29`、`2026-12-31` → 合法。
 */
export function parseDateField(s: string): Date | null {
  if (typeof s !== "string") {
    return null;
  }
  const match = ISO_DATE_RE.exec(s);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return null;
  }
  const parsed = new Date(`${s}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() + 1 !== month ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

/** 值域校验：`journal.date` / 文件名日期是否是可写入的本地日。 */
export function isValidIsoDate(value: unknown): value is IsoDate {
  return parseDateField(typeof value === "string" ? value : "") !== null;
}

/**
 * 按本地日历日加减 `n` 天（`n` 可为负）；纯日分量运算、DST 安全。
 *
 * `2026-03-08` + 1 → `2026-03-09`，再 -1 → `2026-03-08`，与运行机器时区无关
 * （在 America/New_York 的春季前跳日也不出现 23:00 跨日）。
 */
export function addLocalDays(date: IsoDate, n: number): IsoDate {
  if (!Number.isInteger(n)) {
    throw new RangeError(`addLocalDays: n 必须是整数（收到 ${String(n)}）`);
  }
  const parsed = parseDateField(date);
  if (parsed === null) {
    throw new RangeError(`addLocalDays: 非法日期 ${date}`);
  }
  parsed.setDate(parsed.getDate() + n);
  return localDate(parsed);
}

/**
 * 从日记路径/文件名取日期：`Journal/2026-11-30.md` → `2026-11-30`。
 *
 * 文件名日期是 `date` 的唯一权威（`C-01` §2 `N-06`：frontmatter 与文件名不一致时以文件名日期写回，
 * 不重命名文件）。取不到合法日期返回 `null`，由调用方决定报错文案，不猜。
 */
export function dateFromFileName(pathOrName: string): IsoDate | null {
  if (typeof pathOrName !== "string") {
    return null;
  }
  const base = pathOrName.split(/[\\/]/).pop() ?? "";
  const stem = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
  return isValidIsoDate(stem) ? stem : null;
}

/** 日记默认文件名（`journal.folder` 由调用方拼接，`C-03` §7.2 的新键）。 */
export function journalFileName(date: IsoDate): string {
  if (!isValidIsoDate(date)) {
    throw new RangeError(`journalFileName: 非法日期 ${date}`);
  }
  return `${date}.md`;
}
