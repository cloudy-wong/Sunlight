/**
 * P-68 · 日记正文 → 链接语境表（`contact` / `mention`），补 P-67 的 F-02 缺口。
 *
 * 背景（P-67 审计 F-02）：`inferContacts()` 的误报排除依赖调用方传 `contexts`；测试里由
 * `tests/helpers/crm-corpus.ts` 从日记标题构造，**生产侧原本没有消费方**。不传 contexts 时
 * 20 条误报里有 3 条会被当成联系写入。P-68 是第一个生产消费方，所以在视图里从日记正文补上：
 *
 *  - 逐篇日记扫 `## 标题`；标题含「联系」→ 该标题下的链接是 `contact`；
 *    其他标题（`## 会议纪要`、`## 工作`…）与无标题正文 → `mention`（保守：宁可只提示不写卡）。
 *  - `[[客户 A|显示名]]`、`[[客户 A#备注]]` 只取目标名；目标解析由调用方注入（视图用客户名/别名表）。
 *  - 语境键与 `infer.ts` 的 `linkContextKey()` 完全同源；同时写「带/不带 .md」两种写法，
 *    让 `resolvedLinks` 的两种路径形状都能命中。
 *
 * 纯函数、零 I/O、零 `obsidian` import：日记正文由视图用 `vault.cachedRead()` 读入后传进来。
 */
import type { LinkContext } from "./confidence";
import { basenameWithoutExtension, linkContextKey, normalizeLinkPath } from "./infer";

/** 联系语境的标题关键字（卡面口径：「## 联系」块）。 */
export const CONTACT_HEADING_KEYWORD = "联系";

/** 链接目标解析：原始 `[[...]]` 目标名 → 客户卡路径（解析不到返回 null）。 */
export type TargetResolver = (rawTarget: string) => string | null;

/** 从 `[[客户 A|显示名#备注]]` 里取目标名。 */
export function linkTarget(raw: string): string {
  return raw.split("|")[0]?.split("#")[0]?.trim() ?? "";
}

/** 一行是几级标题；不是标题返回 null。 */
export function headingOf(line: string): { level: number; title: string } | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  if (match === null) {
    return null;
  }
  return { level: (match[1] ?? "").length, title: match[2] ?? "" };
}

/** 标题 → 语境：含「联系」= contact，其余 = mention（`## 会议纪要` 落在 mention）。 */
export function contextOfHeading(title: string): LinkContext {
  return title.includes(CONTACT_HEADING_KEYWORD) ? "contact" : "mention";
}

/**
 * 扫一篇日记正文，把每条 `[[目标]]` 的语境写进 `into`（同一 `Map` 可跨篇累积）。
 * 返回写入的键数（便于证据里报「语境覆盖了 N 条链接」）。
 */
export function contextsFromJournalText(
  sourcePath: string,
  text: string,
  resolveTarget: TargetResolver,
  into: Map<string, LinkContext> = new Map(),
): Map<string, LinkContext> {
  const source = normalizeLinkPath(sourcePath);
  const sourceVariants = new Set([source, source.replace(/\.md$/i, "")]);
  let context: LinkContext = "mention";
  let written = 0;
  for (const line of text.split(/\r?\n/)) {
    const heading = headingOf(line);
    if (heading !== null) {
      context = contextOfHeading(heading.title);
      continue;
    }
    for (const match of line.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const resolved = resolveTarget(linkTarget(match[1] ?? ""));
      if (resolved === null || resolved === "") {
        continue;
      }
      const target = normalizeLinkPath(resolved);
      for (const sourceVariant of sourceVariants) {
        into.set(linkContextKey(sourceVariant, target), context);
        into.set(linkContextKey(sourceVariant, target.replace(/\.md$/i, "")), context);
      }
      written += 1;
    }
  }
  return into;
}

/** 客户名/别名 → 客户卡路径的解析器（视图建一次，所有日记共用）。 */
export function createTargetResolver(
  clients: readonly { readonly path: string; readonly aliases?: readonly string[] }[],
): TargetResolver {
  const byName = new Map<string, string>();
  const byAlias = new Map<string, string>();
  for (const client of clients) {
    const path = normalizeLinkPath(client.path);
    const base = basenameWithoutExtension(path);
    if (!byName.has(base)) {
      byName.set(base, path);
    }
    for (const alias of client.aliases ?? []) {
      const name = alias.trim();
      if (name !== "" && !byAlias.has(name)) {
        byAlias.set(name, path);
      }
    }
  }
  return (rawTarget: string): string | null => {
    const target = linkTarget(rawTarget);
    if (target === "") {
      return null;
    }
    return byName.get(target) ?? byAlias.get(target) ?? null;
  };
}
