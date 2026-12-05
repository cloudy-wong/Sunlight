/**
 * v1.1-completeness P1b · 站点模板：GitHub 仓库 README
 */

import type { ClipTemplate } from "../render";

export const GITHUB_REPO_TEMPLATE: ClipTemplate = {
  id: "github-repo",
  host: "github.com",
  pathPattern: "^/[^/]+/[^/]+/?$",
  selectors: {
    title: "h1",
    body: "article.markdown-body p",
    excerpt: 'meta[name="description"]@content',
    url: 'link[rel="canonical"]@href',
  },
};
