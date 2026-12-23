import { stringifyUnknown } from "../../../core/util/stringify";
/**
 * T22 · 任务表格列注册与布局（纯逻辑，不访问 DOM/Obsidian）。
 *
 * 约束：
 * - 核心数据列与自定义字段列都来自字段/列定义；自定义字段新增后自动成为新列，不丢旧列序。
 * - 操作列同样是可隐藏/可调序的列；选择列固定不参与列管理。
 * - 偏好里的未知/已删除列 id 不崩溃、不参与渲染；可识别列按偏好排序/隐藏。
 * - 仅读写视图偏好，不触碰任务正文或 frontmatter。
 */
import type { EditableField } from "../table/edit-cell";

export const COLUMN_ACTION_ID = "action";

export type ColumnKind = "data" | "action";

export interface TableColumnDef {
  /** 稳定列 id：核心列用字段名；自定义列 `custom:<key>`；操作列 `action`。 */
  readonly id: string;
  readonly kind: ColumnKind;
  readonly label: string;
  /** 可排序列对应的字段目录 key；不支持排序为 null。 */
  readonly sortField: string | null;
  readonly defaultVisible: boolean;
  /** 自定义字段原始 key（读取行 values）。 */
  readonly customField?: string;
  /** 可编辑核心列对应的编辑字段。 */
  readonly editable?: EditableField;
  /** 单元格 class 后缀（核心列沿用 sl-col-<name>）。 */
  readonly className: string;
}

export interface CustomFieldColumnInput {
  readonly key: string;
  readonly label: string;
  readonly type?: string;
}

export interface ColumnLayout {
  /** 全部已注册列，已应用偏好顺序（含隐藏列与操作列）。 */
  readonly all: TableColumnDef[];
  /** 规范顺序（仅已知列 id）。 */
  readonly order: string[];
  readonly visible: TableColumnDef[];
  readonly hidden: TableColumnDef[];
  readonly unknownOrder: string[];
  readonly unknownHidden: string[];
  readonly allHidden: boolean;
}

export interface ColumnPreferenceInput {
  readonly columnOrder?: readonly string[];
  readonly hiddenColumns?: readonly string[];
}

const CORE_COLUMNS: readonly TableColumnDef[] = Object.freeze([
  Object.freeze({
    id: "title",
    kind: "data" as const,
    label: "标题",
    sortField: "file.name",
    defaultVisible: true,
    className: "sl-col-title",
  }),
  Object.freeze({
    id: "status",
    kind: "data" as const,
    label: "状态",
    sortField: "status",
    defaultVisible: true,
    editable: "status" as const,
    className: "sl-col-status",
  }),
  Object.freeze({
    id: "priority",
    kind: "data" as const,
    label: "优先级",
    sortField: "priority",
    defaultVisible: true,
    editable: "priority" as const,
    className: "sl-col-priority",
  }),
  Object.freeze({
    id: "due",
    kind: "data" as const,
    label: "截止",
    sortField: "due",
    defaultVisible: true,
    editable: "due" as const,
    className: "sl-col-due",
  }),
  Object.freeze({
    id: "owner",
    kind: "data" as const,
    label: "负责人",
    sortField: "owner",
    defaultVisible: true,
    className: "sl-col-owner",
  }),
]);

export const ACTION_COLUMN: TableColumnDef = Object.freeze({
  id: COLUMN_ACTION_ID,
  kind: "action" as const,
  label: "操作",
  sortField: null,
  defaultVisible: true,
  className: "sl-col-action",
});

export function customColumnId(fieldKey: string): string {
  return `custom:${fieldKey}`;
}

/** 核心列 + 自定义字段列（追加在后）+ 操作列（末尾）。 */
export function buildTableColumns(
  customFields: readonly CustomFieldColumnInput[] = [],
): TableColumnDef[] {
  const out: TableColumnDef[] = [...CORE_COLUMNS];
  const seen = new Set(out.map((column) => column.id));
  for (const field of customFields) {
    const key = typeof field.key === "string" ? field.key.trim() : "";
    if (key === "") {
      continue;
    }
    const id = customColumnId(key);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const label = typeof field.label === "string" && field.label.trim() !== "" ? field.label.trim() : key;
    out.push(
      Object.freeze({
        id,
        kind: "data" as const,
        label,
        sortField: key,
        defaultVisible: true,
        customField: key,
        className: "sl-col-custom",
      }),
    );
  }
  out.push(ACTION_COLUMN);
  return out;
}

function uniqueKnown(ids: readonly string[] | undefined, known: Map<string, TableColumnDef>): {
  knownIds: string[];
  unknown: string[];
} {
  const knownIds: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids ?? []) {
    if (typeof raw !== "string" || raw === "" || seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    if (known.has(raw)) {
      knownIds.push(raw);
    } else {
      unknown.push(raw);
    }
  }
  return { knownIds, unknown };
}

/**
 * 应用偏好列序与隐藏集合：
 * - columnOrder 只接受已知 id；未知 id 记录在 unknownOrder 后忽略；
 * - 偏好未提及的列（例如新加入的自定义字段）按默认顺序追加，操作列仍尽量保持在末尾；
 * - hiddenColumns 只对已知列生效；未知/已删除列记录在 unknownHidden 后忽略。
 */
export function resolveColumnLayout(
  columns: readonly TableColumnDef[],
  prefs: ColumnPreferenceInput = {},
): ColumnLayout {
  const byId = new Map(columns.map((column) => [column.id, column]));
  const { knownIds, unknown: unknownOrder } = uniqueKnown(prefs.columnOrder, byId);
  const order: string[] = [...knownIds];
  const appended: string[] = [];
  let actionPending = false;
  for (const column of columns) {
    if (order.includes(column.id)) {
      continue;
    }
    if (column.id === COLUMN_ACTION_ID) {
      actionPending = true;
      continue;
    }
    appended.push(column.id);
  }
  if (appended.length > 0) {
    const actionIndex = order.indexOf(COLUMN_ACTION_ID);
    if (actionIndex === -1) {
      order.push(...appended);
    } else {
      // 新列追加到操作列之前，既有列序与操作列位置不因新增字段被打乱。
      order.splice(actionIndex, 0, ...appended);
    }
  }
  if (actionPending) {
    order.push(COLUMN_ACTION_ID);
  }
  const ordered = order.map((id) => byId.get(id)).filter((c): c is TableColumnDef => c !== undefined);
  const { knownIds: hiddenKnown, unknown: unknownHidden } = uniqueKnown(prefs.hiddenColumns, byId);
  const hiddenSet = new Set(hiddenKnown);
  const visible = ordered.filter((column) => !hiddenSet.has(column.id));
  const hidden = ordered.filter((column) => hiddenSet.has(column.id));
  return {
    all: ordered,
    order,
    visible,
    hidden,
    unknownOrder,
    unknownHidden,
    allHidden: visible.length === 0,
  };
}

export interface ColumnLayoutPrefs {
  readonly columnOrder: string[];
  readonly hiddenColumns: string[];
}

/** 把当前布局规范化为可持久化偏好（仅已知列，顺序即当前顺序）。 */
export function persistableColumnPrefs(
  columns: readonly TableColumnDef[],
  prefs: ColumnPreferenceInput = {},
): ColumnLayoutPrefs {
  const layout = resolveColumnLayout(columns, prefs);
  return {
    columnOrder: [...layout.order],
    hiddenColumns: layout.hidden.map((column) => column.id),
  };
}

/** 键盘/按钮调序：在当前规范顺序中与相邻列交换；到达边界原样返回。 */
export function moveColumnInOrder(
  columns: readonly TableColumnDef[],
  prefs: ColumnPreferenceInput,
  id: string,
  delta: -1 | 1,
): ColumnLayoutPrefs {
  const layout = resolveColumnLayout(columns, prefs);
  const index = layout.order.indexOf(id);
  if (index === -1) {
    return persistableColumnPrefs(columns, prefs);
  }
  const target = index + delta;
  if (target < 0 || target >= layout.order.length) {
    return persistableColumnPrefs(columns, prefs);
  }
  const next = [...layout.order];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return {
    columnOrder: next,
    hiddenColumns: layout.hidden.map((column) => column.id),
  };
}

/** 拖拽调序：把 sourceId 放到 targetId 前/后（只对已知列生效）。 */
export function reorderColumn(
  columns: readonly TableColumnDef[],
  prefs: ColumnPreferenceInput,
  sourceId: string,
  targetId: string,
  position: "before" | "after",
): ColumnLayoutPrefs {
  const layout = resolveColumnLayout(columns, prefs);
  const hiddenColumns = layout.hidden.map((column) => column.id);
  if (sourceId === targetId) {
    return { columnOrder: [...layout.order], hiddenColumns };
  }
  const next = layout.order.filter((id) => id !== sourceId);
  const targetIndex = next.indexOf(targetId);
  if (targetIndex === -1 || !layout.order.includes(sourceId)) {
    return { columnOrder: [...layout.order], hiddenColumns };
  }
  const insertAt = position === "before" ? targetIndex : targetIndex + 1;
  next.splice(insertAt, 0, sourceId);
  return { columnOrder: next, hiddenColumns };
}

/** 切换某列显隐（含操作列）；允许隐藏全部列，由 UI 给出全隐藏提示与恢复入口。 */
export function setColumnHidden(
  columns: readonly TableColumnDef[],
  prefs: ColumnPreferenceInput,
  id: string,
  hidden: boolean,
): ColumnLayoutPrefs {
  const layout = resolveColumnLayout(columns, prefs);
  if (!layout.order.includes(id)) {
    return { columnOrder: [...layout.order], hiddenColumns: layout.hidden.map((c) => c.id) };
  }
  const set = new Set(layout.hidden.map((column) => column.id));
  if (hidden) {
    set.add(id);
  } else {
    set.delete(id);
  }
  return {
    columnOrder: [...layout.order],
    hiddenColumns: layout.order.filter((columnId) => set.has(columnId)),
  };
}

/** 恢复默认列序与显隐（清空 columnOrder / hiddenColumns）。 */
export function resetColumnLayout(): ColumnLayoutPrefs {
  return { columnOrder: [], hiddenColumns: [] };
}

export interface ColumnCellDisplay {
  readonly text: string;
  readonly missing: boolean;
}

/** 单元格显示：缺值/空串/空列表统一中性“—”；列表逗号分隔；标量安全转文本。 */
export function columnCellDisplay(value: unknown): ColumnCellDisplay {
  if (value === undefined || value === null) {
    return { text: "—", missing: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? { text: "—", missing: true } : { text: trimmed, missing: false };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { text: stringifyUnknown(value), missing: false } : { text: "—", missing: true };
  }
  if (typeof value === "boolean") {
    return { text: value ? "是" : "否", missing: false };
  }
  if (Array.isArray(value)) {
    const parts = value
      .filter((item) => item !== undefined && item !== null && String(item).trim() !== "")
      .map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item)));
    return parts.length === 0 ? { text: "—", missing: true } : { text: parts.join(", "), missing: false };
  }
  if (typeof value === "object") {
    try {
      const json = JSON.stringify(value);
      return json === undefined || json === "{}" || json === "[]"
        ? { text: "—", missing: true }
        : { text: json, missing: false };
    } catch {
      return { text: "—", missing: true };
    }
  }
  const text = stringifyUnknown(value).trim();
  return text === "" ? { text: "—", missing: true } : { text, missing: false };
}

export function columnById(
  columns: readonly TableColumnDef[],
  id: string,
): TableColumnDef | undefined {
  return columns.find((column) => column.id === id);
}

export function columnLabel(
  columns: readonly TableColumnDef[],
  id: string,
): string {
  return columnById(columns, id)?.label ?? id;
}
