/**
 * P-60 · 站点模板解析与 5 段渲染
 *
 * 职责边界（D8-06）：本文件只做「HTML + 模板 → 模型 / DOM」，**不读写 vault、不发请求、不读时钟**
 * （时间由调用方注入 `now`）。写库在 P-59 的 `dedupe-window.ts` 与 P-61 的导入端。
 *
 * 解析口径（卡面附录算法）：
 *  - 一次 `DOMParser` 建树（O(N)），每个选择器在树上各查一次；`DOMParser` 与页面全局实例同源；
 *  - `excerpt = textContent.trim().replace(/\s+/g," ").slice(0,300)`，不保留标签与样式；
 *  - `source_hash` 直接复用 P-59 `buildClipFrontmatter`（内部 `stripNoise` + `normalize` + sha256），
 *    与渲染解耦：改模板不改哈希；
 *  - 标题三级回退 `og:title` → `title` 元素 → host，首选选择器命中 0 时记 `fieldMiss: ["title"]`；
 *  - 正文无选择器（豆瓣）时退回摘要节点全文；正文只有 1 段也算成功。
 *
 * 渲染口径：全部 `createEl` + `textContent`/`setText`，**零** `innerHTML`/`outerHTML`/
 * `insertAdjacentHTML`；输出 5 个 `[data-clip-block]`（标题／作者与日期／摘要／正文／来源）。
 */

import { toIsoTimestamp } from "../../core/event-bus/bus";
import { resolveBodyFallback, resolveTitleFallback } from "./generic-selectors";
import {
  buildClipFrontmatter,
  isHttpUrl,
  type ClipFrontmatter,
} from "./schema";
import { t } from "../../core/i18n/index";

/** 卡面接口契约：`{id, host, pathPattern, selectors}`。 */
export interface ClipTemplate {
  id: string;
  host: string;
  pathPattern: string;
  selectors: Record<string, string>;
}

/** 解析出的展示字段（不进 frontmatter：C-01 只允许 P-59 的八键，本卡不新增字段名）。 */
export interface ClipFields {
  title: string;
  author: string;
  published_at: string;
  excerpt: string;
  tags: string[];
  body: string;
  url: string;
}

export interface ClipParseResult {
  frontmatter: ClipFrontmatter;
  /** 正文纯文本（段落间 `\n\n`）。 */
  body: string;
  /** 首选选择器未命中的字段名（按字段，不按选择器条数）。 */
  fieldMiss: string[];
  /** P-61：title 命中级别；0 = 模板选择器命中，1…5 = 四级回退 + host。 */
  fallbackLevel: number;
  fields: ClipFields;
  meta: { templateId: string; url: string; sourceHash: string };
}

/* ----------------------------- 最小 DOM 适配面 ----------------------------- */

export interface ClipDomNode {
  nodeType: number;
  textContent: string | null;
  nextSibling: ClipDomNode | null;
}

export interface ClipDomElement extends ClipDomNode {
  getAttribute(name: string): string | null;
  querySelector(selector: string): ClipDomElement | null;
  querySelectorAll(selector: string): ArrayLike<ClipDomElement>;
}

export interface ClipDomDocument {
  documentElement: ClipDomElement;
  querySelector(selector: string): ClipDomElement | null;
  querySelectorAll(selector: string): ArrayLike<ClipDomElement>;
}

export interface ClipParseOptions {
  /** 页面 URL（豆瓣映射 `@url` 直接用它；新闻模板的 url 走 canonical 属性）。 */
  url?: string;
  /** 注入时钟（A2 写库需要稳定 `clipped_at`；不传则取当前时间）。 */
  now?: () => Date;
  /** 注入解析器（Node 单测/性能基准用；Obsidian 里走全局 `DOMParser`）。 */
  parseHtml?: (html: string) => ClipDomDocument;
}

function defaultParseHtml(html: string): ClipDomDocument {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return parsed;
}

const DATE_RE = /(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/;

/** 文本 → `YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm`；没有日期返回 null。 */
export function dateFromText(text: string): string | null {
  const match = DATE_RE.exec(text);
  if (match === null) {
    return null;
  }
  const year = match[1] ?? "";
  const month = (match[2] ?? "").padStart(2, "0");
  const day = (match[3] ?? "").padStart(2, "0");
  if (match[4] === undefined) {
    return `${year}-${month}-${day}`;
  }
  return `${year}-${month}-${day} ${match[4].padStart(2, "0")}:${match[5] ?? "00"}`;
}

export function normalizeClipText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function normalizeExcerpt(text: string, limit = 300): string {
  return normalizeClipText(text).slice(0, limit).trim();
}

function firstNonEmpty(values: readonly string[]): string {
  for (const value of values) {
    const trimmed = normalizeClipText(value);
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

function matches(doc: ClipDomDocument, selector: string): ClipDomElement[] {
  return Array.from(doc.querySelectorAll(selector));
}

/** `span.pl` 后紧邻的文本：文本节点直接取，元素节点取 textContent；跳过空文本。 */
function nextText(element: ClipDomElement): string {
  let node = element.nextSibling;
  while (node !== null) {
    if (node.nodeType === 3) {
      const text = normalizeClipText((node.textContent ?? "").replace(/^[:：\s]+/, ""));
      if (text.length > 0) {
        return text;
      }
    } else if (node.nodeType === 1) {
      const text = normalizeClipText(node.textContent ?? "");
      if (text.length > 0) {
        return text;
      }
    }
    node = node.nextSibling;
  }
  return "";
}

/** 选择器表达式 → 候选值（不判断字段语义）。支持 `@url`/`@date`/`@attr`/`::next-text`。 */
export function resolveSelector(doc: ClipDomDocument, expression: string, pageUrl: string): string[] {
  if (expression === "@url") {
    return pageUrl.length > 0 ? [pageUrl] : [];
  }
  if (expression === "@date") {
    const date = dateFromText(doc.documentElement.textContent ?? "");
    return date === null ? [] : [date];
  }
  if (expression.endsWith("::next-text")) {
    const selector = expression.slice(0, -"::next-text".length);
    return matches(doc, selector).map(nextText).filter((value) => value.length > 0);
  }
  const attr = /^(.*)@([\w-]+)$/.exec(expression);
  if (attr !== null) {
    const selector = attr[1] ?? "";
    const name = attr[2] ?? "";
    return matches(doc, selector)
      .map((element) => element.getAttribute(name) ?? "")
      .map(normalizeClipText)
      .filter((value) => value.length > 0);
  }
  return matches(doc, expression)
    .map((element) => normalizeClipText(element.textContent ?? ""))
    .filter((value) => value.length > 0);
}

function fallbackBody(doc: ClipDomDocument, excerptSelector: string): string {
  if (excerptSelector.length > 0) {
    // 选择器可能是 `meta[...]@content` / `::next-text` 等扩展语法；必须走 resolveSelector，
    // 不能把整串直接交给 querySelector（站点模板 body 缺失时会 SyntaxError）。
    const text = firstNonEmpty(resolveSelector(doc, excerptSelector, ""));
    if (text.length > 0) {
      return text;
    }
  }
  // P1b：通用模板没有 body/excerpt 选择器时不能返回空正文 —— 走语义容器回退。
  return resolveBodyFallback(doc);
}

/**
 * 一次建树，解析模板里的全部选择器 → 5 段渲染模型。
 * 坏 URL/空页面不抛异常：能落多少落多少，缺失字段记 `fieldMiss`。
 */
export function parseClip(html: string, template: ClipTemplate, options: ClipParseOptions = {}): ClipParseResult {
  const pageUrl = (options.url ?? "").trim();
  const now = options.now ?? (() => new Date());
  const parse = options.parseHtml ?? defaultParseHtml;
  const doc = parse(html);
  const selectors = template.selectors;
  const fieldMiss: string[] = [];
  const fields: ClipFields = {
    title: "",
    author: "",
    published_at: "",
    excerpt: "",
    tags: [],
    body: "",
    url: "",
  };

  const candidatesOf = (field: string): string[] => {
    const expression = selectors[field];
    return expression === undefined ? [] : resolveSelector(doc, expression, pageUrl);
  };
  const hasSelector = (field: string): boolean => selectors[field] !== undefined;

  const rawTitle = firstNonEmpty(candidatesOf("title"));
  let fallbackLevel = 0;
  if (rawTitle.length === 0) {
    fieldMiss.push("title");
    const fallback = resolveTitleFallback(doc, pageUrl);
    fields.title = fallback.title;
    fallbackLevel = fallback.level;
    fieldMiss.push(...fallback.missed);
  } else {
    fields.title = rawTitle;
  }

  fields.author = firstNonEmpty(candidatesOf("author"));
  if (fields.author.length === 0 && hasSelector("author")) {
    fieldMiss.push("author");
  }

  for (const candidate of candidatesOf("published_at")) {
    const date = dateFromText(candidate);
    if (date !== null) {
      fields.published_at = date;
      break;
    }
  }
  if (fields.published_at.length === 0 && hasSelector("published_at")) {
    fieldMiss.push("published_at");
  }

  fields.excerpt = normalizeExcerpt(firstNonEmpty(candidatesOf("excerpt")));
  if (fields.excerpt.length === 0 && hasSelector("excerpt")) {
    fieldMiss.push("excerpt");
  }

  fields.tags = candidatesOf("tags");
  if (fields.tags.length === 0 && hasSelector("tags")) {
    fieldMiss.push("tags");
  }

  const bodyParts = candidatesOf("body");
  fields.body = bodyParts.join("\n\n");
  if (fields.body.length === 0) {
    fields.body = fallbackBody(doc, selectors["excerpt"] ?? "");
    if (fields.body.length === 0 && hasSelector("body")) {
      fieldMiss.push("body");
    }
  }

  fields.url = firstNonEmpty(candidatesOf("url"));
  if (!isHttpUrl(fields.url)) {
    fields.url = isHttpUrl(pageUrl) ? pageUrl : "";
    fieldMiss.push("url");
  }

  const safeUrl = isHttpUrl(fields.url) ? fields.url : `https://${template.host}/`;
  const built = buildClipFrontmatter({
    url: safeUrl,
    clipped_at: toIsoTimestamp(now().getTime()),
    title: fields.title,
    body: html,
    site_template: template.id,
    templateIds: [template.id],
    capture_status: "ok",
  });
  if (!built.ok) {
    // 合法 URL + 合法时间下不会走到这里；保留显式失败面，不伪造 frontmatter。
    throw new Error(`parseClip: ${built.code} (${built.field})`);
  }

  return {
    frontmatter: built.frontmatter,
    body: fields.body,
    fieldMiss,
    fallbackLevel,
    fields,
    meta: {
      templateId: template.id,
      url: safeUrl,
      sourceHash: built.frontmatter.source_hash,
    },
  };
}

/* --------------------------------- 渲染 ---------------------------------- */

export const CLIP_SECTIONS = ["title", "byline", "excerpt", "body", "source"] as const;
export type ClipSection = (typeof CLIP_SECTIONS)[number];

export interface ClipBlockText {
  section: ClipSection;
  text: string;
}

/** 5 段文案：标题／作者与日期／摘要引用／正文／来源脚注。缺作者或日期时该段用 `—`。 */
export function clipBlockTexts(model: ClipParseResult): ClipBlockText[] {
  const bylineParts = [model.fields.author, model.fields.published_at].filter((part) => part.length > 0);
  return [
    { section: "title", text: model.frontmatter.title },
    { section: "byline", text: bylineParts.length === 0 ? "—" : bylineParts.join(" · ") },
    { section: "excerpt", text: model.fields.excerpt.length === 0 ? "—" : model.fields.excerpt },
    { section: "body", text: model.body.length === 0 ? "—" : model.body },
    { section: "source", text: t("features.webclip.cf5999b7", { v0: model.frontmatter.url }) },
  ];
}

export interface ClipCreateOptions {
  cls?: string;
  text?: string;
  attr?: Record<string, string>;
}

/** Obsidian `createEl` 的最小面（单测用 `MockEl`，GUI 用真实渲染进程里的 HTMLElement）。 */
export interface ClipRenderHost {
  createEl(tag: string, options?: ClipCreateOptions): ClipRenderHost;
  createDiv(options?: ClipCreateOptions): ClipRenderHost;
}

const SECTION_LABELS: Record<ClipSection, string> = {
  title: "features.webclip.748d7dc7",
  byline: "features.webclip.f0e243fa",
  excerpt: "features.webclip.46d4c1b4",
  body: "features.webclip.a0d95bc3",
  source: "features.webclip.c63f79e6",
};

/**
 * 模型 → DOM（只接收模型、只返回节点）。5 个 `[data-clip-block]`，正文按段落建 `<p>` 子节点，
 * 长文不会把块数撑大（A6：`[data-clip-block]` ≤40）。
 */
export function renderClipView(model: ClipParseResult, host: ClipRenderHost): ClipRenderHost {
  const root = host.createDiv({
    cls: "sl-clip-view",
    attr: { "data-clip-view": model.frontmatter.site_template, "data-clip-template": model.meta.templateId },
  });
  for (const block of clipBlockTexts(model)) {
    const blockEl = root.createDiv({
      cls: `sl-clip-block sl-clip-block-${block.section}`,
      attr: { "data-clip-block": block.section },
    });
    blockEl.createDiv({ cls: "sl-clip-block-label", text: t(SECTION_LABELS[block.section]) });
    if (block.section === "excerpt") {
      blockEl.createEl("blockquote", { cls: "sl-clip-quote", text: block.text });
      continue;
    }
    if (block.section === "body") {
      const paragraphs = block.text.split(/\n{2,}/).filter((part) => part.trim().length > 0);
      for (const paragraph of paragraphs) {
        blockEl.createEl("p", { cls: "sl-clip-paragraph", text: paragraph });
      }
      continue;
    }
    if (block.section === "source") {
      blockEl.createEl("a", {
        cls: "sl-clip-source",
        text: block.text,
        attr: { href: model.frontmatter.url, rel: "noopener" },
      });
      continue;
    }
    blockEl.createDiv({ cls: "sl-clip-text", text: block.text });
  }
  return root;
}

/** 笔记正文（写库由 P-59/P-61 负责；这里只给调用方拼 Markdown）。 */
export function renderClipMarkdown(model: ClipParseResult): string {
  return clipBlockTexts(model)
    .map((block) => {
      if (block.section === "title") {
        return `# ${block.text}`;
      }
      if (block.section === "excerpt") {
        return `> ${block.text}`;
      }
      if (block.section === "source") {
        return block.text;
      }
      return block.text;
    })
    .join("\n\n");
}
