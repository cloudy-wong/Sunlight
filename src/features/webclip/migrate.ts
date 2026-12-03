/**
 * P-59 · v1 剪藏笔记 → v2 字段迁移
 *
 * 卡面动作 5 / A4 / 边界表第 5、6 行：
 *  - 四组键改名：`clip_url→url`、`captured_at→clipped_at`、`content_hash→source_hash`、
 *    `template→site_template`；
 *  - **在原对象上改键**（不按 `CLIP_KEYS` 白名单重建）：未知键逐字保留、键序不动；
 *  - 缺 `clipped_at` → 用文件名日期补齐（本地零点，ISO-8601 带偏移）并记 `MIG-DEFAULT-DATE`；
 *  - `clip_url` 与 `url` 同时存在且值不同 → 以 `url` 为准，`clip_url` 作为未知键原文保留，记 `MIG-BOTH`；
 *  - 幂等：同一对象第二次迁移 `changedKeys` 必为空、`changed=false`；
 *  - 不变式：`changedKeys.length + unknownKept === 原键数`（每次调用都成立）。
 *
 * 纯函数：零 I/O、不读时钟；`frontmatter` 是调用方传入、按卡面要求原地改键的对象。
 */

import { toIsoTimestamp } from "../../core/event-bus/bus";
import { parseIsoDate } from "../../core/time/dates";
import { CLIP_KEYS, CLIP_SCHEMA_VERSION, isClipKey } from "./schema";

/** v1 → v2 的四组键改名（顺序即 `changedKeys` 顺序）。 */
export const V1_TO_V2_RENAMES = [
  ["clip_url", "url"],
  ["captured_at", "clipped_at"],
  ["content_hash", "source_hash"],
  ["template", "site_template"],
] as const;

export type ClipMigrationCode = "MIG-DEFAULT-DATE" | "MIG-BOTH";

export interface MigrateClipResult {
  ok: boolean;
  frontmatter: Record<string, unknown>;
  /** 本次真正改名/合并掉的键（v1 键名），第二次迁移必为空。 */
  changedKeys: string[];
  /** 原样保留的键数（含未改名键与未知键）；`changedKeys.length + unknownKept === 原键数`。 */
  unknownKept: number;
  /** 迁移后仍不属于八键的键（未知键 + 冲突保留的 v1 键）。 */
  unknownKeys: string[];
  codes: ClipMigrationCode[];
  /** 迁移前是否不是 `schemaVersion: 2`。 */
  schemaUpgraded: boolean;
  changed: boolean;
  originalKeyCount: number;
}

const FILE_DATE_RE = /(\d{4}-\d{2}-\d{2})/;

/** 原对象改键且保持键序：删后重赋会挪位，所以按 entries 顺序重建再写回同一对象。 */
function renameKeyInPlace(target: Record<string, unknown>, from: string, to: string): void {
  const entries = Object.entries(target);
  const next: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    next[key === from ? to : key] = value;
  }
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  for (const [key, value] of Object.entries(next)) {
    target[key] = value;
  }
}

/** 文件名里的 `YYYY-MM-DD` → 该日本地零点的 ISO-8601 带偏移；找不到/非法返回 null。 */
export function dateFromClipPath(path: string | undefined): string | null {
  if (path === undefined) {
    return null;
  }
  const name = path.split("/").pop() ?? path;
  const match = FILE_DATE_RE.exec(name);
  if (match === null) {
    return null;
  }
  const date = match[1];
  if (date === undefined || parseIsoDate(date) === null) {
    return null;
  }
  const [year, month, day] = date.split("-").map((part) => Number.parseInt(part, 10));
  if (year === undefined || month === undefined || day === undefined) {
    return null;
  }
  return toIsoTimestamp(new Date(year, month - 1, day, 0, 0, 0, 0).getTime());
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/**
 * 单条 v1 剪藏 → v2。原地改键；返回快照（`frontmatter` 与传入对象同一引用）。
 * `sourcePath` 只用于「缺 `clipped_at` 时用文件名日期补齐」。
 */
export function migrateClipV1toV2(
  frontmatter: Record<string, unknown>,
  sourcePath?: string,
): MigrateClipResult {
  const originalKeyCount = Object.keys(frontmatter).length;
  const previousVersion = frontmatter.schemaVersion;
  const changedKeys: string[] = [];
  const codes: ClipMigrationCode[] = [];

  for (const [from, to] of V1_TO_V2_RENAMES) {
    if (!(from in frontmatter)) {
      continue;
    }
    if (!(to in frontmatter)) {
      renameKeyInPlace(frontmatter, from, to);
      changedKeys.push(from);
      continue;
    }
    if (sameValue(frontmatter[from], frontmatter[to])) {
      delete frontmatter[from];
      changedKeys.push(from);
      continue;
    }
    // 冲突：v2 键为准，v1 键作为未知键原文保留（边界表第 6 行）。
    // 只在真正的 v1 笔记上记一次 `MIG-BOTH`；已迁移（schemaVersion=2）的笔记保留该未知键但不再重复记码。
    if (previousVersion !== CLIP_SCHEMA_VERSION) {
      codes.push("MIG-BOTH");
    }
  }

  if (!("clipped_at" in frontmatter)) {
    const filled = dateFromClipPath(sourcePath);
    if (filled !== null) {
      frontmatter.clipped_at = filled;
      codes.push("MIG-DEFAULT-DATE");
    }
  }

  const schemaUpgraded = previousVersion !== CLIP_SCHEMA_VERSION;
  frontmatter.schemaVersion = CLIP_SCHEMA_VERSION;

  const unknownKeys = Object.keys(frontmatter).filter((key) => !isClipKey(key));
  const unknownKept = originalKeyCount - changedKeys.length;
  const changed = changedKeys.length > 0 || schemaUpgraded || codes.length > 0;

  return {
    ok: true,
    frontmatter,
    changedKeys,
    unknownKept,
    unknownKeys,
    codes,
    schemaUpgraded,
    changed,
    originalKeyCount,
  };
}

export interface ClipV1Note {
  path: string;
  frontmatter: Record<string, unknown>;
}

export interface MigrateClipBatchResult {
  total: number;
  changed: number;
  results: Array<{ path: string; result: MigrateClipResult }>;
}

/**
 * 批量迁移（A4 连跑两次的口径）：同一个 notes 数组跑第二遍时，因对象已被原地迁移，
 * `changed` 必为 0。
 */
export function migrateClipBatch(notes: readonly ClipV1Note[]): MigrateClipBatchResult {
  const results = notes.map((note) => ({
    path: note.path,
    result: migrateClipV1toV2(note.frontmatter, note.path),
  }));
  return {
    total: notes.length,
    changed: results.filter((entry) => entry.result.changed).length,
    results,
  };
}

/** 八键（供证据/测试逐键核对，避免在别处再手写一份顺序）。 */
export const CLIP_V2_KEYS = CLIP_KEYS;
