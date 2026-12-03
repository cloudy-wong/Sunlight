/**
 * P-60 · 站点模板 → 字段映射（新华网新闻页）
 *
 * 卡面 6 条映射：
 *   `meta[name="description"]`→excerpt、日期串正则 `YYYY-MM-DD HH:mm`→published_at、
 *   `.article-content p`→正文、`h1`→title、`.source`→author、canonical 链接→url。
 *
 * `@date` 表示「对整页文本跑日期正则」；`@content`/`@href` 表示取属性；其余取 textContent。
 */

import type { ClipTemplate } from "../render";

export const NEWS_CN_TEMPLATE: ClipTemplate = {
  id: "news-cn",
  host: "news.cn",
  pathPattern: "^/(politics|finance|world)/",
  selectors: {
    excerpt: 'meta[name="description"]@content',
    published_at: "@date",
    body: ".article-content p",
    title: "h1",
    author: ".source",
    url: 'link[rel="canonical"]@href',
  },
};
