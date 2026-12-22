/**
 * T25 · 枚举符号的统一 DOM 呈现出口（表格/卡片/看板/甘特等任务展示点共用）。
 *
 * - 解析委托 `resolveEnumSymbol`（未知值/空符号/无效 icon/不可用 icon 一律安全回退文本）；
 * - 可访问名称与 title 恒为 `accessibleLabel`（枚举名：值标签），颜色/图标不是唯一信息；
 * - 不写任务数据，不依赖颜色；图标渲染由调用方注入 `setIcon`（真实 Obsidian）或降级文本。
 */
import type { EnumCatalog } from "./catalog";
import { resolveEnumSymbol, type EnumSymbolResolution } from "./symbol";
import type { EnumSymbolMode } from "./types";

export interface EnumDisplayContext {
  readonly enums: EnumCatalog;
  readonly iconExists?: (iconId: string) => boolean;
  readonly setIcon?: (el: HTMLElement, iconId: string) => void;
  /** 可选覆盖显示模式（例如预览）；缺省使用枚举定义的 displayMode。 */
  readonly modeOverride?: EnumSymbolMode;
}

export interface EnumDisplayResult {
  readonly resolution: EnumSymbolResolution;
  readonly mode: EnumSymbolMode;
  readonly field: string;
  readonly rawValue: string;
}

export function resolveFieldEnumSymbol(
  field: string,
  rawValue: unknown,
  context: EnumDisplayContext,
): EnumDisplayResult | null {
  const def = context.enums.byField(field);
  if (def === undefined) {
    return null;
  }
  const resolution = resolveEnumSymbol(def, rawValue, {
    mode: context.modeOverride,
    ...(context.iconExists === undefined ? {} : { iconExists: context.iconExists }),
  });
  return { resolution, mode: resolution.mode, field, rawValue: resolution.rawValue };
}

/** 把枚举符号写入容器；field 无枚举定义时返回 null（调用方走普通文本）。 */
export function applyEnumSymbol(
  el: HTMLElement,
  field: string,
  rawValue: unknown,
  context: EnumDisplayContext,
): EnumDisplayResult | null {
  const result = resolveFieldEnumSymbol(field, rawValue, context);
  if (result === null) {
    return null;
  }
  const { resolution } = result;
  el.empty();
  el.addClass("sl-enum-symbol");
  el.toggleClass("is-fallback", resolution.fallback);
  el.dataset["symbolMode"] = resolution.mode;
  el.dataset["symbolKind"] = resolution.kind;
  el.dataset["symbolFallback"] = resolution.fallback ? (resolution.fallbackReason ?? "true") : "false";
  el.dataset["rawValue"] = resolution.rawValue;
  el.setAttribute("aria-label", resolution.accessibleLabel);
  el.setAttribute("title", resolution.accessibleLabel);
  if (resolution.kind === "icon" && resolution.iconId !== undefined && context.setIcon !== undefined) {
    const iconEl = el.createSpan({ cls: "sl-enum-symbol-icon", attr: { "aria-hidden": "true" } });
    context.setIcon(iconEl, resolution.iconId);
    el.createSpan({ cls: "sl-enum-symbol-text sl-visually-hidden", text: resolution.label });
    return result;
  }
  el.createSpan({ cls: "sl-enum-symbol-text", text: resolution.content });
  return result;
}
