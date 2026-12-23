import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-32 · F5 项目容器 schema（C-01 §2 追加段，判据以 `devkit/contracts/C-01.md` §2 为准）。
 *
 * 边界（本卡唯一裁定）：
 *  - F9 拥有任务模型（`type: task` 的字段与 5 值状态机）；F5 只拥有 `type: project` 容器；
 *  - 项目必备 6 字段：`status` / `priority` / `due` / `area` / `owner` / `schemaVersion`；
 *  - 任务侧只新增 1 个可选链接字段 `project: "[[项目名]]"`，项目侧不存反向数组；
 *  - 校验层**只读**：不补默认值、不改原文、不抛异常；坏值保留原文并由聚合层标错误码。
 *
 * 纯函数、不 import obsidian：Node 单测、CLI 证据与 Obsidian 渲染进程跑同一份代码。
 */
import { isValidIsoDate } from "../../core/time/dates";

/** C-01 §1.2：当前 schemaVersion 为 2。 */
export const PROJECT_SCHEMA_VERSION = 2 as const;

/** C-01 §2 追加段：项目状态四值。 */
export const PROJECT_STATUS_VALUES = ["active", "paused", "done", "archived"] as const;
export type ProjectStatus = (typeof PROJECT_STATUS_VALUES)[number];

/** C-01 §2：优先级四值（与 task 共用词表）。 */
export const PROJECT_PRIORITY_VALUES = ["P0", "P1", "P2", "P3"] as const;
export type ProjectPriority = (typeof PROJECT_PRIORITY_VALUES)[number];

/**
 * `type: project` 的 6 个必备字段（卡面 A1/A6 口径）。
 * `type` 是判别键，不计入这 6 个字段：A6 的字段集合恰为这 6 项。
 */
export const PROJECT_REQUIRED_FIELDS = ["status", "priority", "due", "area", "owner", "schemaVersion"] as const;
export type ProjectRequiredField = (typeof PROJECT_REQUIRED_FIELDS)[number];
export const PROJECT_REQUIRED_FIELD_COUNT = PROJECT_REQUIRED_FIELDS.length;

/** 项目笔记模板的固定键（6 必备字段 + `type`）。 */
export const PROJECT_TEMPLATE_KEYS = ["type", ...PROJECT_REQUIRED_FIELDS] as const;

/** 聚合/校验层对外暴露的错误码。 */
export const PROJECT_ROW_CODES = ["DUE_INVALID", "PRIORITY_INVALID", "ORPHAN_PROJECT"] as const;
export type ProjectRowCode = (typeof PROJECT_ROW_CODES)[number];

/** 校验层内部码（RowCode 之外的字段级错误）。 */
export type ProjectValidationCode =
  | ProjectRowCode
  | "STATUS_INVALID"
  | "SCHEMA_VERSION_INVALID"
  | "AREA_INVALID"
  | "OWNER_INVALID"
  | "TYPE_INVALID"
  | "MISSING_FIELD"
  | "F5_F9_TYPE_CLASH"
  | "F5_FILE_EXISTS"
  | "F5_INVALID_NAME";

export interface ProjectValidationError {
  field: string;
  code: ProjectValidationCode;
  /** 原值；`undefined` 表示键缺失。 */
  raw?: unknown;
  expected: string;
}

export interface ProjectValidationResult {
  ok: boolean;
  errors: ProjectValidationError[];
  missing: string[];
}

export interface ProjectCompleteness {
  present: number;
  required: number;
  rate: number;
  missing: string[];
}

export interface ProjectLink {
  /** 原值。 */
  raw: string;
  /** 去掉 `[[ ]]` / 别名 / 标题后的链接目标（可能是 `projects/PJ-alpha`）。 */
  target: string;
  /** 链接目标的最后一段（用于按笔记名解析）。 */
  basename: string;
  hasLink: boolean;
  valid: boolean;
}

const PROJECT_STATUS_SET: ReadonlySet<string> = new Set(PROJECT_STATUS_VALUES);
const PROJECT_PRIORITY_SET: ReadonlySet<string> = new Set(PROJECT_PRIORITY_VALUES);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isProjectStatus(value: unknown): value is ProjectStatus {
  return typeof value === "string" && PROJECT_STATUS_SET.has(value);
}

export function isProjectPriority(value: unknown): value is ProjectPriority {
  return typeof value === "string" && PROJECT_PRIORITY_SET.has(value);
}

/** `type: project` 判别。 */
export function isProjectFrontmatter(frontmatter: unknown): frontmatter is Record<string, unknown> {
  return isPlainRecord(frontmatter) && frontmatter.type === "project";
}

function presentValue(frontmatter: Record<string, unknown>, field: ProjectRequiredField): boolean {
  const value = frontmatter[field];
  // `""` 是「已知为空」（C-01 §1.4），算字段齐全；null/undefined 才算缺。
  return value !== undefined && value !== null;
}

/**
 * 6 个必备字段齐全率：只数「键存在」，不把坏值算成缺失（A1 的齐全率口径）。
 * 坏值由 `validateProjectFrontmatter` 报具体码，二者分开统计。
 */
export function projectCompleteness(frontmatter: unknown): ProjectCompleteness {
  if (!isPlainRecord(frontmatter)) {
    return { present: 0, required: PROJECT_REQUIRED_FIELD_COUNT, rate: 0, missing: [...PROJECT_REQUIRED_FIELDS] };
  }
  const missing: string[] = [];
  let present = 0;
  for (const field of PROJECT_REQUIRED_FIELDS) {
    if (presentValue(frontmatter, field)) {
      present += 1;
    } else {
      missing.push(field);
    }
  }
  return {
    present,
    required: PROJECT_REQUIRED_FIELD_COUNT,
    rate: present / PROJECT_REQUIRED_FIELD_COUNT,
    missing,
  };
}

/** 读取项目 frontmatter 的 6 字段值（缺失为 undefined，不做默认值补齐）。 */
export function projectFieldsOf(frontmatter: unknown): Partial<Record<ProjectRequiredField, unknown>> {
  const out: Partial<Record<ProjectRequiredField, unknown>> = {};
  if (!isPlainRecord(frontmatter)) {
    return out;
  }
  for (const field of PROJECT_REQUIRED_FIELDS) {
    if (frontmatter[field] !== undefined) {
      out[field] = frontmatter[field];
    }
  }
  return out;
}

/**
 * 校验 `type: project` 的 frontmatter。返回全部错误（不短路），不修改入参、不补默认值。
 * 错误码对齐卡面：`DUE_INVALID` / `PRIORITY_INVALID` / `ORPHAN_PROJECT` 由聚合层使用，
 * 本函数只产字段级码（`ORPHAN_PROJECT` 是链接解析结果，见 `parseProjectLink`）。
 */
export function validateProjectFrontmatter(frontmatter: unknown): ProjectValidationResult {
  const errors: ProjectValidationError[] = [];
  const missing: string[] = [];
  if (!isPlainRecord(frontmatter)) {
    return {
      ok: false,
      errors: [{ field: "frontmatter", code: "TYPE_INVALID", expected: "plain object" }],
      missing: [...PROJECT_REQUIRED_FIELDS],
    };
  }
  const fail = (field: string, code: ProjectValidationCode, expected: string, raw: unknown): void => {
    errors.push({ field, code, raw, expected });
  };

  if (frontmatter.type !== "project") {
    fail("type", "TYPE_INVALID", "project", frontmatter.type);
  }

  for (const field of PROJECT_REQUIRED_FIELDS) {
    if (!presentValue(frontmatter, field)) {
      missing.push(field);
      fail(field, "MISSING_FIELD", "required", undefined);
    }
  }

  if (presentValue(frontmatter, "status")) {
    const status = frontmatter.status;
    if (!isProjectStatus(status)) {
      fail("status", "STATUS_INVALID", PROJECT_STATUS_VALUES.join("|"), status);
    }
  }

  if (presentValue(frontmatter, "priority")) {
    const priority = frontmatter.priority;
    if (!isProjectPriority(priority)) {
      fail("priority", "PRIORITY_INVALID", PROJECT_PRIORITY_VALUES.join("|"), priority);
    }
  }

  if (presentValue(frontmatter, "due")) {
    const due = frontmatter.due;
    // 与 task 同口径：空串 = 已知为空；非空必须是严格本地日期（C-07 §1/T-01）。
    if (typeof due !== "string" || (due !== "" && !isStrictLocalDate(due))) {
      fail("due", "DUE_INVALID", "YYYY-MM-DD 或空串", due);
    }
  }

  if (presentValue(frontmatter, "area") && typeof frontmatter.area !== "string") {
    fail("area", "AREA_INVALID", "string", frontmatter.area);
  }
  if (presentValue(frontmatter, "owner") && typeof frontmatter.owner !== "string") {
    fail("owner", "OWNER_INVALID", "string", frontmatter.owner);
  }

  if (presentValue(frontmatter, "schemaVersion")) {
    const version = frontmatter.schemaVersion;
    if (typeof version !== "number" || !Number.isInteger(version) || version !== PROJECT_SCHEMA_VERSION) {
      fail("schemaVersion", "SCHEMA_VERSION_INVALID", String(PROJECT_SCHEMA_VERSION), version);
    }
  }

  return { ok: errors.length === 0, errors, missing };
}

/**
 * 严格本地日期 `YYYY-MM-DD`（C-07 §1：只认真实存在的日历日；`2026-13-45` / `2027-02-29` 拒绝）。
 * 语义来自 `core/time/dates.ts` 的 `isValidIsoDate`，不复制第二套日期算法。
 */
export function isStrictLocalDate(value: unknown): boolean {
  // C-01 §2：合法域 0001-01-01…9999-12-31；core 的 parseIsoDate 允许 0000 年，这里补年份下界。
  return isValidIsoDate(value) && Number(value.slice(0, 4)) >= 1;
}

/**
 * 解析任务侧 `project` 链接：`[[PJ-alpha]]` / `[[projects/PJ-alpha|别名]]` / `[[PJ-alpha#标题]]`。
 * 返回 null = 没有链接（字段缺失或空串）；`valid=false` = 写了但形状坏（按 ORPHAN_PROJECT 处理）。
 * 解析不到项目时由调用方按 ORPHAN_PROJECT 标记，本函数不查索引。
 */
export function parseProjectLink(value: unknown): ProjectLink | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return { raw: stringifyUnknown(value), target: "", basename: "", hasLink: true, valid: false };
  }
  const raw = value.trim();
  if (raw.length === 0) {
    return null;
  }
  let body = raw;
  if (body.startsWith("[[")) {
    if (!body.endsWith("]]") || body.length < 4) {
      return { raw, target: "", basename: "", hasLink: true, valid: false };
    }
    body = body.slice(2, -2);
  } else if (body.includes("[[") || body.includes("]]")) {
    return { raw, target: "", basename: "", hasLink: true, valid: false };
  }
  // `[[目标|别名]]`：别名不参与解析；`#标题` 也去掉。
  const pipe = body.indexOf("|");
  if (pipe !== -1) {
    body = body.slice(0, pipe);
  }
  const hash = body.indexOf("#");
  if (hash !== -1) {
    body = body.slice(0, hash);
  }
  const target = body
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.md$/i, "");
  if (target.length === 0 || /[[\]]/.test(target)) {
    return { raw, target: "", basename: "", hasLink: true, valid: false };
  }
  const segments = target.split("/");
  const basename = (segments[segments.length - 1] ?? "").trim();
  if (basename.length === 0) {
    return { raw, target, basename: "", hasLink: true, valid: false };
  }
  return { raw, target, basename, hasLink: true, valid: true };
}

/** 新建项目名的安全校验（不允许路径分隔符 / 链接符号 / 空名）。 */
export function isValidProjectName(name: string): boolean {
  if (typeof name !== "string") {
    return false;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed !== name) {
    return false;
  }
  if (trimmed.length > 64) {
    return false;
  }
  if (/[\\/:*?"<>|[\]{}#^]/.test(trimmed)) {
    return false;
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    return false;
  }
  return true;
}

/** 新项目模板的 frontmatter（恰好 7 键：type + 6 必备字段）。 */
export function emptyProjectFrontmatter(): Record<string, unknown> {
  return {
    type: "project",
    status: "active",
    priority: "P2",
    due: "",
    area: "",
    owner: "",
    schemaVersion: PROJECT_SCHEMA_VERSION,
  };
}
