/**
 * P-61 · 页面结构变更的四级标题回退（`og:title` → `meta[name=description]` → `h1` → `title` → host）
 *
 * 卡面动作 4 / A3 / 边界表第 4 行：
 *  - 只做选择器查找（O(1) 次），**不用正则兜底**（被否方案③：正则会把导航文案当标题）；
 *  - 每一级命中都写 `fallbackLevel`（1…5），调用方（`render.ts`）把「模板 title 选择器未命中」
 *    与回退过程中跳过的级别写进 `fieldMiss`；
 *  - 四级全空时退到 host（level 5），`title` 永远非空（合法 URL 下 host 非空）。
 *
 * 本文件只依赖 `render.ts` 的 DOM 接口类型（`import type`，不产生运行时环）。
 */

import type { ClipDomDocument } from "./render";

/** 0 = 模板 title 选择器直接命中；1…5 = 四级回退 + host。 */
export type FallbackLevel = 0 | 1 | 2 | 3 | 4 | 5;

export interface TitleFallback {
  title: string;
  level: FallbackLevel;
  /** 回退过程中跳过的来源（不含最后命中的一级；host 命中时不再记 title 元素）。 */
  missed: string[];
  /** 命中来源名（`template` / `og:title` / `meta[name=description]` / `h1` / `title` / `host`）。 */
  hit: string;
}

const TAG_RE = /<[^>]*>/g;

function normalize(text: string): string {
  return text.replace(TAG_RE, " ").replace(/\s+/g, " ").trim();
}

function textOf(doc: ClipDomDocument, selector: string): string {
  const node = doc.querySelector(selector);
  return node === null ? "" : normalize(node.textContent ?? "");
}

function contentOf(doc: ClipDomDocument, selector: string): string {
  const node = doc.querySelector(selector);
  return node === null ? "" : normalize(node.getAttribute("content") ?? "");
}

function hostOf(pageUrl: string): string {
  try {
    return new URL(pageUrl).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * title 四级回退。`level` 从 1 开始；四级全空 → level 5 + host。
 * `missed` 只记录**跳过的**回退来源：og:title / meta[name=description] / h1；
 * 最后一级 title 元素未命中时由调用方按 host 级记录，避免 `fieldMiss` 多出一项
 * （卡面边界表「fieldMiss 记满 4 项」= 模板 title + 前三项回退来源）。
 */
/**
 * P1b · 通用正文回退：模板没写 body/excerpt 选择器时按语义容器取正文。
 * 顺序即优先级；`body` 放最后（会把导航/页脚也算进来，但没有更好选择时至少不为空）。
 */
export const GENERIC_BODY_SELECTORS: readonly string[] = [
  "article",
  "main",
  "[role=\"main\"]",
  ".article-content",
  ".post-content",
  ".markdown-body",
  "#content",
  "body",
];

/** 通用正文：按 `GENERIC_BODY_SELECTORS` 取第一个非空容器文本（已做空白归一）。 */
export function resolveBodyFallback(doc: ClipDomDocument): string {
  for (const selector of GENERIC_BODY_SELECTORS) {
    const text = textOf(doc, selector);
    if (text.length > 0) {
      return text;
    }
  }
  return "";
}

export function resolveTitleFallback(doc: ClipDomDocument, pageUrl: string): TitleFallback {
  const missed: string[] = [];

  const ogTitle = contentOf(doc, 'meta[property="og:title"]');
  if (ogTitle.length > 0) {
    return { title: ogTitle, level: 1, missed, hit: "og:title" };
  }
  missed.push("og:title");

  const description = contentOf(doc, 'meta[name="description"]');
  if (description.length > 0) {
    return { title: description, level: 2, missed, hit: "meta[name=description]" };
  }
  missed.push("meta[name=description]");

  const heading = textOf(doc, "h1");
  if (heading.length > 0) {
    return { title: heading, level: 3, missed, hit: "h1" };
  }
  missed.push("h1");

  const titleElement = textOf(doc, "title");
  if (titleElement.length > 0) {
    return { title: titleElement, level: 4, missed, hit: "title" };
  }

  return { title: hostOf(pageUrl), level: 5, missed, hit: "host" };
}
