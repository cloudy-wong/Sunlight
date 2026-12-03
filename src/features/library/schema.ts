/**
 * P-20 / C-01 §2 · `type: library` 的六字段 schema（v2）。
 *
 * 职责边界（卡面「接口契约」）：
 *  - `normalizeLibrary(fm)` → `{fields, issues}`：缺字段按 C-01 §2 默认值补齐（`rating: 0`、
 *    `status: backlog`、`media_kind: book`、`year: 0`、`finished_on/creator: ""`），**坏值进 `issues`、
 *    不抛异常**；`fields.rating` 是**参与排序的值**（坏评级归 0，边界表第 1/2 行），原文不改写。
 *  - 未知字段（`my_shelf` 之类）一律不进 `fields`、也不在这里删：写回只 set 六字段里的目标键，
 *    由 `core/mutation/process.ts` 的 `processFrontMatter(file, fm => { fm[key] = value })` 保证其余键逐字保留。
 *
 * 纯函数、无 obsidian 运行时依赖：Node 单测、`scripts/library-sort.mjs`（Node 直接 import 本文件）
 * 与 Obsidian 渲染进程注入跑同一份代码。
 */

import { isValidLocalDate } from "../../core/query/evaluate";

/** `schemaVersion: 2`（C-01 §1.2；A1 期望改 `rating` 后仍逐字为 2）。 */
export const LIBRARY_SCHEMA_VERSION = 2 as const;
export const LIBRARY_TYPE = "library" as const;

/** C-01 §2：library.media_kind 五值（枚举外值不丢行，归「未分类」组）。 */
export const MEDIA_KIND_VALUES = ["book", "film", "game", "paper", "report"] as const;
export type MediaKind = (typeof MEDIA_KIND_VALUES)[number];

/** C-01 §2：library.status 四值（「未读完」= `status != done`，不是 `!= reading`）。 */
export const LIBRARY_STATUS_VALUES = ["backlog", "reading", "done", "dropped"] as const;
export type LibraryStatus = (typeof LIBRARY_STATUS_VALUES)[number];

/** 卡面要求的六个必备字段（A4 对 C-01 字段表逐名比对的就是这六个）。 */
export const LIBRARY_REQUIRED_FIELDS = [
  "media_kind",
  "rating",
  "status",
  "finished_on",
  "creator",
  "year",
] as const;
export type LibraryRequiredField = (typeof LIBRARY_REQUIRED_FIELDS)[number];
export const LIBRARY_REQUIRED_FIELD_COUNT = LIBRARY_REQUIRED_FIELDS.length;

/** A4 口径：`C-01` §2 里 library 六必备字段的类型/默认值/值域（与契约逐字对齐）。 */
export interface LibraryFieldSpec {
  readonly field: LibraryRequiredField;
  readonly type: "string" | "number";
  readonly default: string | number;
  readonly range: string;
}

export const LIBRARY_FIELD_SPECS: readonly LibraryFieldSpec[] = [
  { field: "media_kind", type: "string", default: "book", range: "book/film/game/paper/report" },
  { field: "rating", type: "number", default: 0, range: "0…10" },
  { field: "status", type: "string", default: "backlog", range: "backlog/reading/done/dropped" },
  { field: "finished_on", type: "string", default: "", range: "YYYY-MM-DD" },
  { field: "creator", type: "string", default: "", range: "单行文本" },
  { field: "year", type: "number", default: 0, range: "-3000…2100" },
];

/** 归一后的六字段。`rating`/`year` 已是可参与排序/格式化的数值（坏值归 0）。 */
export interface LibraryFields {
  media_kind: string;
  rating: number;
  status: string;
  finished_on: string;
  creator: string;
  year: number;
}

/** C-01 §2 默认值（只在读取时补齐，不落盘；C-01 §5.3）。 */
export const LIBRARY_DEFAULTS: Readonly<LibraryFields> = Object.freeze({
  media_kind: "book",
  rating: 0,
  status: "backlog",
  finished_on: "",
  creator: "",
  year: 0,
});

/**
 * 问题码。前三个是卡面边界表逐字给的（`LIB-RATING-RANGE` / `LIB-RATING-TYPE` /
 * `LIB-MISSING-FINISHED`）；其余四个是同一套校验里必须区分出来的坏值分支（不新增语义，
 * 只是给「类型不符 / 枚举外 / 日期非法」各自一个可定位的码）。
 */
export type LibIssueCode =
  | "LIB-RATING-RANGE"
  | "LIB-RATING-TYPE"
  | "LIB-MEDIA-KIND-TYPE"
  | "LIB-MEDIA-KIND-UNKNOWN"
  | "LIB-STATUS-TYPE"
  | "LIB-STATUS-ENUM"
  | "LIB-FINISHED-TYPE"
  | "LIB-FINISHED-DATE"
  | "LIB-MISSING-FINISHED"
  | "LIB-CREATOR-TYPE"
  | "LIB-YEAR-RANGE"
  | "LIB-YEAR-TYPE"
  | "LIB-BAD-FRONTMATTER";

/** 一条坏值记录：`raw` 保留原文（证据用），`field` 可定位，`path` 由调用方给（语料行）。 */
export interface LibIssue {
  readonly code: LibIssueCode;
  readonly field: LibraryRequiredField;
  readonly path: string;
  readonly raw: unknown;
  readonly message: string;
}

export interface NormalizedLibrary {
  readonly fields: LibraryFields;
  readonly issues: LibIssue[];
}

/** 只接受普通对象（排除 null / 数组 / 标量）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `rating` 参与排序的数值：整数 0…10；其余（越界/非整数/类型不符）归 0 并记 issue。 */
function normalizeRating(raw: unknown, path: string, issues: LibIssue[]): number {
  if (raw === undefined || raw === null) {
    return LIBRARY_DEFAULTS.rating;
  }
  if (typeof raw !== "number") {
    issues.push({
      code: "LIB-RATING-TYPE",
      field: "rating",
      path,
      raw,
      message: `rating 期望 number，收到 ${typeof raw}：按 0 参与排序（原文不改写）`,
    });
    return 0;
  }
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0 || raw > 10) {
    issues.push({
      code: "LIB-RATING-RANGE",
      field: "rating",
      path,
      raw,
      message: `rating 越界/非整数（合法 0…10）：按 0 参与排序（原文不改写）`,
    });
    return 0;
  }
  return raw;
}

/** `year`：整数 -3000…2100，0 = 未知；越界归 0 并记 issue。 */
function normalizeYear(raw: unknown, path: string, issues: LibIssue[]): number {
  if (raw === undefined || raw === null) {
    return LIBRARY_DEFAULTS.year;
  }
  if (typeof raw !== "number") {
    issues.push({
      code: "LIB-YEAR-TYPE",
      field: "year",
      path,
      raw,
      message: `year 期望 number，收到 ${typeof raw}：按 0（未知）处理`,
    });
    return 0;
  }
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < -3000 || raw > 2100) {
    issues.push({
      code: "LIB-YEAR-RANGE",
      field: "year",
      path,
      raw,
      message: "year 越界（合法 -3000…2100）：按 0（未知）处理",
    });
    return 0;
  }
  return raw;
}

/**
 * 归一 `type: library` 的 frontmatter。
 * 不变式：对任意输入都不抛异常；返回的 `issues` 与 `fields` 一一可对账（`issues[i].field` 定位坏字段）。
 */
export function normalizeLibrary(frontmatter: unknown, path = ""): NormalizedLibrary {
  const issues: LibIssue[] = [];
  // 坏 YAML（`null`）或非对象 frontmatter：占位行，不抛异常（边界表第 5 行「坏行显示占位」）。
  if (frontmatter === null || (frontmatter !== undefined && !isPlainRecord(frontmatter))) {
    issues.push({
      code: "LIB-BAD-FRONTMATTER",
      field: "media_kind",
      path,
      raw: frontmatter,
      message: "frontmatter 不可解析/不是对象：按六字段默认值显示占位，不丢行、不抛异常",
    });
  }
  const fm = isPlainRecord(frontmatter) ? frontmatter : {};

  // media_kind：缺失 → 默认 book；枚举外值**原样保留**并归「未分类」（边界表第 3 行，不丢行）。
  let mediaKind: string = LIBRARY_DEFAULTS.media_kind;
  const rawKind = fm["media_kind"];
  if (rawKind !== undefined && rawKind !== null) {
    if (typeof rawKind !== "string") {
      issues.push({
        code: "LIB-MEDIA-KIND-TYPE",
        field: "media_kind",
        path,
        raw: rawKind,
        message: `media_kind 期望 string，收到 ${typeof rawKind}：归「未分类」组`,
      });
    } else if (!(MEDIA_KIND_VALUES as readonly string[]).includes(rawKind)) {
      issues.push({
        code: "LIB-MEDIA-KIND-UNKNOWN",
        field: "media_kind",
        path,
        raw: rawKind,
        message: `media_kind 枚举外（${MEDIA_KIND_VALUES.join("/")}）：归「未分类」组，原值保留`,
      });
      mediaKind = rawKind;
    } else {
      mediaKind = rawKind;
    }
  }

  // status：缺失 → backlog；枚举外值保留原文（仍按 `!= done` 计入「未读完」，不丢行）。
  let status: string = LIBRARY_DEFAULTS.status;
  const rawStatus = fm["status"];
  if (rawStatus !== undefined && rawStatus !== null) {
    if (typeof rawStatus !== "string") {
      issues.push({
        code: "LIB-STATUS-TYPE",
        field: "status",
        path,
        raw: rawStatus,
        message: `status 期望 string，收到 ${typeof rawStatus}：按 backlog 处理`,
      });
    } else {
      status = rawStatus;
      if (!(LIBRARY_STATUS_VALUES as readonly string[]).includes(rawStatus)) {
        issues.push({
          code: "LIB-STATUS-ENUM",
          field: "status",
          path,
          raw: rawStatus,
          message: `status 枚举外（${LIBRARY_STATUS_VALUES.join("/")}）：原值保留，按「未读完」参与筛选`,
        });
      }
    }
  }

  // finished_on：缺失/"" 合法；非空必须是严格日期。
  let finishedOn = LIBRARY_DEFAULTS.finished_on;
  const rawFinished = fm["finished_on"];
  if (rawFinished !== undefined && rawFinished !== null) {
    if (typeof rawFinished !== "string") {
      issues.push({
        code: "LIB-FINISHED-TYPE",
        field: "finished_on",
        path,
        raw: rawFinished,
        message: `finished_on 期望 string，收到 ${typeof rawFinished}`,
      });
    } else {
      finishedOn = rawFinished;
      if (rawFinished !== "" && !isValidLocalDate(rawFinished)) {
        issues.push({
          code: "LIB-FINISHED-DATE",
          field: "finished_on",
          path,
          raw: rawFinished,
          message: "finished_on 不是合法 YYYY-MM-DD：保留原文，排最后",
        });
      }
    }
  }
  // 边界表第 4 行：done 但 finished_on 缺失 → 参与排序并在行尾记 LIB-MISSING-FINISHED，
  // 但**不进**「未读完」筛选（筛选谓词是 status != done）。
  if (status === "done" && finishedOn === "") {
    issues.push({
      code: "LIB-MISSING-FINISHED",
      field: "finished_on",
      path,
      raw: fm["finished_on"],
      message: "status=done 但 finished_on 缺失：参与排序，行尾记 LIB-MISSING-FINISHED，不进「未读完」",
    });
  }

  // creator：自由单行文本；缺失 = ""（已知为空），类型不符归 ""。
  let creator = LIBRARY_DEFAULTS.creator;
  const rawCreator = fm["creator"];
  if (rawCreator !== undefined && rawCreator !== null) {
    if (typeof rawCreator !== "string") {
      issues.push({
        code: "LIB-CREATOR-TYPE",
        field: "creator",
        path,
        raw: rawCreator,
        message: `creator 期望 string，收到 ${typeof rawCreator}：按空处理`,
      });
    } else {
      creator = rawCreator;
    }
  }

  const fields: LibraryFields = {
    media_kind: mediaKind,
    rating: normalizeRating(fm["rating"], path, issues),
    status,
    finished_on: finishedOn,
    creator,
    year: normalizeYear(fm["year"], path, issues),
  };
  return { fields, issues };
}

/** 视图分组：枚举外 media_kind 一律进「未分类」（边界表第 3 行）。 */
export function mediaKindGroup(fields: LibraryFields): string {
  return (MEDIA_KIND_VALUES as readonly string[]).includes(fields.media_kind) ? fields.media_kind : "未分类";
}

/** 行尾标记：先给 `LIB-MISSING-FINISHED`，其余问题码按发现顺序去重拼接（证据/标红用）。 */
export function issueBadges(issues: readonly LibIssue[]): string[] {
  const seen = new Set<string>();
  for (const issue of issues) {
    seen.add(issue.code);
  }
  return [...seen];
}

/** 该行要不要标红（任一坏值即标红；边界表第 1/2/5 行）。 */
export function isFlagged(result: NormalizedLibrary): boolean {
  return result.issues.length > 0;
}

/**
 * 写回 patch：只取调用方本次真正要改的键。
 * 这是「未知字段逐字保留 + `schemaVersion` 不动」的源头——patch 里永远不含 `my_shelf`。
 */
export function libraryWritePatch(patch: Partial<LibraryFields>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of LIBRARY_REQUIRED_FIELDS) {
    const value = patch[field];
    if (value !== undefined) {
      out[field] = value;
    }
  }
  return out;
}

/** 新建一篇 library 笔记的六字段（不写 schemaVersion 之外的未知字段）。 */
export function emptyLibraryFrontmatter(): Record<string, unknown> {
  return {
    type: LIBRARY_TYPE,
    schemaVersion: LIBRARY_SCHEMA_VERSION,
    ...LIBRARY_DEFAULTS,
  };
}

/** 该 frontmatter 是不是 library 笔记（索引/视图入口用；坏 YAML 已由平台跳过）。 */
export function isLibraryFrontmatter(frontmatter: unknown): frontmatter is Record<string, unknown> {
  return isPlainRecord(frontmatter) && frontmatter["type"] === LIBRARY_TYPE;
}

/** 文本化：`—`/数字千分位都不做，只保证坏值不触发 `toFixed` 白屏（失败模式④）。 */
export function formatRating(fields: LibraryFields): string {
  return typeof fields.rating === "number" && Number.isFinite(fields.rating) ? String(fields.rating) : "—";
}
