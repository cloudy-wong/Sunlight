/**
 * P-63 / C-01 §2 `type: journal` 与 `type: ledger` 字段校验 · 写盘之前。
 *
 * 值域逐字取自 `C-01` §2（journal 五行、ledger 六行）与 §1.2（`type`/`schemaVersion`）：
 *  - journal：`sleep_hours` 0–24 一位小数、`exercise_min` 整数 0–1440、`mood` 整数 1–5、
 *    `weather` 单行 ≤32 码元、`date` 本地日 `YYYY-MM-DD`；
 *  - ledger：`amount` 定点两位、`currency` ∈ {CNY,USD,EUR}、`direction` ∈ {in,out}、
 *    `category` ≤32 码元、`account` ≤64 码元、`date` 本地日（可缺 = 未定日）。
 *
 * 错误码（只 4 个，覆盖两张表的数值/枚举边界）：
 *  - `LIFE-E01` 数值超过上限（sleep_hours > 24、exercise_min > 1440、mood > 5）；
 *  - `LIFE-E02` 数值低于下限（上述字段 < 各自最小值）；
 *  - `LIFE-E03` 取值不在允许集合（非数值、非整数、枚举越界、文本超长/多行、日期非法）；
 *  - `LIFE-E04` `amount` 不是定点两位小数（含非数值）。
 * 警告码：`LIFE-W01` `sleep_hours` 小数位归一（边界表第 2 行：`7.55` → `7.6` 后写入、原文不保留）。
 *
 * 两条和 `journal/fields.ts`（P-39）的差异，均为本卡卡片原文要求：
 *  1) 边界表要求 `sleep_hours: 7.55` 归一为 `7.6` 并记 `LIFE-W01`（而不是拒写）；因此这里的
 *     `sleep_hours` 接受 0–24 的任意有限数，写盘值统一收窄为一位小数；
 *  2) 本模块是「写盘前」整份 frontmatter 校验，返回 `{ok, errors[], warnings[], value?}`；
 *     P-39 的 `validateJournalField` 是单字段读时校验，两者互不替代、也不改动对方。
 *
 * 未知字段（`my_tag` 之类）不参与校验、原样保留（`C-01` §1.1）。纯函数、零 I/O、零 `obsidian` import。
 */

import { isValidStrictIsoDate } from "../../core/time/dates";

/** `C-01` §3 `NOTE_SCHEMA_VERSION`；本卡迁移后的目标版本。 */
export const LIFE_SCHEMA_VERSION = 2 as const;

/** `C-01` §2 的边界值（测试与证据脚本共用同一份，避免两处各写一遍数字）。 */
export const LIFE_LIMITS = {
  sleepHoursMin: 0,
  sleepHoursMax: 24,
  sleepHoursDecimals: 1,
  exerciseMinMin: 0,
  exerciseMinMax: 1440,
  moodMin: 1,
  moodMax: 5,
  weatherMaxCodeUnits: 32,
  categoryMaxCodeUnits: 32,
  accountMaxCodeUnits: 64,
  merchantMaxCodeUnits: 64,
  amountDecimals: 2,
  currencies: ["CNY", "USD", "EUR"] as const,
  directions: ["in", "out"] as const,
} as const;

export type LifeCurrency = (typeof LIFE_LIMITS.currencies)[number];
export type LifeDirection = (typeof LIFE_LIMITS.directions)[number];

export type LifeErrorCode = "LIFE-E01" | "LIFE-E02" | "LIFE-E03" | "LIFE-E04";
export type LifeWarningCode = "LIFE-W01";

export interface LifeIssue {
  readonly field: string;
  readonly code: LifeErrorCode;
  readonly reason: string;
}

export interface LifeWarning {
  readonly field: string;
  readonly code: LifeWarningCode;
  readonly reason: string;
}

export interface ValidationResult<T> {
  readonly ok: boolean;
  readonly errors: readonly LifeIssue[];
  readonly warnings: readonly LifeWarning[];
  /** 仅 `ok:true` 时存在：已知字段已归一，未知字段原样带出（可直接写盘）。 */
  readonly value?: T;
}

/** journal 的可写形态：已知字段可选（缺 = 读时补默认、不落盘），未知字段透传。 */
export interface JournalFrontmatter {
  type?: "journal";
  schemaVersion?: 2;
  date?: string;
  weather?: string;
  sleep_hours?: number;
  exercise_min?: number;
  mood?: number;
  [unknownKey: string]: unknown;
}

/** ledger 的可写形态。`date` 允许缺失（边界表：归 `undated` 桶，不抛异常）。 */
export interface LedgerFrontmatter {
  type?: "ledger";
  schemaVersion?: 2;
  amount?: number;
  currency?: LifeCurrency;
  category?: string;
  account?: string;
  merchant?: string;
  date?: string;
  direction?: LifeDirection;
  [unknownKey: string]: unknown;
}

/**
 * 十进制「四舍五入」到 `decimals` 位（不是银行家舍入，也不用二进制乘法）。
 *
 * 为什么不用 `Math.round(value * 10) / 10`：`7.55` 在 IEEE-754 里是 `7.54999…`，
 * 乘 10 得 `75.499…`，会错误地舍成 `7.5`；这里按 `Number#toString()` 的最短往返十进制
 * 串逐位判断，`"7.55"` → 保留 `"7.5"` + 下一位 `5` → `7.6`。
 */
export function roundHalfUp(value: number, decimals: number): number {
  if (!Number.isFinite(value)) {
    return value;
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new RangeError(`roundHalfUp: decimals 非法 ${String(decimals)}`);
  }
  const text = value.toString();
  if (text.includes("e") || text.includes("E")) {
    // 科学计数法（|value| < 1e-6 或 >= 1e21）：本卡值域内不会出现，退化为 toFixed。
    return Number(value.toFixed(decimals));
  }
  const negative = text.startsWith("-");
  const digits = negative ? text.slice(1) : text;
  const dot = digits.indexOf(".");
  const intPart = dot === -1 ? digits : digits.slice(0, dot);
  const fracPart = dot === -1 ? "" : digits.slice(dot + 1);
  const kept = fracPart.slice(0, decimals).padEnd(decimals, "0");
  const nextDigit = fracPart.charAt(decimals);
  let scaled = Number(`${intPart}${kept}`);
  if (nextDigit !== "" && Number(nextDigit) >= 5) {
    scaled += 1;
  }
  return ((negative ? -1 : 1) * scaled) / 10 ** decimals;
}

/** `amount` 是否为「定点两位」：与最近的分币整数差 < 1e-6（同时容忍 `0.1+0.2` 这类二进制尾差）。 */
export function isTwoDecimalAmount(value: number): boolean {
  if (!Number.isFinite(value)) {
    return false;
  }
  const cents = value * 100;
  return Math.abs(cents - Math.round(cents)) < 1e-6;
}

/** 数值 → 分（整数）。跨币种求和一律先转分，再整除回元，避免 `0.1+0.2` 的 14 位小数。 */
export function amountToCents(value: number): number {
  return Math.round(roundHalfUp(value, 2) * 100);
}

/** 分 → 元（两位定点数值）。 */
export function centsToAmount(cents: number): number {
  return Math.round(cents) / 100;
}

function isOneLineText(value: unknown, maxCodeUnits: number): value is string {
  return typeof value === "string" && !/[\r\n]/.test(value) && value.length <= maxCodeUnits;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pushError(errors: LifeIssue[], field: string, code: LifeErrorCode, reason: string): void {
  errors.push({ field, code, reason });
}

function baseResult<T>(
  errors: LifeIssue[],
  warnings: LifeWarning[],
  value: T | undefined,
): ValidationResult<T> {
  return errors.length === 0
    ? { ok: true, errors, warnings, value }
    : { ok: false, errors, warnings };
}

/**
 * `validateJournal(fm)` — 整份 journal frontmatter 的写盘前校验。
 *
 * 只校验**出现**的字段：缺 `type`/`weather`/`mood` 等按 `C-01` §2 读时补默认、不落盘；
 * 出现即校验，越界一律 `ok:false` 且不返回 `value`（调用方不得写盘，也不能落默认值）。
 */
export function validateJournal(fm: Record<string, unknown>): ValidationResult<JournalFrontmatter> {
  const errors: LifeIssue[] = [];
  const warnings: LifeWarning[] = [];
  const value: JournalFrontmatter = { ...fm };

  if ("type" in fm && fm.type !== "journal") {
    pushError(errors, "type", "LIFE-E03", "type 必须为 journal");
  }
  if ("schemaVersion" in fm && fm.schemaVersion !== LIFE_SCHEMA_VERSION) {
    pushError(errors, "schemaVersion", "LIFE-E03", `schemaVersion 必须为 ${LIFE_SCHEMA_VERSION}`);
  }
  if ("date" in fm && fm.date !== undefined && !isValidStrictIsoDate(fm.date)) {
    pushError(errors, "date", "LIFE-E03", "date 必须是真实日历日 YYYY-MM-DD");
  }
  if ("weather" in fm && fm.weather !== undefined && !isOneLineText(fm.weather, LIFE_LIMITS.weatherMaxCodeUnits)) {
    pushError(errors, "weather", "LIFE-E03", `weather 必须是单行文本且 ≤${LIFE_LIMITS.weatherMaxCodeUnits} 码元`);
  }

  if ("sleep_hours" in fm && fm.sleep_hours !== undefined) {
    const raw = fm.sleep_hours;
    if (!isFiniteNumber(raw)) {
      pushError(errors, "sleep_hours", "LIFE-E03", "sleep_hours 必须是有限数值");
    } else if (raw > LIFE_LIMITS.sleepHoursMax) {
      pushError(errors, "sleep_hours", "LIFE-E01", `sleep_hours 不得超过 ${LIFE_LIMITS.sleepHoursMax}`);
    } else if (raw < LIFE_LIMITS.sleepHoursMin) {
      pushError(errors, "sleep_hours", "LIFE-E02", `sleep_hours 不得小于 ${LIFE_LIMITS.sleepHoursMin}`);
    } else {
      const normalized = roundHalfUp(raw, LIFE_LIMITS.sleepHoursDecimals);
      if (normalized !== raw) {
        warnings.push({
          field: "sleep_hours",
          code: "LIFE-W01",
          reason: `sleep_hours 归一为一位小数 ${normalized}（原值 ${raw} 不保留）`,
        });
      }
      value.sleep_hours = normalized;
    }
  }

  if ("exercise_min" in fm && fm.exercise_min !== undefined) {
    const raw = fm.exercise_min;
    if (!isFiniteNumber(raw)) {
      pushError(errors, "exercise_min", "LIFE-E03", "exercise_min 必须是有限数值");
    } else if (raw > LIFE_LIMITS.exerciseMinMax) {
      pushError(errors, "exercise_min", "LIFE-E01", `exercise_min 不得超过 ${LIFE_LIMITS.exerciseMinMax}`);
    } else if (raw < LIFE_LIMITS.exerciseMinMin) {
      pushError(errors, "exercise_min", "LIFE-E02", `exercise_min 不得小于 ${LIFE_LIMITS.exerciseMinMin}`);
    } else if (!Number.isInteger(raw)) {
      pushError(errors, "exercise_min", "LIFE-E03", "exercise_min 必须是整数");
    }
  }

  if ("mood" in fm && fm.mood !== undefined) {
    const raw = fm.mood;
    if (!isFiniteNumber(raw)) {
      pushError(errors, "mood", "LIFE-E03", "mood 必须是有限数值");
    } else if (raw > LIFE_LIMITS.moodMax) {
      pushError(errors, "mood", "LIFE-E01", `mood 不得超过 ${LIFE_LIMITS.moodMax}`);
    } else if (raw < LIFE_LIMITS.moodMin) {
      pushError(errors, "mood", "LIFE-E02", `mood 不得小于 ${LIFE_LIMITS.moodMin}`);
    } else if (!Number.isInteger(raw)) {
      pushError(errors, "mood", "LIFE-E03", "mood 必须是整数");
    }
  }

  return baseResult(errors, warnings, value);
}

/**
 * `validateLedger(fm)` — 整份 ledger frontmatter 的写盘前校验。
 *
 * `amount` 的符号由 `direction` 表达（`C-01` §2）：负数视为低于下限 `LIFE-E02`。
 * 缺 `date` 合法（边界表：`undated` 桶），但出现非法日期仍拒写。
 */
export function validateLedger(fm: Record<string, unknown>): ValidationResult<LedgerFrontmatter> {
  const errors: LifeIssue[] = [];
  const warnings: LifeWarning[] = [];
  const value: LedgerFrontmatter = { ...fm };

  if ("type" in fm && fm.type !== "ledger") {
    pushError(errors, "type", "LIFE-E03", "type 必须为 ledger");
  }
  if ("schemaVersion" in fm && fm.schemaVersion !== LIFE_SCHEMA_VERSION) {
    pushError(errors, "schemaVersion", "LIFE-E03", `schemaVersion 必须为 ${LIFE_SCHEMA_VERSION}`);
  }

  if ("amount" in fm && fm.amount !== undefined) {
    const raw = fm.amount;
    if (!isFiniteNumber(raw)) {
      pushError(errors, "amount", "LIFE-E04", "amount 必须是有限数值");
    } else if (raw < 0) {
      pushError(errors, "amount", "LIFE-E02", "amount 不得为负（符号由 direction 表达）");
    } else if (!isTwoDecimalAmount(raw)) {
      pushError(errors, "amount", "LIFE-E04", "amount 必须是定点两位小数");
    } else {
      value.amount = roundHalfUp(raw, LIFE_LIMITS.amountDecimals);
    }
  }

  if ("currency" in fm && fm.currency !== undefined) {
    const raw = fm.currency;
    if (typeof raw !== "string" || !(LIFE_LIMITS.currencies as readonly string[]).includes(raw)) {
      pushError(errors, "currency", "LIFE-E03", `currency 必须是 ${LIFE_LIMITS.currencies.join("/")}`);
    }
  }
  if ("direction" in fm && fm.direction !== undefined) {
    const raw = fm.direction;
    if (typeof raw !== "string" || !(LIFE_LIMITS.directions as readonly string[]).includes(raw)) {
      pushError(errors, "direction", "LIFE-E03", `direction 必须是 ${LIFE_LIMITS.directions.join("/")}`);
    }
  }
  if ("category" in fm && fm.category !== undefined && !isOneLineText(fm.category, LIFE_LIMITS.categoryMaxCodeUnits)) {
    pushError(errors, "category", "LIFE-E03", `category 必须是单行文本且 ≤${LIFE_LIMITS.categoryMaxCodeUnits} 码元`);
  }
  if ("account" in fm && fm.account !== undefined && !isOneLineText(fm.account, LIFE_LIMITS.accountMaxCodeUnits)) {
    pushError(errors, "account", "LIFE-E03", `account 必须是单行文本且 ≤${LIFE_LIMITS.accountMaxCodeUnits} 码元`);
  }
  if ("merchant" in fm && fm.merchant !== undefined && !isOneLineText(fm.merchant, LIFE_LIMITS.merchantMaxCodeUnits)) {
    pushError(errors, "merchant", "LIFE-E03", `merchant 必须是单行文本且 ≤${LIFE_LIMITS.merchantMaxCodeUnits} 码元`);
  }
  if ("date" in fm && fm.date !== undefined && !isValidStrictIsoDate(fm.date)) {
    pushError(errors, "date", "LIFE-E03", "date 必须是真实日历日 YYYY-MM-DD");
  }

  return baseResult(errors, warnings, value);
}
