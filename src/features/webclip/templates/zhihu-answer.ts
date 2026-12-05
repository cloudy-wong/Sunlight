/**
 * v1.1-completeness P1b · 站点模板：知乎问题回答页
 *
 * 选择器只覆盖知乎当前桌面结构的稳定类名；改版时回退到通用正文链（P1b 已补），
 * 不在解析层加站点正则兜底。
 */

import type { ClipTemplate } from "../render";

export const ZHIHU_ANSWER_TEMPLATE: ClipTemplate = {
  id: "zhihu-answer",
  host: "zhihu.com",
  pathPattern: "^/question/",
  selectors: {
    title: "h1.QuestionHeader-title",
    body: ".RichText p",
    author: ".AuthorInfo-name",
    excerpt: 'meta[name="description"]@content',
    url: 'link[rel="canonical"]@href',
    published_at: "@date",
  },
};
