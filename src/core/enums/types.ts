/**
 * T11 · 枚举定义（状态 / 优先级及后续自定义枚举）的统一纯数据类型。
 *
 * 目标：
 *  - `value` 是任务 frontmatter 里的稳定原始值，不改写旧任务；
 *  - `label` 是界面显示名，可独立于原始值修改；
 *  - 每个枚举有稳定 id / frontmatter 字段 / 顺序 / 默认显示模式；
 *  - 每个值可分别提供 text / emoji / icon / custom 四种符号；
 *  - 枚举配置与任务数据分离：本模块不读写任何任务。
 */

/** 符号显示模式；顺序即配置界面的展示顺序。 */
export const ENUM_SYMBOL_MODES = ["text", "emoji", "icon", "custom"] as const;
export type EnumSymbolMode = (typeof ENUM_SYMBOL_MODES)[number];

export function isEnumSymbolMode(value: unknown): value is EnumSymbolMode {
  return typeof value === "string" && (ENUM_SYMBOL_MODES as readonly string[]).includes(value);
}

/** 一个枚举值可用的全部符号；字段缺失/空白表示未配置，由解析层回退。 */
export interface EnumValueSymbols {
  readonly text?: string;
  readonly emoji?: string;
  readonly icon?: string;
  readonly custom?: string;
}

/** 单个枚举值定义。`value` 创建后不可变（稳定原始值）。 */
export interface EnumValueDefinition {
  readonly value: string;
  readonly label: string;
  readonly symbols?: EnumValueSymbols;
}

/** 一个枚举的完整定义；`values` 顺序即配置顺序。 */
export interface EnumDefinition {
  readonly id: string;
  readonly field: string;
  readonly label: string;
  readonly displayMode: EnumSymbolMode;
  readonly values: readonly EnumValueDefinition[];
}

/** 配置快照：用于持久化与可恢复重置；不含任何任务数据。 */
export const ENUM_CATALOG_VERSION = 1 as const;

export interface EnumCatalogSnapshot {
  readonly version: typeof ENUM_CATALOG_VERSION;
  readonly enums: readonly EnumDefinition[];
}

/** 枚举选项（供下拉/筛选消费）：配置值在前，未知在用值在后。 */
export interface EnumOption {
  /** 稳定的原始值（写入 frontmatter 的仍是它）。 */
  readonly value: string;
  /** 当前显示标签；未配置的在用值以原始值作为标签。 */
  readonly label: string;
  /** true = 当前枚举定义中已配置；false = 未知或定义已删除的在用值。 */
  readonly configured: boolean;
}

export type EnumErrorCode =
  | "INVALID_ENUM_ID"
  | "INVALID_ENUM_FIELD"
  | "DUPLICATE_ENUM_ID"
  | "DUPLICATE_ENUM_FIELD"
  | "INVALID_ENUM_LABEL"
  | "INVALID_DISPLAY_MODE"
  | "EMPTY_VALUES"
  | "INVALID_VALUE"
  | "DUPLICATE_VALUE"
  | "INVALID_VALUE_LABEL"
  | "INVALID_SYMBOL"
  | "INVALID_ORDER"
  | "UNKNOWN_ENUM"
  | "UNKNOWN_VALUE"
  | "ENUM_VALUE_IMMUTABLE"
  | "INVALID_SNAPSHOT";

/** 枚举配置校验/操作错误；调用方按 `code` 分支，不解析 message。 */
export class EnumDefinitionError extends Error {
  readonly code: EnumErrorCode;
  readonly enumId: string | undefined;
  readonly value: string | undefined;

  constructor(code: EnumErrorCode, message: string, details: { enumId?: string; value?: string } = {}) {
    super(message);
    this.name = "EnumDefinitionError";
    this.code = code;
    this.enumId = details.enumId;
    this.value = details.value;
  }
}
