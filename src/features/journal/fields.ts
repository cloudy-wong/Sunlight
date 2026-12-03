/**
 * P-39 / C-01 §2 journal 字段表 · 七字段类型校验与「越界不落盘」写回规则。
 *
 * 字段与值域逐字对齐 `C-01` §2（journal 五行）与 §1.2（`type` / `schemaVersion`）：
 *   type=`journal`｜date=`YYYY-MM-DD`（须等于文件名日期，否则 `N-06`）｜weather=`""`/≤32 码元
 *   sleep_hours=`0…24` 一位小数｜exercise_min=整数 `0…1440`｜mood=整数 `1…5`｜schemaVersion=`2`
 *
 * 三条硬口径：
 *  1) 默认值只在**读取**时补齐，不回写（`C-01` §5.3）；缺 `type`/缺 `mood` 的旧日记被读成
 *     `journal`/`3`，但文件字节不动。
 *  2) 越界值不静默截断（失败模式④）：`mood=9`、`sleep_hours="8h"` 一律不落盘、保留原值，
 *     返回 `rejected[]` 并给出 `data-invalid` 标记（`C-01` §6 `N-03` 同款行为）。
 *  3) 未知字段（`my_tag` 之类）不参与校验、不删不重排，写回时逐字保留（`C-01` §1.1 / §5.3）。
 *
 * 纯函数、零 I/O、零 `obsidian` import；单测与 Obsidian 渲染进程共用。
 */

import { isValidIsoDate, type IsoDate } from "./date";

/** 日记的 `type` 固定值（`C-01` §1.2）。 */
export const JOURNAL_TYPE = "journal" as const;
/** 当前 frontmatter 版本（`C-01` §3 `NOTE_SCHEMA_VERSION`）。 */
export const JOURNAL_SCHEMA_VERSION = 2 as const;

/** 卡面「七字段」与顺序的唯一源：A1 逐键比对的就是这七个。 */
export const JOURNAL_REQUIRED_FIELDS = [
  "type",
  "date",
  "weather",
  "sleep_hours",
  "exercise_min",
  "mood",
  "schemaVersion",
] as const;
export type JournalFieldKey = (typeof JOURNAL_REQUIRED_FIELDS)[number];

const JOURNAL_FIELD_SET: ReadonlySet<string> = new Set(JOURNAL_REQUIRED_FIELDS);

export function isJournalField(key: string): key is JournalFieldKey {
  return JOURNAL_FIELD_SET.has(key);
}

/** `C-01` §2 的值域常量（测试与设置页提示都读这一份）。 */
export const JOURNAL_LIMITS = {
  weatherMaxCodeUnits: 32,
  sleepHoursMin: 0,
  sleepHoursMax: 24,
  exerciseMinMin: 0,
  exerciseMinMax: 1440,
  moodMin: 1,
  moodMax: 5,
} as const;

/** `C-01` §2 默认值（`date` 的默认值是文件名日期，运行时传入）。 */
export const JOURNAL_FIELD_DEFAULTS = {
  type: JOURNAL_TYPE,
  weather: "",
  sleep_hours: 0,
  exercise_min: 0,
  mood: 3,
  schemaVersion: JOURNAL_SCHEMA_VERSION,
} as const;

/**
 * `C-03` §7.2「加字段」：`journal.folder` / `journal.dateFormat` 两个可选键。
 *
 * 定义与默认值在 `src/core/settings/schema.ts`（`JournalSettings` / `DEFAULT_SETTINGS.journal`），
 * 迁移在 `migrate.ts`（缺段补默认、非法回默认、`schemaVersion` 不升）；本处只留键名清单，
 * 供命令层与测试引用，避免两处各写一遍字符串。
 */
export const JOURNAL_SETTING_KEYS = ["journal.folder", "journal.dateFormat"] as const;

/** 单字段校验结果。`unknown` = 不是 journal 字段（保留原值，不算 invalid）。 */
export interface JournalFieldValidation {
  ok: boolean;
  invalid: boolean;
  status: "ok" | "invalid" | "unknown";
  reason?: string;
}

const OK: JournalFieldValidation = { ok: true, invalid: false, status: "ok" };
const UNKNOWN: JournalFieldValidation = { ok: false, invalid: false, status: "unknown", reason: "unknown-field" };

function invalid(reason: string): JournalFieldValidation {
  return { ok: false, invalid: true, status: "invalid", reason };
}

function isOneDecimal(value: number): boolean {
  return Math.abs(value * 10 - Math.round(value * 10)) < 1e-9;
}

/** 单行化并按 UTF-16 码元截到 ≤32（天气接口返回串的兜底；空串合法）。 */
export function truncateWeather(value: string): string {
  const singleLine = String(value).replace(/[\r\n]+/g, " ").trim();
  return singleLine.length <= JOURNAL_LIMITS.weatherMaxCodeUnits
    ? singleLine
    : singleLine.slice(0, JOURNAL_LIMITS.weatherMaxCodeUnits);
}

/**
 * `validateJournalField(key, value)`（卡面「接口契约」）。
 *
 * - 已知字段：`ok` 或 `invalid`（值域/类型/日历真实性）；
 * - 未知字段：`{ok:false, invalid:false, status:"unknown"}`——调用方必须原样保留，不得删除。
 */
export function validateJournalField(key: string, value: unknown): JournalFieldValidation {
  switch (key) {
    case "type":
      return value === JOURNAL_TYPE ? OK : invalid(`type 必须是 ${JOURNAL_TYPE}`);
    case "schemaVersion":
      return value === JOURNAL_SCHEMA_VERSION ? OK : invalid(`schemaVersion 必须是 ${JOURNAL_SCHEMA_VERSION}`);
    case "date":
      return isValidIsoDate(value) ? OK : invalid("date 必须是真实日历日 YYYY-MM-DD");
    case "weather": {
      if (typeof value !== "string") {
        return invalid("weather 必须是字符串");
      }
      if (/[\r\n]/.test(value)) {
        return invalid("weather 必须是单行文本");
      }
      return value.length <= JOURNAL_LIMITS.weatherMaxCodeUnits
        ? OK
        : invalid(`weather 超过 ${JOURNAL_LIMITS.weatherMaxCodeUnits} 码元`);
    }
    case "sleep_hours": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return invalid("sleep_hours 必须是数字");
      }
      if (value < JOURNAL_LIMITS.sleepHoursMin || value > JOURNAL_LIMITS.sleepHoursMax) {
        return invalid(`sleep_hours 必须在 ${JOURNAL_LIMITS.sleepHoursMin}…${JOURNAL_LIMITS.sleepHoursMax}`);
      }
      return isOneDecimal(value) ? OK : invalid("sleep_hours 最多一位小数");
    }
    case "exercise_min": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return invalid("exercise_min 必须是整数");
      }
      return value >= JOURNAL_LIMITS.exerciseMinMin && value <= JOURNAL_LIMITS.exerciseMinMax
        ? OK
        : invalid(`exercise_min 必须在 ${JOURNAL_LIMITS.exerciseMinMin}…${JOURNAL_LIMITS.exerciseMinMax}`);
    }
    case "mood": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return invalid("mood 必须是整数");
      }
      return value >= JOURNAL_LIMITS.moodMin && value <= JOURNAL_LIMITS.moodMax
        ? OK
        : invalid(`mood 必须在 ${JOURNAL_LIMITS.moodMin}…${JOURNAL_LIMITS.moodMax}`);
    }
    default:
      return UNKNOWN;
  }
}

/** 校验失败时行的 UI 标记属性（`C-01` §6：`data-invalid`）。 */
export const JOURNAL_INVALID_ATTR = "data-invalid" as const;

/** 行属性：一行里只要有一个越界字段就标 `data-invalid=true`。 */
export function invalidRowAttributes(keys: readonly string[]): Record<string, string> {
  return { [JOURNAL_INVALID_ATTR]: keys.length > 0 ? "true" : "false" };
}

/** 状态栏单行提示；`\n` 一律压成空格，保证「1 行提示」。 */
export function invalidStatusMessage(keys: readonly string[]): string {
  if (keys.length === 0) {
    return "";
  }
  return `字段越界未写入：${keys.join("、")}（已保留原值）`.replace(/\s*[\r\n]+\s*/g, " ");
}

export interface JournalIssue {
  /** `N-01` 未来版本 / `N-06` 日期与文件名不一致 / `MISSING`/`INVALID` 读取时补齐或标记。 */
  code: "N-01" | "N-06" | "MISSING" | "INVALID";
  field: string;
  message: string;
}

/** 读取结果：`fields` 是可直接渲染/参与查询的七字段（坏值尽量保留原值供标红）。 */
export interface JournalReadResult {
  fields: Record<JournalFieldKey, unknown>;
  issues: JournalIssue[];
  /** 读取时判定越界的字段名（`data-invalid` 行标记来源）。 */
  dataInvalid: string[];
  /** 未知字段原样返回（调用方写回时必须保留）。 */
  unknown: Record<string, unknown>;
}

/**
 * 读取一条日记的七字段：缺字段补默认值、坏值保留原值并进 `dataInvalid`。
 *
 * **只读**：不修改传入的 `frontmatter`，不触发任何写盘（`C-01` §5.3 默认值只读取补齐不落盘）。
 * `fileNameDate` 是权威日期：`date` 缺失按文件名补；与文件名不同日则记 `N-06`。
 */
export function readJournalFields(
  frontmatter: Record<string, unknown>,
  fileNameDate: IsoDate,
): JournalReadResult {
  if (!isValidIsoDate(fileNameDate)) {
    throw new RangeError(`readJournalFields: 非法文件名日期 ${String(fileNameDate)}`);
  }
  const fields: Record<JournalFieldKey, unknown> = {
    type: JOURNAL_TYPE,
    date: fileNameDate,
    weather: JOURNAL_FIELD_DEFAULTS.weather,
    sleep_hours: JOURNAL_FIELD_DEFAULTS.sleep_hours,
    exercise_min: JOURNAL_FIELD_DEFAULTS.exercise_min,
    mood: JOURNAL_FIELD_DEFAULTS.mood,
    schemaVersion: JOURNAL_SCHEMA_VERSION,
  };
  const issues: JournalIssue[] = [];
  const dataInvalid: string[] = [];

  for (const key of JOURNAL_REQUIRED_FIELDS) {
    const present = Object.prototype.hasOwnProperty.call(frontmatter, key);
    const raw = frontmatter[key];

    if (key === "date") {
      if (!present) {
        issues.push({ code: "MISSING", field: "date", message: `date 缺失，按文件名补 ${fileNameDate}` });
        continue;
      }
      if (raw !== fileNameDate) {
        if (isValidIsoDate(raw)) {
          issues.push({ code: "N-06", field: "date", message: `date=${String(raw)} 与文件名 ${fileNameDate} 不同日，以文件名日期为准` });
        } else {
          issues.push({ code: "INVALID", field: "date", message: `date=${String(raw)} 非法，以文件名日期 ${fileNameDate} 为准` });
          dataInvalid.push("date");
        }
      }
      continue;
    }

    if (!present) {
      issues.push({ code: "MISSING", field: key, message: `${key} 缺失，读取时按默认值 ${String(fields[key])} 补齐` });
      continue;
    }

    const validation = validateJournalField(key, raw);
    if (validation.ok) {
      fields[key] = raw;
      continue;
    }
    if (validation.status === "unknown") {
      continue;
    }

    dataInvalid.push(key);
    issues.push({ code: "INVALID", field: key, message: `${key}=${String(raw)} 越界：${validation.reason ?? "invalid"}` });
    // 同类型原值保留（例如 mood=9 仍显示 9 并标红）；类型不符也保留原文供行标红/排错。
    if (key === "weather" || key === "type") {
      fields[key] = typeof raw === "string" ? raw : fields[key];
    } else if (key === "schemaVersion") {
      fields[key] = typeof raw === "number" && raw > JOURNAL_SCHEMA_VERSION ? raw : JOURNAL_SCHEMA_VERSION;
      if (typeof raw === "number" && raw > JOURNAL_SCHEMA_VERSION) {
        issues.push({ code: "N-01", field: "schemaVersion", message: `schemaVersion=${raw} > 2：只读打开，禁用写回` });
      }
    } else {
      fields[key] = raw;
    }
  }

  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!isJournalField(key)) {
      unknown[key] = value;
    }
  }

  return { fields, issues, dataInvalid, unknown };
}

export interface JournalSeed {
  weather?: string;
  sleep_hours?: number;
  exercise_min?: number;
  mood?: number;
}

/**
 * 新建日记的七字段（固定键序，便于逐字比对）。
 *
 * 种子值必须是合法值：`weather` 超 32 码元按边界表截断（天气接口兜底），其余越界直接抛错——
 * 新建时不静默夹值，避免「被静默改成 5」那类问题（失败模式④）。
 */
export function buildJournalFrontmatter(date: IsoDate, seed: JournalSeed = {}): Record<string, unknown> {
  if (!isValidIsoDate(date)) {
    throw new RangeError(`buildJournalFrontmatter: 非法日期 ${String(date)}`);
  }
  const weather = seed.weather === undefined ? JOURNAL_FIELD_DEFAULTS.weather : truncateWeather(seed.weather);
  const values: Record<string, unknown> = {
    type: JOURNAL_TYPE,
    date,
    weather,
    sleep_hours: seed.sleep_hours ?? JOURNAL_FIELD_DEFAULTS.sleep_hours,
    exercise_min: seed.exercise_min ?? JOURNAL_FIELD_DEFAULTS.exercise_min,
    mood: seed.mood ?? JOURNAL_FIELD_DEFAULTS.mood,
    schemaVersion: JOURNAL_SCHEMA_VERSION,
  };
  for (const key of ["sleep_hours", "exercise_min", "mood"] as const) {
    const validation = validateJournalField(key, values[key]);
    if (!validation.ok) {
      throw new RangeError(`buildJournalFrontmatter: ${key}=${String(values[key])} 越界：${validation.reason ?? "invalid"}`);
    }
  }
  return values;
}

export interface JournalRejection {
  field: string;
  value: unknown;
  reason: string;
}

export interface JournalPatchResult {
  /** 实际写入的字段（`frontmatter` 已被就地修改的键）。 */
  applied: Record<string, unknown>;
  /** 越界被拒的字段：原值保留、不落盘。 */
  rejected: JournalRejection[];
  /** `N-06` 一类「纠正但不拒绝」的记录（例如 date 改成文件名日期）。 */
  corrected: JournalIssue[];
  /** 未知字段 patch（不删原字段，只忽略该 patch）。 */
  ignoredUnknown: string[];
  /** 行标记：有任一 rejected 即 `data-invalid=true`。 */
  dataInvalid: boolean;
  /** 行属性，直接铺到行元素上（`data-invalid`）。 */
  rowAttributes: Record<string, string>;
  /** 状态栏提示（单行；无越界时为空串）。 */
  statusMessage: string;
  changed: boolean;
}

/**
 * 把一次写回 patch 套到 frontmatter 上（`processFrontMatter` 的回调体）。
 *
 * 关键行为（A5 / 边界表第 5 行）：
 *  - 合法字段 → 就地写；`mood=4` 正常落盘（A1「读→改→读回」）；
 *  - 越界字段 → **不写**，frontmatter 原值不动，进 `rejected[]`，行标 `data-invalid`；
 *  - `date` 与文件名不同日 → 以文件名日期写回并记 `N-06`（不重命名文件，边界表第 1 行）；
 *  - 未知字段 → 不动原内容（`my_tag` 逐字保留）。
 *
 * 函数只改内存对象；落盘由调用方的 `fileManager.processFrontMatter` 负责，因此「不落盘」可被逐字节验证。
 */
export function applyJournalPatch(
  frontmatter: Record<string, unknown>,
  patch: Record<string, unknown>,
  fileNameDate: IsoDate,
): JournalPatchResult {
  if (!isValidIsoDate(fileNameDate)) {
    throw new RangeError(`applyJournalPatch: 非法文件名日期 ${String(fileNameDate)}`);
  }
  const applied: Record<string, unknown> = {};
  const rejected: JournalRejection[] = [];
  const corrected: JournalIssue[] = [];
  const ignoredUnknown: string[] = [];

  for (const [key, value] of Object.entries(patch)) {
    if (!isJournalField(key)) {
      ignoredUnknown.push(key);
      continue;
    }
    if (key === "date") {
      if (!isValidIsoDate(value)) {
        rejected.push({ field: "date", value, reason: "date 必须是真实日历日 YYYY-MM-DD" });
        continue;
      }
      frontmatter.date = fileNameDate;
      applied.date = fileNameDate;
      if (value !== fileNameDate) {
        corrected.push({
          code: "N-06",
          field: "date",
          message: `date=${value} 与文件名 ${fileNameDate} 不同日，已按文件名日期写回`,
        });
      }
      continue;
    }
    const validation = validateJournalField(key, value);
    if (!validation.ok) {
      rejected.push({ field: key, value, reason: validation.reason ?? "invalid" });
      continue;
    }
    frontmatter[key] = value;
    applied[key] = value;
  }

  const rejectedKeys = rejected.map((entry) => entry.field);
  return {
    applied,
    rejected,
    corrected,
    ignoredUnknown,
    dataInvalid: rejected.length > 0,
    rowAttributes: invalidRowAttributes(rejectedKeys),
    statusMessage: invalidStatusMessage(rejectedKeys),
    changed: Object.keys(applied).length > 0,
  };
}
