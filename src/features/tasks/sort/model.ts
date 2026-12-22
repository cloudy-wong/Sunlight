/**
 * T21 · 任务排序模型（纯逻辑，不访问 DOM/Obsidian）。
 *
 * 约束：
 * - 可排序字段、类型与显示名全部来自字段目录；新增字段无需改视图代码。
 * - 比较语义委托 T13 `sortRecords`：枚举按配置顺序、日期按时间、数字按数值、文本一致排序；
 *   缺值/非法值恒在各桶末尾，不随方向翻转；同值按 path 升序稳定兜底。
 * - 排序偏好读写只描述视图设置，不触碰任务正文或 frontmatter。
 */
import type { FieldDefinition } from "../../../core/fields";
import type { EnumCatalog } from "../../../core/enums";
import {
  sortRecords,
  type PipelineIssue,
  type PipelineRecord,
  type PipelineSortKey,
} from "../../../core/query/pipeline";
import type { PreferenceSort } from "../../../core/prefs/schema";
import { resolveFilterContext, type FilterContext } from "../filter/model";

export type SortDir = "asc" | "desc";

export interface TableSort {
  field: string;
  dir: SortDir;
}

export interface SortableRow {
  readonly path: string;
  readonly values?: Readonly<Record<string, unknown>>;
}

export interface SortNormalization {
  readonly sort: TableSort | null;
  readonly dropped: number;
  readonly messages: readonly string[];
}

const TITLE_COLUMN_SORT_FIELD = "file.name";

/** 表格/菜单可排序字段：只取声明了 sort 能力的字段（含自定义字段）。 */
export function sortableFields(context: FilterContext = {}): readonly FieldDefinition[] {
  return resolveFilterContext(context).registry.fieldsFor("sort");
}

export function isSortableField(fieldId: string, context: FilterContext = {}): boolean {
  if (fieldId === "") {
    return false;
  }
  const def = resolveFilterContext(context).registry.get(fieldId);
  return def !== undefined && def.capabilities.sort === true;
}

export function sortFieldLabel(fieldId: string, context: FilterContext = {}): string {
  if (fieldId === "") {
    return "未排序";
  }
  const def = resolveFilterContext(context).registry.get(fieldId);
  return def?.label ?? fieldId;
}

/** 无保存偏好的初始排序（兼容旧表格默认）；清除排序用 `null` 表示按路径升序。 */
export function defaultSort(): TableSort {
  return { field: "due", dir: "asc" };
}

export function isDefaultSort(sort: TableSort | null): boolean {
  return sort !== null && sort.field === "due" && sort.dir === "asc";
}

/** 旧表格显示列 → 字段目录 key（标题列对应 `file.name`）。 */
export function columnSortField(columnField: string): string {
  return columnField === "title" ? TITLE_COLUMN_SORT_FIELD : columnField;
}

export function nextSortDirection(current: TableSort | null, fieldId: string): SortDir {
  return current !== null && current.field === fieldId && current.dir === "asc" ? "desc" : "asc";
}

export function toggleSort(current: TableSort | null, fieldId: string): TableSort {
  return { field: fieldId, dir: nextSortDirection(current, fieldId) };
}

/** 方向显示文案：枚举按配置顺序/逆序，其余字段按升序/降序。 */
export function sortDirectionLabels(
  def: FieldDefinition | undefined,
  enums: EnumCatalog,
): { asc: string; desc: string } {
  if (def !== undefined && enums.byField(def.key) !== undefined) {
    return { asc: "按配置顺序", desc: "逆配置顺序" };
  }
  return { asc: "升序", desc: "降序" };
}

export function sortPreferenceOf(sort: TableSort | null): PreferenceSort | null {
  if (sort === null) {
    return null;
  }
  return { field: sort.field, dir: sort.dir === "desc" ? "desc" : "asc" };
}

export function toPipelineSortKeys(sort: TableSort | null): PipelineSortKey[] {
  if (sort === null) {
    return [];
  }
  return [{ fieldId: sort.field, dir: sort.dir === "desc" ? "desc" : "asc" }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 归一/校验持久化排序偏好：坏值安全回退为“不排序”（路径升序）并返回明确提示；
 * 可识别的字段但方向缺失/非法时保留字段并回退升序，同时报告 dropped。
 */
export function normalizeSortPreference(
  raw: unknown,
  context: FilterContext = {},
): SortNormalization {
  const resolved = resolveFilterContext(context);
  if (raw === undefined || raw === null) {
    return { sort: null, dropped: 0, messages: [] };
  }
  if (!isRecord(raw)) {
    return { sort: null, dropped: 1, messages: ["排序偏好格式不正确，已忽略。"] };
  }
  const rawField = raw["field"];
  if (typeof rawField !== "string" || rawField === "") {
    return { sort: null, dropped: 1, messages: ["排序偏好缺少字段，已忽略。"] };
  }
  const def = resolved.registry.get(rawField);
  if (def === undefined) {
    return { sort: null, dropped: 1, messages: [`排序字段不存在：${rawField}，已忽略。`] };
  }
  if (def.capabilities.sort !== true) {
    return { sort: null, dropped: 1, messages: [`字段「${def.label}」不支持排序，已忽略。`] };
  }
  let dir: SortDir = "asc";
  let dropped = 0;
  const messages: string[] = [];
  const rawDir = raw["dir"];
  if (rawDir === "asc" || rawDir === "desc") {
    dir = rawDir;
  } else {
    dropped += 1;
    messages.push(`排序方向无效，已回退为升序：${def.label}。`);
  }
  return { sort: { field: rawField, dir }, dropped, messages };
}

/** 排序菜单对当前字段/方向的说明（按字段类型与枚举目录生成，不写死字段名）。 */
export function sortHintForField(fieldId: string | null, context: FilterContext = {}): string {
  if (fieldId === null || fieldId === "") {
    return "未设置排序：按路径升序；清除排序会回到此状态。";
  }
  const resolved = resolveFilterContext(context);
  const def = resolved.registry.get(fieldId);
  if (def === undefined) {
    return "排序字段不存在，请重新选择字段。";
  }
  if (def.capabilities.sort !== true) {
    return `字段「${def.label}」不支持排序。`;
  }
  if (resolved.enums.byField(fieldId) !== undefined) {
    return "枚举按配置的选项顺序排列；未知值排在配置值之后，缺值排在最后。";
  }
  switch (def.type) {
    case "date":
      return "日期按时间先后排列；缺值或非法日期排在最后。";
    case "number":
      return "数字按数值大小排列；缺值或非法数字排在最后。";
    case "string[]":
    case "number[]":
      return "列表按可比较元素排列；缺值或不可比元素排在最后。";
    case "string":
    default:
      return "文本按不区分大小写的本地排序排列；缺值排在最后。";
  }
}

export function sortSummary(sort: TableSort | null, context: FilterContext = {}): string {
  if (sort === null) {
    return "按路径（未排序）";
  }
  const resolved = resolveFilterContext(context);
  const def = resolved.registry.get(sort.field);
  const label = sortFieldLabel(sort.field, context);
  const direction = sortDirectionLabels(def, resolved.enums)[sort.dir === "desc" ? "desc" : "asc"];
  return `${label} · ${direction}`;
}

function fallbackValues(row: SortableRow): Readonly<Record<string, unknown>> {
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "path" || key === "values" || key === "mtimeMs") {
      continue;
    }
    values[key] = value;
  }
  return values;
}

/**
 * 表格排序入口：保留原行对象引用，并把旧行（没有 `values`）的显示字段补成管线记录。
 * 与 T13 `sortRecords` 完全同一语义；传入 `null` 时按路径升序（未设置排序）。
 */
export function sortTableRows<T extends SortableRow>(
  rows: readonly T[],
  sort: TableSort | null,
  context: FilterContext = {},
): { rows: T[]; issues: PipelineIssue[] } {
  const resolved = resolveFilterContext(context);
  const origins = new Map<PipelineRecord, T>();
  const records = rows.map((row) => {
    const record: PipelineRecord =
      row.values === undefined ? { ...row, values: fallbackValues(row) } : row;
    origins.set(record, row);
    return record;
  });
  const result = sortRecords(records, toPipelineSortKeys(sort), {
    registry: resolved.registry,
    enums: resolved.enums,
  });
  return {
    rows: result.rows.map((record) => origins.get(record) ?? (record as T)),
    issues: result.issues,
  };
}
