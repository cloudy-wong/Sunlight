/**
 * P-65 / F7-L4 · Oura 导出文件解析（JSON / CSV）——**纯函数、零 I/O、零出网**。
 *
 * 输出是卡片要求的 `{date, sleep_hours, readiness}` 三元组（`OuraDay`），外加一份导入元数据：
 *  - `source_hash` = 导出文件**原始字节**的 sha256（A3 判重与「文件 sha256 不变」的同一个值）；
 *  - `missing` = 整份导出里没有任何取值的字段名（边界表第 1 行：缺 `readiness` → `["readiness"]`，
 *    只合并 `sleep_hours`、不报错）；
 *  - `skipped_future` = 日期晚于今天的条数（边界表第 3 行：时区错导致的未来日期跳过并计数）；
 *  - `skipped_invalid` = 日期非法/数值越界/重复且无法归一的条数（不阻断其余条目）。
 *
 * 坏文件只走一个错误码：`E-OURA-PARSE`（边界表第 2 行），提示文案固定「文件可能不完整」，
 * 调用方拿到 `{ok:false}` 必须零写入（`merge.ts` 在解析失败时不触碰 vault）。
 *
 * 支持的三类导出形状（都是 Oura 官方导出/API v2 的真实形状，单测与 dev-vault 样本各覆盖一种）：
 *  1. `{"sleep":[{"day":"…","total_sleep_duration":26640}],"readiness":[{"day":"…","score":78}]}`
 *     —— Oura v2 的 daily sleep / daily readiness 两段拼接导出；
 *  2. `{"data":[{"day":"…","sleep_hours":7.4,"readiness":78}]}` —— API v2 单端点回包；
 *  3. `[{"date":"…","sleep_hours":7.4,"readiness":78}]` —— 手抄/第三方转换的扁平数组；
 *  4. CSV：首行表头含 `date`（或 `day`）+ `sleep_hours`（或 `sleep`/`total_sleep_duration`）+
 *     `readiness`（或 `score`）。
 *
 * `total_sleep_duration` 的单位是秒：`/3600` 后按 `C-01` §2 收窄为一位小数（复用 `schema.ts` 的
 * `roundHalfUp`，与手工录入同一条归一规则）。
 */
import { sha256Hex } from "../../core/hash/sha";
import { t } from "../../core/i18n/index";
import { roundHalfUp } from "./schema";

/** 边界表第 2 行的唯一错误码。 */
export const OURA_PARSE_ERROR = "E-OURA-PARSE" as const;
/** 坏文件提示文案（逐字）。 */
export const OURA_PARSE_HINT = t("features.life-os.cd157ccb");
/** 写进日记的 `source` 标记值（卡片动作序列第 3 步：`source: oura`）。 */
export const OURA_SOURCE_TAG = "oura" as const;

export const OURA_FORMATS = ["json", "csv"] as const;
export type OuraExportFormat = (typeof OURA_FORMATS)[number];

export interface OuraDay {
  /** 本地日 `YYYY-MM-DD`（`C-01` §1.3）。 */
  readonly date: string;
  /** 小时，一位小数；`null` = 该天缺这个字段（缺就不写，不补 0）。 */
  readonly sleep_hours: number | null;
  /** Oura readiness 分数（0–100 整数）；`null` = 缺。 */
  readonly readiness: number | null;
}

export interface OuraExportOk {
  readonly ok: true;
  readonly format: OuraExportFormat;
  readonly days: readonly OuraDay[];
  /** 整份导出里完全缺席的字段（`"sleep_hours"` / `"readiness"`）。 */
  readonly missing: readonly string[];
  readonly skipped_future: number;
  readonly skipped_invalid: number;
  /** 日期合法但两列都为空的条数（「缺的 2 天不写」的证据字段）。 */
  readonly empty_days: number;
  /** 导出文件原始字节的 sha256（64 位小写十六进制）。 */
  readonly source_hash: string;
  readonly range: { readonly start: string; readonly end: string };
  readonly today: string;
}

export interface OuraExportFail {
  readonly ok: false;
  readonly code: typeof OURA_PARSE_ERROR;
  readonly message: string;
  readonly hint: string;
  readonly source_hash: string;
  readonly skipped_invalid: number;
}

export type OuraExport = OuraExportOk | OuraExportFail;

export interface OuraParseOptions {
  /** 注入「今天」（本地日）；缺省取运行环境本地日期。证据里固定传，避免跨日抖动。 */
  readonly today?: string;
  readonly format?: OuraExportFormat;
  readonly fileName?: string;
}

/** 本地日（不用 `toISOString()`：那会按 UTC 取日，跨时区错一天）。 */
export function todayLocal(now: Date = new Date()): string {
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 真实日历日（拒绝 `2026-02-30`、`2026-13-01`）。 */
export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** 格式自动判定：`{`/`[` 开头算 JSON，其余按 CSV；`fileName` 后缀优先。 */
export function detectOuraFormat(text: string, fileName = ""): OuraExportFormat {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv")) {
    return "csv";
  }
  if (lower.endsWith(".json")) {
    return "json";
  }
  return /^\s*[[{]/.test(text) ? "json" : "csv";
}

/** 文件原始字节的 sha256；`text` 为空也返回合法十六进制（不去空白，保证与 `Get-FileHash` 对得上）。 */
export function ouraSourceHash(text: string): string {
  return sha256Hex(text);
}

function toHoursFromSeconds(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const hours = roundHalfUp(value / 3600, 1);
  return hours > 24 ? null : hours;
}

function toSleepHours(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value < 0 || value > 24) {
      return null;
    }
    return roundHalfUp(value, 1);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return toSleepHours(Number.isFinite(parsed) ? parsed : null);
  }
  return null;
}

function toReadiness(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = Math.round(value);
    return rounded < 0 || rounded > 100 ? null : rounded;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return toReadiness(Number.isFinite(parsed) ? parsed : null);
  }
  return null;
}

interface RawRow {
  readonly date: unknown;
  /** 已归一为小时（秒字段在 `sleepHoursOfRow` 里除 3600）；`null` = 缺。 */
  readonly sleep: number | null;
  readonly readiness: unknown;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

/** 一行的睡眠小时数：秒字段（`total_sleep_duration`）先除 3600，其余按小时直接归一。 */
function sleepHoursOfRow(row: JsonRecord): number | null {
  if (row["sleep_hours"] !== undefined) {
    return toSleepHours(row["sleep_hours"]);
  }
  if (row["total_sleep_duration"] !== undefined) {
    const raw = row["total_sleep_duration"];
    const seconds = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(seconds) ? toHoursFromSeconds(seconds) : null;
  }
  return null;
}

function readinessOfRow(row: JsonRecord): unknown {
  if (row["readiness"] !== undefined) {
    return row["readiness"];
  }
  if (row["readiness_score"] !== undefined) {
    return row["readiness_score"];
  }
  if (row["score"] !== undefined) {
    return row["score"];
  }
  return undefined;
}

function dateOfRow(row: JsonRecord): unknown {
  if (row["date"] !== undefined) {
    return row["date"];
  }
  if (row["day"] !== undefined) {
    return row["day"];
  }
  if (row["summary_date"] !== undefined) {
    return row["summary_date"];
  }
  return undefined;
}

/** 把一段行数组归一成 `RawRow`（秒 → 小时在 `sleepHoursOfRow` 内完成）。 */
function rowsFromArray(value: unknown[]): RawRow[] {
  const rows: RawRow[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) {
      continue;
    }
    rows.push({
      date: dateOfRow(record),
      sleep: sleepHoursOfRow(record),
      readiness: readinessOfRow(record),
    });
  }
  return rows;
}

function rowsFromJson(parsed: unknown): RawRow[] {
  if (Array.isArray(parsed)) {
    return rowsFromArray(parsed);
  }
  const record = asRecord(parsed);
  if (record === null) {
    return [];
  }
  const data = asArray(record["data"]);
  if (data !== null) {
    return rowsFromArray(data);
  }
  const days = asArray(record["days"]);
  if (days !== null) {
    return rowsFromArray(days);
  }
  const sleep = asArray(record["sleep"]);
  const readiness = asArray(record["readiness"]);
  if (sleep === null && readiness === null) {
    return [];
  }
  const byDate = new Map<string, { date: unknown; sleep: number | null; readiness: unknown }>();
  const touch = (date: unknown): { date: unknown; sleep: number | null; readiness: unknown } => {
    const key = typeof date === "string" ? date : "";
    let entry = byDate.get(key);
    if (entry === undefined) {
      entry = { date, sleep: null, readiness: undefined };
      byDate.set(key, entry);
    }
    return entry;
  };
  for (const item of sleep ?? []) {
    const row = asRecord(item);
    if (row === null) {
      continue;
    }
    const entry = touch(dateOfRow(row));
    entry.sleep = sleepHoursOfRow(row);
  }
  for (const item of readiness ?? []) {
    const row = asRecord(item);
    if (row === null) {
      continue;
    }
    const entry = touch(dateOfRow(row));
    entry.readiness = readinessOfRow(row);
  }
  return [...byDate.values()].map((entry) => ({
    date: entry.date,
    sleep: entry.sleep,
    readiness: entry.readiness,
  }));
}

function rowsFromCsv(text: string): RawRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const headerLine = lines[0];
  if (headerLine === undefined) {
    return [];
  }
  const header = headerLine.split(",").map((cell) => cell.trim().toLowerCase());
  const indexOf = (names: readonly string[]): number => header.findIndex((cell) => names.includes(cell));
  const dateIndex = indexOf(["date", "day", "summary_date"]);
  const sleepIndex = indexOf(["sleep_hours", "sleep", "total_sleep_duration"]);
  const readinessIndex = indexOf(["readiness", "readiness_score", "score"]);
  if (dateIndex === -1) {
    return [];
  }
  const secondsColumn = sleepIndex !== -1 && header[sleepIndex] === "total_sleep_duration";
  const rows: RawRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",").map((cell) => cell.trim());
    const sleepRaw = sleepIndex === -1 ? undefined : cells[sleepIndex];
    rows.push({
      date: cells[dateIndex],
      sleep: secondsColumn
        ? toHoursFromSeconds(Number(sleepRaw))
        : toSleepHours(sleepRaw === "" ? undefined : sleepRaw),
      readiness: readinessIndex === -1 ? undefined : cells[readinessIndex],
    });
  }
  return rows;
}

/**
 * 解析一份 Oura 导出。坏 JSON / 空内容 / 无可识别列 → `E-OURA-PARSE`（零写入由调用方保证）。
 */
export function parseOuraExport(text: string, options: OuraParseOptions = {}): OuraExport {
  const today = options.today ?? todayLocal();
  const source_hash = ouraSourceHash(text);
  const format = options.format ?? detectOuraFormat(text, options.fileName ?? "");

  let rows: RawRow[];
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      return {
        ok: false,
        code: OURA_PARSE_ERROR,
        message: `Oura 导出文件不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`,
        hint: OURA_PARSE_HINT,
        source_hash,
        skipped_invalid: 0,
      };
    }
    rows = rowsFromJson(parsed);
    if (rows.length === 0) {
      return {
        ok: false,
        code: OURA_PARSE_ERROR,
        message: "Oura 导出文件里没有可识别的日数据（期望 sleep/days/data 数组或扁平数组）",
        hint: OURA_PARSE_HINT,
        source_hash,
        skipped_invalid: 0,
      };
    }
  } else {
    rows = rowsFromCsv(text);
    if (rows.length === 0) {
      return {
        ok: false,
        code: OURA_PARSE_ERROR,
        message: "Oura CSV 缺少 date/day 列或没有任何数据行",
        hint: OURA_PARSE_HINT,
        source_hash,
        skipped_invalid: 0,
      };
    }
  }

  let skipped_future = 0;
  let skipped_invalid = 0;
  let emptyDays = 0;
  const byDate = new Map<string, OuraDay>();
  for (const row of rows) {
    if (!isValidCalendarDate(row.date)) {
      skipped_invalid += 1;
      continue;
    }
    const date = row.date;
    if (date > today) {
      skipped_future += 1;
      continue;
    }
    const sleep = row.sleep;
    const readiness = toReadiness(row.readiness);
    if (sleep === null && readiness === null) {
      // 日期合法的空条：保留（合并阶段自然不写），单独计数，便于与「缺的 2 天」对上。
      emptyDays += 1;
      byDate.set(date, { date, sleep_hours: null, readiness: null });
      continue;
    }
    byDate.set(date, { date, sleep_hours: sleep, readiness });
  }

  const days = [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
  if (days.length === 0) {
    return {
      ok: false,
      code: OURA_PARSE_ERROR,
      message: `没有可导入的日期（未来 ${skipped_future} 条、非法 ${skipped_invalid} 条）`,
      hint: OURA_PARSE_HINT,
      source_hash,
      skipped_invalid,
    };
  }

  const missing: string[] = [];
  if (!days.some((day) => day.sleep_hours !== null)) {
    missing.push("sleep_hours");
  }
  if (!days.some((day) => day.readiness !== null)) {
    missing.push("readiness");
  }

  const first = days[0] as OuraDay;
  const last = days[days.length - 1] as OuraDay;
  return {
    ok: true,
    format,
    days,
    missing,
    skipped_future,
    skipped_invalid,
    empty_days: emptyDays,
    source_hash,
    range: { start: first.date, end: last.date },
    today,
  };
}

/** 有值的字段名（一天里）；`null` 字段不参与合并（边界表：缺的不写）。 */
export function dayFields(day: OuraDay): string[] {
  const fields: string[] = [];
  if (day.sleep_hours !== null) {
    fields.push("sleep_hours");
  }
  if (day.readiness !== null) {
    fields.push("readiness");
  }
  return fields;
}
