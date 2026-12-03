/**
 * P-60 · 站点模板 → 字段映射（豆瓣读书）
 *
 * 卡面 6 条映射（`ClipTemplate.selectors` 的键即目标字段名，值见 `render.ts` 的迷你选择器表达式）：
 *   `#wrapper h1`→title、`#info a[href*="author"]`→author、`#info span.pl` 后首个文本节点→published_at、
 *   `#link-report .intro`→excerpt、`#db-tags-section a`→tags、页面 URL→url。
 *
 * `::next-text` 表示「取该元素后紧邻的文本（若是元素则取其文本）」；`@url` 表示直接使用调用方
 * 传入的页面 URL。本文件不解析、不渲染，只声明模板；解析器见 `../render.ts`。
 */

import type { ClipTemplate } from "../render";

export const DOUBAN_BOOK_TEMPLATE: ClipTemplate = {
  id: "douban-book",
  host: "book.douban.com",
  pathPattern: "^/subject/\\d+",
  selectors: {
    title: "#wrapper h1",
    author: '#info a[href*="author"]',
    published_at: "#info span.pl::next-text",
    excerpt: "#link-report .intro",
    tags: "#db-tags-section a",
    url: "@url",
  },
};
