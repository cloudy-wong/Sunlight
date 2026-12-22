/** T12 · 版本化偏好存储/迁移/恢复的统一入口。 */
export {
  DEFAULT_PAGE_SIZE,
  MAX_CUSTOM_FIELD_LABEL_LENGTH,
  MAX_FILTER_PREFERENCES,
  MAX_PAGE_SIZE,
  MAX_PREFERENCE_VIEWS,
  PREFERENCE_SCHEMA_VERSION,
  createDefaultPreferences,
  createDefaultViewPreferences,
  deepFreeze,
  getViewPreferences,
  type CustomFieldPreference,
  type PreferenceFilterValue,
  type PreferenceSort,
  type PreferenceSortDirection,
  type SunlightPreferences,
  type ViewFilterPreference,
  type ViewPreferences,
} from "./schema";
export {
  migratePreferences,
  type PreferenceIssue,
  type PreferenceIssueCode,
  type PreferenceMigrationResult,
} from "./migrate";
export {
  DEFAULT_PREFERENCES_PATH,
  DEFAULT_RECOVERY_PATH,
  createFilePreferenceStorage,
  createMemoryPreferenceStorage,
  type MemoryPreferenceStorage,
  type PreferenceFileAdapter,
  type PreferenceFileStorageOptions,
  type PreferenceStorage,
  type PreferenceStorageKey,
} from "./storage";
export {
  PreferenceAdapter,
  PreferenceError,
  serializePreferences,
  type PreferenceErrorCode,
  type PreferenceLoadResult,
  type PreferenceLoadStatus,
  type PreferenceResetResult,
  type PreferenceRestoreResult,
} from "./adapter";
