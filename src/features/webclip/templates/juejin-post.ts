/**
 * v1.1-completeness P1b · 站点模板：掘金文章
 */

import type { ClipTemplate } from "../render";

export const JUEJIN_POST_TEMPLATE: ClipTemplate = {
  id: "juejin-post",
  host: "juejin.cn",
  pathPattern: "^/post/",
  selectors: {
    title: "h1.article-title",
    body: ".markdown-body p",
    author: ".author-name",
    excerpt: 'meta[name="description"]@content',
    url: 'link[rel="canonical"]@href',
    published_at: "@date",
  },
};
