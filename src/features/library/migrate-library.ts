import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-28 / C-01 §5.1 · library 笔记 v1 → v2 迁移（`schemaVersion: 1` → `2`）。
 *
 * 卡面「四行映射」（只在迁移函数内出现，不污染读取路径）：
 *   kind        → media_kind
 *   score / 10  → rating（保留 1 位小数，如 85 → 8.5；夹到 0…10）
 *   finished    → finished_on
 *   schemaVersion 1 → 2
 *
 * 纪律：
 *  - **未知字段逐字保留**：`patch` 只含上面这几个键，`remove` 只列三个 v1 旧键；
 *    `my_custom` 之类的键既不进 patch 也不进 remove，由 `processFrontMatter` 原样保留。
 *  - **幂等**：已是 v2 且没有 v1 旧键 → `changed=false`、`patch={}`（二次运行 changed=0）。
 *  - `schemaVersion > 2` 视为未来版本（C-01 §5.3 / N-01）：只读，不迁、不删。
 *  - 纯函数、无 I/O；写回由调用方决定（Node 证据脚本 / Obsidian 侧均可注入）。
 */
import { LIBRARY_SCHEMA_VERSION, isPlainRecord } from "./schema";

/** v1 三个旧键（迁移后从文件里删除）。 */
export const LIBRARY_V1_KEYS = ["kind", "score", "finished"] as const;
export type LibraryV1Key = (typeof LIBRARY_V1_KEYS)[number];

export type MigrateCode =
  | "MIGRATED"
  | "ALREADY_V2"
  | "FUTURE_SCHEMA"
  | "FM_PARSE_ERROR"
  | "SCORE_INVALID";

export interface MigrationValues {
  media_kind?: string;
  rating?: number;
  finished_on?: string;
  schemaVersion?: number;
}

/** 卡面接口契约：`migrateLibrary(fm)` → `{patch, changed, codes}`；`remove` 给写回层删旧键。 */
export interface MigrationResult {
  patch: Record<string, unknown>;
  remove: string[];
  changed: boolean;
  codes: MigrateCode[];
  /** 迁移后的关键值（A3 抽样对账用）。 */
  values: MigrationValues;
  messages: string[];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampRating(value: number): number {
  return Math.min(10, Math.max(0, round1(value)));
}

/**
 * 迁移一篇 v1 library frontmatter。对任意输入都不抛异常。
 * `patch` 是「字段名 → 新值」的普通对象（`remove` 之外的键一律不动）。
 */
export function migrateLibrary(frontmatter: unknown): MigrationResult {
  const messages: string[] = [];
  if (!isPlainRecord(frontmatter)) {
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["FM_PARSE_ERROR"],
      values: {},
      messages: ["frontmatter 不可解析/不是对象 → FM_PARSE_ERROR，跳过迁移"],
    };
  }

  const rawVersion = frontmatter["schemaVersion"];
  if (typeof rawVersion === "number" && Number.isFinite(rawVersion) && rawVersion > LIBRARY_SCHEMA_VERSION) {
    messages.push(`schemaVersion=${rawVersion} 是未来版本 → 只读，不迁移（N-01）`);
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["FUTURE_SCHEMA"],
      values: { schemaVersion: rawVersion },
      messages,
    };
  }

  const presentV1 = LIBRARY_V1_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(frontmatter, key));
  const isV2 = rawVersion === LIBRARY_SCHEMA_VERSION;
  if (isV2 && presentV1.length === 0) {
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["ALREADY_V2"],
      values: { schemaVersion: LIBRARY_SCHEMA_VERSION },
      messages: ["已是 v2 且无 v1 旧键 → changed=false"],
    };
  }

  const patch: Record<string, unknown> = {};
  const remove: string[] = [];
  const codes: MigrateCode[] = [];
  const values: MigrationValues = { schemaVersion: LIBRARY_SCHEMA_VERSION };

  const rawKind = frontmatter["kind"];
  if (rawKind !== undefined) {
    const mediaKind = typeof rawKind === "string" ? rawKind : stringifyUnknown(rawKind);
    patch["media_kind"] = mediaKind;
    values.media_kind = mediaKind;
    remove.push("kind");
  }

  const rawScore = frontmatter["score"];
  if (rawScore !== undefined) {
    if (typeof rawScore === "number" && Number.isFinite(rawScore)) {
      const rating = clampRating(rawScore / 10);
      patch["rating"] = rating;
      values.rating = rating;
      remove.push("score");
    } else {
      codes.push("SCORE_INVALID");
      messages.push(`score=${stringifyUnknown(rawScore)} 不是数字 → 保留旧键、不生成 rating`);
    }
  }

  const rawFinished = frontmatter["finished"];
  if (rawFinished !== undefined) {
    const finishedOn = typeof rawFinished === "string" ? rawFinished : rawFinished === null ? "" : stringifyUnknown(rawFinished);
    patch["finished_on"] = finishedOn;
    values.finished_on = finishedOn;
    remove.push("finished");
  }

  patch["schemaVersion"] = LIBRARY_SCHEMA_VERSION;
  const meaningful = ["media_kind", "rating", "finished_on"].some((key) => patch[key] !== undefined);
  const changed = meaningful || rawVersion !== LIBRARY_SCHEMA_VERSION;
  if (changed) {
    codes.unshift("MIGRATED");
  } else {
    codes.unshift("ALREADY_V2");
  }
  if (changed) {
    messages.push(`v1→v2：映射 ${Object.keys(patch).join("/")}，删除 ${remove.join("/") || "无"}`);
  }
  return { patch, remove, changed, codes, values, messages };
}
