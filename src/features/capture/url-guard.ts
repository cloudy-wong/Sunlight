/**
 * P-18 · 采集 URL 边界守卫（卡片动作 2 / 边界表前三行）
 *
 * 纯函数、零平台依赖：Node 单测、真实 Obsidian 渲染进程、迁移/并发取证脚本共用同一份代码。
 * 判定顺序固定为「长度 → scheme → host」：
 *  - 长度 > {@link MAX_URL_LENGTH}（JS 字符串长度，UTF-16 码元）→ `CAP-BAD-URL-LENGTH`；
 *  - scheme 不在 `http`/`https` 白名单（含无 scheme、空串）→ `CAP-BAD-URL-SCHEME`；
 *  - `new URL()` 解析失败或 host 为空（`http://`、`http:///x`）→ `CAP-BAD-URL-HOST`。
 *
 * 失败模式④：坏 URL 抛异常会中断整批采集，因此这里一律返回分类码，**不抛出**。
 * `ok: true` 时返回 `trim()` 后的原文（不改写 query / host 大小写；规范化由 dedupe 层负责）。
 */

/** 卡面阈值：URL 长度 ≤ 2048。 */
export const MAX_URL_LENGTH = 2048 as const;

/** 卡面白名单：只放 http/https（`javascript:` / `file:` / `data:` 一律拒）。 */
export const ALLOWED_URL_SCHEMES = ["http", "https"] as const;
export type AllowedUrlScheme = (typeof ALLOWED_URL_SCHEMES)[number];

/** 边界表三行对应的分类码。 */
export type UrlGuardCode = "CAP-BAD-URL-HOST" | "CAP-BAD-URL-SCHEME" | "CAP-BAD-URL-LENGTH";

export type UrlGuardResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly code: UrlGuardCode };

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

/** scheme 是否在 C-01 `source.url` 允许的 http/https 白名单内。 */
export function isAllowedUrlScheme(scheme: string): scheme is AllowedUrlScheme {
  return (ALLOWED_URL_SCHEMES as readonly string[]).includes(scheme.toLowerCase());
}

/**
 * 采集入口守卫。任何非法输入都返回 `{ok:false, code}`，调用方据此短路（不写库、不清剪贴板）。
 */
export function guardUrl(raw: string): UrlGuardResult {
  const url = raw.trim();
  if (url.length > MAX_URL_LENGTH) {
    return { ok: false, code: "CAP-BAD-URL-LENGTH" };
  }
  const match = SCHEME_RE.exec(url);
  const scheme = match?.[1]?.toLowerCase();
  if (scheme === undefined || !isAllowedUrlScheme(scheme)) {
    return { ok: false, code: "CAP-BAD-URL-SCHEME" };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // `http://`、`http://:80`、`https:///x`：scheme 合法但 host 不完整。
    return { ok: false, code: "CAP-BAD-URL-HOST" };
  }
  if (parsed.host.length === 0) {
    return { ok: false, code: "CAP-BAD-URL-HOST" };
  }
  return { ok: true, url };
}
