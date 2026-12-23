/**
 * T12 · 偏好格式归一化与旧 schema 迁移（纯函数，不接触任务数据/存储）。
 *
 * 规则：
 *  - 旧格式（无 `schemaVersion` 或 `schemaVersion: 0`）升级为当前 schema；重复执行幂等；
 *  - 当前 schema 的缺字段/坏值逐项回退为安全默认，并报告 issue，保留其余有效偏好；
 *  - 未来版本/非法版本/非对象根不猜测结构：返回默认偏好并标记 `locked`（只读），
 *    由适配器保留原始内容，重置/恢复只能走显式路径。
 */
import {
  CORE_FIELD_CATALOG,
  FIELD_TYPE_VALUES,
  validateFieldKey,
  type CompareOp,
  type FieldType,
} from "../fields";
import {
  EnumCatalog,
  isEnumSymbolMode,
  type EnumCatalogSnapshot,
} from "../enums";
import {
  DEFAULT_PAGE_SIZE,
  MAX_COLUMN_ID_LENGTH,
  MAX_COLUMN_PREFERENCES,
  MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH,
  MAX_CUSTOM_FIELD_LABEL_LENGTH,
  MAX_CUSTOM_FIELD_PREFERENCES,
  MAX_FIELD_REF_LENGTH,
  MAX_FILTER_PREFERENCES,
  MAX_FILTER_VALUE_ITEMS,
  MAX_FILTER_VALUE_LENGTH,
  MAX_PAGE_SIZE,
  MAX_PREFERENCE_VIEWS,
  MAX_VIEW_ID_LENGTH,
  MAX_VIEW_MODE_LENGTH,
  PREFERENCE_SCHEMA_VERSION,
  createDefaultPreferences,
  createDefaultViewPreferences,
  deepFreeze,
  type CustomFieldPreference,
  type PreferenceFilterValue,
  type PreferenceSort,
  type PreferenceSortDirection,
  type SunlightPreferences,
  type ViewFilterPreference,
  type ViewPreferences,
} from "./schema";

export type PreferenceIssueCode =
  | "INVALID_JSON"
  | "INVALID_ROOT"
  | "FUTURE_SCHEMA_VERSION"
  | "INVALID_SCHEMA_VERSION"
  | "MISSING_FIELD"
  | "UNKNOWN_FIELD"
  | "INVALID_VIEWS"
  | "INVALID_VIEW_ID"
  | "TOO_MANY_VIEWS"
  | "INVALID_VIEW"
  | "INVALID_VIEW_MODE"
  | "INVALID_COLUMN_LIST"
  | "INVALID_COLUMN_ID"
  | "DUPLICATE_COLUMN"
  | "TOO_MANY_COLUMNS"
  | "INVALID_SORT"
  | "INVALID_SORT_FIELD"
  | "INVALID_SORT_DIRECTION"
  | "INVALID_FILTERS"
  | "INVALID_FILTER"
  | "INVALID_FILTER_FIELD"
  | "INVALID_FILTER_OPERATOR"
  | "INVALID_FILTER_VALUE"
  | "TOO_MANY_FILTERS"
  | "INVALID_PAGE_SIZE"
  | "INVALID_ENUMS"
  | "INVALID_CUSTOM_FIELDS"
  | "INVALID_CUSTOM_FIELD"
  | "INVALID_CUSTOM_FIELD_KEY"
  | "INVALID_CUSTOM_FIELD_LABEL"
  | "INVALID_CUSTOM_FIELD_TYPE"
  | "INVALID_CUSTOM_FIELD_DESCRIPTION"
  | "DUPLICATE_CUSTOM_FIELD"
  | "TOO_MANY_CUSTOM_FIELDS"
  | "INVALID_SYMBOL_MODE";

export interface PreferenceIssue {
  readonly code: PreferenceIssueCode;
  readonly path: string;
  readonly message: string;
}

export interface PreferenceMigrationResult {
  readonly prefs: SunlightPreferences;
  /** 0 = 旧版扁平 schema，1 = 当前 schema，>1 = 未来版本，null = 无法识别。 */
  readonly sourceVersion: number | null;
  readonly migrated: boolean;
  /** true = 结构/版本不受信，调用方不得把它覆盖回硬盘（除非用户确认重置）。 */
  readonly locked: boolean;
  readonly issues: readonly PreferenceIssue[];
}

class IssueCollector {
  private readonly entries: PreferenceIssue[] = [];

  add(code: PreferenceIssueCode, path: string, message: string): void {
    this.entries.push(Object.freeze({ code, path, message }));
  }

  has(code: PreferenceIssueCode): boolean {
    return this.entries.some((issue) => issue.code === code);
  }

  freeze(): readonly PreferenceIssue[] {
    return Object.freeze([...this.entries]);
  }
}

const FIELD_TYPE_SET: ReadonlySet<string> = new Set<string>(FIELD_TYPE_VALUES);
const FILTER_OPERATOR_SET: ReadonlySet<string> = new Set<string>([
  "=",
  "!=",
  ">",
  ">=",
  "<",
  "<=",
  "contains",
  "in",
]);
const VIEW_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MODE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const CONTROL_RE = /\p{Cc}/u;
const WHITESPACE_RE = /\s/;
const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const CURRENT_ROOT_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "views", "enums", "customFields"]);
const VIEW_KEYS: ReadonlySet<string> = new Set(["mode", "columnOrder", "hiddenColumns", "sort", "filters", "pageSize"]);
const SORT_KEYS: ReadonlySet<string> = new Set(["field", "dir"]);
const FILTER_KEYS: ReadonlySet<string> = new Set(["field", "operator", "value"]);
const LEGACY_FILTER_KEYS: ReadonlySet<string> = new Set(["field", "operator", "op", "value"]);
const CUSTOM_FIELD_KEYS: ReadonlySet<string> = new Set(["key", "label", "type", "description"]);
const LEGACY_ROOT_KEYS: ReadonlySet<string> = new Set([
  "version",
  "mode",
  "columnOrder",
  "hiddenColumns",
  "sort",
  "filters",
  "pageSize",
  "enums",
  "symbols",
  "customFields",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportUnknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string, issues: IssueCollector): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.add("UNKNOWN_FIELD", `${path}.${key}`, `未知字段：${key}`);
    }
  }
}

function isValidViewId(value: string): boolean {
  return (
    value.length <= MAX_VIEW_ID_LENGTH &&
    VIEW_ID_PATTERN.test(value) &&
    !RESERVED_OBJECT_KEYS.has(value)
  );
}

function isValidMode(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_VIEW_MODE_LENGTH && MODE_PATTERN.test(value);
}

/** 列 id / 排序字段 / 筛选字段都允许 `file.name` 等含点或 Unicode 的动态标识。 */
function isValidReference(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !CONTROL_RE.test(value) &&
    !WHITESPACE_RE.test(value)
  );
}

function normalizeIdList(raw: unknown, path: string, issues: IssueCollector): readonly string[] {
  if (!Array.isArray(raw)) {
    issues.add("INVALID_COLUMN_LIST", path, "列 id 列表必须是数组");
    return Object.freeze([]);
  }
  if (raw.length > MAX_COLUMN_PREFERENCES) {
    issues.add("TOO_MANY_COLUMNS", path, `列数量超过上限 ${MAX_COLUMN_PREFERENCES}，多余项已忽略`);
  }
  const limit = Math.min(raw.length, MAX_COLUMN_PREFERENCES);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < limit; index++) {
    const item: unknown = raw[index];
    if (!isValidReference(item, MAX_COLUMN_ID_LENGTH)) {
      issues.add("INVALID_COLUMN_ID", `${path}[${index}]`, "列 id 必须是非空、无空白/控制符的稳定标识");
      continue;
    }
    if (seen.has(item)) {
      issues.add("DUPLICATE_COLUMN", `${path}[${index}]`, `列 id 重复：${item}`);
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function normalizeSort(raw: unknown, path: string, issues: IssueCollector): PreferenceSort | null {
  if (raw === null) {
    return null;
  }
  if (!isRecord(raw)) {
    issues.add("INVALID_SORT", path, "排序偏好必须是对象或 null");
    return null;
  }
  reportUnknownKeys(raw, SORT_KEYS, path, issues);
  if (!isValidReference(raw.field, MAX_FIELD_REF_LENGTH)) {
    issues.add("INVALID_SORT_FIELD", `${path}.field`, "排序字段必须是非空、无空白/控制符的字段标识");
    return null;
  }
  let dir: PreferenceSortDirection = "asc";
  if (raw.dir === "asc" || raw.dir === "desc") {
    dir = raw.dir;
  } else if (raw.dir === undefined) {
    issues.add("MISSING_FIELD", `${path}.dir`, "排序缺少方向，回退为 asc");
  } else {
    issues.add("INVALID_SORT_DIRECTION", `${path}.dir`, "排序方向只接受 asc/desc，回退为 asc");
  }
  return Object.freeze({ field: raw.field, dir });
}

function normalizeFilterValue(raw: unknown, path: string, issues: IssueCollector): PreferenceFilterValue | undefined {
  if (raw === undefined) {
    issues.add("INVALID_FILTER_VALUE", path, "筛选值不能为 undefined");
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw === "string") {
    if (raw.length > MAX_FILTER_VALUE_LENGTH || CONTROL_RE.test(raw)) {
      issues.add("INVALID_FILTER_VALUE", path, `筛选文本过长或含控制符（上限 ${MAX_FILTER_VALUE_LENGTH}）`);
      return undefined;
    }
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      issues.add("INVALID_FILTER_VALUE", path, "筛选数字必须是有限数");
      return undefined;
    }
    return raw;
  }
  if (typeof raw === "boolean") {
    return raw;
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_FILTER_VALUE_ITEMS) {
      issues.add("INVALID_FILTER_VALUE", path, `筛选值列表超过上限 ${MAX_FILTER_VALUE_ITEMS}`);
      return undefined;
    }
    let kind: "string" | "number" | null = null;
    const out: (string | number)[] = [];
    for (let index = 0; index < raw.length; index++) {
      const item: unknown = raw[index];
      if (typeof item === "string") {
        if (kind === "number" || item.length > MAX_FILTER_VALUE_LENGTH || CONTROL_RE.test(item)) {
          issues.add("INVALID_FILTER_VALUE", `${path}[${index}]`, "筛选值列表必须是同类型、长度受限且无控制符的文本/数字");
          return undefined;
        }
        kind = "string";
        out.push(item);
      } else if (typeof item === "number") {
        if (kind === "string" || !Number.isFinite(item)) {
          issues.add("INVALID_FILTER_VALUE", `${path}[${index}]`, "筛选值列表必须是同类型且有限的数字/文本");
          return undefined;
        }
        kind = "number";
        out.push(item);
      } else {
        issues.add("INVALID_FILTER_VALUE", `${path}[${index}]`, "筛选值列表项只能是字符串或数字");
        return undefined;
      }
    }
    return Object.freeze(out);
  }
  issues.add("INVALID_FILTER_VALUE", path, "筛选值只能是文本/数字/布尔/null 或同类型数组");
  return undefined;
}

function normalizeFilters(
  raw: unknown,
  path: string,
  issues: IssueCollector,
  allowOpAlias: boolean,
): readonly ViewFilterPreference[] {
  if (!Array.isArray(raw)) {
    issues.add("INVALID_FILTERS", path, "筛选偏好必须是条件数组");
    return Object.freeze([]);
  }
  if (raw.length > MAX_FILTER_PREFERENCES) {
    issues.add("TOO_MANY_FILTERS", path, `筛选条件超过上限 ${MAX_FILTER_PREFERENCES}，多余项已忽略`);
  }
  const limit = Math.min(raw.length, MAX_FILTER_PREFERENCES);
  const out: ViewFilterPreference[] = [];
  const allowedKeys = allowOpAlias ? LEGACY_FILTER_KEYS : FILTER_KEYS;
  for (let index = 0; index < limit; index++) {
    const itemPath = `${path}[${index}]`;
    const item: unknown = raw[index];
    if (!isRecord(item)) {
      issues.add("INVALID_FILTER", itemPath, "筛选条件必须是对象");
      continue;
    }
    reportUnknownKeys(item, allowedKeys, itemPath, issues);
    if (!isValidReference(item.field, MAX_FIELD_REF_LENGTH)) {
      issues.add("INVALID_FILTER_FIELD", `${itemPath}.field`, "筛选字段必须是非空、无空白/控制符的字段标识");
      continue;
    }
    const operatorRaw = hasOwn(item, "operator")
      ? item.operator
      : allowOpAlias && hasOwn(item, "op")
        ? item.op
        : undefined;
    if (typeof operatorRaw !== "string" || !FILTER_OPERATOR_SET.has(operatorRaw)) {
      issues.add("INVALID_FILTER_OPERATOR", `${itemPath}.operator`, `不支持的筛选操作符：${String(operatorRaw)}`);
      continue;
    }
    if (!hasOwn(item, "value")) {
      issues.add("INVALID_FILTER_VALUE", `${itemPath}.value`, "筛选条件缺少 value");
      continue;
    }
    const value = normalizeFilterValue(item.value, `${itemPath}.value`, issues);
    if (value === undefined) {
      continue;
    }
    out.push(Object.freeze({ field: item.field, operator: operatorRaw as CompareOp, value }));
  }
  return Object.freeze(out);
}

function normalizeEnums(raw: unknown, path: string, issues: IssueCollector, required: boolean): EnumCatalogSnapshot {
  if (raw === undefined) {
    if (required) {
      issues.add("MISSING_FIELD", path, "缺少 enums，回退为默认枚举定义");
    }
    return EnumCatalog.default().snapshot();
  }
  try {
    return EnumCatalog.fromSnapshot(raw).snapshot();
  } catch (error) {
    issues.add("INVALID_ENUMS", path, `枚举配置无效，回退为默认定义：${describeError(error)}`);
    return EnumCatalog.default().snapshot();
  }
}

function normalizeLegacyEnums(raw: Record<string, unknown>, issues: IssueCollector): EnumCatalogSnapshot {
  let catalog: EnumCatalog;
  if (hasOwn(raw, "enums")) {
    try {
      catalog = EnumCatalog.fromSnapshot(raw.enums);
    } catch (error) {
      issues.add("INVALID_ENUMS", "legacy.enums", `旧偏好枚举配置无效，回退为默认定义：${describeError(error)}`);
      catalog = EnumCatalog.default();
    }
  } else {
    catalog = EnumCatalog.default();
  }
  if (!hasOwn(raw, "symbols")) {
    return catalog.snapshot();
  }
  const symbols = raw.symbols;
  if (!isRecord(symbols)) {
    issues.add("INVALID_SYMBOL_MODE", "legacy.symbols", "符号偏好必须是对象");
    return catalog.snapshot();
  }
  for (const key of Object.keys(symbols)) {
    if (key !== "status" && key !== "priority") {
      issues.add("UNKNOWN_FIELD", `legacy.symbols.${key}`, `未知符号枚举：${key}`);
      continue;
    }
    const mode = symbols[key];
    if (!isEnumSymbolMode(mode)) {
      issues.add("INVALID_SYMBOL_MODE", `legacy.symbols.${key}`, "符号显示模式只接受 text/emoji/icon/custom");
      continue;
    }
    if (!catalog.has(key)) {
      issues.add("INVALID_SYMBOL_MODE", `legacy.symbols.${key}`, `枚举 ${key} 不存在，无法应用符号模式`);
      continue;
    }
    catalog = catalog.setDisplayMode(key, mode);
  }
  return catalog.snapshot();
}

function normalizeCustomFields(
  raw: unknown,
  path: string,
  issues: IssueCollector,
  required: boolean,
): readonly CustomFieldPreference[] {
  if (raw === undefined) {
    if (required) {
      issues.add("MISSING_FIELD", path, "缺少 customFields，回退为空列表");
    }
    return Object.freeze([]);
  }
  if (!Array.isArray(raw)) {
    issues.add("INVALID_CUSTOM_FIELDS", path, "自定义字段偏好必须是数组");
    return Object.freeze([]);
  }
  if (raw.length > MAX_CUSTOM_FIELD_PREFERENCES) {
    issues.add("TOO_MANY_CUSTOM_FIELDS", path, `自定义字段超过上限 ${MAX_CUSTOM_FIELD_PREFERENCES}，多余项已忽略`);
  }
  const limit = Math.min(raw.length, MAX_CUSTOM_FIELD_PREFERENCES);
  const out: CustomFieldPreference[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < limit; index++) {
    const itemPath = `${path}[${index}]`;
    const item: unknown = raw[index];
    if (!isRecord(item)) {
      issues.add("INVALID_CUSTOM_FIELD", itemPath, "自定义字段定义必须是对象");
      continue;
    }
    reportUnknownKeys(item, CUSTOM_FIELD_KEYS, itemPath, issues);
    if (typeof item.key !== "string") {
      issues.add("INVALID_CUSTOM_FIELD_KEY", `${itemPath}.key`, "自定义字段 key 必须是文本");
      continue;
    }
    const keyCheck = validateFieldKey(item.key);
    if (!keyCheck.ok) {
      issues.add("INVALID_CUSTOM_FIELD_KEY", `${itemPath}.key`, keyCheck.message);
      continue;
    }
    if (CORE_FIELD_CATALOG.has(item.key) || seen.has(item.key)) {
      issues.add("DUPLICATE_CUSTOM_FIELD", `${itemPath}.key`, `字段 key 与内置或已保存自定义字段重复：${item.key}`);
      continue;
    }
    let label = "";
    if (typeof item.label !== "string") {
      issues.add("INVALID_CUSTOM_FIELD_LABEL", `${itemPath}.label`, "自定义字段标签必须是文本");
      continue;
    }
    label = item.label.trim();
    if (label.length === 0 || label.length > MAX_CUSTOM_FIELD_LABEL_LENGTH || CONTROL_RE.test(label)) {
      issues.add("INVALID_CUSTOM_FIELD_LABEL", `${itemPath}.label`, "自定义字段标签必须非空、无控制符且在长度上限内");
      continue;
    }
    if (typeof item.type !== "string" || !FIELD_TYPE_SET.has(item.type)) {
      issues.add("INVALID_CUSTOM_FIELD_TYPE", `${itemPath}.type`, `不支持的自定义字段类型：${String(item.type)}`);
      continue;
    }
    let description: string | undefined;
    if (hasOwn(item, "description") && item.description !== undefined) {
      if (
        typeof item.description !== "string" ||
        item.description.length > MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH ||
        CONTROL_RE.test(item.description)
      ) {
        issues.add("INVALID_CUSTOM_FIELD_DESCRIPTION", `${itemPath}.description`, "字段说明过长或含控制符，已忽略");
      } else {
        const trimmed = item.description.trim();
        if (trimmed.length > 0) {
          description = trimmed;
        }
      }
    }
    seen.add(item.key);
    const definition: CustomFieldPreference =
      description === undefined
        ? { key: item.key, label, type: item.type as FieldType }
        : { key: item.key, label, type: item.type as FieldType, description };
    out.push(Object.freeze(definition));
  }
  return Object.freeze(out);
}

function readCurrentField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: IssueCollector,
  fallback: unknown,
): unknown {
  if (!hasOwn(record, key)) {
    issues.add("MISSING_FIELD", `${path}.${key}`, `缺少字段 ${key}，回退为安全默认值`);
    return fallback;
  }
  return record[key];
}

function normalizeView(
  raw: unknown,
  path: string,
  issues: IssueCollector,
  allowOpAlias: boolean,
): ViewPreferences {
  if (!isRecord(raw)) {
    issues.add("INVALID_VIEW", path, "视图偏好必须是对象，回退为默认视图");
    return createDefaultViewPreferences();
  }
  reportUnknownKeys(raw, VIEW_KEYS, path, issues);
  const modeRaw = readCurrentField(raw, "mode", path, issues, "default");
  const mode = isValidMode(modeRaw)
    ? modeRaw
    : (issues.add("INVALID_VIEW_MODE", `${path}.mode`, "视图模式必须是小写标识，回退为 default"), "default");
  const columnOrderRaw = readCurrentField(raw, "columnOrder", path, issues, Object.freeze([]));
  const columnOrder = normalizeIdList(columnOrderRaw, `${path}.columnOrder`, issues);
  const hiddenColumnsRaw = readCurrentField(raw, "hiddenColumns", path, issues, Object.freeze([]));
  const hiddenColumns = normalizeIdList(hiddenColumnsRaw, `${path}.hiddenColumns`, issues);
  const sortRaw = readCurrentField(raw, "sort", path, issues, null);
  const sort = normalizeSort(sortRaw, `${path}.sort`, issues);
  const filtersRaw = readCurrentField(raw, "filters", path, issues, Object.freeze([]));
  const filters = normalizeFilters(filtersRaw, `${path}.filters`, issues, allowOpAlias);
  const pageSizeRaw = readCurrentField(raw, "pageSize", path, issues, DEFAULT_PAGE_SIZE);
  let pageSize = DEFAULT_PAGE_SIZE;
  if (
    typeof pageSizeRaw === "number" &&
    Number.isInteger(pageSizeRaw) &&
    pageSizeRaw >= 1 &&
    pageSizeRaw <= MAX_PAGE_SIZE
  ) {
    pageSize = pageSizeRaw;
  } else {
    issues.add("INVALID_PAGE_SIZE", `${path}.pageSize`, `页容量必须是 1–${MAX_PAGE_SIZE} 的整数，回退为 ${DEFAULT_PAGE_SIZE}`);
  }
  return Object.freeze({ mode, columnOrder, hiddenColumns, sort, filters, pageSize });
}

function normalizeViews(raw: unknown, path: string, issues: IssueCollector): Readonly<Record<string, ViewPreferences>> {
  if (raw === undefined) {
    issues.add("MISSING_FIELD", path, "缺少 views，回退为空视图偏好");
    return Object.freeze({});
  }
  if (!isRecord(raw)) {
    issues.add("INVALID_VIEWS", path, "views 必须是按视图 id 索引的对象");
    return Object.freeze({});
  }
  const keys = Object.keys(raw).sort();
  if (keys.length > MAX_PREFERENCE_VIEWS) {
    issues.add("TOO_MANY_VIEWS", path, `视图偏好超过上限 ${MAX_PREFERENCE_VIEWS}，多余项已忽略`);
  }
  const selected = keys.slice(0, MAX_PREFERENCE_VIEWS);
  const result: Record<string, ViewPreferences> = {};
  for (const id of selected) {
    if (!isValidViewId(id)) {
      issues.add("INVALID_VIEW_ID", `${path}.${id}`, "视图 id 必须是安全的小写标识（不以保留原型名命名）");
      continue;
    }
    const rawView = raw[id];
    const normalized = isRecord(rawView)
      ? normalizeView(rawView, `${path}.${id}`, issues, false)
      : (issues.add("INVALID_VIEW", `${path}.${id}`, "视图偏好必须是对象，回退为默认视图"), createDefaultViewPreferences());
    Object.defineProperty(result, id, {
      value: normalized,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(result);
}

function normalizeCurrent(raw: Record<string, unknown>, issues: IssueCollector): SunlightPreferences {
  reportUnknownKeys(raw, CURRENT_ROOT_KEYS, "preferences", issues);
  const views = normalizeViews(raw.views, "preferences.views", issues);
  const enums = normalizeEnums(raw.enums, "preferences.enums", issues, true);
  const customFields = normalizeCustomFields(raw.customFields, "preferences.customFields", issues, true);
  return Object.freeze({ schemaVersion: PREFERENCE_SCHEMA_VERSION, views, enums, customFields });
}

function normalizeLegacy(raw: Record<string, unknown>, issues: IssueCollector): SunlightPreferences {
  reportUnknownKeys(raw, LEGACY_ROOT_KEYS, "legacy", issues);
  if (hasOwn(raw, "version")) {
    const version = raw.version;
    if (typeof version !== "number" || (version !== 0 && version !== 1)) {
      issues.add("INVALID_SCHEMA_VERSION", "legacy.version", "旧版 version 只能是 0 或 1，已忽略");
    }
  }
  const legacyView: Record<string, unknown> = {
    mode: hasOwn(raw, "mode") ? raw.mode : "table",
    columnOrder: hasOwn(raw, "columnOrder") ? raw.columnOrder : Object.freeze([]),
    hiddenColumns: hasOwn(raw, "hiddenColumns") ? raw.hiddenColumns : Object.freeze([]),
    sort: hasOwn(raw, "sort") ? raw.sort : null,
    filters: hasOwn(raw, "filters") ? raw.filters : Object.freeze([]),
    pageSize: hasOwn(raw, "pageSize") ? raw.pageSize : DEFAULT_PAGE_SIZE,
  };
  const view = normalizeView(legacyView, "preferences.views.tasks", issues, true);
  const views: Record<string, ViewPreferences> = {};
  Object.defineProperty(views, "tasks", {
    value: view,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  const enums = normalizeLegacyEnums(raw, issues);
  const customFields = normalizeCustomFields(
    hasOwn(raw, "customFields") ? raw.customFields : undefined,
    "legacy.customFields",
    issues,
    false,
  );
  return Object.freeze({
    schemaVersion: PREFERENCE_SCHEMA_VERSION,
    views: Object.freeze(views),
    enums,
    customFields,
  });
}

function finish(
  prefs: SunlightPreferences,
  sourceVersion: number | null,
  migrated: boolean,
  locked: boolean,
  issues: IssueCollector,
): PreferenceMigrationResult {
  return deepFreeze(
    Object.freeze({
      prefs: deepFreeze(prefs),
      sourceVersion,
      migrated,
      locked,
      issues: issues.freeze(),
    }),
  );
}

/** 归一化/迁移入口：对任意已解析 JSON 值安全返回，不抛异常、不修改输入。 */
export function migratePreferences(input: unknown): PreferenceMigrationResult {
  const issues = new IssueCollector();
  if (!isRecord(input)) {
    issues.add("INVALID_ROOT", "preferences", "偏好根必须是 JSON 对象");
    return finish(createDefaultPreferences(), null, false, true, issues);
  }

  if (hasOwn(input, "schemaVersion")) {
    const rawVersion = input.schemaVersion;
    if (rawVersion === PREFERENCE_SCHEMA_VERSION) {
      return finish(normalizeCurrent(input, issues), PREFERENCE_SCHEMA_VERSION, false, false, issues);
    }
    if (rawVersion === 0) {
      return finish(normalizeLegacy(input, issues), 0, true, false, issues);
    }
    if (
      typeof rawVersion === "number" &&
      Number.isInteger(rawVersion) &&
      rawVersion > PREFERENCE_SCHEMA_VERSION
    ) {
      issues.add("FUTURE_SCHEMA_VERSION", "preferences.schemaVersion", `偏好版本 ${rawVersion} 高于当前支持的 ${PREFERENCE_SCHEMA_VERSION}`);
      return finish(createDefaultPreferences(), rawVersion, false, true, issues);
    }
    const sourceVersion =
      typeof rawVersion === "number" && Number.isFinite(rawVersion) ? rawVersion : null;
    issues.add("INVALID_SCHEMA_VERSION", "preferences.schemaVersion", `无法识别的偏好版本：${String(rawVersion)}`);
    return finish(createDefaultPreferences(), sourceVersion, false, true, issues);
  }

  if (hasOwn(input, "version")) {
    const legacyVersion = input.version;
    if (legacyVersion === 0 || legacyVersion === 1) {
      return finish(normalizeLegacy(input, issues), 0, true, false, issues);
    }
    if (
      typeof legacyVersion === "number" &&
      Number.isInteger(legacyVersion) &&
      legacyVersion > PREFERENCE_SCHEMA_VERSION
    ) {
      issues.add("FUTURE_SCHEMA_VERSION", "preferences.version", `偏好版本 ${legacyVersion} 高于当前支持的 ${PREFERENCE_SCHEMA_VERSION}`);
      return finish(createDefaultPreferences(), legacyVersion, false, true, issues);
    }
    const sourceVersion =
      typeof legacyVersion === "number" && Number.isFinite(legacyVersion) ? legacyVersion : null;
    issues.add("INVALID_SCHEMA_VERSION", "preferences.version", `无法识别的偏好版本：${String(legacyVersion)}`);
    return finish(createDefaultPreferences(), sourceVersion, false, true, issues);
  }

  // 旧版扁平偏好没有 schemaVersion：视为 v0 迁移。
  return finish(normalizeLegacy(input, issues), 0, true, false, issues);
}
