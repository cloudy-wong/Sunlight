/**
 * T11 · 枚举符号解析与安全呈现（纯逻辑，不 import obsidian）。
 *
 * 单一出口 `resolveEnumSymbol()`：
 *  - 按请求模式（默认取枚举的 displayMode）取 text / emoji / icon / custom；
 *  - 空符号、未知/已删除值、无效 icon 名、不可用 icon 一律回退到值标签（再退原始值），
 *    绝不留空、不抛错、不把符号当 HTML 注入；
 *  - 结果带 `accessibleLabel`（含枚举显示名与值标签），不依赖颜色区分；
 *  - 另提供 HTML 转义渲染器供需要字符串模板的视图使用；DOM 视图应直接使用 DOM API 与
 *    `resolution.kind / iconId / content / accessibleLabel`。
 */
import {
  isEnumSymbolMode,
  type EnumDefinition,
  type EnumSymbolMode,
  type EnumValueDefinition,
} from "./types";

export type EnumSymbolKind = "text" | "emoji" | "icon" | "custom";

export type EnumSymbolFallbackReason =
  | "empty-symbol"
  | "missing-symbol"
  | "invalid-icon"
  | "icon-unavailable"
  | "invalid-symbol"
  | "unknown-value"
  | "invalid-mode";

export interface ResolveEnumSymbolOptions {
  /** 覆盖枚举默认 displayMode（例如全局预览或设置页试穿）；不传用定义的 displayMode。 */
  readonly mode?: EnumSymbolMode | string;
  /** 可选的图标可用性探针（真实 Obsidian 由 getIconIds 构造）；返回 false 则回退。 */
  readonly iconExists?: (iconId: string) => boolean;
}

export interface EnumSymbolResolution {
  /** 最终使用的显示模式（非法 mode 归一成 text）。 */
  readonly mode: EnumSymbolMode;
  /** 实际渲染类型；回退时恒为 text。 */
  readonly kind: EnumSymbolKind;
  /** 可见内容：icon 模式为 iconId，其余模式为要按纯文本显示的字符串。 */
  readonly content: string;
  /** icon 模式专用 iconId；其它模式为 undefined。 */
  readonly iconId?: string;
  /** 值标签；未知/空值时为原始值或占位文本。 */
  readonly label: string;
  readonly rawValue: string;
  readonly fallback: boolean;
  readonly fallbackReason?: EnumSymbolFallbackReason;
  /** 可访问名称，形如 `状态：已完成`；始终非空。 */
  readonly accessibleLabel: string;
}

const ICON_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ICON_ID_LENGTH = 64;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const EMPTY_VALUE_LABEL = "（空值）";

/** icon id 白名单：小写字母/数字/连字符，≤64；html/空格/路径等直接判无效并回退。 */
export function isValidEnumIconName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ICON_ID_LENGTH &&
    ICON_ID_RE.test(value)
  );
}

/**
 * 由 Obsidian `getIconIds()`（或测试数组）构造可用性检查器。
 * Obsidian 的列表可能带 `lucide-` 前缀，而调用方常用短名；两者都登记。
 */
export function createIconAvailabilityChecker(
  iconIds: Iterable<string>,
): (iconId: string) => boolean {
  const available = new Set<string>();
  for (const raw of iconIds) {
    if (typeof raw !== "string" || raw.length === 0) {
      continue;
    }
    available.add(raw);
    if (raw.startsWith("lucide-")) {
      available.add(raw.slice("lucide-".length));
    }
  }
  return (iconId: string): boolean => available.has(iconId);
}

function rawValueToText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function trimmedSymbol(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim();
}

function baseLabel(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") {
    return undefined;
  }
  const text = candidate.trim();
  return text.length > 0 ? text : undefined;
}

/**
 * 解析单个任务值的显示符号。宽容读取：值不在定义里（未知/已删除）时仍显示，不抛错。
 */
export function resolveEnumSymbol(
  definition: EnumDefinition,
  rawValue: unknown,
  options: ResolveEnumSymbolOptions = {},
): EnumSymbolResolution {
  const rawText = rawValueToText(rawValue);
  const valueDef: EnumValueDefinition | undefined = definition.values.find(
    (item) => item.value === rawText,
  );
  const valueLabel = baseLabel(valueDef?.label);
  const label = valueLabel ?? (rawText.trim().length > 0 ? rawText : EMPTY_VALUE_LABEL);
  const rawLabel = baseLabel(definition.label) ?? baseLabel(definition.id) ?? "枚举";
  const accessibleLabel = rawLabel + "：" + label;
  const requestedMode = options.mode ?? definition.displayMode;
  if (!isEnumSymbolMode(requestedMode)) {
    return fallbackResolution("text", label, rawText, accessibleLabel, "invalid-mode");
  }
  const mode = requestedMode;
  if (valueDef === undefined) {
    return fallbackResolution(mode, label, rawText, accessibleLabel, "unknown-value");
  }

  if (mode === "icon") {
    const iconRaw = valueDef.symbols?.icon;
    const icon = trimmedSymbol(iconRaw);
    if (icon.length === 0) {
      const reason: EnumSymbolFallbackReason =
        iconRaw === undefined ? "missing-symbol" : "empty-symbol";
      return fallbackResolution(mode, label, rawText, accessibleLabel, reason);
    }
    if (CONTROL_RE.test(icon)) {
      return fallbackResolution(mode, label, rawText, accessibleLabel, "invalid-symbol");
    }
    if (!isValidEnumIconName(icon)) {
      return fallbackResolution(mode, label, rawText, accessibleLabel, "invalid-icon");
    }
    if (options.iconExists !== undefined) {
      let exists = false;
      try {
        exists = options.iconExists(icon);
      } catch {
        exists = false;
      }
      if (!exists) {
        return fallbackResolution(mode, label, rawText, accessibleLabel, "icon-unavailable");
      }
    }
    return {
      mode,
      kind: "icon",
      content: icon,
      iconId: icon,
      label,
      rawValue: rawText,
      fallback: false,
      accessibleLabel,
    };
  }

  const symbolRaw = valueDef.symbols?.[mode];
  const symbol = trimmedSymbol(symbolRaw);
  if (symbol.length === 0) {
    const reason: EnumSymbolFallbackReason =
      symbolRaw === undefined ? "missing-symbol" : "empty-symbol";
    return fallbackResolution(mode, label, rawText, accessibleLabel, reason);
  }
  if (CONTROL_RE.test(symbol)) {
    return fallbackResolution(mode, label, rawText, accessibleLabel, "invalid-symbol");
  }
  return {
    mode,
    kind: mode,
    content: symbol,
    label,
    rawValue: rawText,
    fallback: false,
    accessibleLabel,
  };
}

function fallbackResolution(
  mode: EnumSymbolMode,
  label: string,
  rawValue: string,
  accessibleLabel: string,
  reason: EnumSymbolFallbackReason,
): EnumSymbolResolution {
  return {
    mode,
    kind: "text",
    content: label,
    label,
    rawValue,
    fallback: true,
    fallbackReason: reason,
    accessibleLabel,
  };
}

/** 纯文本转义（HTML 内容与属性皆可）；所有自定义符号都必须经它进入 HTML 字符串。 */
export function escapeEnumHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 符号的无框架 HTML 渲染（设置页预览/批量导出用）。安全前提：
 *  - 所有文本（含 custom 符号）经 escapeEnumHtml；
 *  - icon 只输出已验证的 iconId，真实图标由视图层用 setIcon 挂载；
 *  - `role="img"` + aria-label 提供可访问名称，aria-hidden 装饰图标不重复朗读。
 */
export function renderEnumSymbolHtml(resolution: EnumSymbolResolution): string {
  const classes = [
    "sunlight-enum-symbol",
    "sunlight-enum-symbol-" + resolution.kind,
    resolution.fallback ? "is-fallback" : "",
  ]
    .filter((item) => item.length > 0)
    .join(" ");
  const aria = escapeEnumHtml(resolution.accessibleLabel);
  const baseAttrs =
    'class="' + classes + '" data-enum-symbol="' + resolution.kind + '" role="img" aria-label="' + aria + '" title="' + aria + '"';
  if (resolution.kind === "icon" && resolution.iconId !== undefined) {
    return (
      "<span " +
      baseAttrs +
      ' data-icon="' +
      escapeEnumHtml(resolution.iconId) +
      '"><span class="sunlight-enum-icon" aria-hidden="true"></span></span>'
    );
  }
  return "<span " + baseAttrs + ">" + escapeEnumHtml(resolution.content) + "</span>";
}
