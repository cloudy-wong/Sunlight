/**
 * P-12 · C-01 §2/§3/§5/§6 · task 笔记 frontmatter schema v2。
 *
 * 本文件只做三件事：
 *  1) 声明 `schemaVersion: 2` 的 8 个必备键与枚举（status 五值、priority 四值、due/start 严格日期）；
 *  2) `validateTaskFrontmatter()` 返回 `{ok,errors:[{field,reason}]}`，**不填默认值**掩盖坏值——
 *     默认值只在读取时补齐（C-01 §5.3），校验层拒绝坏值、不修正；
 *  3) `emptyTaskFrontmatter()` 给空文件（0 字节）的新建模板：恰好 8 个必备键。
 *
 * 纯函数、不 import obsidian：Node 单测与 Obsidian 渲染进程注入跑同一份代码。
 * 错误码空间取自卡面接口契约：bad-date / unknown-enum / wrong-type / future-version / missing-schemaVersion。
 */
import type { EnumCatalog } from "../../core/enums";

/** 当前 schema 版本（C-01 §1.2：`schemaVersion` 当前为 2）。 */
export const TASK_SCHEMA_VERSION = 2 as const;

/** C-01 §2：task.status 五值。 */
export const TASK_STATUS_VALUES = ["todo", "doing", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUS_VALUES)[number];

/** C-01 §2：task.priority 四值。 */
export const TASK_PRIORITY_VALUES = ["P0", "P1", "P2", "P3"] as const;
export type TaskPriority = (typeof TASK_PRIORITY_VALUES)[number];

/**
 * `schemaVersion: 2` 的 8 个必备键（卡面动作 2 / 边界表「空文件」）。
 * 其余 task 键（owner / repeat / area）为可选项：缺失按 C-01 §2 默认值读取，不参与必备键计数。
 */
export const TASK_REQUIRED_KEYS = [
  "type",
  "schemaVersion",
  "status",
  "priority",
  "due",
  "start",
  "depends_on",
  "estimate_min",
] as const;
export type TaskRequiredKey = (typeof TASK_REQUIRED_KEYS)[number];
export const TASK_REQUIRED_KEY_COUNT = TASK_REQUIRED_KEYS.length;

/** 可选键（存在时校验类型，缺失不报错）。 */
export const TASK_OPTIONAL_STRING_KEYS = ["owner", "repeat", "area"] as const;

export type TaskValidationReason =
  | "bad-date"
  | "unknown-enum"
  | "wrong-type"
  | "future-version"
  | "missing-schemaVersion";

export interface TaskValidationError {
  field: string;
  reason: TaskValidationReason;
}

export type TaskValidationResult = { ok: true } | { ok: false; errors: TaskValidationError[] };

/**
 * T11：可选注入枚举目录。不传时行为与旧硬编码完全一致（旧校验不被强制改写）；
 * 传入后 status / priority 接受目录中对应枚举（缺失该枚举时回退默认种子）。
 */
export interface TaskValidationOptions {
  readonly enumCatalog?: EnumCatalog;
}

/** 严格 `YYYY-MM-DD`：只认 4 位年 + 2 位月 + 2 位日，且必须是真实存在的日期（0001-01-01…9999-12-31）。 */
const STRICT_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** 该月天数；month 已保证 1…12。 */
function daysInMonth(year: number, month: number): number {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
  return table[month - 1] ?? 0;
}

export function isValidStrictDate(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const match = STRICT_DATE_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  return day <= daysInMonth(year, month);
}

/** 只接受普通对象（排除 null / 数组），供 schema 与 migrate 共用。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 已知字符串枚举值域检查（status / priority）。 */
export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUS_VALUES as readonly string[]).includes(value);
}

export function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === "string" && (TASK_PRIORITY_VALUES as readonly string[]).includes(value);
}

function isTaskEnumConfigured(
  enumCatalog: EnumCatalog | undefined,
  id: "status" | "priority",
  fallback: readonly string[],
  value: string,
): boolean {
  const definition = enumCatalog?.get(id) ?? enumCatalog?.byField(id);
  if (definition === undefined) {
    return fallback.includes(value);
  }
  return definition.values.some((item) => item.value === value);
}

/**
 * 校验 task frontmatter（v2）。返回全部错误，不在第一个错误处短路，方便一次修完。
 * 不修改入参、不补默认值：`priority: P9` 不会变成 `P2`，`due: 2026-13-45` 保持原文。
 */
export function validateTaskFrontmatter(
  frontmatter: Record<string, unknown>,
  options: TaskValidationOptions = {},
): TaskValidationResult {
  const errors: TaskValidationError[] = [];
  const fail = (field: string, reason: TaskValidationReason): void => {
    errors.push({ field, reason });
  };

  if (!isPlainRecord(frontmatter)) {
    fail("frontmatter", "wrong-type");
    return { ok: false, errors };
  }

  // schemaVersion：缺失 = 尚需 v1→v2 迁移；>2 = 未来版本（C-01 §5.3 / N-01 只读）。
  const version = frontmatter.schemaVersion;
  if (version === undefined || version === null) {
    fail("schemaVersion", "missing-schemaVersion");
  } else if (typeof version !== "number" || !Number.isInteger(version)) {
    fail("schemaVersion", "wrong-type");
  } else if (version > TASK_SCHEMA_VERSION) {
    fail("schemaVersion", "future-version");
  } else if (version < TASK_SCHEMA_VERSION) {
    fail("schemaVersion", "missing-schemaVersion");
  }

  if (frontmatter.type !== "task") {
    fail("type", "wrong-type");
  }

  const status = frontmatter.status;
  if (typeof status !== "string") {
    fail("status", "wrong-type");
  } else if (!isTaskEnumConfigured(options.enumCatalog, "status", TASK_STATUS_VALUES, status)) {
    fail("status", "unknown-enum");
  }

  const priority = frontmatter.priority;
  if (typeof priority !== "string") {
    fail("priority", "wrong-type");
  } else if (!isTaskEnumConfigured(options.enumCatalog, "priority", TASK_PRIORITY_VALUES, priority)) {
    fail("priority", "unknown-enum");
  }

  // due / start：空串 = 已知为空（C-01 §1.4）；非空必须是严格日期。
  for (const field of ["due", "start"] as const) {
    const value = frontmatter[field];
    if (typeof value !== "string") {
      fail(field, "wrong-type");
    } else if (value !== "" && !isValidStrictDate(value)) {
      fail(field, "bad-date");
    }
  }

  // depends_on：v2 只接受 string[]；字符串是 v1 形态，由 migrate 归一（A5）。
  const dependsOn = frontmatter.depends_on;
  if (!Array.isArray(dependsOn)) {
    fail("depends_on", "wrong-type");
  } else if (dependsOn.some((item) => typeof item !== "string")) {
    fail("depends_on", "wrong-type");
  }

  // estimate_min：数字整数 0…1440（C-01 §2）；字符串 "45" 必须被拒（失败模式 ①）。
  const estimate = frontmatter.estimate_min;
  if (typeof estimate !== "number" || !Number.isFinite(estimate) || !Number.isInteger(estimate)) {
    fail("estimate_min", "wrong-type");
  } else if (estimate < 0 || estimate > 1440) {
    fail("estimate_min", "wrong-type");
  }

  for (const field of TASK_OPTIONAL_STRING_KEYS) {
    const value = frontmatter[field];
    if (value !== undefined && typeof value !== "string") {
      fail(field, "wrong-type");
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * 空文件（0 字节）的新建模板：恰好 8 个必备键。
 * 这是「新建」语义的默认值，不用于修补已有笔记的坏值（C-01 §5.3：默认值只在读取时补齐、不落盘）。
 */
export function emptyTaskFrontmatter(): Record<string, unknown> {
  return {
    type: "task",
    schemaVersion: TASK_SCHEMA_VERSION,
    status: "todo",
    priority: "P2",
    due: "",
    start: "",
    depends_on: [],
    estimate_min: 0,
  };
}
