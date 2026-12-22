/** T11 · 枚举定义/目录/符号解析的统一入口。 */
export {
  ENUM_CATALOG_VERSION,
  ENUM_SYMBOL_MODES,
  EnumDefinitionError,
  isEnumSymbolMode,
  type EnumCatalogSnapshot,
  type EnumDefinition,
  type EnumErrorCode,
  type EnumOption,
  type EnumSymbolMode,
  type EnumValueDefinition,
  type EnumValueSymbols,
} from "./types";
export {
  DEFAULT_ENUM_DEFINITIONS,
  DEFAULT_PRIORITY_ENUM,
  DEFAULT_STATUS_ENUM,
} from "./defaults";
export {
  EnumCatalog,
  cloneEnumDefinition,
  createDefaultEnumCatalog,
  validateEnumDefinition,
  validateEnumValueDefinition,
} from "./catalog";
export {
  createIconAvailabilityChecker,
  escapeEnumHtml,
  isValidEnumIconName,
  renderEnumSymbolHtml,
  resolveEnumSymbol,
  type EnumSymbolFallbackReason,
  type EnumSymbolKind,
  type EnumSymbolResolution,
  type ResolveEnumSymbolOptions,
} from "./symbol";
