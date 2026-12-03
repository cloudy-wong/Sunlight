/**
 * P-13 · 采集去重键（卡面「算法」段 + C-01 `source.url`）
 *
 * P-59 起：哈希与 URL 归一的**唯一实现**下沉到 `src/core/hash/{sha,url-key}.ts`
 * （跨域复用需要——`src/features/webclip/dedupe-window.ts` 必须调同一个 `dedupeKey`，
 * 而 `features/A` import `features/B` 会被 `scripts/check-imports.mjs` 判失败）。
 * 本文件保留 P-13 的全部导出名与原有语义（`capture/**` 与 `tests/unit/capture-dedupe.spec.ts`
 * 的 import 路径不变），只是转发到 core，不复制第二份算法。
 *
 * - `urlNormalized`：去 hash、剥 `utm_*`/`fbclid`、host 小写、去尾斜杠、query 排序；
 * - `dedupeKey = sha1(urlNormalized)`（40 位 hex）；
 * - `contentHash = sha256(bodyNormalized)`（64 位 hex）；
 * - `bodyNormalized`：去首尾空白 + CRLF 转 LF + 连续空行并 1。
 */

import { sha256Hex } from "../../core/hash/sha";
import { canonicalUrl, dedupeKey, hostOf, isTrackingParam, sortedQuery, urlNormalized } from "../../core/hash/url-key";

export { canonicalUrl, dedupeKey, hostOf, isTrackingParam, sortedQuery, urlNormalized };
export { sha1Hex, sha256Hex } from "../../core/hash/sha";

/** 去首尾空白 + CRLF 转 LF + 连续空行并 1。 */
export function bodyNormalized(body: string): string {
  const lf = body.replace(/\r\n?/g, "\n");
  const collapsed = lf.replace(/\n{3,}/g, "\n\n");
  return collapsed.trim();
}

/** 64 位小写十六进制。 */
export function contentHash(body: string): string {
  return sha256Hex(bodyNormalized(body));
}

/* ------------------------------- 去重状态 ---------------------------------- */

export interface DedupeState {
  /** dedupeKey → 已入库笔记路径。 */
  readonly byKey: Map<string, string>;
  /** content_hash → 已入库笔记路径（同文不同址）。 */
  readonly byContent: Map<string, string>;
}

export function createDedupeState(): DedupeState {
  return { byKey: new Map<string, string>(), byContent: new Map<string, string>() };
}
