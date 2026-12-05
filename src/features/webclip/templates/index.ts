/**
 * P-60 · 模板表与匹配规则（模板匹配直接复用 P-59 的 `matchTemplate`，不写第二份 host 归一化）
 *
 * `ClipTemplate` 是本卡渲染用的映射表；`TemplateRule` 是 P-59 `matchTemplate` 的规则形状。
 * 两者从同一份 `{id, host, pathPattern}` 派生，避免优先级/归一化口径漂移。
 *
 * v1.1-completeness P1b：站点模板从 2 个扩到 5 个（新增知乎/掘金/GitHub）。
 */

import type { TemplateRule } from "../template-match";
import type { ClipTemplate } from "../render";
import { DOUBAN_BOOK_TEMPLATE } from "./douban-book";
import { NEWS_CN_TEMPLATE } from "./news-cn";
import { ZHIHU_ANSWER_TEMPLATE } from "./zhihu-answer";
import { JUEJIN_POST_TEMPLATE } from "./juejin-post";
import { GITHUB_REPO_TEMPLATE } from "./github-repo";

export const CLIP_TEMPLATES: readonly ClipTemplate[] = [
  DOUBAN_BOOK_TEMPLATE,
  NEWS_CN_TEMPLATE,
  ZHIHU_ANSWER_TEMPLATE,
  JUEJIN_POST_TEMPLATE,
  GITHUB_REPO_TEMPLATE,
];

export const CLIP_TEMPLATE_RULES: readonly TemplateRule[] = [
  { id: DOUBAN_BOOK_TEMPLATE.id, host: DOUBAN_BOOK_TEMPLATE.host, pathPattern: DOUBAN_BOOK_TEMPLATE.pathPattern, priority: 80 },
  { id: ZHIHU_ANSWER_TEMPLATE.id, host: ZHIHU_ANSWER_TEMPLATE.host, pathPattern: ZHIHU_ANSWER_TEMPLATE.pathPattern, priority: 75 },
  { id: NEWS_CN_TEMPLATE.id, host: NEWS_CN_TEMPLATE.host, pathPattern: NEWS_CN_TEMPLATE.pathPattern, priority: 70 },
  { id: JUEJIN_POST_TEMPLATE.id, host: JUEJIN_POST_TEMPLATE.host, pathPattern: JUEJIN_POST_TEMPLATE.pathPattern, priority: 65 },
  { id: GITHUB_REPO_TEMPLATE.id, host: GITHUB_REPO_TEMPLATE.host, pathPattern: GITHUB_REPO_TEMPLATE.pathPattern, priority: 60 },
];

export const DEFAULT_CLIP_TEMPLATE_ID = "default";

/**
 * P-61：无站点命中时的通用模板（空选择器 → `render.ts` 走四级回退）。
 * 不是站点规则，不出现在匹配规则表里，只供导入端解析未命中 URL 时使用。
 */
export const DEFAULT_CLIP_TEMPLATE: ClipTemplate = {
  id: DEFAULT_CLIP_TEMPLATE_ID,
  host: "",
  pathPattern: "",
  selectors: {},
};

/** `buildClipFrontmatter` 校验 `site_template` 用的 id 表（含 `default`）。 */
export const CLIP_TEMPLATE_IDS: readonly string[] = [DEFAULT_CLIP_TEMPLATE_ID, ...CLIP_TEMPLATES.map((item) => item.id)];

export function templateById(id: string): ClipTemplate | null {
  if (id === DEFAULT_CLIP_TEMPLATE_ID) {
    return DEFAULT_CLIP_TEMPLATE;
  }
  return CLIP_TEMPLATES.find((item) => item.id === id) ?? null;
}

const TEMPLATE_NAMES: Record<string, string> = {
  default: "通用模板",
  "douban-book": "豆瓣读书",
  "news-cn": "新华网",
  "zhihu-answer": "知乎回答",
  "juejin-post": "掘金文章",
  "github-repo": "GitHub 仓库",
};

/** 模板下拉显示名（`default` = 通用模板）。 */
export function templateDisplayName(id: string): string {
  return TEMPLATE_NAMES[id] ?? id;
}
