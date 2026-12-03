/**
 * P-67 · 从 `metadataCache.resolvedLinks` 反查「日记 → 客户」的最后联系日期。
 *
 * 卡面算法（深度附录）：`links = metadataCache.resolvedLinks`；对每个客户取「目标为客户端、
 * 源为日记」的最大日期；来源排除 `ignored_sources`；同一来源在 3 天内重复出现只计一次；
 * 复杂度 O(链接数)。
 *
 * 实现要点（对应卡面 4 条失败模式）：
 *  - 只认**索引里 type: journal 的文件**当来源（不是只看路径里有没有 `YYYY-MM-DD`）：
 *    `journals` 由索引层传入（路径 + `journal.date`），会议纪要/项目笔记里的 `[[客户]]` 一律
 *    算「非日记来源」被排除（失败模式①：把会议纪要里的提及当成联系）。
 *  - 一次 `links` 遍历完成全部分桶（每链接 1 次日记查表 + 1 次客户查表 = O(1)），
 *    不逐条读文件：`journals` / `clients` 各建一次 Map（失败模式④：1000 条 3s）。
 *  - `last_contact_source: user` 的客户只算不写（`action: "keep-user"`，失败模式②）。
 *  - 置信度由 `confidence.ts` 给：`<0.5` → `action: "suggest"`，只进「待确认」不写卡；
 *    误报（非联系语境）天然落在 0.3 上限里，误报写入恒为 0。
 *  - 日记被删 / 改名 → 该来源查不到 → 记 `non_journal_source`，`last_contact` 回退到下一个
 *    有效来源，不抛异常（边界表第 3 行）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：`resolvedLinks` 的形状由 Obsidian 侧适配传入，
 * 单测/证据脚本用同构对象（`Record<源路径, Record<目标路径, 次数>>`）。
 */
import type { LastContactSource } from "./client-schema";
import {
  CONFIDENCE_THRESHOLD,
  CONFIDENCE_WINDOW_DAYS,
  dedupeContactDays,
  scoreConfidence,
  type LinkContext,
} from "./confidence";

/** `MetadataCache.resolvedLinks` 的同构形状：源路径 → 目标路径 → 出现次数。 */
export interface ResolvedLinksLike {
  readonly [sourcePath: string]: { readonly [targetPath: string]: number };
}

export interface ClientRecord {
  readonly path: string;
  /** 别名（边界表第 2 行）：`aliases` 命中同一客户时不重复建卡。 */
  readonly aliases?: readonly string[];
  readonly last_contact?: string;
  readonly last_contact_source?: LastContactSource;
  readonly cadence_days?: number;
  /** 误报来源（日记路径）持久拉黑，推断时排除。 */
  readonly ignored_sources?: readonly string[];
}

/** 索引里的日记文件：路径 + `journal.date`（C-01 §2）。 */
export interface JournalRecord {
  readonly path: string;
  readonly date: string;
}

/** 上下文表：键 `${sourcePath}\u0000${targetPath}` → `contact`（联系）/ `mention`（仅提及）。 */
export type LinkContextMap = ReadonlyMap<string, LinkContext>;

export const LINK_CONTEXT_KEY_SEPARATOR = "\u0000";

export function linkContextKey(sourcePath: string, targetPath: string): string {
  return `${sourcePath}${LINK_CONTEXT_KEY_SEPARATOR}${targetPath}`;
}

/** Obsidian `normalizePath` 的等价纯函数（与 `core/index/vault-index.ts` 同口径）。 */
export function normalizeLinkPath(path: string): string {
  let normalized = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "");
  if (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** 去 `.md`（`resolvedLinks` 在部分版本里带扩展名、部分不带，两种都查）。 */
export function stripMarkdownExtension(path: string): string {
  return path.replace(/\.md$/i, "");
}

export function basenameWithoutExtension(path: string): string {
  const normalized = stripMarkdownExtension(normalizeLinkPath(path));
  const segments = normalized.split("/");
  return segments[segments.length - 1] ?? normalized;
}

/** 文件名日期兜底：`Journal/2026-11-02.md` → `2026-11-02`（仅当索引没给 `journal.date` 时用）。 */
export function dateFromJournalPath(path: string): string | null {
  const base = basenameWithoutExtension(path);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(base);
  return match === null ? null : `${match[1]}-${match[2]}-${match[3]}`;
}

export type InferenceAction = "write" | "keep-user" | "suggest" | "none";

export type ExclusionReason = "ignored_source" | "non_journal_source" | "mention_context";

export interface ExcludedSource {
  readonly source: string;
  readonly date: string | null;
  readonly reason: ExclusionReason;
}

/** P-68 · 联系证据（日期 + 来源路径）。 */
export interface ContactEvidenceEntry {
  readonly date: string;
  readonly source: string;
}

export interface ClientInference {
  readonly path: string;
  /** 推断结束后该卡片应有的 `last_contact`（`keep-user` 时 = 原值）。 */
  readonly last_contact: string;
  readonly previous_last_contact: string;
  readonly last_contact_source: LastContactSource;
  readonly action: InferenceAction;
  readonly candidate_date: string | null;
  readonly candidate_source: string | null;
  readonly candidate_context: LinkContext | null;
  readonly confidence: number;
  readonly confident: boolean;
  readonly window_ratio: number;
  /** 3 天去重后的联系日（升序），窗口/天数审计用。 */
  readonly contact_days: string[];
  /**
   * P-68 · 每条联系证据的「日期 + 来源日记」（按日期降序，同日期只留最后一次写入的来源）。
   * 只增字段、不改推断结果：P-68 的「不是联系」靠它把 `last_contact` 回退到下一个有效来源。
   */
  readonly contact_evidence: ContactEvidenceEntry[];
  /** 边界表第 5 行：`last_contact` 在未来 → 保留但不参与「该联系」。 */
  readonly future: boolean;
  readonly excluded_sources: ExcludedSource[];
}

export interface InferenceStats {
  readonly links_total: number;
  readonly link_iterations: number;
  readonly journal_lookups: number;
  readonly client_lookups: number;
  readonly non_journal_source_links: number;
  readonly unknown_target_links: number;
  readonly ignored_links: number;
  readonly mention_links: number;
  readonly contact_links: number;
  readonly clients: number;
  readonly written: number;
  readonly kept_user: number;
  readonly suggested: number;
  readonly none: number;
}

export interface InferenceResult {
  readonly clients: ClientInference[];
  readonly stats: InferenceStats;
  /** 复杂度自证：遍历次数必须等于链接条数（A2 / A6 的 O(链接数)）。 */
  readonly link_iterations: number;
  readonly complexity: "O(links)";
}

export interface InferOptions {
  readonly links: ResolvedLinksLike;
  readonly journals: readonly JournalRecord[];
  readonly clients: readonly ClientRecord[];
  readonly contexts?: LinkContextMap;
  /** 「今天」本地日期（未来判定 + 窗口终点都在这里；时钟由调用方注入）。 */
  readonly today: string;
  readonly windowDays?: number;
  readonly threshold?: number;
  /** 别名合并（默认 true）。 */
  readonly mergeAliases?: boolean;
}

interface Accumulator {
  readonly contact: Map<string, string>;
  readonly mention: Map<string, string>;
  readonly excluded: ExcludedSource[];
}

function emptyAccumulator(): Accumulator {
  return { contact: new Map<string, string>(), mention: new Map<string, string>(), excluded: [] };
}

/**
 * 推断全部客户的 `last_contact`。返回的每一行都是「该写什么」的纯数据，写回由调用方执行。
 */
export function inferContacts(options: InferOptions): InferenceResult {
  const windowDays = options.windowDays ?? CONFIDENCE_WINDOW_DAYS;
  const threshold = options.threshold ?? CONFIDENCE_THRESHOLD;
  const mergeAliases = options.mergeAliases !== false;

  // ---- 索引：日记（路径 / 去 .md / 文件名）→ 记录 ----
  const journalByPath = new Map<string, JournalRecord>();
  const journalByBase = new Map<string, JournalRecord>();
  for (const journal of options.journals) {
    const key = normalizeLinkPath(journal.path);
    const stripped = stripMarkdownExtension(key);
    if (!journalByPath.has(key)) {
      journalByPath.set(key, journal);
    }
    if (!journalByPath.has(stripped)) {
      journalByPath.set(stripped, journal);
    }
    const base = basenameWithoutExtension(key);
    if (!journalByBase.has(base)) {
      journalByBase.set(base, journal);
    }
  }

  // ---- 索引：客户（路径 / 去 .md / 文件名 / 别名）----
  const clientByPath = new Map<string, ClientRecord>();
  const clientByBase = new Map<string, ClientRecord>();
  const clientByAlias = new Map<string, ClientRecord>();
  for (const client of options.clients) {
    const key = normalizeLinkPath(client.path);
    const stripped = stripMarkdownExtension(key);
    if (!clientByPath.has(key)) {
      clientByPath.set(key, client);
    }
    if (!clientByPath.has(stripped)) {
      clientByPath.set(stripped, client);
    }
    const base = basenameWithoutExtension(key);
    if (!clientByBase.has(base)) {
      clientByBase.set(base, client);
    }
    if (mergeAliases) {
      for (const alias of client.aliases ?? []) {
        const name = alias.trim();
        if (name !== "" && !clientByAlias.has(name)) {
          clientByAlias.set(name, client);
        }
      }
    }
  }

  const ignoredByClient = new Map<string, Set<string>>();
  for (const client of options.clients) {
    const ignored = new Set<string>();
    for (const source of client.ignored_sources ?? []) {
      const key = normalizeLinkPath(source);
      ignored.add(key);
      ignored.add(stripMarkdownExtension(key));
    }
    ignoredByClient.set(normalizeLinkPath(client.path), ignored);
  }

  // ---- 一次遍历 links ----
  const accumulators = new Map<string, Accumulator>();
  let linksTotal = 0;
  let linkIterations = 0;
  let journalLookups = 0;
  let clientLookups = 0;
  let nonJournalSourceLinks = 0;
  let unknownTargetLinks = 0;
  let ignoredLinks = 0;
  let mentionLinks = 0;
  let contactLinks = 0;

  for (const [sourceRaw, targets] of Object.entries(options.links)) {
    linksTotal += 1;
    const source = normalizeLinkPath(sourceRaw);
    const journal =
      journalByPath.get(source) ??
      journalByPath.get(stripMarkdownExtension(source)) ??
      journalByBase.get(basenameWithoutExtension(source));
    journalLookups += 1;
    const sourceKey = normalizeLinkPath(journal?.path ?? source);

    for (const [targetRaw, count] of Object.entries(targets)) {
      linkIterations += 1;
      if (!Number.isFinite(count) || count <= 0) {
        continue;
      }
      const target = normalizeLinkPath(targetRaw);
      const client =
        clientByPath.get(target) ??
        clientByPath.get(stripMarkdownExtension(target)) ??
        clientByBase.get(basenameWithoutExtension(target)) ??
        clientByAlias.get(target) ??
        clientByAlias.get(basenameWithoutExtension(target));
      clientLookups += 1;
      if (client === undefined) {
        unknownTargetLinks += 1;
        continue;
      }
      const clientKey = normalizeLinkPath(client.path);
      let accumulator = accumulators.get(clientKey);
      if (accumulator === undefined) {
        accumulator = emptyAccumulator();
        accumulators.set(clientKey, accumulator);
      }

      // 日记被删/改名 → 索引里没有这条来源 → 该来源失效，回退到下一个有效来源，不抛异常。
      if (journal === undefined) {
        nonJournalSourceLinks += 1;
        accumulator.excluded.push({ source: sourceKey, date: dateFromJournalPath(source), reason: "non_journal_source" });
        continue;
      }
      const date = journal.date !== "" ? journal.date : dateFromJournalPath(sourceKey);
      if (date === null) {
        nonJournalSourceLinks += 1;
        accumulator.excluded.push({ source: sourceKey, date: null, reason: "non_journal_source" });
        continue;
      }

      const ignored = ignoredByClient.get(clientKey);
      if (ignored?.has(sourceKey) === true || ignored?.has(stripMarkdownExtension(sourceKey)) === true) {
        ignoredLinks += 1;
        accumulator.excluded.push({ source: sourceKey, date, reason: "ignored_source" });
        continue;
      }

      const context =
        options.contexts?.get(linkContextKey(sourceRaw, targetRaw)) ??
        options.contexts?.get(linkContextKey(sourceKey, clientKey)) ??
        options.contexts?.get(linkContextKey(source, target)) ??
        "contact";
      if (context === "mention") {
        mentionLinks += 1;
        accumulator.mention.set(date, sourceKey);
        accumulator.excluded.push({ source: sourceKey, date, reason: "mention_context" });
        continue;
      }
      contactLinks += 1;
      accumulator.contact.set(date, sourceKey);
    }
  }

  // ---- 每个客户结算 ----
  const rows: ClientInference[] = [];
  for (const client of options.clients) {
    const clientKey = normalizeLinkPath(client.path);
    const accumulator = accumulators.get(clientKey) ?? emptyAccumulator();
    const previousLastContact = typeof client.last_contact === "string" ? client.last_contact : "";
    const lastContactSource: LastContactSource = client.last_contact_source === "user" ? "user" : "inferred";

    const contactDates = [...accumulator.contact.keys()].sort();
    const contactEvidence: ContactEvidenceEntry[] = [...accumulator.contact.entries()]
      .map(([date, source]) => ({ date, source }))
      .sort((left, right) => (left.date === right.date ? 0 : left.date < right.date ? 1 : -1));
    const candidateDate = contactDates.length === 0 ? null : (contactDates[contactDates.length - 1] ?? null);
    const candidateSource = candidateDate === null ? null : (accumulator.contact.get(candidateDate) ?? null);
    const deduped = dedupeContactDays(contactDates);
    const score =
      candidateDate === null
        ? null
        : scoreConfidence({
            context: "contact",
            contact_days: deduped,
            anchor: candidateDate,
            windowDays,
            threshold,
          });

    let action: InferenceAction = "none";
    let lastContact = previousLastContact;
    if (lastContactSource === "user") {
      // 用户手改过：绝不覆盖（A3 / D8-04）。
      action = "keep-user";
    } else if (candidateDate !== null && score !== null) {
      if (score.confident) {
        action = "write";
        lastContact = candidateDate;
      } else {
        action = "suggest";
      }
    }

    const future = lastContact !== "" && options.today !== "" && lastContact > options.today;
    rows.push({
      path: clientKey,
      last_contact: lastContact,
      previous_last_contact: previousLastContact,
      last_contact_source: lastContactSource,
      action,
      candidate_date: candidateDate,
      candidate_source: candidateSource,
      candidate_context: candidateDate === null ? null : "contact",
      confidence: score === null ? 0 : score.score,
      confident: score === null ? false : score.confident,
      window_ratio: score === null ? 0 : score.window_ratio,
      contact_days: deduped,
      contact_evidence: contactEvidence,
      future,
      excluded_sources: accumulator.excluded,
    });
  }

  const stats: InferenceStats = {
    links_total: linksTotal,
    link_iterations: linkIterations,
    journal_lookups: journalLookups,
    client_lookups: clientLookups,
    non_journal_source_links: nonJournalSourceLinks,
    unknown_target_links: unknownTargetLinks,
    ignored_links: ignoredLinks,
    mention_links: mentionLinks,
    contact_links: contactLinks,
    clients: options.clients.length,
    written: rows.filter((row) => row.action === "write").length,
    kept_user: rows.filter((row) => row.action === "keep-user").length,
    suggested: rows.filter((row) => row.action === "suggest").length,
    none: rows.filter((row) => row.action === "none").length,
  };

  return { clients: rows, stats, link_iterations: linkIterations, complexity: "O(links)" };
}

/** 断言辅助：链接条数（一次遍历应恰好 === `stats.link_iterations`）。 */
export function countLinks(links: ResolvedLinksLike): number {
  let total = 0;
  for (const targets of Object.values(links)) {
    total += Object.keys(targets).length;
  }
  return total;
}

/** 把「来源 → 目标 → 次数」规范化成稳定形状（证据/哈希用）。 */
export function normalizeResolvedLinks(links: ResolvedLinksLike): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const source of Object.keys(links).sort()) {
    const targets = links[source];
    if (targets === undefined) {
      continue;
    }
    const sorted: Record<string, number> = {};
    for (const target of Object.keys(targets).sort()) {
      const count = targets[target];
      if (typeof count === "number") {
        sorted[target] = count;
      }
    }
    out[source] = sorted;
  }
  return out;
}
