import en from "./en.json";
import zhCN from "./zh-CN.json";

export type I18nParams = Record<string, unknown>;
type Pack = Record<string, string>;

/** 已注册语言包；`zh-CN` 是原文（base）语言，任何 locale 缺 key 都回退到它。 */
const packs: Record<string, Pack> = { "zh-CN": zhCN as Pack, en: en as Pack };
const warnings: string[] = [];
const warned = new Set<string>();
let locale = "zh-CN";

/** 切换当前 locale（目前有 `zh-CN` 与 `en`；运行时入口见 main.ts 的 setLocale(detectLocale())）。 */
export function setLocale(next: string): void {
  locale = next;
}

export function currentLocale(): string {
  return locale;
}

/**
 * 从平台语言探测 locale：Obsidian 全局 `moment.locale()` 以 `en` 开头 → `"en"`，
 * 否则 → `"zh-CN"`；`moment` 不存在（单测/非 Obsidian 宿主）时回退 `"zh-CN"`。
 */
export function detectLocale(): string {
  const momentHolder = globalThis as { moment?: { locale?: () => string } };
  const raw = momentHolder.moment?.locale?.();
  if (typeof raw === "string" && raw.toLowerCase().startsWith("en")) {
    return "en";
  }
  return "zh-CN";
}

/** 测试/后续语言包用：注册一个新 locale 的包。 */
export function registerLocale(name: string, pack: Pack): void {
  packs[name] = pack;
}

/**
 * 取用户可见文案。
 *
 * - 正常：返回 `zh-CN.json` 里 key 对应的原文，并按 `{name}` 占位符替换 params。
 * - 当前 locale 缺 key：回退 `zh-CN` 原文并记一条警告（不把 key 直接暴露给用户）。
 * - 连原文都没有：返回 key 本身并记警告；同一 key 只警告一次。
 */
export function t(key: string, params?: I18nParams): string {
  const base = packs["zh-CN"] ?? {};
  const pack = packs[locale] ?? base;
  let value = pack[key];
  if (value === undefined) {
    const original = base[key];
    if (original === undefined) {
      warn(`[i18n] 缺少 key：${key}`);
      return key;
    }
    warn(`[i18n] ${locale} 缺少 key，回退 zh-CN 原文：${key}`);
    value = original;
  }
  return params === undefined ? value : interpolate(value, params);
}

function interpolate(template: string, params: I18nParams): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    // 与原模板字符串一致：显式传入的 undefined/null 也要变成 "undefined"/"null"；
    // 只有「没有这个参数」时才保留占位符（便于缺参时看出模板）。
    return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
  });
}

function warn(message: string): void {
  if (warned.has(message)) {
    return;
  }
  warned.add(message);
  warnings.push(message);
  console.warn(message);
}

/** 缺 key 警告（供单测与后续「缺失键上报」使用）。 */
export function i18nWarnings(): readonly string[] {
  return warnings;
}

export function resetI18nWarnings(): void {
  warnings.length = 0;
  warned.clear();
}
