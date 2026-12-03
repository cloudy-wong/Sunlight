/**
 * P-13 · 反链（A4）：只读 `metadataCache.resolvedLinks` 求反向索引。
 *
 * 卡面明确「不解析 `[[...]]` 文本」：自己正则扫会漏掉 `![[embeds]]`、canvas 卡片边与别名链接。
 * 这里一次 O(E) 遍历 `resolvedLinks`（E=边数），建 target → source 集合的反向 Map；
 * **按缓存给的键收，不按扩展名过滤**（`.canvas` 来源同样计入）。
 *
 * `pending`：`metadataCache` 尚未解析完（`initialized/didFinish=false`，或运行环境没给这两个
 * 标志且 `resolvedLinks` 还是空表）→ 返回空数组 + `pending: true`，不自行解析文本。
 */
import { normalizeIndexPath } from "../../core/index/vault-index";

export interface BacklinkCacheLike {
  /** 平台原样：源路径 → { 目标路径: 链接计数 }。 */
  resolvedLinks: Record<string, Record<string, number>>;
  /** Obsidian 运行时有的就绪标志（d.ts 未声明，按可选读取）。 */
  initialized?: boolean;
  didFinish?: boolean;
}

export interface BacklinkResult {
  sources: string[];
  pending: boolean;
}

/** target → 源文件集合（源路径保留平台原样，包括 `.canvas`）。 */
export function buildBacklinkIndex(resolvedLinks: Record<string, Record<string, number>>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const [source, targets] of Object.entries(resolvedLinks)) {
    if (source.length === 0 || targets === null || typeof targets !== "object") {
      continue;
    }
    for (const [target, count] of Object.entries(targets)) {
      if (typeof count !== "number" || count <= 0) {
        continue;
      }
      const key = normalizeIndexPath(target);
      let sources = index.get(key);
      if (sources === undefined) {
        sources = new Set<string>();
        index.set(key, sources);
      }
      sources.add(source);
    }
  }
  return index;
}

function cachePending(cache: BacklinkCacheLike | null | undefined): boolean {
  if (cache === null || cache === undefined || cache.resolvedLinks === null || cache.resolvedLinks === undefined) {
    return true;
  }
  if (cache.initialized === false || cache.didFinish === false) {
    return true;
  }
  if (cache.initialized === undefined && cache.didFinish === undefined) {
    return Object.keys(cache.resolvedLinks).length === 0;
  }
  return false;
}

/** `getBacklinks(targetPath)` 的源文件集合与 `resolvedLinks` 反向键集合必须逐值相等（差=0）。 */
export function getBacklinks(targetPath: string, cache: BacklinkCacheLike): BacklinkResult {
  if (cachePending(cache)) {
    return { sources: [], pending: true };
  }
  const index = buildBacklinkIndex(cache.resolvedLinks);
  const sources = index.get(normalizeIndexPath(targetPath));
  return { sources: sources === undefined ? [] : [...sources].sort(), pending: false };
}
