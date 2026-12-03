/**
 * P-59 · URL 归一与去重键（从 P-13 `src/features/capture/dedupe.ts` 原样下沉到 `core`）
 *
 * 为什么在 `core`：P-59 的剪藏去重必须复用 P-13 的 `dedupeKey`（卡面：只 import 不重写；
 * 被否方案①明确禁止第二套归一化）。而 `src/features/A/**` import `src/features/B/**`
 * 会被 `scripts/check-imports.mjs` 判失败（D2 §1 不变量 2），所以把**唯一一份**实现提到
 * `core/hash`：`capture/dedupe.ts` 与 `webclip/dedupe-window.ts` 都从这里取。
 *
 * 口径（P-13 卡面算法，逐字保留）：去 hash、剥 `utm_*`/`fbclid`、host 小写、去尾斜杠、query 排序；
 * `dedupeKey = sha1(urlNormalized)`（40 位 hex）。
 */

import { sha1Hex } from "./sha";

/** 追踪参数：`utm_*` 与 `fbclid` 不参与去重键（P-13 卡面算法）。 */
export function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("utm_") || lower === "fbclid";
}

/** `?a=1&b=2` 形式（按键、再按值排序）；无参数返回空串。 */
export function sortedQuery(params: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of params) {
    pairs.push([key, value]);
  }
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) {
      return left[0] < right[0] ? -1 : 1;
    }
    if (left[1] !== right[1]) {
      return left[1] < right[1] ? -1 : 1;
    }
    return 0;
  });
  if (pairs.length === 0) {
    return "";
  }
  return `?${pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`;
}

function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, "");
}

/**
 * P-13 卡面算法逐字实现：`host.toLowerCase() + pathname.replace(/\/$/,"") + sortedQuery(...)`。
 * 故意不带 scheme/port 之外的信息：同一篇文章的 http/https 两个地址归一成同一键。
 */
export function urlNormalized(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (isTrackingParam(key)) {
      url.searchParams.delete(key);
    }
  }
  return `${url.host.toLowerCase()}${stripTrailingSlash(url.pathname)}${sortedQuery(url.searchParams)}`;
}

/**
 * 写进 frontmatter 的 `url`（C-01：`http`/`https` 绝对 URL）：
 * 保留 scheme 与 port，剥追踪参数与 hash，host 小写，去尾斜杠（根路径也不留 `/`）。
 */
export function canonicalUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (isTrackingParam(key)) {
      url.searchParams.delete(key);
    }
  }
  return `${url.protocol}//${url.host.toLowerCase()}${stripTrailingSlash(url.pathname)}${sortedQuery(url.searchParams)}`;
}

/** 展示/文件名回退用 host（小写）。 */
export function hostOf(raw: string): string {
  return new URL(raw).host.toLowerCase();
}

/** 40 位小写十六进制。 */
export function dedupeKey(url: string): string {
  return sha1Hex(urlNormalized(url));
}
