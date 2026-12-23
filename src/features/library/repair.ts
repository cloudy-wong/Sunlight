import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-28 / 边界表 · 坏行修复与保护（library 批量生成的前置过滤）。
 *
 * 职责（卡面动作 4 + 边界表）：
 *  - YAML 解析失败 / `rating` 非数字 → 记 `FM_PARSE_ERROR`，**该篇跳过、不写、不抛异常**；
 *  - `rating` 超过值域（>10 或 <0）→ 夹到 `[0,10]`，记 `RATING_CLAMPED`，**写成夹取后的值**；
 *    `rating: 10` 原样保留 10（不得写成 9.9），无 code；
 *  - 其余字段走 `schema.ts` 的 `normalizeLibrary()`（P-20 同一份归一逻辑），缺字段补默认值；
 *  - 返回的 `patch` 只含六字段 + `schemaVersion`，绝不带未知键 —— 未知字段由
 *    `core/mutation/process.ts` 的 `processFrontMatter(file, fm => { fm[k] = v })` 逐字保留。
 *
 * 纯函数、无 obsidian / node 运行时依赖：单测、Node 证据脚本与 Obsidian 渲染进程跑同一份代码。
 */
import {
  LIBRARY_SCHEMA_VERSION,
  isPlainRecord,
  normalizeLibrary,
  type LibraryFields,
} from "./schema";

/** 行级问题码（卡面「错误码」：`FM_PARSE_ERROR` / `RATING_CLAMPED`）。 */
export type RepairCode = "FM_PARSE_ERROR" | "RATING_CLAMPED";

/** 单篇判定结果：`skip` 的篇一律不写盘；`write` 的篇写 `patch`。 */
export interface RepairedNote {
  readonly action: "write" | "skip";
  readonly codes: RepairCode[];
  /** 归一后的六字段（`rating` 已夹取；`skip` 时可能是默认值）。 */
  readonly fields: LibraryFields;
  /** 只有 `action === "write"` 才非空：六字段 + `schemaVersion: 2`。 */
  readonly patch: Record<string, unknown>;
  readonly messages: string[];
}

/** 空的六字段 patch（skip 行用；不落盘）。 */
function emptyPatch(): Record<string, unknown> {
  return {};
}

/**
 * 判定一篇 library 笔记要不要写、写什么。
 * 不变式：对任意输入都不抛异常；`action === "skip"` 时 `patch` 为空对象。
 */
export function repairFrontmatter(frontmatter: unknown, path = ""): RepairedNote {
  const messages: string[] = [];

  // 坏 YAML（null）或非对象：占位，绝不写回（失败模式②：解析失败的 YAML 不能走默认对象覆盖）。
  if (!isPlainRecord(frontmatter)) {
    messages.push(`${path}: frontmatter 不可解析/不是对象 → FM_PARSE_ERROR，跳过该篇（不写盘）`);
    return {
      action: "skip",
      codes: ["FM_PARSE_ERROR"],
      fields: normalizeLibrary({}, path).fields,
      patch: emptyPatch(),
      messages,
    };
  }

  // 先走 P-20 的六字段归一（缺字段补默认值、坏值进 issues 但不抛异常）。
  const normalized = normalizeLibrary(frontmatter, path);
  const fields: LibraryFields = { ...normalized.fields };
  const codes: RepairCode[] = [];

  const rawRating = frontmatter["rating"];
  if (rawRating !== undefined && rawRating !== null) {
    if (typeof rawRating !== "number" || !Number.isFinite(rawRating)) {
      messages.push(`${path}: rating=${stringifyUnknown(rawRating)} 不是数字 → FM_PARSE_ERROR，跳过该篇（不写盘）`);
      return {
        action: "skip",
        codes: ["FM_PARSE_ERROR"],
        fields,
        patch: emptyPatch(),
        messages,
      };
    }
    // 值域夹取（边界表第 4 行）：15 → 10；10 → 10（原样，不得 9.9）。
    const clamped = Math.min(10, Math.max(0, Math.round(rawRating * 10) / 10));
    if (clamped !== rawRating) {
      codes.push("RATING_CLAMPED");
      messages.push(`${path}: rating=${rawRating} 越界 → 夹到 ${clamped}（RATING_CLAMPED）`);
    }
    fields.rating = clamped;
  }

  const patch: Record<string, unknown> = {
    media_kind: fields.media_kind,
    rating: fields.rating,
    status: fields.status,
    finished_on: fields.finished_on,
    creator: fields.creator,
    year: fields.year,
    schemaVersion: LIBRARY_SCHEMA_VERSION,
  };
  return { action: "write", codes, fields, patch, messages };
}

/** 这篇要不要写（`skip` = 坏行保护命中）。 */
export function shouldSkipRepair(result: RepairedNote): boolean {
  return result.action === "skip";
}

/** 行级问题码去重（证据里的 `codes` 数组用）。 */
export function repairCodes(result: RepairedNote): RepairCode[] {
  return [...new Set(result.codes)];
}
