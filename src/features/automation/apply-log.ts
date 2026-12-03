// Sunlight · P-35 · 模板套用幂等日志（C-08 §1 `lastApplied` / §3 幂等键）
//
// 键 = `automation_id = "au-" + fnv1a64(UTF-8(path + U+001F + template + U+001F + date))`
// 取 16 位小写十六进制（与 C-06 锚点 id 共用 `core/mutation/mutation-id.ts` 的 fnv1a64）。
// `lastApplied` 为 `automation_id → {ts, writes}` 的映射表，LRU 保留 500 条、24 小时窗口。
import { fnv1a64 } from "../../core/mutation/mutation-id";

export const AUTOMATION_ID_RE = /^au-[0-9a-f]{16}$/;

/** C-08 §3.2：命中且距 ts < 24 小时 → 整套动作跳过；≥ 24 小时允许再套 1 次。 */
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** C-08 §1：`lastApplied` 超过 500 条按 LRU 淘汰，避免 data.json 无限增长。 */
export const LAST_APPLIED_LIMIT = 500;

export interface AppliedEntry {
  ts: string;
  writes: number;
}

export type LastApplied = Record<string, AppliedEntry>;

/** 幂等三态：P-35 用 `hit`/`miss`/`cross-day`，P-37 的 24 小时回拨直接复用。 */
export type DedupeState = "hit" | "miss" | "cross-day";

/** C-08 §3.1：`automation_id` 的唯一生成点（P-37/P-38 不得另起一套）。 */
export function makeAutomationId(path: string, template: string, date: string): string {
  return `au-${fnv1a64(`${path}\u001f${template}\u001f${date}`)}`;
}

/** ISO-8601 带偏移解析；坏值返回 null（不猜时刻）。 */
export function parseAppliedTs(entry: AppliedEntry | undefined): number | null {
  if (entry === undefined || typeof entry.ts !== "string") {
    return null;
  }
  const parsed = Date.parse(entry.ts);
  return Number.isNaN(parsed) ? null : parsed;
}

export function dedupeState(
  lastApplied: LastApplied | undefined,
  automationId: string,
  nowMs: number,
): DedupeState {
  const entry = lastApplied?.[automationId];
  const ts = parseAppliedTs(entry);
  if (entry === undefined || ts === null) {
    return "miss";
  }
  return nowMs - ts < DEDUPE_WINDOW_MS ? "hit" : "cross-day";
}

/** LRU 淘汰：按 `ts` 升序保留最近 `limit` 条；不修改入参。 */
export function pruneLastApplied(lastApplied: LastApplied, limit: number = LAST_APPLIED_LIMIT): LastApplied {
  const ids = Object.keys(lastApplied);
  if (ids.length <= limit) {
    return lastApplied;
  }
  const ordered = ids
    .map((id) => ({ id, ts: parseAppliedTs(lastApplied[id]) ?? Number.NEGATIVE_INFINITY }))
    .sort((left, right) => left.ts - right.ts);
  const keep = new Set(ordered.slice(ordered.length - limit).map((row) => row.id));
  const next: LastApplied = {};
  for (const id of ids) {
    const entry = lastApplied[id];
    if (entry !== undefined && keep.has(id)) {
      next[id] = entry;
    }
  }
  return next;
}

/** 写一条 `{ts, writes}` 记录并做 LRU 淘汰；不修改入参。 */
export function recordApplied(
  lastApplied: LastApplied,
  automationId: string,
  ts: string,
  writes: number,
  limit: number = LAST_APPLIED_LIMIT,
): LastApplied {
  return pruneLastApplied({ ...lastApplied, [automationId]: { ts, writes } }, limit);
}

/** `automation.lastApplied` 的值必须是恰好 `{ts,writes}` 两键（A1 的机读判据）。 */
export function isAppliedEntryShape(value: unknown): value is AppliedEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "ts" || keys[1] !== "writes") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record["ts"] === "string" && typeof record["writes"] === "number";
}
