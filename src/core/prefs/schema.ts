/**
 * T12 · 版本化用户偏好数据模型。
 *
 * 偏好只描述「如何查看/配置工作台」，绝不包含任务正文、frontmatter 或笔记路径之外的
 * 任务数据；读写由 `PreferenceAdapter` 单独负责，与任务写入管线隔离。
 */
import { createDefaultEnumCatalog, type EnumCatalogSnapshot } from "../enums";
import type { CompareOp, FieldType } from "../fields";

export const PREFERENCE_SCHEMA_VERSION = 1 as const;

/** 与既有 `tasks.tablePageSize` 默认值一致；偏好页容量允许在 1–1000 内调整。 */
export const DEFAULT_PAGE_SIZE = 200;
export const MAX_PAGE_SIZE = 1000;
export const MAX_PREFERENCE_VIEWS = 32;
export const MAX_COLUMN_PREFERENCES = 256;
export const MAX_FILTER_PREFERENCES = 32;
export const MAX_FILTER_VALUE_ITEMS = 64;
export const MAX_FILTER_VALUE_LENGTH = 256;
export const MAX_VIEW_ID_LENGTH = 32;
export const MAX_VIEW_MODE_LENGTH = 32;
export const MAX_COLUMN_ID_LENGTH = 80;
export const MAX_FIELD_REF_LENGTH = 80;
export const MAX_CUSTOM_FIELD_PREFERENCES = 64;
export const MAX_CUSTOM_FIELD_LABEL_LENGTH = 120;
export const MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH = 500;

export type PreferenceSortDirection = "asc" | "desc";

export interface PreferenceSort {
  readonly field: string;
  readonly dir: PreferenceSortDirection;
}

export type PreferenceFilterValue =
  | string
  | number
  | boolean
  | null
  | readonly (string | number)[];

export interface ViewFilterPreference {
  readonly field: string;
  readonly operator: CompareOp;
  readonly value: PreferenceFilterValue;
}

/** 单个视图（`tasks` / `projects` / …）的作用域偏好，不污染其他视图。 */
export interface ViewPreferences {
  readonly mode: string;
  /** 空数组表示沿用视图默认列序；只保存用户显式调整过的顺序。 */
  readonly columnOrder: readonly string[];
  readonly hiddenColumns: readonly string[];
  readonly sort: PreferenceSort | null;
  readonly filters: readonly ViewFilterPreference[];
  readonly pageSize: number;
}

/** 自定义字段定义（与字段注册表对齐的最小可持久化结构）。 */
export interface CustomFieldPreference {
  readonly key: string;
  readonly label: string;
  readonly type: FieldType;
  readonly description?: string;
}

export interface SunlightPreferences {
  readonly schemaVersion: typeof PREFERENCE_SCHEMA_VERSION;
  readonly views: Readonly<Record<string, ViewPreferences>>;
  /** 枚举定义/顺序/标签/符号展示模式快照（含自定义定义），与任务原始值分离。 */
  readonly enums: EnumCatalogSnapshot;
  readonly customFields: readonly CustomFieldPreference[];
}

/** 冻结对象图；用于保证对外暴露的偏好不可被调用方原地改写。 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Reflect.ownKeys(value)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

const EMPTY_COLUMN_LIST: readonly string[] = Object.freeze([]);
const EMPTY_FILTER_LIST: readonly ViewFilterPreference[] = Object.freeze([]);
const EMPTY_CUSTOM_FIELDS: readonly CustomFieldPreference[] = Object.freeze([]);

/** 未配置任何偏好时的单个视图种子；所有字段都显式给出，便于归一化保持幂等。 */
export function createDefaultViewPreferences(): ViewPreferences {
  return deepFreeze({
    mode: "default",
    columnOrder: EMPTY_COLUMN_LIST,
    hiddenColumns: EMPTY_COLUMN_LIST,
    sort: null,
    filters: EMPTY_FILTER_LIST,
    pageSize: DEFAULT_PAGE_SIZE,
  });
}

export function createDefaultPreferences(): SunlightPreferences {
  return deepFreeze({
    schemaVersion: PREFERENCE_SCHEMA_VERSION,
    views: Object.freeze({}),
    enums: createDefaultEnumCatalog().snapshot(),
    customFields: EMPTY_CUSTOM_FIELDS,
  });
}

/** 读取指定视图偏好；未配置时返回中性默认视图（不共享可变状态）。 */
export function getViewPreferences(preferences: SunlightPreferences, viewId: string): ViewPreferences {
  if (Object.prototype.hasOwnProperty.call(preferences.views, viewId)) {
    return preferences.views[viewId];
  }
  return createDefaultViewPreferences();
}
