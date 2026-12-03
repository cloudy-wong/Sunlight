/**
 * P-20 · 收藏库排序与筛选（`rating desc` + `status != done`）。
 *
 * 三条硬约束来自卡面「算法与复杂度 / 被否方案」：
 *  1) `sortKey` 预计算一次（O(n·f)），比较器里**不调 `localeCompare`**（单次约 8 倍，10k 会超 500ms）；
 *  2) 排序键是三元组 `[-rating, finished_on 或 "0000-00-00", title]`：主键吃数值，title 只在同分时比；
 *  3) 「未读完」谓词是 `status != done`（不是 `!= reading`）；有 `field-index` 时走 `status`
 *     倒排差集 O(命中集)，没有索引时退化为同一谓词的线性扫描，两条路径结果必须逐行相等。
 *
 * 纯函数、不读 DOM、不 import obsidian：`scripts/library-sort.mjs` 在 Node 里直接调用本文件。
 */

import type { FieldIndex } from "../../core/index/field-index";
import { formatRating, isFlagged, normalizeLibrary, type LibIssue, type LibraryFields } from "./schema";

/** 列头可点的排序键（卡面 A1 人机交接点的是 `rating`）。 */
export type LibrarySortKey = "rating" | "finished_on" | "year" | "title" | "creator" | "media_kind";
export type SortDir = "asc" | "desc";

export interface LibrarySort {
  key: LibrarySortKey;
  dir: SortDir;
}

/** 「未读完」筛选：`statusNot: "done"`（C-05 §2 的 `!=` 子集）。 */
export interface LibraryFilter {
  statusNot?: string;
  status?: string;
  mediaKind?: string;
  minRating?: number;
}

/** 一条收藏库行。`fields` 是归一后的六字段；`issues` 是坏值清单（标红 + 行尾标记）。 */
export interface LibraryRow {
  readonly path: string;
  readonly title: string;
  readonly fields: LibraryFields;
  readonly issues: readonly LibIssue[];
  readonly flagged: boolean;
  /** 卡面预计算三元组：`[-rating, finished_on || "0000-00-00", title]`。 */
  readonly sortKey: readonly [number, string, string];
}

/** 语料/索引给的一行输入：`frontmatter: null` 表示坏 YAML（占位行，不抛异常）。 */
export interface LibraryNote {
  readonly path: string;
  readonly title?: string;
  readonly frontmatter: unknown;
}

/** 文件名（去掉 `.md`）作为标题；没有 basename 时取 path 末段。 */
export function titleOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

/** 三元组：`finished_on` 缺失/空/非法统一落 `"0000-00-00"`（排在合法日期之前，与卡面口径一致）。 */
export function finishedSortKey(fields: LibraryFields): string {
  return fields.finished_on === "" ? "0000-00-00" : fields.finished_on;
}

export function computeSortKey(fields: LibraryFields, title: string): readonly [number, string, string] {
  return [-fields.rating, finishedSortKey(fields), title] as const;
}

/** 一条笔记 → 一行。缺字段填默认值，坏值进 `issues`，**不抛异常**（边界表第 5 行）。 */
export function noteToLibraryRow(note: LibraryNote): LibraryRow {
  const title = note.title ?? titleOf(note.path);
  const normalized = normalizeLibrary(note.frontmatter, note.path);
  return {
    path: note.path,
    title,
    fields: normalized.fields,
    issues: normalized.issues,
    flagged: isFlagged(normalized),
    sortKey: computeSortKey(normalized.fields, title),
  };
}

/** 批量归一（10k 一次 O(n)）：坏 frontmatter 行保留占位，不丢行、不抛。 */
export function buildLibraryRows(notes: readonly LibraryNote[]): LibraryRow[] {
  const rows: LibraryRow[] = [];
  for (const note of notes) {
    rows.push(noteToLibraryRow(note));
  }
  return rows;
}

/** 方向只作用于主键；`finished_on` → `title` 始终升序（并列行次序可复算）。 */
function primaryCompare(left: LibraryRow, right: LibraryRow, sort: LibrarySort): number {
  const { key, dir } = sort;
  if (key === "rating") {
    // sortKey[0] = -rating；desc 时按它升序 = rating 降序，asc 时取反。
    const diff = left.sortKey[0] - right.sortKey[0];
    return dir === "desc" ? diff : -diff;
  }
  if (key === "year") {
    const diff = left.fields.year - right.fields.year;
    return dir === "desc" ? -diff : diff;
  }
  const leftValue = key === "finished_on" ? finishedSortKey(left.fields) : key === "title" ? left.title : key === "creator" ? left.fields.creator : left.fields.media_kind;
  const rightValue = key === "finished_on" ? finishedSortKey(right.fields) : key === "title" ? right.title : key === "creator" ? right.fields.creator : right.fields.media_kind;
  if (leftValue === rightValue) {
    return 0;
  }
  const diff = leftValue < rightValue ? -1 : 1;
  return dir === "desc" ? -diff : diff;
}

/** 行比较器：主键按方向，次键 `finished_on` 升序，末键 `title` 升序（`Array.sort` 稳定）。 */
export function compareLibraryRows(left: LibraryRow, right: LibraryRow, sort: LibrarySort): number {
  const primary = primaryCompare(left, right, sort);
  if (primary !== 0) {
    return primary;
  }
  if (left.sortKey[1] !== right.sortKey[1]) {
    return left.sortKey[1] < right.sortKey[1] ? -1 : 1;
  }
  if (left.sortKey[2] !== right.sortKey[2]) {
    return left.sortKey[2] < right.sortKey[2] ? -1 : 1;
  }
  return 0;
}

/** 谓词：`statusNot` 是「差集」口径（`!=`），其余是等值/下界，多个条件同时满足才命中。 */
export function matchesFilter(row: LibraryRow, filter: LibraryFilter = {}): boolean {
  const { statusNot, status, mediaKind, minRating } = filter;
  if (statusNot !== undefined && statusNot !== "" && row.fields.status === statusNot) {
    return false;
  }
  if (status !== undefined && status !== "" && row.fields.status !== status) {
    return false;
  }
  if (mediaKind !== undefined && mediaKind !== "" && row.fields.media_kind !== mediaKind) {
    return false;
  }
  if (minRating !== undefined && row.fields.rating < minRating) {
    return false;
  }
  return true;
}

/**
 * 筛选。给了 `index` 且条件是 `statusNot` 时走 `field-index` 的倒排差集：
 * `excluded = index.get("status", statusNot)`，O(命中集)，不扫全库（卡面动作 3 / 深附录）。
 * 两条路径（有索引 / 无索引）对同一份行集必须给出相同结果——单测对拍。
 */
export function filterLibrary(
  rows: readonly LibraryRow[],
  filter: LibraryFilter = {},
  index?: Pick<FieldIndex, "get">,
): LibraryRow[] {
  const statusNot = filter.statusNot;
  const useIndex = index !== undefined && statusNot !== undefined && statusNot !== "";
  const excluded: ReadonlySet<string> = useIndex ? index.get("status", statusNot) : new Set<string>();
  const out: LibraryRow[] = [];
  for (const row of rows) {
    if (useIndex && excluded.has(row.path)) {
      continue;
    }
    if (!matchesFilter(row, filter)) {
      continue;
    }
    out.push(row);
  }
  return out;
}

/**
 * 卡面接口：`sortLibrary(rows, {key:"rating", dir:"desc"}, {statusNot:"done"})`。
 * 不变式：输出长度恒等于筛选命中数；对同一份输入两次调用逐行相同；入参不被修改。
 */
export function sortLibrary(
  rows: readonly LibraryRow[],
  sort: LibrarySort = { key: "rating", dir: "desc" },
  filter: LibraryFilter = {},
  index?: Pick<FieldIndex, "get">,
): LibraryRow[] {
  const filtered = Object.keys(filter).length === 0 ? [...rows] : filterLibrary(rows, filter, index);
  return filtered.sort((left, right) => compareLibraryRows(left, right, sort));
}

/** 一次跑完「归一 → 筛选 → 排序」（视图与脚本共用入口）。 */
export function buildLibraryView(
  notes: readonly LibraryNote[],
  sort: LibrarySort = { key: "rating", dir: "desc" },
  filter: LibraryFilter = {},
  index?: Pick<FieldIndex, "get">,
): LibraryRow[] {
  return sortLibrary(buildLibraryRows(notes), sort, filter, index);
}

/** 行尾标记文本：`rating` + 问题码（坏行占位显示 `—`，不触发 `toFixed`）。 */
export function rowSummary(row: LibraryRow): string {
  const badges = row.issues.map((issue) => issue.code).join(",");
  return badges === "" ? formatRating(row.fields) : `${formatRating(row.fields)} [${badges}]`;
}
