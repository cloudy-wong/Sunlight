/**
 * P-68 · `sunlight-followup`「该联系谁」视图（F8/L3）。
 *
 * 数据链路（只读日记链接，不写日记 —— 与 F4 的边界）：
 *  1. `app.vault.getMarkdownFiles()` 按 `type` 分 client / journal（`metadataCache` 的 frontmatter）；
 *  2. `app.metadataCache.resolvedLinks` 只取「日记 → 客户」的链接（非日记来源直接不进来）；
 *  3. **生产消费方补 contexts**（P-67 审计 F-02）：对每个有链接的日记 `vault.cachedRead()` 读正文，
 *     用 `contexts.ts` 按 `## 联系` 标题分语境 —— 不传 contexts 时 20 条误报会有 3 条被写成联系；
 *  4. `inferContacts()` 给出每个客户的 `last_contact` / 来源 / 证据，`dueList()` 过滤排序分组成列表；
 *  5. 两个按钮走 `actions.ts`：已联系（A4/A6）/ 不是联系（A5），写后重新推断重渲染。
 *
 * 视图层不直接写库：写只经 `actions.ts` → `core/mutation/process.ts#writeFrontMatter`。
 * C-02：`onClose` 清 DOM/监听；`getViewState()` 纯函数；`setViewState()` 容忍缺字段/未知版本。
 */
import { ItemView, Notice, Platform, type App, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { LoopGuard } from "../../core/event-bus/loop-guard";
import { loadDeferredLeaf } from "../../core/view-kit/workbench";
import { markContacted, markNotContact, type ContactActionResult, type FollowupWriteHost } from "./actions";
import { clientAliases, normalizeClient, type ClientFields } from "./client-schema";
import { contextsFromJournalText, createTargetResolver } from "./contexts";
import type { LinkContext } from "./confidence";
import { DANGLING_LIST_LIMIT, danglingOf, type DanglingResult, type ReferenceInput } from "./dangling";
import {
  buildIdentityIndex,
  detectRenames,
  identitySummary,
  resolveIdentity,
  searchIdentities,
  type ClientIdentity,
  type IdentityIndex,
  type IdentityRecord,
  type IdentitySummary,
  type RenameCandidate,
} from "./identity";
import {
  applyFieldMerge,
  parseManagedFields,
  readFieldSnapshot,
  type FieldSnapshot,
  type MergeWriteResult,
} from "./merge-guard";
import { effectiveCadence, missingLinkStatus, type MissingLinkStatus } from "./missing-link";
import { fnv1a64 } from "../../core/mutation/mutation-id";
import {
  dueList,
  filterLiveClients,
  todayIso,
  FOLLOWUP_DEFAULT_LIMIT,
  FOLLOWUP_NEVER_LABEL,
  type FollowupClient,
  type FollowupList,
  type FollowupRow,
} from "./followup";
import {
  dateFromJournalPath,
  inferContacts,
  normalizeLinkPath,
  type ClientInference,
  type ClientRecord,
  type InferenceResult,
  type JournalRecord,
  type ResolvedLinksLike,
} from "./infer";
import {
  FOLLOWUP_ROW_MIN_HEIGHT,
  isNarrowFollowupViewport,
  mountFollowupList,
  type FollowupListStats,
} from "./mobile-list";
import { t } from "../../core/i18n/index";
import { mountViewHeader } from "../../ui/view-header";

export const FOLLOWUP_VIEW_TYPE = "sunlight-followup";
export const FOLLOWUP_COMMAND_ID = "open-followup";
export const FOLLOWUP_COMMAND_NAME = t("features.crm.291714b2");
/** C-02 §3：视图状态版本（唯一合法值）。 */
export const FOLLOWUP_VIEW_SCHEMA_VERSION = 1 as const;

/** C-02 §3 视图状态（`viewType` 不在 §1 冻结表，按 OPEN-20 同类口径记契约待办）。 */
export interface FollowupViewState {
  schemaVersion: 1;
  viewType: string;
  query: string;
  sort: { field: string; dir: "asc" | "desc" };
  filters: Record<string, string | string[]>;
  scrollTop: number;
  selection: string[];
  pageSize: number;
}

/** CDP/证据快照（`globalThis.__SL_FOLLOWUP_STATS__`）。 */
export interface FollowupViewStats {
  viewType: string;
  mode: "desktop" | "mobile";
  today: string;
  due_count: number;
  never_count: number;
  total: number;
  truncated: boolean;
  limit: number;
  rows: Array<{
    path: string;
    title: string;
    last_contact: string;
    cadence_days: number;
    overdue: number;
    due_date: string;
    source: string | null;
    last_contact_source: string;
    evidence_days: number;
    /** P-69：身份主键（路径）+ 展示名（冲突时带路径）。 */
    identity_id: string;
    identity_display: string;
    dangling: boolean;
    dangling_refs: string[];
    dangling_total: number;
    dangling_label: string;
    dangling_shown: string[];
    missing_link: boolean;
  }>;
  never: Array<{
    path: string;
    title: string;
    cadence_days: number;
    last_contact: string;
    identity_id: string;
    identity_display: string;
    dangling: boolean;
    dangling_refs: string[];
    dangling_label: string;
    missing_link: boolean;
  }>;
  /** P-69：身份冲突（E-CRM-AMBIGUOUS）。 */
  identity: IdentitySummary | null;
  /** P-69：悬空统计（A2/A5 + 边界表第 5 行）。 */
  dangling: {
    count: number;
    clients: string[];
    refs_total: number;
    list_limit: number;
  };
  /** P-69：链接缺失统计（A6）。 */
  missing: { count: number; clients: string[] };
  /** P-69：边界探针（第 6 行：无 cadence_days → 默认 14、不写回）。 */
  cadence_defaults: Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }>;
  /** P-69：渲染/收集期间的异常（A2/A6「无异常」）。 */
  errors: string[];
  inference: {
    links: number;
    contact_links: number;
    mention_links: number;
    non_journal_source_links: number;
    ignored_links: number;
    written: number;
    suggested: number;
    kept_user: number;
    none: number;
    clients: number;
  } | null;
  contexts: { journals_read: number; links_with_context: number };
  ghosts: string[];
  /** 模型侧渲染计数（真实像素由 CDP 侧量）。 */
  dom_rows: number;
  buttons: number;
  row_height: number;
  open_ms: number | null;
  at: string;
}

interface ClientEntry {
  readonly path: string;
  readonly title: string;
  readonly file: TFile;
  readonly fields: ClientFields;
  readonly aliases: string[];
  /** 原始 frontmatter（P-69：判「无 cadence_days 用默认 14」需要看键缺失，而不是归一后的值）。 */
  readonly raw: Record<string, unknown>;
}

interface JournalEntry {
  readonly path: string;
  readonly date: string;
  readonly file: TFile;
}

interface BuildResult {
  readonly list: FollowupList;
  readonly inference: InferenceResult | null;
  readonly entries: Map<string, ClientEntry>;
  readonly contexts: { journals_read: number; links_with_context: number };
  readonly ghosts: string[];
  readonly identity: IdentitySummary;
  readonly identities: IdentityIndex;
  readonly dangling: Map<string, DanglingResult>;
  readonly missing: Map<string, MissingLinkStatus>;
  readonly cadenceDefaults: Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }>;
  readonly journalLinks: Map<string, number>;
  readonly errors: string[];
}

/** A1 空态探针：用同一个渲染器渲一份空列表，返回文案与空态码（GUI 证据用）。 */
export function renderEmptyStateProbe(): { text: string; dataEmpty: string | null } {
  const host = document.createElement("div");
  const list: FollowupList = {
    today: todayIso(),
    rows: [],
    never: [],
    due_count: 0,
    never_count: 0,
    total: 0,
    truncated: false,
    limit: FOLLOWUP_DEFAULT_LIMIT,
    empty: true,
  };
  mountFollowupList(host, { list, mode: "desktop" });
  const empty = host.querySelector("[data-empty]");
  return { text: (host.textContent ?? "").trim(), dataEmpty: empty?.getAttribute("data-empty") ?? null };
}

export class FollowupView extends ItemView {
  private summaryEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private mounted: FollowupListStats | null = null;
  private list: FollowupList | null = null;
  private inference: InferenceResult | null = null;
  private entries = new Map<string, ClientEntry>();
  private contexts = { journals_read: 0, links_with_context: 0 };
  private ghosts: string[] = [];
  private identities: IdentityIndex | null = null;
  private identityInfo: IdentitySummary | null = null;
  private dangling = new Map<string, DanglingResult>();
  private missing = new Map<string, MissingLinkStatus>();
  private cadenceDefaults: Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }> = [];
  private journalLinks = new Map<string, number>();
  private buildErrors: string[] = [];
  private readonly guard = new LoopGuard();
  private resizeObserver: ResizeObserver | null = null;
  private openMs: number | null = null;
  private busy = false;
  private reloadQueued = false;

  override getViewType(): string {
    return FOLLOWUP_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return FOLLOWUP_COMMAND_NAME;
  }

  override getIcon(): string {
    return "users";
  }

  override async onOpen(): Promise<void> {
    const openedAt = typeof performance === "object" ? performance.now() : Date.now();
    this.contentEl.empty();
    const shell = this.contentEl.createDiv({ cls: "sl-followup" });
    shell.style.display = "flex";
    shell.style.flexDirection = "column";
    shell.style.height = "100%";
    shell.style.minWidth = "0";
    shell.style.overflow = "hidden";
    // R2-V8：内边距交给 styles.css（原先 4/0 让汇总条文字贴边）
    mountViewHeader(shell, t("features.crm.291714b2"));
    this.summaryEl = shell.createDiv({ cls: "sl-followup-summary" });
    const body = shell.createDiv({ cls: "sl-followup-body" });
    body.style.flex = "1 1 auto";
    body.style.minHeight = "0";
    body.style.minWidth = "0";
    body.style.overflowY = "auto";
    this.bodyEl = body;
    // 窄屏切换（375px / 真机）只重渲染列表，不重跑推断。
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.renderList());
      this.resizeObserver.observe(body);
    }

    await this.waitForIndex();
    await this.reloadAndRender();
    this.openMs = Math.round(((typeof performance === "object" ? performance.now() : Date.now()) - openedAt) * 100) / 100;
    this.publishStats();
    // 索引重建后刷新（C-02 §2.8：索引更新只经平台 metadataCache 通知）。
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        void this.reloadAndRender();
      }),
    );
  }

  override async onClose(): Promise<void> {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mounted = null;
    this.list = null;
    this.inference = null;
    this.entries.clear();
    this.identities = null;
    this.identityInfo = null;
    this.dangling.clear();
    this.missing.clear();
    this.cadenceDefaults = [];
    this.journalLinks.clear();
    this.buildErrors = [];
    this.contentEl.empty();
    this.summaryEl = null;
    this.bodyEl = null;
  }

  /**
   * 冷启动保护：`metadataCache.resolvedLinks` 在索引完成前是逐步填充的（dev-vault 有 5 万+ 文件，
   * `app:reload` 后立刻开视图会读到半份索引 → 链接数偏少甚至为 0）。这里等索引**源数量连续两次
   * 相同**（稳定）再推断，最多等 6 秒；已就绪的 vault 只多花 ~150ms。
   */
  private async waitForIndex(): Promise<void> {
    const count = (): number => Object.keys(this.app.metadataCache.resolvedLinks).length;
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));
    let previous = count();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await sleep(150);
      const next = count();
      if (previous > 0 && next === previous) {
        return;
      }
      previous = next;
    }
  }

  /** 重建数据 + 重渲染；并发调用合并成一次（写后刷新与 metadataCache 通知可能同时到）。 */
  private async reloadAndRender(): Promise<void> {
    if (this.busy) {
      this.reloadQueued = true;
      return;
    }
    this.busy = true;
    try {
      let built = await this.build();
      // 兜底：索引刚稳定但链接仍为 0、且确实有客户卡时，500ms 后重试一次（冷启动边角）。
      if (built.inference !== null && built.inference.stats.links_total === 0 && built.list.total > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        built = await this.build();
      }
      this.list = built.list;
      this.inference = built.inference;
      this.entries = built.entries;
      this.contexts = built.contexts;
      this.ghosts = built.ghosts;
      this.identities = built.identities;
      this.identityInfo = built.identity;
      this.dangling = built.dangling;
      this.missing = built.missing;
      this.cadenceDefaults = built.cadenceDefaults;
      this.journalLinks = built.journalLinks;
      this.buildErrors = built.errors;
      this.renderList();
      this.publishStats();
    } finally {
      this.busy = false;
      if (this.reloadQueued) {
        this.reloadQueued = false;
        void this.reloadAndRender();
      }
    }
  }

  /** 只读装配：clients / journals / links / contexts → inferContacts → dueList。 */
  private async build(): Promise<BuildResult> {
    const files = this.app.vault.getMarkdownFiles();
    const clientEntries: ClientEntry[] = [];
    const journalEntries: JournalEntry[] = [];
    for (const file of files) {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined) {
        continue;
      }
      if (frontmatter["type"] === "client") {
        clientEntries.push({
          path: normalizeLinkPath(file.path),
          title: file.basename,
          file,
          fields: normalizeClient(frontmatter, file.path).fields,
          aliases: clientAliases(frontmatter),
          raw: frontmatter,
        });
      } else if (frontmatter["type"] === "journal") {
        const rawDate = frontmatter["date"];
        const date =
          typeof rawDate === "string" && rawDate !== "" ? rawDate : (dateFromJournalPath(file.path) ?? "");
        if (date !== "") {
          journalEntries.push({ path: normalizeLinkPath(file.path), date, file });
        }
      }
    }

    const live = filterLiveClients(
      clientEntries.map((entry) => ({
        path: entry.path,
        title: entry.title,
        last_contact: entry.fields.last_contact,
        last_contact_source: entry.fields.last_contact_source,
        cadence_days: entry.fields.cadence_days,
      })),
      (path) => this.app.vault.getAbstractFileByPath(path) !== null,
    );
    const ghostSet = new Set(live.ghosts);
    const keptEntries = clientEntries.filter((entry) => !ghostSet.has(entry.path));

    const clientByPath = new Map<string, ClientEntry>();
    for (const entry of keptEntries) {
      clientByPath.set(entry.path, entry);
      clientByPath.set(entry.path.replace(/\.md$/i, ""), entry);
    }
    const journalByPath = new Map<string, JournalEntry>();
    for (const entry of journalEntries) {
      journalByPath.set(entry.path, entry);
      journalByPath.set(entry.path.replace(/\.md$/i, ""), entry);
    }

    // 只取「日记 → 客户」链接；非日记来源（会议纪要等）不进推断（与 F4 边界：只读日记链接）。
    const resolved = this.app.metadataCache.resolvedLinks as unknown as ResolvedLinksLike;
    const links: Record<string, Record<string, number>> = {};
    const sourceJournals: JournalEntry[] = [];
    for (const [sourceRaw, targets] of Object.entries(resolved)) {
      const source = normalizeLinkPath(sourceRaw);
      const journal = journalByPath.get(source) ?? journalByPath.get(source.replace(/\.md$/i, ""));
      if (journal === undefined) {
        continue;
      }
      let bucket: Record<string, number> | null = null;
      for (const [targetRaw, count] of Object.entries(targets)) {
        if (!Number.isFinite(count) || count <= 0) {
          continue;
        }
        const target = normalizeLinkPath(targetRaw);
        const client = clientByPath.get(target) ?? clientByPath.get(target.replace(/\.md$/i, ""));
        if (client === undefined) {
          continue;
        }
        bucket = bucket ?? {};
        bucket[client.path] = (bucket[client.path] ?? 0) + count;
      }
      if (bucket !== null) {
        links[journal.path] = bucket;
        sourceJournals.push(journal);
      }
    }

    // P-67 F-02：生产消费方从日记正文补 contexts（没有它，误报会被写成联系）。
    const resolveTarget = createTargetResolver(keptEntries.map((entry) => ({ path: entry.path, aliases: entry.aliases })));
    const contexts = new Map<string, LinkContext>();
    let linksWithContext = 0;
    for (const journal of sourceJournals) {
      let text = "";
      try {
        text = await this.app.vault.cachedRead(journal.file);
      } catch {
        continue;
      }
      const before = contexts.size;
      contextsFromJournalText(journal.path, text, resolveTarget, contexts);
      linksWithContext += contexts.size - before;
    }

    const today = todayIso();
    const clientRecords: ClientRecord[] = keptEntries.map((entry) => ({
      path: entry.path,
      aliases: entry.aliases,
      last_contact: entry.fields.last_contact,
      last_contact_source: entry.fields.last_contact_source,
      cadence_days: entry.fields.cadence_days,
      ignored_sources: entry.fields.ignored_sources,
    }));
    const journalRecords: JournalRecord[] = journalEntries.map((entry) => ({ path: entry.path, date: entry.date }));
    const inference = inferContacts({
      links: links as ResolvedLinksLike,
      journals: journalRecords,
      clients: clientRecords,
      contexts,
      today,
    });

    const byPath = new Map<string, ClientInference>();
    for (const row of inference.clients) {
      byPath.set(row.path, row);
    }

    // ---- P-69：身份（路径主键）、悬空引用、链接缺失 ----
    const identityIndex = buildIdentityIndex(
      keptEntries.map((entry) => ({ path: entry.path, aliases: entry.aliases })),
    );
    const identityInfo = identitySummary(identityIndex);

    const journalLinks = new Map<string, number>();
    for (const bucket of Object.values(links)) {
      for (const [clientPath, count] of Object.entries(bucket)) {
        if (Number.isFinite(count) && count > 0) {
          journalLinks.set(clientPath, (journalLinks.get(clientPath) ?? 0) + count);
        }
      }
    }

    const unresolved = this.app.metadataCache.unresolvedLinks as unknown as Record<
      string,
      Record<string, number>
    >;
    const danglingMap = new Map<string, DanglingResult>();
    const missingMap = new Map<string, MissingLinkStatus>();
    const cadenceDefaults: Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }> = [];
    const errors: string[] = [];

    const targetExists = (clientPath: string) => (target: string): boolean => {
      try {
        const linkpath = target.replace(/\.md$/i, "");
        const viaLink = this.app.metadataCache.getFirstLinkpathDest?.(linkpath, clientPath);
        if (viaLink !== undefined && viaLink !== null) {
          return true;
        }
        if (this.app.vault.getAbstractFileByPath(target) !== null) {
          return true;
        }
        return this.app.vault.getAbstractFileByPath(`${target}.md`) !== null;
      } catch {
        return false;
      }
    };

    for (const entry of keptEntries) {
      try {
        const references: ReferenceInput[] = [];
        const unresolvedForEntry =
          unresolved[entry.path] ?? unresolved[entry.path.replace(/\.md$/i, "")] ?? {};
        for (const [target, count] of Object.entries(unresolvedForEntry)) {
          if (Number.isFinite(count) && count > 0) {
            // 未解析链接本身就是笔记引用：哪怕目标名像订单号，也按 note 判悬空。
            references.push({ raw: target, kind: "note" });
          }
        }
        // A5：`order_ids` 里指向不存在笔记的引用也算悬空（但不删订单号）。
        for (const raw of entry.fields.order_ids) {
          references.push(raw);
        }
        const result = danglingOf({
          path: entry.path,
          references: [...references],
          exists: targetExists(entry.path),
          card_exists: this.app.vault.getAbstractFileByPath(entry.path) !== null,
          limit: DANGLING_LIST_LIMIT,
        });
        danglingMap.set(entry.path, result);
        if (result.error !== null) {
          errors.push(`${entry.path}: ${result.error}`);
        }

        const inferred = byPath.get(entry.path);
        const lastContact = inferred?.last_contact ?? entry.fields.last_contact;
        const status = missingLinkStatus({
          path: entry.path,
          last_contact: lastContact,
          last_contact_source: inferred?.last_contact_source ?? entry.fields.last_contact_source,
          journal_links: journalLinks.get(entry.path) ?? 0,
        });
        missingMap.set(entry.path, status);
        if (status.error !== null) {
          errors.push(`${entry.path}: ${status.error}`);
        }

        const cadence = effectiveCadence(entry.raw["cadence_days"]);
        if (cadence.defaulted) {
          cadenceDefaults.push({
            path: entry.path,
            cadence_days: cadence.value,
            defaulted: true,
            write_back: false,
          });
        }
      } catch (error) {
        errors.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const followupClients: FollowupClient[] = keptEntries.map((entry) => {
      const inferred = byPath.get(entry.path);
      const lastContact = inferred?.last_contact ?? entry.fields.last_contact;
      const lastContactSource = inferred?.last_contact_source ?? entry.fields.last_contact_source;
      const identity = identityIndex.byPath.get(entry.path);
      const dangling = danglingMap.get(entry.path);
      const missing = missingMap.get(entry.path);
      return {
        path: entry.path,
        title: entry.title,
        last_contact: lastContact,
        last_contact_source: lastContactSource,
        cadence_days: entry.fields.cadence_days,
        source: inferred !== undefined && inferred.action === "write" ? inferred.candidate_source : null,
        previous_last_contact: inferred?.previous_last_contact ?? entry.fields.last_contact,
        evidence: inferred?.contact_evidence,
        identity_id: identity?.id ?? entry.path,
        identity_display: identity?.display ?? entry.title,
        dangling: dangling?.dangling ?? false,
        dangling_refs: dangling?.dangling_refs ?? [],
        dangling_total: dangling?.summary.total ?? 0,
        dangling_label: dangling?.summary.label ?? "",
        missing_link: missing?.missing_link ?? false,
      };
    });

    return {
      list: dueList(followupClients, today),
      inference,
      entries: new Map(keptEntries.map((entry) => [entry.path, entry])),
      contexts: { journals_read: sourceJournals.length, links_with_context: linksWithContext },
      ghosts: live.ghosts,
      identity: identityInfo,
      identities: identityIndex,
      dangling: danglingMap,
      missing: missingMap,
      cadenceDefaults,
      journalLinks,
      errors,
    };
  }

  private currentMode(): "desktop" | "mobile" {
    const width = this.bodyEl?.clientWidth ?? this.contentEl.clientWidth ?? 0;
    return isNarrowFollowupViewport(width, Platform.isMobile) ? "mobile" : "desktop";
  }

  private renderList(): void {
    if (this.bodyEl === null || this.list === null) {
      return;
    }
    this.bodyEl.empty();
    const mode = this.currentMode();
    this.mounted = mountFollowupList(this.bodyEl, {
      list: this.list,
      mode,
      onContacted: (row) => void this.handleContacted(row.path),
      onNotContact: (row) => void this.handleNotContact(row),
    });
    if (this.summaryEl !== null) {
      const list = this.list;
      const suffix = mode === "mobile" ? t("features.crm.6fead5fb") : "";
      this.summaryEl.setText(
        t("features.crm.df27820d", { v0: list.due_count, v1: FOLLOWUP_NEVER_LABEL, v2: list.never_count, v3: list.today, v4: suffix }),
      );
    }
    this.publishStats();
  }

  private writeHost(): FollowupWriteHost {
    return {
      vault: this.app.vault,
      fileManager: this.app.fileManager,
      metadataCache: this.app.metadataCache,
      workspace: this.app.workspace,
      guard: this.guard,
    };
  }

  /** A4/A6 · 已联系。 */
  private async handleContacted(path: string): Promise<void> {
    const entry = this.entries.get(path);
    if (entry === undefined) {
      return;
    }
    const result = await markContacted(this.writeHost(), {
      path: entry.path,
      today: this.list?.today ?? todayIso(),
      fields: entry.fields,
    });
    this.lastAction = result;
    await this.reloadAndRender();
  }

  /** A5 · 不是联系：拉黑来源 + 必要时回退 last_contact。 */
  private async handleNotContact(row: FollowupRow): Promise<void> {
    const entry = this.entries.get(row.path);
    const source = row.source;
    if (entry === undefined || source === null || source === "") {
      return;
    }
    // 列表上的 last_contact 是**推断值**（可能尚未落盘），回退判断要用显示值，不能用磁盘旧值。
    const result = await markNotContact(this.writeHost(), {
      path: entry.path,
      today: this.list?.today ?? todayIso(),
      fields: { ...entry.fields, last_contact: row.last_contact, last_contact_source: row.last_contact_source },
      source,
      current_source: source,
      evidence: this.currentEvidence(row.path),
      previous_last_contact: entry.fields.last_contact,
    });
    this.lastAction = result;
    await this.reloadAndRender();
  }

  private currentEvidence(path: string): readonly { date: string; source: string }[] {
    const inferred = this.inference?.clients.find((row) => row.path === path);
    return inferred?.contact_evidence ?? [];
  }

  private lastAction: ContactActionResult | null = null;

  /** C-02 §4：纯函数（不读时钟、不读随机数、不触发写）。 */
  getViewState(): FollowupViewState {
    return {
      schemaVersion: FOLLOWUP_VIEW_SCHEMA_VERSION,
      viewType: FOLLOWUP_VIEW_TYPE,
      query: "",
      sort: { field: "overdue", dir: "desc" },
      filters: {},
      scrollTop: Math.max(0, Math.round(this.bodyEl?.scrollTop ?? 0)),
      selection: [],
      pageSize: FOLLOWUP_DEFAULT_LIMIT,
    };
  }

  /** C-02 §2.5：缺字段补默认、未知字段丢弃计数、不识别 schemaVersion 整体回默认。 */
  setViewState(next: unknown): { dropped: number } {
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      return { dropped: 1 };
    }
    const record = next as Record<string, unknown>;
    if (record["schemaVersion"] !== FOLLOWUP_VIEW_SCHEMA_VERSION) {
      return { dropped: Object.keys(record).length };
    }
    let dropped = 0;
    if (record["viewType"] !== undefined && record["viewType"] !== FOLLOWUP_VIEW_TYPE) {
      dropped += 1;
    }
    for (const key of Object.keys(record)) {
      if (!["schemaVersion", "viewType", "query", "sort", "filters", "scrollTop", "selection", "pageSize"].includes(key)) {
        dropped += 1;
      }
    }
    return { dropped };
  }

  override getState(): Record<string, unknown> {
    return { ...this.getViewState() } as unknown as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    this.setViewState(state);
  }

  /** 证据/命令共用：强制重建一次数据与 DOM（`p69.refresh()`）。 */
  async refreshNow(): Promise<void> {
    await this.reloadAndRender();
  }

  /** 证据用：本次构建的 P-69 数据快照（身份 / 悬空 / 缺失 / 默认 cadence / 异常）。 */
  probeData(): {
    identity: IdentitySummary | null;
    identities: ClientIdentity[];
    dangling: DanglingResult[];
    missing: MissingLinkStatus[];
    cadence_defaults: Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }>;
    errors: string[];
  } {
    return {
      identity: this.identityInfo,
      identities: this.identities === null ? [] : [...this.identities.byPath.values()],
      dangling: [...this.dangling.values()],
      missing: [...this.missing.values()],
      cadence_defaults: this.cadenceDefaults.map((entry) => ({ ...entry })),
      errors: [...this.buildErrors],
    };
  }

  private publishStats(): void {
    const list = this.list;
    const stats: FollowupViewStats = {
      viewType: FOLLOWUP_VIEW_TYPE,
      mode: this.currentMode(),
      today: list?.today ?? todayIso(),
      due_count: list?.due_count ?? 0,
      never_count: list?.never_count ?? 0,
      total: list?.total ?? 0,
      truncated: list?.truncated ?? false,
      limit: list?.limit ?? FOLLOWUP_DEFAULT_LIMIT,
      rows: (list?.rows ?? []).map((row) => {
        const result = this.dangling.get(row.path);
        return {
          path: row.path,
          title: row.title,
          last_contact: row.last_contact,
          cadence_days: row.cadence_days,
          overdue: row.overdue,
          due_date: row.due_date,
          source: row.source,
          last_contact_source: row.last_contact_source,
          evidence_days: row.evidence_days,
          identity_id: row.identity_id ?? row.path,
          identity_display: row.identity_display ?? row.title,
          dangling: row.dangling === true,
          dangling_refs: [...(row.dangling_refs ?? [])],
          dangling_total: row.dangling_total ?? 0,
          dangling_label: row.dangling_label ?? "",
          dangling_shown: (result?.summary.shown ?? []).slice(0, DANGLING_LIST_LIMIT),
          missing_link: row.missing_link === true,
        };
      }),
      never: (list?.never ?? []).map((row) => ({
        path: row.path,
        title: row.title,
        cadence_days: row.cadence_days,
        last_contact: row.last_contact,
        identity_id: row.identity_id ?? row.path,
        identity_display: row.identity_display ?? row.title,
        dangling: row.dangling === true,
        dangling_refs: [...(row.dangling_refs ?? [])],
        dangling_label: row.dangling_label ?? "",
        missing_link: row.missing_link === true,
      })),
      identity: this.identityInfo,
      dangling: {
        count: [...this.dangling.values()].filter((result) => result.dangling).length,
        clients: [...this.dangling.values()]
          .filter((result) => result.dangling)
          .map((result) => result.path)
          .sort(),
        refs_total: [...this.dangling.values()].reduce((total, result) => total + result.summary.total, 0),
        list_limit: DANGLING_LIST_LIMIT,
      },
      missing: {
        count: [...this.missing.values()].filter((status) => status.missing_link).length,
        clients: [...this.missing.values()]
          .filter((status) => status.missing_link)
          .map((status) => status.path)
          .sort(),
      },
      cadence_defaults: this.cadenceDefaults.map((entry) => ({ ...entry })),
      errors: [...this.buildErrors],
      inference:
        this.inference === null
          ? null
          : {
              links: this.inference.stats.links_total,
              contact_links: this.inference.stats.contact_links,
              mention_links: this.inference.stats.mention_links,
              non_journal_source_links: this.inference.stats.non_journal_source_links,
              ignored_links: this.inference.stats.ignored_links,
              written: this.inference.stats.written,
              suggested: this.inference.stats.suggested,
              kept_user: this.inference.stats.kept_user,
              none: this.inference.stats.none,
              clients: this.inference.stats.clients,
            },
      contexts: this.contexts,
      ghosts: this.ghosts,
      dom_rows: this.mounted?.rows ?? 0,
      buttons: this.mounted?.buttons ?? 0,
      row_height: FOLLOWUP_ROW_MIN_HEIGHT,
      open_ms: this.openMs,
      at: new Date().toISOString(),
    };
    (globalThis as Record<string, unknown>).__SL_FOLLOWUP_STATS__ = stats;
    (globalThis as Record<string, unknown>).__SL_FOLLOWUP_LAST_ACTION__ = this.lastAction;
  }
}

/** 打开「该联系谁」（命令与 CDP 共用）。 */
export async function openFollowup(app: App): Promise<WorkspaceLeaf> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: FOLLOWUP_VIEW_TYPE, active: true });
  await loadDeferredLeaf(leaf);
  return leaf;
}

export interface FollowupPluginHost {
  app: App;
  registerView(type: string, factory: (leaf: WorkspaceLeaf) => FollowupView): void;
  addCommand(command: { id: string; name: string; callback: () => void }): void;
}

/** 卸载/禁用时关掉本插件的 leaf（C-02 §2.6）。 */
export function detachFollowup(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[] } }): number {
  const leaves = app.workspace.getLeavesOfType(FOLLOWUP_VIEW_TYPE);
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}

/** `main.ts` 只加一行：注册 `sunlight-followup` 视图 + `open-followup` 命令 + CDP 探针。 */
/** P-69 证据用的一次提示记录（`new Notice` 真的弹过才记）。 */
export interface P69Notice {
  readonly text: string;
  readonly at: string;
  /** 哪个窗口发起的（证据里写 `window=main` / `window=popout`）。 */
  readonly window: string;
}

const p69Notices: P69Notice[] = [];

/** 证据用：本进程已提示过的并发/冲突提示（A3「冲突提示 1 次」）。 */
export function p69NoticeLog(): readonly P69Notice[] {
  return [...p69Notices];
}

export function resetP69Notices(): void {
  p69Notices.length = 0;
}

function findFollowupView(app: App): FollowupView | null {
  for (const leaf of app.workspace.getLeavesOfType(FOLLOWUP_VIEW_TYPE)) {
    if (leaf.view instanceof FollowupView) {
      return leaf.view;
    }
  }
  return null;
}

async function ensureFollowupView(app: App): Promise<FollowupView> {
  const existing = findFollowupView(app);
  if (existing !== null) {
    return existing;
  }
  await openFollowup(app);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    const view = findFollowupView(app);
    if (view !== null) {
      return view;
    }
  }
  throw new Error("sunlight-followup 视图未就绪");
}

/** `p69` 探针：只做读与「按字段合并」的写，不绕过 `core/mutation/process.ts`。 */
export interface P69Api {
  readonly viewType: string;
  readonly commandId: string;
  stats(): unknown;
  refresh(): Promise<boolean>;
  open(): Promise<WorkspaceLeaf>;
  identity(): {
    summary: IdentitySummary | null;
    rows: Array<{ id: string; path: string; title: string; aliases: string[]; display: string; ambiguous: boolean }>;
  };
  search(query: string): Array<{ id: string; path: string; display: string; via: string }>;
  resolve(name: string): ReturnType<typeof resolveIdentity>;
  dangling(): DanglingResult[];
  missing(): MissingLinkStatus[];
  cadenceDefaults(): Array<{ path: string; cadence_days: number; defaulted: boolean; write_back: false }>;
  errors(): string[];
  snapshot(path: string): Promise<FieldSnapshot>;
  cardState(path: string): Promise<{
    path: string;
    exists: boolean;
    content_hash: string;
    bytes: number;
    frontmatter: Record<string, unknown>;
    fields: Record<string, unknown>;
  }>;
  applyMerge(input: {
    path: string;
    base: Pick<FieldSnapshot, "fields" | "mtime">;
    patch: Record<string, unknown>;
    window?: string;
  }): Promise<MergeWriteResult & { notices_delivered: number; window: string | null }>;
  writeChannel(input: {
    path: string;
    channel: string;
    window?: string;
  }): Promise<{ base: FieldSnapshot; result: MergeWriteResult & { notices_delivered: number; window: string | null } }>;
  identityRecords(): Promise<IdentityRecord[]>;
  detectRenames(previous: readonly IdentityRecord[], current: readonly IdentityRecord[]): RenameCandidate[];
  notices(): readonly P69Notice[];
  /** 证据用：清空提示记录，返回清空前条数（A3 统计「本次并发只提示 1 次」）。 */
  resetNotices(): number;
  hashText(text: string): string;
}

function mergeHost(app: App): FollowupWriteHost {
  return {
    vault: app.vault,
    fileManager: app.fileManager,
    metadataCache: app.metadataCache,
    workspace: app.workspace,
    guard: new LoopGuard(),
    clock: () => Date.now(),
  };
}

function createP69Api(app: App): P69Api {
  const readCardState = async (path: string): Promise<{
    path: string;
    exists: boolean;
    content_hash: string;
    bytes: number;
    frontmatter: Record<string, unknown>;
    fields: Record<string, unknown>;
  }> => {
    const file = app.vault.getAbstractFileByPath(path) as TFile | null;
    let text = "";
    try {
      text = file === null ? "" : await app.vault.read(file);
    } catch {
      text = "";
    }
    return {
      path,
      exists: file !== null,
      content_hash: fnv1a64(text),
      bytes: text.length,
      frontmatter: file === null ? {} : ((app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>),
      fields: parseManagedFields(text),
    };
  };

  const applyMerge = async (input: {
    path: string;
    base: Pick<FieldSnapshot, "fields" | "mtime">;
    patch: Record<string, unknown>;
    window?: string;
  }): Promise<MergeWriteResult & { notices_delivered: number; window: string | null }> => {
    const result = await applyFieldMerge(mergeHost(app), {
      path: input.path,
      base: input.base,
      patch: input.patch,
    });
    let delivered = 0;
    if (result.notice !== null && result.notice_count === 1) {
      new Notice(result.notice);
      p69Notices.push({ text: result.notice, at: new Date().toISOString(), window: input.window ?? "unknown" });
      delivered = 1;
    }
    return { ...result, notices_delivered: delivered, window: input.window ?? null };
  };

  return {
    viewType: FOLLOWUP_VIEW_TYPE,
    commandId: FOLLOWUP_COMMAND_ID,
    stats: () => (globalThis as Record<string, unknown>).__SL_FOLLOWUP_STATS__ ?? null,
    refresh: async () => {
      const view = await ensureFollowupView(app);
      await view.refreshNow();
      return true;
    },
    open: () => openFollowup(app),
    identity: () => {
      const view = findFollowupView(app);
      const data = view?.probeData() ?? null;
      return {
        summary: data?.identity ?? null,
        rows: (data?.identities ?? []).map((identity) => ({
          id: identity.id,
          path: identity.path,
          title: identity.title,
          aliases: [...identity.aliases],
          display: identity.display,
          ambiguous: identity.ambiguous,
        })),
      };
    },
    search: (query) => {
      const view = findFollowupView(app);
      const data = view?.probeData() ?? null;
      const index = buildIdentityIndex(
        (data?.identities ?? []).map((identity) => ({ path: identity.path, aliases: identity.aliases })),
      );
      return searchIdentities(index, query).map((match) => ({
        id: match.id,
        path: match.path,
        display: match.display,
        via: match.via,
      }));
    },
    resolve: (name) => {
      const view = findFollowupView(app);
      const data = view?.probeData() ?? null;
      const index = buildIdentityIndex(
        (data?.identities ?? []).map((identity) => ({ path: identity.path, aliases: identity.aliases })),
      );
      return resolveIdentity(index, name);
    },
    dangling: () => findFollowupView(app)?.probeData().dangling ?? [],
    missing: () => findFollowupView(app)?.probeData().missing ?? [],
    cadenceDefaults: () => findFollowupView(app)?.probeData().cadence_defaults ?? [],
    errors: () => findFollowupView(app)?.probeData().errors ?? [],
    snapshot: async (path) => readFieldSnapshot(mergeHost(app), path),
    cardState: readCardState,
    applyMerge,
    writeChannel: async (input) => {
      const base = await readFieldSnapshot(mergeHost(app), input.path);
      const result = await applyMerge({
        path: input.path,
        base,
        patch: { channel: input.channel },
        window: input.window,
      });
      return { base, result };
    },
    identityRecords: async () => {
      const records: IdentityRecord[] = [];
      for (const file of app.vault.getMarkdownFiles()) {
        const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
        if (frontmatter === undefined || frontmatter["type"] !== "client") {
          continue;
        }
        let text = "";
        try {
          text = await app.vault.read(file);
        } catch {
          text = "";
        }
        records.push({
          path: normalizeLinkPath(file.path),
          aliases: clientAliases(frontmatter as Record<string, unknown>),
          contentHash: fnv1a64(text),
        });
      }
      records.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      return records;
    },
    detectRenames: (previous, current) => detectRenames(previous, current),
    notices: () => p69NoticeLog(),
    resetNotices: () => {
      const count = p69Notices.length;
      resetP69Notices();
      return count;
    },
    hashText: (text) => fnv1a64(text),
  };
}

/** `main.ts` 只加一行：注册 `sunlight-followup` 视图 + `open-followup` 命令 + CDP 探针。 */
export function attachFollowup(plugin: FollowupPluginHost): { detach: () => void } {
  plugin.registerView(FOLLOWUP_VIEW_TYPE, (leaf) => new FollowupView(leaf));
  plugin.addCommand({
    id: FOLLOWUP_COMMAND_ID,
    name: FOLLOWUP_COMMAND_NAME,
    callback: () => void openFollowup(plugin.app),
  });
  const api = createP69Api(plugin.app);
  // 两个窗口（popout）共享同一个插件实例对象：挂在实例上，popout 里 `app.plugins.plugins.sunlight.p69`
  // 也能拿到同一组函数（A3「真实两窗口」的证据通道；实测 `globalThis` 不跨窗口）。
  (plugin as unknown as { p69?: P69Api }).p69 = api;
  (globalThis as Record<string, unknown>).__SL_P69__ = api;
  (globalThis as Record<string, unknown>).__SL_FOLLOWUP__ = {
    viewType: FOLLOWUP_VIEW_TYPE,
    commandId: FOLLOWUP_COMMAND_ID,
    open: () => openFollowup(plugin.app),
    detach: () => detachFollowup(plugin.app),
    stats: () => (globalThis as Record<string, unknown>).__SL_FOLLOWUP_STATS__ ?? null,
    emptyProbe: () => renderEmptyStateProbe(),
    p69: api,
  };
  return { detach: () => detachFollowup(plugin.app) };
}
