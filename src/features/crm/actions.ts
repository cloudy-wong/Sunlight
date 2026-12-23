/**
 * P-68 · 「该联系谁」的两个纠错动作（写库只经 `core/mutation/process.ts`）。
 *
 * A4「已联系」：一次 `processFrontMatter` 原子写 `last_contact = today` + `last_contact_source = user` +
 *   `contact_log` 追加一条 `{date, source: "user", mutationId}`；同一天第二次点击不再写第二条日志。
 * A6「连点两次」：重复事件用**当天那条 contact_log 的 mutationId** 走 C-04 §5 的 5 秒同 id 丢弃，
 *   第二次点击 `dropped = true`、`drop_reason = "mutation_id"`、零写盘。
 * A5「不是联系」：`ignored_sources` 追加来源（持久拉黑）；若当前 `last_contact` 正是该来源给出的，
 *   回退到剩余证据里最近的联系日（`followup.rollbackAfterIgnore`），没有剩余证据则退回推断前原值。
 *
 * contact_log 边界（卡面边界表第 4 行）：超过 100 条只保留最近 100 条，并写 `contact_log_truncated: true`。
 *
 * 纯逻辑 + 注入宿主（`MutationHost` 同形）；不 import `obsidian`，Node 单测与渲染进程共用。
 */
import { LoopGuard } from "../../core/event-bus/loop-guard";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { writeFrontMatter, type MutationHost } from "../../core/mutation/process";
import { isValidIsoDate } from "../../core/time/dates";
import { addIgnoredSource, type ClientFields } from "./client-schema";
import { rollbackAfterIgnore, type ContactEvidence } from "./followup";

/** 客户卡上的日志字段（P-68 追加的可选字段；C-01 §7「新增可选字段」流程，契约追加记在 run.log）。 */
export const CONTACT_LOG_FIELD = "contact_log";
export const CONTACT_LOG_TRUNCATED_FIELD = "contact_log_truncated";
export const CONTACT_LOG_MAX = 100;
export const CONTACT_LOG_SOURCE_USER = "user";
export const FOLLOWUP_WRITE_SOURCE = "feature.crm-followup";
export const FOLLOWUP_WRITE_EVENT = "sunlight:write";

export interface ContactLogEntry {
  readonly date: string;
  readonly source: string;
  /** C-04 信封 id：同一天重复点击时复用它做 5 秒去重。 */
  readonly mutationId?: string;
}

export interface ParsedContactLog {
  readonly entries: ContactLogEntry[];
  readonly invalid: number;
}

/** 读 contact_log：容忍 `null` / 非数组 / 坏条目（不抛异常，坏条目计入 invalid）。 */
export function parseContactLog(raw: unknown): ParsedContactLog {
  if (!Array.isArray(raw)) {
    return { entries: [], invalid: raw === undefined || raw === null ? 0 : 1 };
  }
  const entries: ContactLogEntry[] = [];
  let invalid = 0;
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      invalid += 1;
      continue;
    }
    const record = item as Record<string, unknown>;
    const date = record["date"];
    const source = record["source"];
    const mutationId = record["mutationId"];
    if (typeof date !== "string" || !isValidIsoDate(date) || typeof source !== "string" || source === "") {
      invalid += 1;
      continue;
    }
    entries.push({
      date,
      source,
      ...(typeof mutationId === "string" && mutationId !== "" ? { mutationId } : {}),
    });
  }
  return { entries, invalid };
}

export interface AppendContactLogResult {
  readonly entries: ContactLogEntry[];
  readonly added: boolean;
  readonly truncated: boolean;
}

/** 追加一条日志：同一天（同 date）只留一条（A6）；超过 100 条保留最近 100 条 + truncated。 */
export function appendContactLog(
  entries: readonly ContactLogEntry[],
  entry: ContactLogEntry,
  max = CONTACT_LOG_MAX,
): AppendContactLogResult {
  if (entries.some((existing) => existing.date === entry.date)) {
    return { entries: [...entries], added: false, truncated: false };
  }
  const next = [...entries, entry];
  if (next.length > max) {
    return { entries: next.slice(next.length - max), added: true, truncated: true };
  }
  return { entries: next, added: true, truncated: false };
}

/** 写库宿主：`MutationHost` + 事件总线 + 时钟 + 回环守卫（都可注入，默认走进程单例）。 */
export interface FollowupWriteHost extends MutationHost {
  readonly workspace?: { trigger?(name: string, ...args: unknown[]): unknown };
  readonly guard?: LoopGuard;
  /** 单调时钟（毫秒）；默认 `Date.now`。 */
  readonly clock?: () => number;
}

const defaultGuard = new LoopGuard();

/** 证据用：默认守卫的丢弃计数（A6 的 dropped）。 */
export function followupGuardStats(): { dropped: number; echoDropped: number } {
  const snapshot = defaultGuard.snapshot();
  return { dropped: snapshot.dropped, echoDropped: snapshot.echoDropped };
}

export type ContactActionKind = "contacted" | "ignored" | "deduped" | "failed";

export interface ContactActionResult {
  readonly ok: boolean;
  readonly action: ContactActionKind;
  readonly path: string;
  readonly today: string;
  readonly mutationId: string;
  /** A6：重复事件被 5 秒同 id 丢弃。 */
  readonly dropped: boolean;
  readonly drop_reason: "mutation_id" | "duplicate_date" | null;
  readonly patch: Record<string, unknown>;
  readonly last_contact_before: string;
  readonly last_contact_after: string;
  readonly contact_log_count: number;
  readonly contact_log_truncated: boolean;
  /** A5 专用：`ignored_sources` 写回后的完整列表。 */
  readonly ignored_sources?: string[];
  /** A5 专用：回退目标。 */
  readonly rollback?: { readonly date: string; readonly source: string | null; readonly remaining: number } | null;
  readonly reason: string | null;
  readonly at: string;
}

interface ActionGlobal {
  __SL_FOLLOWUP_ACTIONS__?: ContactActionResult[];
}

/** 证据用：本进程内两个动作的完整返回（CDP 直接读 `globalThis.__SL_FOLLOWUP_ACTIONS__`）。 */
export function followupActions(): readonly ContactActionResult[] {
  const scope = window as unknown as ActionGlobal;
  return [...(scope.__SL_FOLLOWUP_ACTIONS__ ?? [])];
}

export function resetFollowupActions(): void {
  (window as unknown as ActionGlobal).__SL_FOLLOWUP_ACTIONS__ = [];
}

function recordAction(result: ContactActionResult): ContactActionResult {
  const scope = window as unknown as ActionGlobal;
  const list = scope.__SL_FOLLOWUP_ACTIONS__ ?? [];
  list.push(result);
  scope.__SL_FOLLOWUP_ACTIONS__ = list;
  return result;
}

/** 进程内 contact_log 影子表：写完立即记住，避免 metadataCache 尚未刷新时的重复写（A6）。 */
const ledger = new Map<string, ContactLogEntry[]>();

function memoryContactLog(path: string): readonly ContactLogEntry[] {
  return ledger.get(path) ?? [];
}

function rememberContactLog(path: string, entries: readonly ContactLogEntry[]): void {
  ledger.set(path, [...entries]);
}

/** 测试/证据用：清空影子表。 */
export function resetContactLogCache(): void {
  ledger.clear();
}

function readFrontmatter(host: MutationHost, path: string): Record<string, unknown> {
  try {
    const ref = host.vault.getAbstractFileByPath?.(path) ?? { path };
    const frontmatter = host.metadataCache?.getFileCache(ref)?.frontmatter;
    return frontmatter ?? {};
  } catch {
    return {};
  }
}

function mergedLog(host: MutationHost, path: string): { entries: ContactLogEntry[]; truncated: boolean; invalid: number } {
  const frontmatter = readFrontmatter(host, path);
  const disk = parseContactLog(frontmatter[CONTACT_LOG_FIELD]);
  const truncated = frontmatter[CONTACT_LOG_TRUNCATED_FIELD] === true;
  // 磁盘 + 影子表按 date 合并（影子表更新，优先）。
  const byDate = new Map<string, ContactLogEntry>();
  for (const entry of disk.entries) {
    byDate.set(entry.date, entry);
  }
  for (const entry of memoryContactLog(path)) {
    byDate.set(entry.date, entry);
  }
  const entries = [...byDate.values()].sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0));
  return { entries, truncated, invalid: disk.invalid };
}

function nowIso(host: FollowupWriteHost): string {
  const date = host.clock === undefined ? new Date() : new Date(host.clock());
  return date.toISOString();
}

export interface MarkContactedInput {
  readonly path: string;
  /** 本地日期 `YYYY-MM-DD`（视图用 `todayIso()` 注入）。 */
  readonly today: string;
  readonly fields: Pick<ClientFields, "last_contact" | "last_contact_source">;
}

/**
 * A4/A6 · 点「已联系」：写 `last_contact` + `last_contact_source: user` + `contact_log` 追加。
 *
 * 两次点击的行为：
 *  1. 第一次：新 mutationId → `processFrontMatter` 一次原子写 → `sunlight:write` 事件；
 *  2. 第二次（同一天）：取当天日志里的 mutationId 过 5 秒守卫 → `dropped=true`、零写盘。
 */
export async function markContacted(host: FollowupWriteHost, input: MarkContactedInput): Promise<ContactActionResult> {
  const guard = host.guard ?? defaultGuard;
  const clock = host.clock ?? (() => Date.now());
  const fm = readFrontmatter(host, input.path);
  const before = typeof fm["last_contact"] === "string" ? fm["last_contact"] : input.fields.last_contact;
  const log = mergedLog(host, input.path);
  const sameDay = log.entries.find((entry) => entry.date === input.today);

  if (sameDay !== undefined) {
    // A6：当天已有记录 → 复用它的 mutationId 过 5 秒窗口；窗口内第二次点击 = 同 id 丢弃。
    const mutationId = sameDay.mutationId ?? "";
    const dropped = mutationId === "" ? false : guard.shouldDrop(mutationId, clock());
    return recordAction({
      ok: true,
      action: "deduped",
      path: input.path,
      today: input.today,
      mutationId,
      dropped,
      drop_reason: dropped ? "mutation_id" : "duplicate_date",
      patch: {},
      last_contact_before: before,
      last_contact_after: before,
      contact_log_count: log.entries.length,
      contact_log_truncated: log.truncated,
      reason: dropped ? "5 秒内同 mutationId 重复事件已丢弃（C-04 §5）" : "当天已有 contact_log，按 date 去重",
      at: nowIso(host),
    });
  }

  const mutationId = nextMutationId();
  if (guard.shouldDrop(mutationId, clock())) {
    return recordAction({
      ok: false,
      action: "deduped",
      path: input.path,
      today: input.today,
      mutationId,
      dropped: true,
      drop_reason: "mutation_id",
      patch: {},
      last_contact_before: before,
      last_contact_after: before,
      contact_log_count: log.entries.length,
      contact_log_truncated: log.truncated,
      reason: "mutationId 在 5 秒窗口内重复（理论不可达）",
      at: nowIso(host),
    });
  }

  const appended = appendContactLog(log.entries, {
    date: input.today,
    source: CONTACT_LOG_SOURCE_USER,
    mutationId,
  });
  const patch: Record<string, unknown> = {
    last_contact: input.today,
    last_contact_source: "user",
    [CONTACT_LOG_FIELD]: appended.entries,
  };
  if (appended.truncated || log.truncated) {
    patch[CONTACT_LOG_TRUNCATED_FIELD] = true;
  }
  const written = await writeFrontMatter(host, input.path, patch, mutationId, { now: clock });
  if (!written.ok) {
    return recordAction({
      ok: false,
      action: "failed",
      path: input.path,
      today: input.today,
      mutationId,
      dropped: false,
      drop_reason: null,
      patch,
      last_contact_before: before,
      last_contact_after: before,
      contact_log_count: log.entries.length,
      contact_log_truncated: appended.truncated || log.truncated,
      reason: `写回失败：${written.reason ?? "io"}`,
      at: nowIso(host),
    });
  }
  rememberContactLog(input.path, appended.entries);
  host.workspace?.trigger?.(FOLLOWUP_WRITE_EVENT, {
    name: FOLLOWUP_WRITE_EVENT,
    mutationId,
    source: FOLLOWUP_WRITE_SOURCE,
    paths: [input.path],
    ts: nowIso(host),
  });
  return recordAction({
    ok: true,
    action: "contacted",
    path: input.path,
    today: input.today,
    mutationId,
    dropped: false,
    drop_reason: null,
    patch,
    last_contact_before: before,
    last_contact_after: input.today,
    contact_log_count: appended.entries.length,
    contact_log_truncated: appended.truncated || log.truncated,
    reason: null,
    at: nowIso(host),
  });
}

export interface MarkNotContactInput {
  readonly path: string;
  readonly today: string;
  readonly fields: ClientFields;
  /** 误报来源日记路径（写进 `ignored_sources`）。 */
  readonly source: string;
  /** 当前 `last_contact` 的证据来源；等于 `source` 时才回退（A5）。 */
  readonly current_source?: string | null;
  readonly evidence?: readonly ContactEvidence[];
  readonly previous_last_contact?: string;
}

/**
 * A5 · 点「不是联系」：`ignored_sources` 追加来源 + 必要时 `last_contact` 回退。
 * 回退只发生在「当前 last_contact 是推断值且正由该来源给出」时，不会误伤 user 手改值。
 */
export async function markNotContact(host: FollowupWriteHost, input: MarkNotContactInput): Promise<ContactActionResult> {
  const guard = host.guard ?? defaultGuard;
  const clock = host.clock ?? (() => Date.now());
  const before = input.fields.last_contact;
  const ignore = addIgnoredSource(input.fields, input.source);
  if (!ignore.added) {
    return recordAction({
      ok: true,
      action: "deduped",
      path: input.path,
      today: input.today,
      mutationId: "",
      dropped: false,
      drop_reason: "duplicate_date",
      patch: {},
      last_contact_before: before,
      last_contact_after: before,
      contact_log_count: mergedLog(host, input.path).entries.length,
      contact_log_truncated: false,
      ignored_sources: [...input.fields.ignored_sources],
      rollback: null,
      reason: "该来源已在 ignored_sources（重复点击不再写）",
      at: nowIso(host),
    });
  }

  const provenanceMatches =
    input.fields.last_contact_source === "inferred" &&
    before !== "" &&
    (input.current_source === undefined || input.current_source === null || input.current_source === input.source);
  const rollback = provenanceMatches
    ? rollbackAfterIgnore(input.evidence, input.source, input.previous_last_contact ?? "")
    : null;

  const patch: Record<string, unknown> = { ...ignore.patch };
  if (rollback !== null) {
    patch["last_contact"] = rollback.date;
  }
  const mutationId = nextMutationId();
  guard.shouldDrop(mutationId, clock());
  const written = await writeFrontMatter(host, input.path, patch, mutationId, { now: clock });
  if (!written.ok) {
    return recordAction({
      ok: false,
      action: "failed",
      path: input.path,
      today: input.today,
      mutationId,
      dropped: false,
      drop_reason: null,
      patch,
      last_contact_before: before,
      last_contact_after: before,
      contact_log_count: mergedLog(host, input.path).entries.length,
      contact_log_truncated: false,
      ignored_sources: [...ignore.fields.ignored_sources],
      rollback,
      reason: `写回失败：${written.reason ?? "io"}`,
      at: nowIso(host),
    });
  }
  host.workspace?.trigger?.(FOLLOWUP_WRITE_EVENT, {
    name: FOLLOWUP_WRITE_EVENT,
    mutationId,
    source: FOLLOWUP_WRITE_SOURCE,
    paths: [input.path],
    ts: nowIso(host),
  });
  return recordAction({
    ok: true,
    action: "ignored",
    path: input.path,
    today: input.today,
    mutationId,
    dropped: false,
    drop_reason: null,
    patch,
    last_contact_before: before,
    last_contact_after: rollback === null ? before : rollback.date,
    contact_log_count: mergedLog(host, input.path).entries.length,
    contact_log_truncated: false,
    ignored_sources: [...ignore.fields.ignored_sources],
    rollback,
    reason: null,
    at: nowIso(host),
  });
}
