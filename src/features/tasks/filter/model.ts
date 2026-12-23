import { stringifyUnknown } from "../../../core/util/stringify";
/**
 * T20 · 任务表格统一筛选模型（纯逻辑，不访问 DOM/Obsidian）。
 *
 * 约束：
 * - 字段发现、类型、操作符全部来自字段目录；枚举标签/顺序/在用未知值来自枚举目录。
 * - 筛选语义委托 T13 `filterRecords`，不在此维护第二套比较器。
 * - 偏好里的旧布尔筛选值（N-01）显式丢弃并报告，不静默转换。
 * - 任何函数都不修改输入条件、偏好或记录。
 */
import {
  CORE_FIELD_CATALOG,
  type CompareOp,
  type FieldCatalog,
  type FieldDefinition,
} from "../../../core/fields";
import {
  createDefaultEnumCatalog,
  type EnumCatalog,
  type EnumOption,
} from "../../../core/enums";
import {
  filterRecords,
  type PipelineFilterCondition,
  type PipelineIssue,
  type PipelineRecord,
} from "../../../core/query/pipeline";
import {
  MAX_FILTER_PREFERENCES,
  type PreferenceFilterValue,
  type ViewFilterPreference,
} from "../../../core/prefs/schema";

export type TaskFilterValue = string | number | null | readonly (string | number)[];

export interface TaskFilterCondition {
  readonly fieldId: string;
  readonly operator: CompareOp;
  readonly value: TaskFilterValue;
}

export interface FilterContext {
  readonly registry?: FieldCatalog;
  readonly enums?: EnumCatalog;
}

export const MAX_TASK_FILTER_CONDITIONS = MAX_FILTER_PREFERENCES;

const DEFAULT_ENUMS: EnumCatalog = createDefaultEnumCatalog();

const DEFAULT_FILTER_CONTEXT: Required<FilterContext> = {
  registry: CORE_FIELD_CATALOG,
  enums: DEFAULT_ENUMS,
};

export interface ResolvedFilterContext {
  readonly registry: FieldCatalog;
  readonly enums: EnumCatalog;
}

export function resolveFilterContext(context: FilterContext = {}): ResolvedFilterContext {
  return {
    registry: context.registry ?? DEFAULT_FILTER_CONTEXT.registry,
    enums: context.enums ?? DEFAULT_FILTER_CONTEXT.enums,
  };
}

export const FILTER_OPERATOR_LABELS: Readonly<Record<CompareOp, string>> = Object.freeze({
  "=": "等于",
  "!=": "不等于",
  ">": "大于",
  ">=": "大于等于",
  "<": "小于",
  "<=": "小于等于",
  contains: "包含",
  in: "任一",
});

export function filterOperatorLabel(operator: CompareOp): string {
  return FILTER_OPERATOR_LABELS[operator] ?? String(operator);
}

export function filterOperatorsFor(def: FieldDefinition): readonly CompareOp[] {
  return def.operators;
}

/** 查询框可筛选字段：只取声明了 filter 能力的字段（含未来自定义字段）。 */
export function filterableFields(context: FilterContext = {}): readonly FieldDefinition[] {
  return resolveFilterContext(context).registry.fieldsFor("filter");
}

/** 偏好条目 -> 管线条件（不做校验；normalizeFilterPreferences 负责校验）。 */
export function toPipelineCondition(condition: TaskFilterCondition): PipelineFilterCondition {
  return {
    fieldId: condition.fieldId,
    operator: condition.operator,
    value: condition.value,
  };
}

export function toPipelineConditions(
  conditions: readonly TaskFilterCondition[],
): PipelineFilterCondition[] {
  return conditions.map((condition) => toPipelineCondition(condition));
}

export interface FilterNormalization {
  readonly conditions: TaskFilterCondition[];
  readonly dropped: number;
  readonly messages: readonly string[];
}

/**
 * 将偏好中的筛选条件归一为可执行的表格条件。
 * 无效字段/操作符/值逐条丢弃并报告；N-01 的布尔旧值显式丢弃。
 */
export function normalizeFilterPreferences(
  preferences: readonly ViewFilterPreference[] | readonly unknown[],
  context: FilterContext = {},
): FilterNormalization {
  const resolved = resolveFilterContext(context);
  const conditions: TaskFilterCondition[] = [];
  const messages: string[] = [];
  let dropped = 0;

  for (const raw of preferences) {
    if (!isRecord(raw)) {
      dropped += 1;
      messages.push("筛选条件格式不正确，已忽略。");
      continue;
    }
    if (typeof raw.value === "boolean") {
      dropped += 1;
      messages.push(`旧布尔筛选值不受支持，已忽略：${stringifyUnknown(raw.field ?? "")}`);
      continue;
    }
    if (typeof raw.field !== "string" || typeof raw.operator !== "string") {
      dropped += 1;
      messages.push("筛选条件缺少字段或操作符，已忽略。");
      continue;
    }
    if (conditions.length >= MAX_TASK_FILTER_CONDITIONS) {
      dropped += 1;
      messages.push(`最多保留 ${MAX_TASK_FILTER_CONDITIONS} 条筛选条件，超出部分已忽略。`);
      continue;
    }
    const candidate = {
      fieldId: raw.field,
      operator: raw.operator as CompareOp,
      value: raw.value as TaskFilterValue,
    };
    const issue = validateTaskFilterCondition(candidate, resolved);
    if (issue !== null) {
      dropped += 1;
      messages.push(`筛选条件已忽略：${issue.message}`);
      continue;
    }
    conditions.push(candidate);
  }
  return { conditions, dropped, messages };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 表格条件 -> 偏好存储条目（克隆数组，避免偏好对象共享可变状态）。 */
export function conditionsToPreferences(
  conditions: readonly TaskFilterCondition[],
): ViewFilterPreference[] {
  return conditions.map((condition) => ({
    field: condition.fieldId,
    operator: condition.operator,
    value: Array.isArray(condition.value) ? [...(condition.value as readonly (string | number)[])] : condition.value,
  }));
}

/** 供 UI 直接写入偏好时复用的值转换；外部字段名使用 preference 的 `field`。 */
export function preferenceValueFor(
  condition: TaskFilterCondition,
): PreferenceFilterValue {
  return Array.isArray(condition.value)
    ? [...(condition.value as readonly (string | number)[])]
    : condition.value;
}

/** 单字段可选项：枚举字段按目录顺序并追加在用未知/已删值；无枚举定义时由在用值兜底。 */
export function enumOptionsForField(
  fieldId: string,
  inUseValues: Iterable<unknown> = [],
  context: FilterContext = {},
): readonly EnumOption[] {
  const resolved = resolveFilterContext(context);
  const enumDef = resolved.enums.byField(fieldId);
  if (enumDef !== undefined) {
    return resolved.enums.options(enumDef.id, inUseValues);
  }
  return optionsFromInUse(inUseValues);
}

function optionsFromInUse(inUseValues: Iterable<unknown>): readonly EnumOption[] {
  const seen = new Set<string>();
  const options: EnumOption[] = [];
  for (const raw of inUseValues) {
    if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    options.push({ value: raw, label: raw, configured: false });
  }
  return Object.freeze(options);
}

/** 取某字段当前所有行里出现过的原始字符串值，用于枚举未知/已删值的选项补全。 */
export function inUseFieldValues(
  rows: readonly { readonly values?: Readonly<Record<string, unknown>> }[],
  fieldId: string,
): string[] {
  const values: string[] = [];
  for (const row of rows) {
    const raw = row.values?.[fieldId];
    if (typeof raw === "string" && raw.length > 0) {
      values.push(raw);
    }
  }
  return values;
}

function enumLabelFor(def: FieldDefinition, raw: string, enums: EnumCatalog): string {
  const enumDef = enums.byField(def.key);
  if (enumDef === undefined) {
    return raw;
  }
  return enums.getValue(enumDef.id, raw)?.label ?? raw;
}

function formatScalar(
  def: FieldDefinition,
  raw: string | number | null,
  context: ResolvedFilterContext,
): string {
  if (raw === null) {
    return "缺失";
  }
  if (def.type === "string" && typeof raw === "string") {
    return enumLabelFor(def, raw, context.enums);
  }
  return String(raw);
}

export function formatFilterValue(
  def: FieldDefinition,
  value: TaskFilterValue,
  context: FilterContext = {},
): string {
  const resolved = resolveFilterContext(context);
  if (isFilterArrayValue(value)) {
    if (value.length === 0) {
      return "（空列表）";
    }
    return value.map((item) => formatScalar(def, item, resolved)).join("、");
  }
  return formatScalar(def, value, resolved);
}

function isFilterArrayValue(value: TaskFilterValue): value is readonly (string | number)[] {
  return Array.isArray(value);
}

/** 可读条件文案，如 `状态 任一 进行中、阻塞`；未知字段保留 key 不抛错。 */
export function formatFilterCondition(
  condition: TaskFilterCondition,
  context: FilterContext = {},
): string {
  const resolved = resolveFilterContext(context);
  const def = resolved.registry.get(condition.fieldId);
  if (def === undefined) {
    const value = Array.isArray(condition.value)
      ? condition.value.join("、")
      : condition.value === null
        ? "缺失"
        : String(condition.value);
    return `${condition.fieldId} ${filterOperatorLabel(condition.operator)} ${value}`;
  }
  return `${def.label} ${filterOperatorLabel(condition.operator)} ${formatFilterValue(def, condition.value, resolved)}`;
}

/** 用 T13 管线校验一条条件；合法返回 null，否则返回首个 issue。 */
export function validateTaskFilterCondition(
  condition: TaskFilterCondition,
  context: FilterContext = {},
): PipelineIssue | null {
  const resolved = resolveFilterContext(context);
  try {
    const result = filterRecords([], [toPipelineCondition(condition)], resolved);
    return result.issues[0] ?? null;
  } catch {
    return {
      code: "INVALID_FILTER_VALUE",
      fieldId: condition.fieldId,
      message: "筛选条件无法校验",
    };
  }
}

export interface FilterInputParts {
  readonly raw?: string;
  readonly values?: readonly string[];
  readonly missing?: boolean;
}

export type FilterParseResult =
  | { readonly ok: true; readonly value: TaskFilterValue }
  | { readonly ok: false; readonly message: string };

function isDateText(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split("-").map((part) => Number(part));
  const date = new Date(`${value}T00:00:00`);
  return (
    Number.isFinite(year) &&
    Number.isFinite(month) &&
    Number.isFinite(day) &&
    !Number.isNaN(date.getTime()) &&
    date.getFullYear() === year &&
    date.getMonth() + 1 === month &&
    date.getDate() === day
  );
}

export function parseNumberInput(raw: string): number | null {
  const textValue = raw.trim();
  if (textValue.length === 0) {
    return null;
  }
  const value = Number(textValue);
  return Number.isFinite(value) ? value : null;
}

export function splitFilterList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 根据字段类型与操作符解析输入值：
 * - `=`/`!=` 支持 missing -> null；
 * - `in` 需要多值（`values` 或逗号/换行分隔的 `raw`）；
 * - 数字/日期按类型严格解析，非法时返回错误文案供 UI 显示。
 */
export function parseFilterInput(
  def: FieldDefinition,
  operator: CompareOp,
  input: FilterInputParts = {},
): FilterParseResult {
  if (!def.operators.includes(operator)) {
    return { ok: false, message: `字段“${def.label}”不支持操作符“${filterOperatorLabel(operator)}”` };
  }
  if ((operator === "=" || operator === "!=") && input.missing === true) {
    return { ok: true, value: null };
  }
  if (operator === "in") {
    const rawValues = input.values !== undefined ? [...input.values] : splitFilterList(input.raw ?? "");
    const cleaned = rawValues.map((item) => item.trim()).filter((item) => item.length > 0);
    if (cleaned.length === 0) {
      return { ok: false, message: "请输入至少一个筛选值" };
    }
    if (def.type === "number" || def.type === "number[]") {
      const numbers: number[] = [];
      for (const item of cleaned) {
        const parsed = parseNumberInput(item);
        if (parsed === null) {
          return { ok: false, message: `请输入有效数字：${item}` };
        }
        numbers.push(parsed);
      }
      return { ok: true, value: numbers };
    }
    if (def.type === "date") {
      for (const item of cleaned) {
        if (!isDateText(item)) {
          return { ok: false, message: `请输入合法日期（YYYY-MM-DD）：${item}` };
        }
      }
    }
    return { ok: true, value: cleaned };
  }
  const raw = input.raw ?? "";
  if (raw.trim().length === 0) {
    return { ok: false, message: "请输入筛选值" };
  }
  switch (def.type) {
    case "number":
    case "number[]": {
      const parsed = parseNumberInput(raw);
      return parsed === null
        ? { ok: false, message: `请输入有效数字：${raw}` }
        : { ok: true, value: parsed };
    }
    case "date": {
      const trimmed = raw.trim();
      return isDateText(trimmed)
        ? { ok: true, value: trimmed }
        : { ok: false, message: `请输入合法日期（YYYY-MM-DD）：${raw}` };
    }
    default:
      return { ok: true, value: raw };
  }
}

/** 表格行筛选：缺失 `values` 的旧行用其显示字段补齐，求值后保持输入行顺序。 */
export interface FilterFallbackFields {
  readonly title?: string;
  readonly status?: string;
  readonly priority?: string;
  readonly due?: string;
  readonly owner?: string;
  readonly start?: string;
  readonly repeat?: string;
  readonly depends_on?: readonly string[];
}

export type FilterableRow = PipelineRecord & FilterFallbackFields;

function fallbackValues(row: FilterableRow): Record<string, unknown> {
  return {
    status: row.status ?? "",
    priority: row.priority ?? "",
    due: row.due ?? "",
    owner: row.owner ?? "",
    start: row.start ?? "",
    repeat: row.repeat ?? "",
    ...(row.depends_on === undefined ? {} : { depends_on: row.depends_on }),
    ...(row.title === undefined ? {} : { title: row.title }),
  };
}

export function filterTableRows<R extends FilterableRow>(
  rows: readonly R[],
  conditions: readonly TaskFilterCondition[],
  context: FilterContext = {},
): { readonly rows: R[]; readonly issues: readonly PipelineIssue[] } {
  const resolved = resolveFilterContext(context);
  const adapted: R[] = rows.map((row) =>
    row.values === undefined ? ({ ...row, values: fallbackValues(row) }) : row,
  );
  const result = filterRecords(adapted, toPipelineConditions(conditions), resolved);
  return { rows: result.rows, issues: result.issues };
}

/** 搜索框独占的 `file.path contains` 条件判定。 */
export function isSearchCondition(condition: TaskFilterCondition): boolean {
  return (
    condition.fieldId === "file.path" &&
    condition.operator === "contains" &&
    typeof condition.value === "string"
  );
}

export function searchQueryOf(conditions: readonly TaskFilterCondition[]): string {
  const found = conditions.find((condition) => isSearchCondition(condition));
  return found !== undefined && typeof found.value === "string" ? found.value : "";
}

/** 把搜索词合并进统一条件列表：搜索框始终只对应一个路径包含条件。 */
export function setSearchCondition(
  conditions: readonly TaskFilterCondition[],
  query: string,
): TaskFilterCondition[] {
  const withoutSearch = conditions.filter((condition) => !isSearchCondition(condition));
  if (query === "") {
    return withoutSearch;
  }
  return [
    { fieldId: "file.path", operator: "contains", value: query },
    ...withoutSearch,
  ];
}

export function hasActiveFilters(conditions: readonly TaskFilterCondition[]): boolean {
  return conditions.length > 0;
}

export type TableEmptyKind = "no-tasks" | "no-match" | null;

export function tableEmptyKind(
  totalRows: number,
  visibleRows: number,
  conditions: readonly TaskFilterCondition[] = [],
): TableEmptyKind {
  if (totalRows === 0) {
    return "no-tasks";
  }
  if (visibleRows === 0) {
    return conditions.length > 0 ? "no-match" : null;
  }
  return null;
}
