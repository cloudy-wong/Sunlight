/**
 * T13 · 共享查询管线：`filter → sort → paginate`。
 *
 * 纯逻辑，不访问 Obsidian/文件系统/任务写入：
 * - 字段类型、运算符与能力来自 `FieldCatalog`（T10），新增字段/自定义 key 无需改本文件；
 * - 枚举顺序来自 `EnumCatalog`（T11），删除定义后的在用未知值仍可筛选/排序；
 * - 筛选条件为 AND 语义；空数组即清除条件；
 * - 排序缺值/非法值/未知枚举值恒在各桶末尾，不随方向翻转；同值按 path 升序兜底，保证稳定；
 * - 分页对空结果/越界页/末页删空安全夹取，并给出总数、总页数、1-based 范围与上下页能力。
 *
 * 值语义（均不修改记录或条件对象）：
 * - `null` 作为筛选值表示“缺值/空值”：`= null` 匹配缺失，`!= null` 匹配非空，`in [..., null]` 也包含缺失；
 * - 文本/枚举比较大小写不敏感；数字只做有限数值比较；日期只接受合法本地 `YYYY-MM-DD`；
 * - 列表字段的 `=`/`!=`/`contains` 为成员语义（`contains` 匹配任一列表元素）；
 * - `!=` 是 `=` 的逻辑否定（因此缺值/不可比值在 `!= 非空值` 时为真）；
 * - 范围比较遇到缺值、错误类型或非法日期为 false（不抛异常、不强制转换）；
 * - 未知字段/不支持的操作符/非法筛选值/未知排序字段不抛错：跳过该项并返回 issue，避免坏配置隐藏全部数据。
 */
import {
  CORE_FIELD_CATALOG,
  type CompareOp,
  type FieldCatalog,
  type FieldDefinition,
  type FieldType,
} from "../fields";
import {
  createDefaultEnumCatalog,
  type EnumCatalog,
  type EnumDefinition,
} from "../enums";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../prefs/schema";
import { isValidLocalDate } from "./evaluate";

export type PipelineSortDir = "asc" | "desc";

export type PipelineFilterValue = string | number | boolean | null | readonly (string | number)[];

/** 一条筛选条件：`fieldId` 来自字段注册表，`operator` 必须在该字段元数据的 operators 内。 */
export interface PipelineFilterCondition {
  readonly fieldId: string;
  readonly operator: CompareOp;
  readonly value: PipelineFilterValue;
}

export interface PipelineSortKey {
  readonly fieldId: string;
  readonly dir: PipelineSortDir;
}

/** 视图/卡片共用的最小记录形状；`values` 为 frontmatter 原始值（不预格式化）。 */
export interface PipelineRecord {
  readonly path: string;
  readonly values?: Readonly<Record<string, unknown>>;
  /** `file.mtime` 用；缺省/非法时该伪字段视为缺值。 */
  readonly mtimeMs?: number | null;
}

export interface QueryPipelineContext {
  readonly registry?: FieldCatalog;
  /** 省略时使用默认枚举目录；传入自定义目录可复用 T11 的增删/重排结果。 */
  readonly enums?: EnumCatalog;
}

export interface QueryPipelineOptions extends QueryPipelineContext {
  readonly filters?: readonly PipelineFilterCondition[];
  readonly sort?: readonly PipelineSortKey[];
  /** 1-based 页码；缺省或非法为 1，超过总页数时夹取到末页。 */
  readonly page?: number;
  /** 每页条数；范围 1–1000，非法缺省为 200。 */
  readonly pageSize?: number;
}

export type PipelineIssueCode =
  | "UNKNOWN_FIELD"
  | "UNSUPPORTED_OPERATOR"
  | "INVALID_FILTER_VALUE"
  | "FIELD_NOT_FILTERABLE"
  | "UNKNOWN_SORT_FIELD"
  | "FIELD_NOT_SORTABLE"
  | "INVALID_PAGE"
  | "INVALID_PAGE_SIZE";

export interface PipelineIssue {
  readonly code: PipelineIssueCode;
  readonly fieldId?: string;
  /** 在 filters 或 sort 中的下标；分页/无位置信息时省略。 */
  readonly index?: number;
  readonly message: string;
}

export interface PageInfo {
  /** 1-based 实际页；越界时夹取后的页。 */
  readonly page: number;
  /** 调用方请求的原始页（仅在通过合法性归一后）。 */
  readonly requestedPage: number;
  readonly pageSize: number;
  /** 进入分页前的条数（= 筛选后的条数）。 */
  readonly totalItems: number;
  /** 至少为 1（空结果也保持有效页）。 */
  readonly totalPages: number;
  /** 0-based 半开切片 [startIndex, endIndex)。 */
  readonly startIndex: number;
  readonly endIndex: number;
  /** 1-based 含首尾的展示范围；空结果为 0–0。 */
  readonly startOffset: number;
  readonly endOffset: number;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
  /** 请求页超过总页数而被夹取。 */
  readonly clamped: boolean;
}

export interface PaginatedRecords<R> {
  readonly rows: R[];
  readonly pageInfo: PageInfo;
  readonly issues: PipelineIssue[];
}

export interface FilteredRecords<R> {
  readonly rows: R[];
  readonly issues: PipelineIssue[];
}

export interface SortedRecords<R> {
  readonly rows: R[];
  readonly issues: PipelineIssue[];
}

export interface PipelineResult<R> {
  readonly rows: R[];
  readonly inputCount: number;
  readonly matchedCount: number;
  readonly pageInfo: PageInfo;
  readonly issues: readonly PipelineIssue[];
}

const DEFAULT_ENUMS: EnumCatalog = createDefaultEnumCatalog();
const TEXT_COLLATOR = new Intl.Collator("zh-Hans-CN", { sensitivity: "base" });
const VALID_OPERATORS: ReadonlySet<string> = new Set(["=", "!=", ">", ">=", "<", "<=", "contains", "in"]);
const VALID_FIELD_TYPES: ReadonlySet<string> = new Set(["string", "number", "date", "string[]", "number[]"]);

export const PIPELINE_DEFAULT_PAGE_SIZE = DEFAULT_PAGE_SIZE;
export const PIPELINE_MAX_PAGE_SIZE = MAX_PAGE_SIZE;

function compareText(left: string, right: string): number {
  return TEXT_COLLATOR.compare(left, right);
}

function lowerText(value: string): string {
  return value.toLowerCase();
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 文本标量：数字/布尔按显示文本参与文本比较；空串/数组/对象视为不可用。 */
function textScalar(value: unknown): string | null {
  if (typeof value === "string") {
    return value === "" ? null : value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function validDateScalar(value: unknown): string | null {
  return typeof value === "string" && isValidLocalDate(value) ? value : null;
}

/** 字符串列表归一：标量按单项兼容；只保留可显示的标量元素，空元素忽略。 */
function stringListItems(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value];
  const out: string[] = [];
  for (const item of raw) {
    const text = textScalar(item);
    if (text !== null) {
      out.push(text);
    }
  }
  return out;
}

function numberListItems(value: unknown): number[] {
  const raw = Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value];
  const out: number[] = [];
  for (const item of raw) {
    const number = finiteNumber(item);
    if (number !== null) {
      out.push(number);
    }
  }
  return out;
}

function fileValueFor(field: string, row: PipelineRecord): unknown {
  if (field === "file.path") {
    return row.path;
  }
  if (field === "file.name") {
    const name = row.path.split("/").pop() ?? row.path;
    return name.replace(/\.md$/i, "");
  }
  if (field === "file.folder") {
    const segments = row.path.split("/");
    return segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  }
  if (field === "file.mtime") {
    return finiteNumber(row.mtimeMs);
  }
  return undefined;
}

function rawValueOf(row: PipelineRecord, fieldId: string): unknown {
  if (fieldId.startsWith("file.")) {
    return fileValueFor(fieldId, row);
  }
  const values = row.values;
  if (values === undefined || values === null || !Object.prototype.hasOwnProperty.call(values, fieldId)) {
    return undefined;
  }
  return values[fieldId];
}

/** 结构性缺值判断（错误类型值不算缺失，只是不可比较）。 */
function isStructurallyMissing(fieldType: FieldType, raw: unknown): boolean {
  switch (fieldType) {
    case "string":
      return raw === undefined || raw === null || raw === "";
    case "number":
    case "date":
      return raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && raw.length === 0);
    case "string[]":
      return stringListItems(raw).length === 0;
    case "number[]":
      return numberListItems(raw).length === 0;
  }
}

/** 等值/成员（`=`）语义；`target === null` 精确表示空值，其余情况按字段类型严格比较。 */
function equalsTarget(def: FieldDefinition, raw: unknown, target: Exclude<PipelineFilterValue, readonly unknown[]>): boolean {
  if (target === null) {
    return isStructurallyMissing(def.type, raw);
  }
  switch (def.type) {
    case "string": {
      const text = textScalar(raw);
      return text !== null && lowerText(text) === lowerText(String(target));
    }
    case "number": {
      const number = finiteNumber(raw);
      return number !== null && typeof target === "number" && number === target;
    }
    case "date": {
      const date = validDateScalar(raw);
      return date !== null && typeof target === "string" && date === target;
    }
    case "string[]": {
      const wanted = lowerText(String(target));
      return stringListItems(raw).some((item) => lowerText(item) === wanted);
    }
    case "number[]": {
      if (typeof target !== "number") {
        return false;
      }
      return numberListItems(raw).some((item) => item === target);
    }
  }
}

function rangeTargetValid(def: FieldDefinition, target: PipelineFilterValue): boolean {
  if (target === null || Array.isArray(target)) {
    return false;
  }
  switch (def.type) {
    case "string":
      return typeof target === "string";
    case "number":
      return typeof target === "number" && Number.isFinite(target);
    case "date":
      return typeof target === "string" && isValidLocalDate(target);
    default:
      return false;
  }
}

function inTargetValid(def: FieldDefinition, item: string | number): boolean {
  switch (def.type) {
    case "string":
    case "string[]":
      return typeof item === "string";
    case "number":
    case "number[]":
      return typeof item === "number" && Number.isFinite(item);
    case "date":
      return typeof item === "string" && isValidLocalDate(item);
  }
}

function validateConditionValue(
  def: FieldDefinition,
  operator: CompareOp,
  value: PipelineFilterValue,
): string | null {
  if (operator === "in") {
    if (!Array.isArray(value)) {
      return `操作符 \`in\` 需要列表值`;
    }
    for (const item of value) {
      if (item === null) {
        continue;
      }
      if (Array.isArray(item) || typeof item === "boolean" || !inTargetValid(def, item)) {
        return `\`in\` 列表项与字段类型 ${def.type} 不符`;
      }
    }
    return null;
  }
  if (operator === "=" || operator === "!=") {
    if (value === null) {
      return null;
    }
    if (Array.isArray(value) || typeof value === "boolean") {
      return `字段类型 ${def.type} 不接受该筛选值`;
    }
    switch (def.type) {
      case "string":
      case "string[]":
        return typeof value === "string" ? null : `字段类型 ${def.type} 需要文本筛选值`;
      case "number":
      case "number[]":
        return typeof value === "number" && Number.isFinite(value) ? null : `字段类型 ${def.type} 需要数字筛选值`;
      case "date":
        return typeof value === "string" && isValidLocalDate(value) ? null : `字段类型 date 需要合法的 YYYY-MM-DD 值`;
    }
  }
  if (operator === "contains") {
    if (def.type === "string" || def.type === "string[]") {
      return typeof value === "string" ? null : `字段类型 ${def.type} 的 contains 需要文本值`;
    }
    return `字段类型 ${def.type} 不支持 contains`;
  }
  if (!rangeTargetValid(def, value)) {
    return `范围比较的值与字段类型 ${def.type} 不符或不是合法日期/数字`;
  }
  return null;
}

function matchesCompiledCondition(def: FieldDefinition, operator: CompareOp, value: PipelineFilterValue, row: PipelineRecord): boolean {
  const raw = rawValueOf(row, def.key);
  if (operator === "=") {
    return equalsTarget(def, raw, value as Exclude<PipelineFilterValue, readonly unknown[]>);
  }
  if (operator === "!=") {
    return !equalsTarget(def, raw, value as Exclude<PipelineFilterValue, readonly unknown[]>);
  }
  if (operator === "in") {
    const items = Array.isArray(value) ? value : [];
    if (items.some((item) => item === null) && isStructurallyMissing(def.type, raw)) {
      return true;
    }
    return items.some((item) => {
      if (item === null) {
        return false;
      }
      return equalsTarget(def, raw, item);
    });
  }
  if (operator === "contains") {
    const wanted = lowerText(String(value));
    if (def.type === "string[]") {
      return stringListItems(raw).some((item) => lowerText(item) === wanted);
    }
    const text = textScalar(raw);
    return text !== null && lowerText(text).includes(wanted);
  }
  // 范围比较：缺值/非法值/不可比较一律 false。
  if (def.type === "string") {
    const text = textScalar(raw);
    if (text === null || typeof value !== "string") {
      return false;
    }
    const order = compareText(text, value);
    return applyRange(operator, order);
  }
  if (def.type === "number") {
    const number = finiteNumber(raw);
    if (number === null || typeof value !== "number") {
      return false;
    }
    return applyRange(operator, number < value ? -1 : number > value ? 1 : 0);
  }
  if (def.type === "date") {
    const date = validDateScalar(raw);
    if (date === null || typeof value !== "string") {
      return false;
    }
    return applyRange(operator, date < value ? -1 : date > value ? 1 : 0);
  }
  return false;
}

function applyRange(operator: CompareOp, order: number): boolean {
  switch (operator) {
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    default:
      return false;
  }
}

interface CompiledFilter {
  readonly def: FieldDefinition;
  readonly operator: CompareOp;
  readonly value: PipelineFilterValue;
}

function compileFilters(
  filters: readonly PipelineFilterCondition[],
  registry: FieldCatalog,
): { compiled: CompiledFilter[]; issues: PipelineIssue[] } {
  const compiled: CompiledFilter[] = [];
  const issues: PipelineIssue[] = [];
  filters.forEach((condition, index) => {
    const fieldId = typeof condition.fieldId === "string" ? condition.fieldId : String(condition.fieldId);
    const def = typeof condition.fieldId === "string" ? registry.get(condition.fieldId) : undefined;
    if (def === undefined) {
      issues.push({ code: "UNKNOWN_FIELD", fieldId, index, message: `未知筛选字段：${fieldId}` });
      return;
    }
    if (def.capabilities.filter !== true) {
      issues.push({ code: "FIELD_NOT_FILTERABLE", fieldId, index, message: `字段 ${fieldId} 未声明可筛选能力` });
      return;
    }
    const operator = condition.operator;
    if (typeof operator !== "string" || !VALID_OPERATORS.has(operator) || !def.operators.includes(operator)) {
      issues.push({
        code: "UNSUPPORTED_OPERATOR",
        fieldId,
        index,
        message: `字段 ${fieldId}(${def.type}) 不支持操作符 ${String(operator)}`,
      });
      return;
    }
    const valueError = validateConditionValue(def, operator, condition.value);
    if (valueError !== null) {
      issues.push({ code: "INVALID_FILTER_VALUE", fieldId, index, message: `${fieldId}：${valueError}` });
      return;
    }
    compiled.push({ def, operator, value: condition.value });
  });
  return { compiled, issues };
}

/** 纯筛选：AND；无效条件跳过并带 issue；不修改输入行。 */
export function filterRecords<R extends PipelineRecord>(
  rows: readonly R[],
  filters: readonly PipelineFilterCondition[] = [],
  context: QueryPipelineContext = {},
): FilteredRecords<R> {
  const registry = context.registry ?? CORE_FIELD_CATALOG;
  const { compiled, issues } = compileFilters(filters, registry);
  if (compiled.length === 0) {
    return { rows: rows.slice(), issues };
  }
  const out: R[] = [];
  for (const row of rows) {
    let matched = true;
    for (const condition of compiled) {
      if (!matchesCompiledCondition(condition.def, condition.operator, condition.value, row)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      out.push(row);
    }
  }
  return { rows: out, issues };
}

type SortCell =
  | { readonly bucket: 0; readonly kind: "number"; readonly value: number }
  | { readonly bucket: 0; readonly kind: "text"; readonly value: string }
  | { readonly bucket: 0; readonly kind: "date"; readonly value: string }
  | { readonly bucket: 0; readonly kind: "enum"; readonly rank: number }
  | { readonly bucket: 0; readonly kind: "text-list"; readonly value: readonly string[] }
  | { readonly bucket: 0; readonly kind: "number-list"; readonly value: readonly number[] }
  | { readonly bucket: 1; readonly kind: "unknown-enum"; readonly value: string }
  | { readonly bucket: 2; readonly kind: "missing" };

interface CompiledSortKey {
  readonly dir: PipelineSortDir;
  readonly enumDef: EnumDefinition | undefined;
}

const MISSING_CELL: SortCell = { bucket: 2, kind: "missing" };

function enumSortCell(enumDef: EnumDefinition, raw: unknown): SortCell {
  if (isStructurallyMissing("string", raw)) {
    return MISSING_CELL;
  }
  if (!isPrimitive(raw)) {
    return MISSING_CELL;
  }
  const text = textScalar(raw);
  if (text === null) {
    return MISSING_CELL;
  }
  const rank = enumDef.values.findIndex((item) => item.value === text);
  if (rank >= 0) {
    return { bucket: 0, kind: "enum", rank };
  }
  return { bucket: 1, kind: "unknown-enum", value: text };
}

function sortCellFor(def: FieldDefinition, raw: unknown, enumDef: EnumDefinition | undefined): SortCell {
  if (enumDef !== undefined) {
    return enumSortCell(enumDef, raw);
  }
  switch (def.type) {
    case "number": {
      const number = finiteNumber(raw);
      return number === null ? MISSING_CELL : { bucket: 0, kind: "number", value: number };
    }
    case "date": {
      const date = validDateScalar(raw);
      return date === null ? MISSING_CELL : { bucket: 0, kind: "date", value: date };
    }
    case "string": {
      const text = textScalar(raw);
      return text === null ? MISSING_CELL : { bucket: 0, kind: "text", value: text };
    }
    case "string[]": {
      const items = stringListItems(raw);
      return items.length === 0 ? MISSING_CELL : { bucket: 0, kind: "text-list", value: items };
    }
    case "number[]": {
      const items = numberListItems(raw);
      return items.length === 0 ? MISSING_CELL : { bucket: 0, kind: "number-list", value: items };
    }
  }
}

function compareCell(left: SortCell, right: SortCell, dir: PipelineSortDir): number {
  if (left.bucket !== right.bucket) {
    // 桶序不随方向翻转：配置值 → 未知枚举值 → 缺值/非法值。
    return left.bucket - right.bucket;
  }
  if (left.bucket === 2 || right.bucket === 2) {
    return 0;
  }
  if (left.bucket === 1 && right.bucket === 1 && left.kind === "unknown-enum" && right.kind === "unknown-enum") {
    return applyDir(compareText(left.value, right.value), dir);
  }
  if (left.bucket !== 0 || right.bucket !== 0) {
    return 0;
  }
  if (left.kind === "enum" && right.kind === "enum") {
    return applyDir(left.rank - right.rank, dir);
  }
  if (left.kind === "number" && right.kind === "number") {
    return applyDir(left.value - right.value, dir);
  }
  if (left.kind === "date" && right.kind === "date") {
    return applyDir(left.value < right.value ? -1 : left.value > right.value ? 1 : 0, dir);
  }
  if (left.kind === "text" && right.kind === "text") {
    return applyDir(compareText(left.value, right.value), dir);
  }
  if (left.kind === "text-list" && right.kind === "text-list") {
    const limit = Math.min(left.value.length, right.value.length);
    for (let index = 0; index < limit; index += 1) {
      const diff = compareText(left.value[index] as string, right.value[index] as string);
      if (diff !== 0) {
        return applyDir(diff, dir);
      }
    }
    return applyDir(left.value.length - right.value.length, dir);
  }
  if (left.kind === "number-list" && right.kind === "number-list") {
    const limit = Math.min(left.value.length, right.value.length);
    for (let index = 0; index < limit; index += 1) {
      const diff = (left.value[index] as number) - (right.value[index] as number);
      if (diff !== 0) {
        return applyDir(diff, dir);
      }
    }
    return applyDir(left.value.length - right.value.length, dir);
  }
  return 0;
}

function applyDir(value: number, dir: PipelineSortDir): number {
  return dir === "desc" ? -value : value;
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

interface SortEntry<R> {
  readonly row: R;
  readonly path: string;
  readonly originalIndex: number;
  readonly cells: readonly SortCell[];
}

/** 纯排序：多键、缺值/非法值/未知枚举值排后，同值按 path 升序稳定；无有效排序键时按 path 升序。 */
export function sortRecords<R extends PipelineRecord>(
  rows: readonly R[],
  sort: readonly PipelineSortKey[] = [],
  context: QueryPipelineContext = {},
): SortedRecords<R> {
  const registry = context.registry ?? CORE_FIELD_CATALOG;
  const enums = context.enums ?? DEFAULT_ENUMS;
  const issues: PipelineIssue[] = [];
  const definitions: FieldDefinition[] = [];
  const keys: CompiledSortKey[] = [];
  sort.forEach((key, index) => {
    const fieldId = typeof key.fieldId === "string" ? key.fieldId : String(key.fieldId);
    const def = typeof key.fieldId === "string" ? registry.get(key.fieldId) : undefined;
    if (def === undefined) {
      issues.push({ code: "UNKNOWN_SORT_FIELD", fieldId, index, message: `未知排序字段：${fieldId}` });
      return;
    }
    if (def.capabilities.sort !== true) {
      issues.push({ code: "FIELD_NOT_SORTABLE", fieldId, index, message: `字段 ${fieldId} 未声明可排序能力` });
      return;
    }
    const dir: PipelineSortDir = key.dir === "desc" ? "desc" : "asc";
    definitions.push(def);
    keys.push({ dir, enumDef: enums.byField(fieldId) });
  });
  if (keys.length === 0) {
    const sorted = rows.map((row, originalIndex) => ({ row, path: row.path, originalIndex }))
      .sort((left, right) => comparePaths(left.path, right.path) || left.originalIndex - right.originalIndex)
      .map((entry) => entry.row);
    return { rows: sorted, issues };
  }
  const entries: SortEntry<R>[] = rows.map((row, originalIndex) => {
    const cells = keys.map((key, index) => {
      const def = definitions[index] as FieldDefinition;
      return sortCellFor(def, rawValueOf(row, def.key), key.enumDef);
    });
    return { row, path: row.path, originalIndex, cells };
  });
  entries.sort((left, right) => {
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as CompiledSortKey;
      const diff = compareCell(left.cells[index] as SortCell, right.cells[index] as SortCell, key.dir);
      if (diff !== 0) {
        return diff;
      }
    }
    return comparePaths(left.path, right.path) || left.originalIndex - right.originalIndex;
  });
  return { rows: entries.map((entry) => entry.row), issues };
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  code: "INVALID_PAGE" | "INVALID_PAGE_SIZE",
  label: string,
  issues: PipelineIssue[],
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    issues.push({ code, message: `${label} 必须是 ${min}–${max} 的整数，收到 ${String(value)}，已回退为 ${fallback}` });
    return fallback;
  }
  return value;
}

/** 纯分页：页码越界夹取、非法页/页容量回退并带 issue；返回总数、总页数、范围与上下页信息。 */
export function paginateRecords<R>(
  rows: readonly R[],
  page: number = 1,
  pageSize: number = PIPELINE_DEFAULT_PAGE_SIZE,
): PaginatedRecords<R> {
  const issues: PipelineIssue[] = [];
  const requestedPage = normalizePositiveInteger(page, 1, 1, Number.MAX_SAFE_INTEGER, "INVALID_PAGE", "页码", issues);
  const size = normalizePositiveInteger(
    pageSize,
    PIPELINE_DEFAULT_PAGE_SIZE,
    1,
    PIPELINE_MAX_PAGE_SIZE,
    "INVALID_PAGE_SIZE",
    "页容量",
    issues,
  );
  const totalItems = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / size));
  const actualPage = totalItems === 0 ? 1 : Math.min(requestedPage, totalPages);
  const startIndex = (actualPage - 1) * size;
  const endIndex = Math.min(startIndex + size, totalItems);
  const empty = totalItems === 0;
  const pageInfo: PageInfo = {
    page: actualPage,
    requestedPage,
    pageSize: size,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
    startOffset: empty ? 0 : startIndex + 1,
    endOffset: empty ? 0 : endIndex,
    hasPrevious: actualPage > 1,
    hasNext: actualPage < totalPages,
    clamped: requestedPage !== actualPage,
  };
  return { rows: rows.slice(startIndex, endIndex), pageInfo, issues };
}

/** 完整管线：filter（AND）→ sort（多键稳定）→ paginate（夹取）。 */
export function runQueryPipeline<R extends PipelineRecord>(
  rows: readonly R[],
  options: QueryPipelineOptions = {},
): PipelineResult<R> {
  const context: QueryPipelineContext = {
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.enums === undefined ? {} : { enums: options.enums }),
  };
  const filtered = filterRecords(rows, options.filters ?? [], context);
  const sorted = sortRecords(filtered.rows, options.sort ?? [], context);
  const paged = paginateRecords(sorted.rows, options.page ?? 1, options.pageSize ?? PIPELINE_DEFAULT_PAGE_SIZE);
  return {
    rows: paged.rows,
    inputCount: rows.length,
    matchedCount: filtered.rows.length,
    pageInfo: paged.pageInfo,
    issues: [...filtered.issues, ...sorted.issues, ...paged.issues],
  };
}
