/**
 * P-68 · 「该联系谁」列表的纯逻辑（无 I/O、无 `obsidian` import、时钟由调用方注入）。
 *
 * 口径（卡面 A1 + 深度附录 + 边界表）：
 *  - 入选条件：`today − last_contact > cadence_days`（**严格大于**；当天恰好到期不进列表）。
 *  - 超期天数：`overdue = today − last_contact − cadence_days`（天，>0）。
 *  - 排序：overdue 降序；同 overdue 按客户名升序；再同则按路径升序（可复现，不用随机/时间戳）。
 *  - 「从未联系」（`last_contact: ""`）**不参与** overdue 排序，单列一个 `never` 分组（失败模式②：
 *    空值当 0 天会把从未联系排到最前）。
 *  - 非法日期（`2026-13-45` 之类）不参与计算，也归到 `never` 分组（C-01 N-03 只保原文、不抛异常）。
 *  - 截断：默认 `FOLLOWUP_DEFAULT_LIMIT = 200` 行（C-02 §3 `pageSize` 默认值），超出记 `truncated: true`。
 */
import { addDays, daysBetween, isValidIsoDate } from "../../core/time/dates";
import { t } from "../../core/i18n/index";
import { CRM_DEFAULT_CADENCE_DAYS, type LastContactSource } from "./client-schema";

/** 「从未联系」分组标题（D8-03：空值单列，不排最前）。 */
export const FOLLOWUP_NEVER_LABEL = t("features.crm.d28f1c3b");
/** A1 空态文案（卡面逐字）。 */
export const FOLLOWUP_EMPTY_TEXT = t("features.crm.9bc7bb4c");
/** 列表截断上限（C-02 §3 pageSize 默认 200）。 */
export const FOLLOWUP_DEFAULT_LIMIT = 200;
/** A1「每条含 3 个字段」：上次联系 / 频率 / 超期天数。 */
export const FOLLOWUP_ROW_FIELD_COUNT = 3;
export const FOLLOWUP_FIELD_LAST_CONTACT = "last-contact";
export const FOLLOWUP_FIELD_CADENCE = "cadence";
export const FOLLOWUP_FIELD_OVERDUE = "overdue";

/** 列表消费的客户投影（schema 归一后的 7 字段 + 推断来源）。 */
export interface FollowupClient {
  readonly path: string;
  /** 客户名（文件名去 `.md`）。 */
  readonly title: string;
  /** `""` = 从未联系（C-01 §2）。 */
  readonly last_contact: string;
  readonly last_contact_source: LastContactSource;
  readonly cadence_days: number;
  /** 当前 `last_contact` 的证据来源日记路径（推断值才有；user 手改为 null）。 */
  readonly source?: string | null;
  /** 推断前卡片上的原值（「不是联系」回退用）。 */
  readonly previous_last_contact?: string;
  /** 推断给出的全部联系证据（日期 + 来源，降序用）。 */
  readonly evidence?: readonly ContactEvidence[];
  /** P-69 · 身份主键（= 库内相对路径；同名不同人靠它区分，A1）。 */
  readonly identity_id?: string;
  /** P-69 · 展示名（身份冲突时带路径，A1「列表出现两次（带文件路径区分）」）。 */
  readonly identity_display?: string;
  /** P-69 · 悬空引用（A2/A5）：只标记，不删卡。 */
  readonly dangling?: boolean;
  readonly dangling_refs?: readonly string[];
  /** P-69 · 悬空总数（边界表第 5 行：列表只显示前 5 条 + 计数）。 */
  readonly dangling_total?: number;
  /** P-69 · 悬空展示文案（`引用已失效 N 条`）。 */
  readonly dangling_label?: string;
  /** P-69 · 链接缺失（A6：无日记引用 → 「从未联系」）。 */
  readonly missing_link?: boolean;
}

export interface ContactEvidence {
  readonly date: string;
  readonly source: string;
}

/** A1 的一行：3 个字段 + 排序键。 */
export interface FollowupRow {
  readonly path: string;
  readonly title: string;
  readonly last_contact: string;
  readonly cadence_days: number;
  /** `last_contact + cadence_days`（当天到期日）。 */
  readonly due_date: string;
  /** `today − last_contact`（天）。 */
  readonly days_since: number;
  /** `today − last_contact − cadence_days`（天，>0）。 */
  readonly overdue: number;
  readonly last_contact_source: LastContactSource;
  readonly source: string | null;
  /** 推断给出的联系证据条数（A5「不是联系」能否回退看它）。 */
  readonly evidence_days: number;
  /** P-69 · 身份主键（路径）与展示名。 */
  readonly identity_id?: string;
  readonly identity_display?: string;
  /** P-69 · 悬空引用（A2/A5）：只标记，不删卡。 */
  readonly dangling?: boolean;
  readonly dangling_refs?: readonly string[];
  readonly dangling_total?: number;
  readonly dangling_label?: string;
  /** P-69 · 链接缺失（A6）。 */
  readonly missing_link?: boolean;
}

export interface FollowupNeverRow {
  readonly path: string;
  readonly title: string;
  readonly cadence_days: number;
  /** 非法日期保留原文供展示；合法空值为 `""`。 */
  readonly last_contact: string;
  /** P-69 · 身份主键/展示名（可选，P-68 调用方不传时按旧口径）。 */
  readonly identity_id?: string;
  readonly identity_display?: string;
  /** P-69 · 链接缺失（A6：`last_contact: ""` 且无日记引用）。 */
  readonly missing_link?: boolean;
  /** P-69 · 悬空引用（该行也可能同时悬空）。 */
  readonly dangling?: boolean;
  readonly dangling_refs?: readonly string[];
  readonly dangling_total?: number;
  readonly dangling_label?: string;
}

export interface FollowupList {
  readonly today: string;
  /** 超期行（已排序 + 截断）。 */
  readonly rows: readonly FollowupRow[];
  /** 「从未联系」分组（按客户名升序；不受 overdue 排序影响）。 */
  readonly never: readonly FollowupNeverRow[];
  /** 截断前的超期条数。 */
  readonly due_count: number;
  readonly never_count: number;
  readonly total: number;
  readonly truncated: boolean;
  readonly limit: number;
  readonly empty: boolean;
}

export interface DueListOptions {
  readonly limit?: number;
}

function normalizeCadence(raw: number): number {
  if (!Number.isFinite(raw)) {
    return CRM_DEFAULT_CADENCE_DAYS;
  }
  const rounded = Math.round(raw);
  if (rounded < 1) {
    return 1;
  }
  return rounded > 365 ? 365 : rounded;
}

/** 稳定文本比较：按 UTF-16 码元，和运行环境 locale 无关（可复现）。 */
export function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/** 本地日历日 `YYYY-MM-DD`（时钟由调用方注入，视图传 `new Date()`）。 */
export function todayIso(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface DueComputation {
  readonly days_since: number;
  readonly overdue: number;
  readonly due_date: string;
}

/**
 * 单个客户是否超期。返回 null = 不进「该联系谁」：
 *  - 从未联系 / 非法日期（走 `never` 分组）；
 *  - `today − last_contact ≤ cadence_days`（含当天恰好到期）。
 */
export function computeDue(client: Pick<FollowupClient, "last_contact" | "cadence_days">, today: string): DueComputation | null {
  if (!isValidIsoDate(today) || !isValidIsoDate(client.last_contact)) {
    return null;
  }
  const cadence = normalizeCadence(client.cadence_days);
  const daysSince = daysBetween(client.last_contact, today);
  const overdue = daysSince - cadence;
  if (overdue <= 0) {
    return null;
  }
  return { days_since: daysSince, overdue, due_date: addDays(client.last_contact, cadence) };
}

/** A1 排序：overdue 降序 → 客户名升序 → 路径升序。 */
export function compareFollowupRows(left: FollowupRow, right: FollowupRow): number {
  if (left.overdue !== right.overdue) {
    return right.overdue - left.overdue;
  }
  const byTitle = compareText(left.title, right.title);
  if (byTitle !== 0) {
    return byTitle;
  }
  return compareText(left.path, right.path);
}

/** 去重（同一路径只保留第一条；调用方给的顺序即文件顺序，稳定）。 */
export function dedupeClients(clients: readonly FollowupClient[]): FollowupClient[] {
  const seen = new Set<string>();
  const out: FollowupClient[] = [];
  for (const client of clients) {
    if (client.path === "" || seen.has(client.path)) {
      continue;
    }
    seen.add(client.path);
    out.push(client);
  }
  return out;
}

/**
 * 边界表第 3 行：客户被删除但缓存仍在 → 下次刷新重建索引，列表不出现幽灵行。
 * `exists` 由调用方注入（生产 = `app.vault.getAbstractFileByPath` 非 null）。
 */
export function filterLiveClients(
  clients: readonly FollowupClient[],
  exists: (path: string) => boolean,
): { clients: FollowupClient[]; ghosts: string[] } {
  const kept: FollowupClient[] = [];
  const ghosts: string[] = [];
  for (const client of clients) {
    if (exists(client.path)) {
      kept.push(client);
    } else {
      ghosts.push(client.path);
    }
  }
  return { clients: kept, ghosts };
}

/**
 * 「该联系谁」入口：过滤 → 分组 → 排序 → 截断。纯函数，同样输入恒等输出。
 */
export function dueList(clients: readonly FollowupClient[], today: string, options: DueListOptions = {}): FollowupList {
  const limit = options.limit ?? FOLLOWUP_DEFAULT_LIMIT;
  const unique = dedupeClients(clients);
  const rows: FollowupRow[] = [];
  const never: FollowupNeverRow[] = [];

  for (const client of unique) {
    const lastContact = client.last_contact;
    const identityId = client.identity_id ?? client.path;
    const identityDisplay = client.identity_display ?? client.title;
    const passThrough = {
      identity_id: identityId,
      identity_display: identityDisplay,
      dangling: client.dangling === true,
      dangling_refs: [...(client.dangling_refs ?? [])],
      dangling_total: client.dangling_total ?? (client.dangling_refs ?? []).length,
      dangling_label: client.dangling_label ?? "",
      missing_link: client.missing_link === true,
    };
    // 「从未联系」分组只收空值/非法日期；有效日期但未超期（含当天恰好到期）根本不进列表。
    if (!isValidIsoDate(lastContact)) {
      never.push({
        path: client.path,
        title: client.title,
        cadence_days: normalizeCadence(client.cadence_days),
        last_contact: lastContact,
        ...passThrough,
      });
      continue;
    }
    const due = computeDue(client, today);
    if (due === null) {
      continue;
    }
    rows.push({
      path: client.path,
      title: client.title,
      last_contact: client.last_contact,
      cadence_days: normalizeCadence(client.cadence_days),
      due_date: due.due_date,
      days_since: due.days_since,
      overdue: due.overdue,
      last_contact_source: client.last_contact_source,
      source: client.source ?? null,
      evidence_days: client.evidence?.length ?? 0,
      ...passThrough,
    });
  }

  rows.sort(compareFollowupRows);
  never.sort((left, right) => compareText(left.title, right.title) || compareText(left.path, right.path));

  const dueCount = rows.length;
  const truncated = dueCount > limit;
  const bounded = truncated ? rows.slice(0, limit) : rows;
  return {
    today,
    rows: bounded,
    never,
    due_count: dueCount,
    never_count: never.length,
    total: dueCount + never.length,
    truncated,
    limit,
    empty: dueCount === 0,
  };
}

/** A1 的三字段（渲染与证据共用同一口径，避免「断言里另算一套」）。 */
export function followupRowFields(row: FollowupRow): {
  last_contact: string;
  cadence_days: number;
  overdue: number;
  cadence_label: string;
  overdue_label: string;
} {
  return {
    last_contact: row.last_contact,
    cadence_days: row.cadence_days,
    overdue: row.overdue,
    cadence_label: `每 ${row.cadence_days} 天`,
    overdue_label: `超期 ${row.overdue} 天`,
  };
}

/**
 * A5「不是联系」的回退值：把该来源从证据里剔除后取剩余最近联系日；没有剩余证据则退回推断前原值。
 * 只在「当前 last_contact 正是该来源给出的日期」时由调用方使用。
 */
export function rollbackAfterIgnore(
  evidence: readonly ContactEvidence[] | undefined,
  ignoredSource: string,
  previousLastContact: string,
): { date: string; source: string | null; remaining: number } {
  const remaining = (evidence ?? []).filter(
    (item) => item.source !== ignoredSource && isValidIsoDate(item.date),
  );
  let best: ContactEvidence | null = null;
  for (const item of remaining) {
    if (best === null || item.date > best.date) {
      best = item;
    }
  }
  if (best === null) {
    return { date: previousLastContact, source: null, remaining: 0 };
  }
  return { date: best.date, source: best.source, remaining: remaining.length };
}

/** 当前 `last_contact` 是否由该来源给出（A5 只在这是真的时候回退，避免误伤 user 手改值）。 */
export function isProvenanceOf(
  client: Pick<FollowupClient, "last_contact" | "source" | "last_contact_source">,
  sourcePath: string,
): boolean {
  return client.last_contact_source === "inferred" && client.source === sourcePath;
}
