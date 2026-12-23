import { stringifyUnknown } from "../../../core/util/stringify";
/**
 * P-25 / 动作 2 · 看板列（纯函数，不 import obsidian）。
 *
 * `columnsFor(groupBy)` 决定列头：
 * - `status`：固定序 `todo/doing/blocked/done/cancelled`；`cancelled` 受 `hiddenColumns` 控制；
 * - `priority`：固定序 `P0…P3`；
 * - `area`：取该批行里出现过的 area，去重后按 Unicode 码位升序。
 *
 * 未命中任何列的行走「未分组」列（`UNGROUPED_COLUMN_KEY`）；**只换列不丢行**，
 * 因此列内卡片数之和恒等于表格行数（失败模式③ / D8-01）。
 *
 * 本文件属于 F5 看板域，按 C-02 硬边界不得 import `features/tasks/**`，故枚举值在这里
 * 与 C-01 §2 同源复述一份；值本身由单测与 `features/tasks/schema.ts` 交叉核对。
 */

export type BoardGroupBy = "status" | "priority" | "area";

export const BOARD_GROUP_BY_VALUES: readonly BoardGroupBy[] = ["status", "priority", "area"];

import { t } from "../../../core/i18n/index";

/** C-01 §2：status 五值，看板列固定序。 */
export const BOARD_STATUS_ORDER = ["todo", "doing", "blocked", "done", "cancelled"] as const;

/** C-01 §2：priority 四值，看板列固定序。 */
export const BOARD_PRIORITY_ORDER = ["P0", "P1", "P2", "P3"] as const;

export const UNGROUPED_COLUMN_KEY = "__ungrouped__";
export const UNGROUPED_COLUMN_LABEL = t("features.projects.8de957a7");

/** A2 的列头期望是 `todo|doing|blocked|done`：cancelled 默认隐藏，卡片进未分组。 */
export const DEFAULT_BOARD_HIDDEN_COLUMNS: readonly string[] = ["cancelled"];

/** 卡片缺 status 时的首行标记（边界表第 3 行）。 */
export const CARD_NO_STATUS = "CARD-NO-STATUS";

export interface BoardRow {
  path: string;
  /** 笔记名（不含 `.md`）；列内摘要再截前 40 字符。 */
  title: string;
  status: string;
  priority: string;
  area: string;
  /**
   * C-01 §2 `start`（P-26 加进内存行：三视图同源快照按 `path+status+start+due` 比）。
   * 可选是为了不改旧夹具：缺字段时同源门禁按空串归一。
   */
  start?: string;
  due: string;
  owner: string;
}

export interface BoardColumnDef {
  key: string;
  label: string;
  groupBy: BoardGroupBy;
  isUngrouped: boolean;
}

export interface BoardColumn extends BoardColumnDef {
  rows: BoardRow[];
}

export interface BoardLayout {
  groupBy: BoardGroupBy;
  /** 固定列 + 末尾固定的「未分组」列（空列也保留，便于拖拽/撤销后增量改两个键）。 */
  columns: BoardColumn[];
  /** 不含「未分组」的列头（A2 用）。 */
  groupedColumns: BoardColumn[];
  ungrouped: BoardColumn;
  /** 列 key → 卡片数；总和恒等于 `total`。 */
  counts: Record<string, number>;
  total: number;
  /** 输入行的 path，顺序不变；三种 groupBy 导出后逐行相等（A2）。 */
  paths: string[];
}

export interface BoardColumnsOptions {
  /** 默认 `["cancelled"]`（A2 的四个状态列）；传 `[]` 可显式显示 cancelled。 */
  hiddenColumns?: readonly string[];
  /** 状态列顺序；默认用内置五值。视图层传入枚举偏好里的定义顺序（T32/I-002）。 */
  statusOrder?: readonly string[];
  /** 优先级列顺序；默认用内置四值。 */
  priorityOrder?: readonly string[];
}

export function isBoardGroupBy(value: unknown): value is BoardGroupBy {
  return typeof value === "string" && (BOARD_GROUP_BY_VALUES as readonly string[]).includes(value);
}

function text(value: unknown): string {
  return value === undefined || value === null ? "" : stringifyUnknown(value);
}

/** 笔记 + frontmatter → 一行；坏 frontmatter/缺字段按空串，不抛异常。 */
export function noteToBoardRow(
  file: { path: string; basename?: string },
  frontmatter: Record<string, unknown> | null | undefined,
): BoardRow {
  const fm = frontmatter ?? {};
  const fallbackName = file.path.split("/").pop()?.replace(/\.md$/i, "") ?? file.path;
  return {
    path: file.path,
    title: file.basename ?? fallbackName,
    status: text(fm["status"]),
    priority: text(fm["priority"]),
    area: text(fm["area"]),
    // P-26：同源门禁要 start；缺键按空串（不落盘、只补内存行）。
    start: text(fm["start"]),
    due: text(fm["due"]),
    owner: text(fm["owner"]),
  };
}

/** 行在哪个列：未命中/被隐藏 → 未分组（不丢行）。 */
export function columnKeyOf(
  row: BoardRow,
  groupBy: BoardGroupBy,
  hiddenColumns: readonly string[] = DEFAULT_BOARD_HIDDEN_COLUMNS,
  orders: Pick<BoardColumnsOptions, "statusOrder" | "priorityOrder"> = {},
): string {
  const statusOrder = orders.statusOrder ?? BOARD_STATUS_ORDER;
  const priorityOrder = orders.priorityOrder ?? BOARD_PRIORITY_ORDER;
  if (groupBy === "status") {
    if (row.status === "" || !statusOrder.includes(row.status)) {
      return UNGROUPED_COLUMN_KEY;
    }
    if (hiddenColumns.includes(row.status)) {
      return UNGROUPED_COLUMN_KEY;
    }
    return row.status;
  }
  if (groupBy === "priority") {
    return priorityOrder.includes(row.priority)
      ? row.priority
      : UNGROUPED_COLUMN_KEY;
  }
  return row.area === "" ? UNGROUPED_COLUMN_KEY : row.area;
}

/** 卡片缺 status 时返回 `CARD-NO-STATUS`；其它情况 null。 */
export function cardFlag(row: BoardRow): string | null {
  return row.status === "" ? CARD_NO_STATUS : null;
}

/** area 去重升序：不依赖 `localeCompare` 的本机字典，审计重跑结果一致。 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/**
 * 列头定义（不含未分组；未分组由 `buildBoardLayout` 固定追加）。
 * `area` 需要行样本才能知道有哪些列，故 `rows` 是第二参数。
 */
export function columnsFor(
  groupBy: BoardGroupBy,
  rows: readonly BoardRow[] = [],
  options: BoardColumnsOptions = {},
): BoardColumnDef[] {
  const hidden = options.hiddenColumns ?? DEFAULT_BOARD_HIDDEN_COLUMNS;
  const statusOrder = options.statusOrder ?? BOARD_STATUS_ORDER;
  const priorityOrder = options.priorityOrder ?? BOARD_PRIORITY_ORDER;
  if (groupBy === "status") {
    return statusOrder.filter((status) => !hidden.includes(status)).map((status) => ({
      key: status,
      label: status,
      groupBy,
      isUngrouped: false,
    }));
  }
  if (groupBy === "priority") {
    return priorityOrder.map((priority) => ({
      key: priority,
      label: priority,
      groupBy,
      isUngrouped: false,
    }));
  }
  const areas = [...new Set(rows.map((row) => row.area).filter((area) => area !== ""))].sort(compareText);
  return areas.map((area) => ({ key: area, label: area, groupBy, isUngrouped: false }));
}

/** 列分区：固定列 + 未分组列；`counts` 之和 = `total`，`paths` 顺序 = 输入顺序。 */
export function buildBoardLayout(
  rows: readonly BoardRow[],
  groupBy: BoardGroupBy,
  options: BoardColumnsOptions = {},
): BoardLayout {
  const hidden = options.hiddenColumns ?? DEFAULT_BOARD_HIDDEN_COLUMNS;
  const groupedColumns: BoardColumn[] = columnsFor(groupBy, rows, options).map((def) => ({
    ...def,
    rows: [],
  }));
  const ungrouped: BoardColumn = {
    key: UNGROUPED_COLUMN_KEY,
    label: UNGROUPED_COLUMN_LABEL,
    groupBy,
    isUngrouped: true,
    rows: [],
  };
  const columns = [...groupedColumns, ungrouped];
  const byKey = new Map(columns.map((column) => [column.key, column]));
  for (const row of rows) {
    const target = byKey.get(columnKeyOf(row, groupBy, hidden, options)) ?? ungrouped;
    target.rows.push(row);
  }
  const counts: Record<string, number> = {};
  for (const column of columns) {
    counts[column.key] = column.rows.length;
  }
  return {
    groupBy,
    columns,
    groupedColumns,
    ungrouped,
    counts,
    total: rows.length,
    paths: rows.map((row) => row.path),
  };
}

/** A2 的列头：只列固定列，不含未分组。 */
export function boardHeaders(layout: BoardLayout): string[] {
  return layout.groupedColumns.map((column) => column.label);
}
