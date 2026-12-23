import { stringifyUnknown } from "../../core/util/stringify";
/**
 * T34 · 自定义字段定义的纯逻辑：校验、增删改与单元格值解析。
 *
 * 约束：
 * - 定义只写入 `preferences.json`（`SunlightPreferences.customFields`），不触碰任务笔记；
 * - 删除定义只清理视图偏好中的列/筛选/排序引用，笔记里的原始值原样保留；
 * - 所有函数纯输入/输出，不读盘、不依赖 Obsidian 运行时；存储由 `PreferenceAdapter` 负责。
 */
import {
  CORE_FIELD_CATALOG,
  FIELD_TYPE_VALUES,
  validateFieldKey,
  type FieldType,
} from "../../core/fields";
import {
  MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH,
  MAX_CUSTOM_FIELD_LABEL_LENGTH,
  MAX_CUSTOM_FIELD_PREFERENCES,
  MAX_FIELD_REF_LENGTH,
  type CustomFieldPreference,
  type SunlightPreferences,
  type ViewPreferences,
} from "../../core/prefs/schema";

export interface CustomFieldDraft {
  readonly key: string;
  readonly label: string;
  readonly type: FieldType;
  readonly description?: string;
}

export type CustomFieldErrorCode =
  | "EMPTY_KEY"
  | "INVALID_KEY"
  | "RESERVED_KEY"
  | "DUPLICATE_KEY"
  | "EMPTY_LABEL"
  | "LABEL_TOO_LONG"
  | "INVALID_TYPE"
  | "DESCRIPTION_TOO_LONG"
  | "LIMIT_REACHED"
  | "NOT_FOUND"
  | "KEY_IMMUTABLE";

export type CustomFieldResult =
  | { ok: true; preferences: SunlightPreferences; field: CustomFieldPreference }
  | { ok: false; code: CustomFieldErrorCode; message: string };

function fail(code: CustomFieldErrorCode, message: string): { ok: false; code: CustomFieldErrorCode; message: string } {
  return { ok: false, code, message };
}

interface NormalizedDefinition {
  readonly label: string;
  readonly type: FieldType;
  readonly description?: string;
}

function validateDefinitionFields(draft: {
  readonly label: unknown;
  readonly type: unknown;
  readonly description?: unknown;
}): { ok: true; value: NormalizedDefinition } | { ok: false; code: CustomFieldErrorCode; message: string } {
  const label = typeof draft.label === "string" ? draft.label.trim() : "";
  if (label.length === 0) {
    return fail("EMPTY_LABEL", "显示名称不能为空");
  }
  if (label.length > MAX_CUSTOM_FIELD_LABEL_LENGTH) {
    return fail("LABEL_TOO_LONG", `显示名称不能超过 ${MAX_CUSTOM_FIELD_LABEL_LENGTH} 个字符`);
  }
  if (typeof draft.type !== "string" || !(FIELD_TYPE_VALUES as readonly string[]).includes(draft.type)) {
    return fail("INVALID_TYPE", `不支持的字段类型：${String(draft.type)}`);
  }
  let description: string | undefined;
  if (draft.description !== undefined && draft.description !== null) {
    if (typeof draft.description !== "string") {
      return fail("DESCRIPTION_TOO_LONG", "字段说明必须是文本");
    }
    const trimmed = draft.description.trim();
    if (trimmed.length > MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH) {
      return fail(
        "DESCRIPTION_TOO_LONG",
        `字段说明不能超过 ${MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH} 个字符`,
      );
    }
    description = trimmed.length === 0 ? undefined : trimmed;
  }
  return {
    ok: true,
    value: {
      label,
      type: draft.type as FieldType,
      ...(description === undefined ? {} : { description }),
    },
  };
}

function withCustomFields(
  preferences: SunlightPreferences,
  customFields: readonly CustomFieldPreference[],
): SunlightPreferences {
  return { ...preferences, customFields };
}

/** 新增一个自定义字段定义（不修改任何任务笔记）。 */
export function addCustomField(
  preferences: SunlightPreferences,
  draft: CustomFieldDraft,
): CustomFieldResult {
  if (typeof draft.key !== "string") {
    return fail("EMPTY_KEY", "字段 key 不能为空");
  }
  const keyCheck = validateFieldKey(draft.key);
  if (!keyCheck.ok) {
    return { ok: false, code: keyCheck.code, message: keyCheck.message };
  }
  if (draft.key.length > MAX_FIELD_REF_LENGTH) {
    return fail("INVALID_KEY", `字段 key 不能超过 ${MAX_FIELD_REF_LENGTH} 个字符`);
  }
  if (CORE_FIELD_CATALOG.has(draft.key)) {
    return fail("DUPLICATE_KEY", `字段 key \`${draft.key}\` 与内置字段冲突`);
  }
  if (preferences.customFields.some((item) => item.key === draft.key)) {
    return fail("DUPLICATE_KEY", `字段 key \`${draft.key}\` 已存在`);
  }
  const fields = validateDefinitionFields(draft);
  if (!fields.ok) {
    return fields;
  }
  if (preferences.customFields.length >= MAX_CUSTOM_FIELD_PREFERENCES) {
    return fail("LIMIT_REACHED", `自定义字段数量已达上限 ${MAX_CUSTOM_FIELD_PREFERENCES}`);
  }
  const field: CustomFieldPreference = {
    key: draft.key,
    ...fields.value,
  };
  return {
    ok: true,
    preferences: withCustomFields(preferences, [...preferences.customFields, field]),
    field,
  };
}

/** 更新已有定义：key 不可变，只允许改显示名、类型与说明。 */
export function updateCustomField(
  preferences: SunlightPreferences,
  originalKey: string,
  draft: CustomFieldDraft,
): CustomFieldResult {
  if (draft.key !== originalKey) {
    return fail("KEY_IMMUTABLE", "字段 key 创建后不可修改");
  }
  const index = preferences.customFields.findIndex((item) => item.key === originalKey);
  if (index < 0) {
    return fail("NOT_FOUND", `找不到自定义字段：\`${originalKey}\``);
  }
  const fields = validateDefinitionFields(draft);
  if (!fields.ok) {
    return fields;
  }
  const field: CustomFieldPreference = {
    key: originalKey,
    ...fields.value,
  };
  const next = preferences.customFields.slice();
  next[index] = field;
  return {
    ok: true,
    preferences: withCustomFields(preferences, next),
    field,
  };
}

/** 删除定义并清理视图偏好中的列/筛选/排序引用；任务笔记原值不受影响。 */
export function removeCustomField(preferences: SunlightPreferences, key: string): CustomFieldResult {
  const index = preferences.customFields.findIndex((item) => item.key === key);
  if (index < 0) {
    return fail("NOT_FOUND", `找不到自定义字段：\`${key}\``);
  }
  const columnId = `custom:${key}`;
  const views: Record<string, ViewPreferences> = {};
  for (const [viewId, view] of Object.entries(preferences.views)) {
    const columnOrder = view.columnOrder.filter((id) => id !== columnId);
    const hiddenColumns = view.hiddenColumns.filter((id) => id !== columnId);
    const filters = view.filters.filter((filter) => filter.field !== key);
    const sort = view.sort !== null && view.sort.field === key ? null : view.sort;
    views[viewId] = { ...view, columnOrder, hiddenColumns, filters, sort };
  }
  const fields = preferences.customFields.filter((item) => item.key !== key);
  return {
    ok: true,
    preferences: { ...preferences, views: { ...views }, customFields: fields },
    field: preferences.customFields[index],
  };
}

export type CustomCellValueResult =
  | { ok: true; value: unknown; after: string }
  | { ok: false; code: "EDIT-CUSTOM-NUMBER" | "EDIT-CUSTOM-DATE" | "EDIT-CUSTOM-LIST"; message: string };

function splitList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function customCellDisplay(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.map((item) => stringifyUnknown(item)).join(", ");
  }
  return stringifyUnknown(value);
}

/**
 * 把表格编辑框里的文本解析成 frontmatter 值。
 * 空串表示删除该键（`value` 为 `undefined`），不写入空值。
 */
export function validateCustomFieldValue(type: FieldType, raw: unknown): CustomCellValueResult {
  const text = typeof raw === "string" ? raw.trim() : raw === undefined || raw === null ? "" : stringifyUnknown(raw);
  if (type === "string") {
    if (text.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    return { ok: true, value: text, after: text };
  }
  if (type === "number") {
    if (text.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    const num = Number(text);
    if (!Number.isFinite(num)) {
      return {
        ok: false,
        code: "EDIT-CUSTOM-NUMBER",
        message: `数字字段需要有效数字：${text}`,
      };
    }
    return { ok: true, value: num, after: String(num) };
  }
  if (type === "date") {
    if (text.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !isRealCalendarDate(text)) {
      return {
        ok: false,
        code: "EDIT-CUSTOM-DATE",
        message: `日期字段需为 YYYY-MM-DD 真实日期：${text}`,
      };
    }
    return { ok: true, value: text, after: text };
  }
  if (type === "string[]") {
    if (text.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    const items = splitList(text);
    if (items.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    return { ok: true, value: items, after: items.join(", ") };
  }
  if (type === "number[]") {
    if (text.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    const rawItems = splitList(text);
    if (rawItems.length === 0) {
      return { ok: true, value: undefined, after: "" };
    }
    const numbers: number[] = [];
    for (const item of rawItems) {
      const num = Number(item);
      if (!Number.isFinite(num)) {
        return {
          ok: false,
          code: "EDIT-CUSTOM-NUMBER",
          message: `数字列表需要有效数字：${item}`,
        };
      }
      numbers.push(num);
    }
    return { ok: true, value: numbers, after: numbers.join(", ") };
  }
  return {
    ok: false,
    code: "EDIT-CUSTOM-LIST",
    message: `不支持自定义字段类型：${String(type)}`,
  };
}

function isRealCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** 表格/卡片显示自定义字段单元格文本（与 `validateCustomFieldValue` 的 `after` 保持一致）。 */
export function customFieldDisplay(value: unknown): string {
  return customCellDisplay(value);
}
