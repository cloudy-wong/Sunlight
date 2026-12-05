/**
 * P-27 · C-07 §4 · RRULE 子集：解析 + 下一次触发（纯函数、零 I/O、零 `obsidian` import）。
 *
 * 卡面口径（唯一需求源 `devkit/cards/P-27.md` 动作 2/3）：
 *  - 只认 6 个部件名：`FREQ` / `INTERVAL` / `COUNT` / `UNTIL` / `BYDAY` / `BYMONTHDAY`；
 *    `FREQ` 只认 `DAILY|WEEKLY|MONTHLY|YEARLY` → 其余 `RR001`；
 *  - `INTERVAL<=0` 或 `COUNT<=0` → `RR002`；
 *  - 值非法（`UNTIL` 非 `YYYYMMDD`、区间越界、非整数、`BYMONTHDAY=0` 等）→ `RR003`；
 *  - `BYDAY` 非 `MO..SU`（可带 `1..5` / `-1` 序号）→ `RR004`；
 *  - 单次推进尝试超过 1000 个候选仍未命中 → `RR005`（`nextOccurrenceDetailed` 返回，不抛异常）；
 *  - 空串或全空白 → `RR006`。
 *
 * 时间口径（C-07 §1，失败模式④）：
 *  - 日期只当本地日历日 `YYYY-MM-DD` 处理，内部只用 `addDays` / 整数年月日分量，**不用 UTC 毫秒做天数加减**；
 *    因此 `TZ=America/New_York` 与 `TZ=Asia/Shanghai` 得到同一结果（D8-02）；
 *  - `UNTIL=YYYYMMDDTHHMMSSZ` 是唯一带时刻的输入：按 C-07 §1 第 4 条换算成**本地日期**后再比较；
 *  - `nextOccurrence` 不读 `Date.now()`、不建候选数组（按需生成，O(k)，k=跳过次数）。
 *
 * 与 C-07 §4 的差异（本卡按卡片动作 2 收窄）：
 *  - `WKST` 不在卡面的 6 个部件内 → `RR001`（C-07 表里给 `MO/SU` 默认 `MO`，P-27 不实现）；
 *  - `COUNT` 只解析/保存，不在 `nextOccurrence` 里递减（没有「第几次」入参，递减由调用方/索引层维护）；
 *    `UNTIL` 到点返回 `null`（C-07 `T-05`）。
 */
import { addDays, formatIsoDate, parseIsoDate, weekdayOf, type IsoDate } from "./dates";
import { t } from "../i18n/index";

export type RruleFreq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

/** 卡面六类错误码（`RR005` 只在推进阶段产生）。 */
export type RruleErrorCode = "RR001" | "RR002" | "RR003" | "RR004" | "RR005" | "RR006";

/** C-07 §5 的结构；`until` 统一归一成 `YYYY-MM-DD`（本地日期）。 */
export interface Rrule {
  freq: RruleFreq;
  interval: number;
  byday?: string[];
  bymonthday?: number[];
  count?: number;
  until?: IsoDate;
}

export type ParseRepeatResult =
  | { ok: true; rule: Rrule }
  | { ok: false; code: RruleErrorCode; message: string };

/** 单次推进的候选硬上限（卡面深度附录「算法」）。 */
export const MAX_CANDIDATES = 1000;

export interface NextOccurrenceResult {
  /** 命中的下一次日期；`null` = 无解（`code` 说明原因）。 */
  date: IsoDate | null;
  code?: "RR005" | "T-05";
  /** 本次推进尝试的候选数（证据/性能采样用）。 */
  attempts: number;
}

const FREQS: readonly RruleFreq[] = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];

const KNOWN_KEYS = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY"]);

const WEEKDAY_INDEX: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const BYDAY_RE = /^(1|2|3|4|5|-1)?(MO|TU|WE|TH|FR|SA|SU)$/;
const INTEGER_RE = /^[+-]?\d+$/;

export const RR_MESSAGES: Record<RruleErrorCode, string> = {
  RR001: "core.time.57cd5660",
  RR002: "core.time.8ed96350",
  RR003: "core.time.71bb58bb",
  RR004: "core.time.13366435",
  RR005: "core.time.f7ebf001",
  RR006: "core.time.51eefdfe",
};

function fail(code: RruleErrorCode, detail?: string): ParseRepeatResult {
  const message = t(RR_MESSAGES[code]);
  return { ok: false, code, message: detail === undefined ? message : `${message}: ${detail}` };
}

function parseInteger(raw: string): number | null {
  if (!INTEGER_RE.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** `year/month/day` → 规范 `YYYY-MM-DD`；非真实日历日返回 `null`（不溢出到次月）。 */
function makeDate(year: number, month: number, day: number): IsoDate | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const text = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
  return parseIsoDate(text) === null ? null : text;
}

function daysInMonth(year: number, month: number): number {
  // 只取「某月最后一天」的整数分量；不拿它做日期加减，因此不受本地时区影响。
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function monthOf(date: IsoDate): { year: number; month: number; day: number } {
  const ymd = parseIsoDate(date);
  if (ymd === null) {
    throw new Error(`T-01 非法日期: ${date}`);
  }
  return ymd;
}

/**
 * `UNTIL`：`YYYYMMDD`，或 C-07 §4 允许的 `YYYYMMDDTHHMMSSZ`（UTC）→ 本地日期。
 * 其它形状 / 非法日历日 → `null`（调用方报 `RR003`）。
 */
export function parseUntil(raw: string): IsoDate | null {
  const text = raw.trim();
  if (/^\d{8}$/.test(text)) {
    return makeDate(Number(text.slice(0, 4)), Number(text.slice(4, 6)), Number(text.slice(6, 8)));
  }
  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(text);
  if (utc === null) {
    return null;
  }
  const year = Number(utc[1]);
  const month = Number(utc[2]);
  const day = Number(utc[3]);
  const hour = Number(utc[4]);
  const minute = Number(utc[5]);
  const second = Number(utc[6]);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const asUtcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    asUtcDate.getUTCFullYear() !== year ||
    asUtcDate.getUTCMonth() !== month - 1 ||
    asUtcDate.getUTCDate() !== day
  ) {
    return null;
  }
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return formatIsoDate({
    year: local.getFullYear(),
    month: local.getMonth() + 1,
    day: local.getDate(),
  });
}

function parseByDay(raw: string): string | null {
  const text = raw.trim().toUpperCase();
  const match = BYDAY_RE.exec(text);
  if (match === null) {
    return null;
  }
  return `${match[1] ?? ""}${match[2] ?? ""}`;
}

function parseByMonthDay(raw: string): number | null {
  const value = parseInteger(raw.trim());
  if (value === null) {
    return null;
  }
  if (value === 0 || value < -31 || value > 31) {
    return null;
  }
  return value;
}

/**
 * 解析 `repeat` 文本。只接受卡面的 6 个部件；同一部件重复出现时后者覆盖前者（不报错）。
 * 返回判别联合，不抛异常。
 */
export function parseRepeat(text: string): ParseRepeatResult {
  if (typeof text !== "string" || text.trim().length === 0) {
    return fail("RR006");
  }
  const parts = text.split(";");
  const raw = new Map<string, string>();
  for (const part of parts) {
    const segment = part.trim();
    if (segment.length === 0) {
      continue;
    }
    const separator = segment.indexOf("=");
    if (separator <= 0) {
      return fail("RR001", segment);
    }
    const key = segment.slice(0, separator).trim().toUpperCase();
    if (!KNOWN_KEYS.has(key)) {
      return fail("RR001", key);
    }
    raw.set(key, segment.slice(separator + 1).trim());
  }

  const freqText = raw.get("FREQ");
  if (freqText === undefined || !(FREQS as readonly string[]).includes(freqText.toUpperCase())) {
    return fail("RR001", `FREQ=${freqText ?? "(缺失)"}`);
  }
  const rule: Rrule = { freq: freqText.toUpperCase() as RruleFreq, interval: 1 };

  const intervalText = raw.get("INTERVAL");
  if (intervalText !== undefined) {
    const value = parseInteger(intervalText);
    if (value === null) {
      return fail("RR003", `INTERVAL=${intervalText}`);
    }
    if (value <= 0) {
      return fail("RR002", `INTERVAL=${intervalText}`);
    }
    if (value > 365) {
      return fail("RR003", `INTERVAL>365: ${intervalText}`);
    }
    rule.interval = value;
  }

  const countText = raw.get("COUNT");
  if (countText !== undefined) {
    const value = parseInteger(countText);
    if (value === null) {
      return fail("RR003", `COUNT=${countText}`);
    }
    if (value <= 0) {
      return fail("RR002", `COUNT=${countText}`);
    }
    if (value > 1000) {
      return fail("RR003", `COUNT>1000: ${countText}`);
    }
    rule.count = value;
  }

  const untilText = raw.get("UNTIL");
  if (untilText !== undefined) {
    const until = parseUntil(untilText);
    if (until === null) {
      return fail("RR003", `UNTIL=${untilText}`);
    }
    rule.until = until;
  }

  const bydayText = raw.get("BYDAY");
  if (bydayText !== undefined) {
    const tokens: string[] = [];
    for (const token of bydayText.split(",")) {
      const parsed = parseByDay(token);
      if (parsed === null) {
        return fail("RR004", token.trim());
      }
      tokens.push(parsed);
    }
    rule.byday = tokens;
  }

  const bymonthdayText = raw.get("BYMONTHDAY");
  if (bymonthdayText !== undefined) {
    const days: number[] = [];
    for (const token of bymonthdayText.split(",")) {
      const parsed = parseByMonthDay(token);
      if (parsed === null) {
        return fail("RR003", `BYMONTHDAY=${token.trim()}`);
      }
      days.push(parsed);
    }
    rule.bymonthday = days;
  }

  return { ok: true, rule };
}

/** 卡面动作 2 的函数名（`parseRepeat` 的别名；两个名字都导出，调用方任选）。 */
export const parseRule = parseRepeat;

interface ByDayToken {
  weekday: number;
  /** `null` = 不按第几个；`1..5` / `-1` = 当月第 n 个 / 最后一个。 */
  ordinal: number | null;
}

function byDayTokens(rule: Rrule): ByDayToken[] | null {
  if (rule.byday === undefined || rule.byday.length === 0) {
    return null;
  }
  const tokens: ByDayToken[] = [];
  for (const raw of rule.byday) {
    const parsed = parseByDay(raw);
    if (parsed === null) {
      return null;
    }
    const match = BYDAY_RE.exec(parsed);
    if (match === null) {
      return null;
    }
    tokens.push({
      weekday: WEEKDAY_INDEX[match[2] ?? ""] ?? -1,
      ordinal: match[1] === undefined ? null : Number(match[1]),
    });
  }
  return tokens;
}

function matchesByDay(date: IsoDate, tokens: readonly ByDayToken[], useOrdinal: boolean): boolean {
  const { year, month, day } = monthOf(date);
  const weekday = weekdayOf(date);
  const dim = daysInMonth(year, month);
  for (const token of tokens) {
    if (token.weekday !== weekday) {
      continue;
    }
    if (!useOrdinal || token.ordinal === null) {
      return true;
    }
    if (token.ordinal > 0) {
      if (Math.floor((day - 1) / 7) + 1 === token.ordinal) {
        return true;
      }
    } else if (day + 7 > dim) {
      return true;
    }
  }
  return false;
}

function matchesByMonthDay(date: IsoDate, days: readonly number[]): boolean {
  const { year, month, day } = monthOf(date);
  const dim = daysInMonth(year, month);
  const fromEnd = day - dim - 1; // 月末 = -1，往前递减
  return days.some((value) => (value > 0 ? value === day : value === fromEnd));
}

interface MonthCandidates {
  dates: IsoDate[];
  attempts: number;
}

/**
 * 某年某月按 `BYMONTHDAY` / `BYDAY` / 起始日生成候选（按日升序）。
 * `bymonthday` 里的非法日（如 2 月 31 日）只计一次尝试，不生成候选、不位移到次月。
 */
function candidatesInMonth(
  year: number,
  month: number,
  rule: Rrule,
  fallbackDay: number,
  useOrdinal: boolean,
): MonthCandidates {
  const byday = byDayTokens(rule);
  const dim = daysInMonth(year, month);
  const dates: IsoDate[] = [];
  let attempts = 0;
  if (rule.bymonthday !== undefined && rule.bymonthday.length > 0) {
    attempts = rule.bymonthday.length;
    for (const value of rule.bymonthday) {
      const day = value > 0 ? value : dim + 1 + value;
      const date = makeDate(year, month, day);
      if (date !== null) {
        dates.push(date);
      }
    }
  } else if (byday !== null) {
    attempts = dim;
    for (let day = 1; day <= dim; day += 1) {
      const date = makeDate(year, month, day);
      if (date !== null) {
        dates.push(date);
      }
    }
  } else {
    attempts = 1;
    const date = makeDate(year, month, fallbackDay);
    if (date !== null) {
      dates.push(date);
    }
  }
  dates.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (byday !== null) {
    return {
      attempts,
      dates: dates.filter((date) => matchesByDay(date, byday, useOrdinal)),
    };
  }
  return { attempts, dates };
}

/**
 * 下一次触发：按 `FREQ` 生成候选 → 按 `BY*` 过滤 → 取第一个严格晚于 `from` 的候选。
 *
 * 纯函数：同输入永远同输出；`from` 非法 / 已过 `UNTIL` 返回 `{date:null,code:"T-05"}`；
 * 尝试超过 `MAX_CANDIDATES` 返回 `{date:null,code:"RR005"}`。不抛异常。
 */
export function nextOccurrenceDetailed(rule: Rrule, from: IsoDate): NextOccurrenceResult {
  if (typeof from !== "string" || parseIsoDate(from) === null) {
    return { date: null, code: "T-05", attempts: 0 };
  }
  if (rule.until !== undefined && from >= rule.until) {
    return { date: null, code: "T-05", attempts: 0 };
  }
  const interval = Number.isInteger(rule.interval) && rule.interval > 0 ? rule.interval : 1;
  const byday = byDayTokens(rule);
  let attempts = 0;
  const tooMany = (): NextOccurrenceResult => ({ date: null, code: "RR005", attempts });

  if (rule.freq === "DAILY") {
    let cursor = from;
    while (attempts < MAX_CANDIDATES) {
      cursor = addDays(cursor, interval);
      attempts += 1;
      if (rule.until !== undefined && cursor > rule.until) {
        return { date: null, code: "T-05", attempts };
      }
      if (byday !== null && !matchesByDay(cursor, byday, false)) {
        continue;
      }
      if (rule.bymonthday !== undefined && !matchesByMonthDay(cursor, rule.bymonthday)) {
        continue;
      }
      return { date: cursor, attempts };
    }
    return tooMany();
  }

  if (rule.freq === "WEEKLY") {
    if (byday === null) {
      let cursor = from;
      while (attempts < MAX_CANDIDATES) {
        cursor = addDays(cursor, 7 * interval);
        attempts += 1;
        if (rule.until !== undefined && cursor > rule.until) {
          return { date: null, code: "T-05", attempts };
        }
        if (rule.bymonthday !== undefined && !matchesByMonthDay(cursor, rule.bymonthday)) {
          continue;
        }
        return { date: cursor, attempts };
      }
      return tooMany();
    }
    // 周起点固定周一（卡面不收 WKST，C-07 默认 `MO`）。
    const weekday = weekdayOf(from);
    const mondayOffset = (weekday + 6) % 7;
    const weekStart = addDays(from, -mondayOffset);
    let week = 0;
    while (attempts < MAX_CANDIDATES) {
      const start = addDays(weekStart, week * 7 * interval);
      const dates: IsoDate[] = [];
      for (const token of byday) {
        const offset = (token.weekday + 6) % 7;
        dates.push(addDays(start, offset));
      }
      dates.sort();
      for (const date of dates) {
        attempts += 1;
        if (attempts > MAX_CANDIDATES) {
          return tooMany();
        }
        if (date <= from) {
          continue;
        }
        if (rule.until !== undefined && date > rule.until) {
          return { date: null, code: "T-05", attempts };
        }
        if (rule.bymonthday !== undefined && !matchesByMonthDay(date, rule.bymonthday)) {
          continue;
        }
        return { date, attempts };
      }
      week += 1;
    }
    return tooMany();
  }

  const anchor = monthOf(from);
  if (rule.freq === "MONTHLY") {
    let monthIndex = anchor.year * 12 + (anchor.month - 1);
    while (attempts < MAX_CANDIDATES) {
      const year = Math.floor(monthIndex / 12);
      const month = (monthIndex % 12) + 1;
      const monthCandidates = candidatesInMonth(year, month, rule, anchor.day, true);
      attempts += monthCandidates.attempts;
      if (attempts > MAX_CANDIDATES) {
        return tooMany();
      }
      for (const date of monthCandidates.dates) {
        if (date <= from) {
          continue;
        }
        if (rule.until !== undefined && date > rule.until) {
          return { date: null, code: "T-05", attempts };
        }
        if (
          rule.bymonthday !== undefined &&
          !matchesByMonthDay(date, rule.bymonthday)
        ) {
          continue;
        }
        return { date, attempts };
      }
      monthIndex += interval;
    }
    return tooMany();
  }

  // YEARLY：没有 BYMONTH，锚定 `from` 的月；年份按 interval 前进（当前年也参与候选）。
  let year = anchor.year;
  while (attempts < MAX_CANDIDATES) {
    const monthCandidates = candidatesInMonth(year, anchor.month, rule, anchor.day, true);
    attempts += monthCandidates.attempts;
    if (attempts > MAX_CANDIDATES) {
      return tooMany();
    }
    for (const date of monthCandidates.dates) {
      if (date <= from) {
        continue;
      }
      if (rule.until !== undefined && date > rule.until) {
        return { date: null, code: "T-05", attempts };
      }
      return { date, attempts };
    }
    year += interval;
  }
  return tooMany();
}

/** 卡面接口：`nextOccurrence(rule, from)` → 下一次日期；无解/超限返回 `null`。 */
export function nextOccurrence(rule: Rrule, from: IsoDate): IsoDate | null {
  return nextOccurrenceDetailed(rule, from).date;
}

/** 一次推进 1000 条任务（批量入口；按需生成候选、不建中间数组，供 A6 性能测试）。 */
export function advanceAll(rules: readonly { rule: Rrule; from: IsoDate }[]): (IsoDate | null)[] {
  const out: (IsoDate | null)[] = [];
  for (const item of rules) {
    out.push(nextOccurrence(item.rule, item.from));
  }
  return out;
}

export { weekdayOf };
