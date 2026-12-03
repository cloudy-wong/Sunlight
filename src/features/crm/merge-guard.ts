/**
 * P-69 · 字段级合并（C-04 并发口径；F8/L4 双设备）：两窗口各自改**同一客户的不同字段**时，
 * 后写者按字段合并（不整文件覆盖），同字段冲突弹提示（不猜）。
 *
 * 卡面口径（深度附录「并发合并」+ 边界表第 4 行 + 被否方案③）：
 *  - 只对 `last_contact / channel / cadence_days / order_ids` 做字段级合并；
 *  - 读盘后按「字段 × mtime」决定保留哪一侧：**自己没改的字段一律保留磁盘值**，
 *    自己改的字段按 last-write 写入；同字段两端都改 → 提示（写后仍以本次为准，不静默丢提示）；
 *  - 写只调 `core/mutation/process.ts#writeFrontMatter`（平台 `processFrontMatter` 只改 patch 键），
 *    因此别的字段（含未知字段、`contact_log`）由平台原样保留 —— 这就是「无整文件覆盖」；
 *  - 同一进程内两窗口共享本模块单例：按路径的异步锁串行化「读盘 → 合并 → 写盘」，
 *    避免平台 `processFrontMatter` 自身的读改写交错把对方字段冲掉；跨设备仍靠字段级合并 + mtime。
 *
 * 纯函数（`planFieldMerge`）+ 注入宿主（`MergeHost` 同形 `MutationHost`）；不 import `obsidian`。
 */
import { fnv1a64, nextMutationId } from "../../core/mutation/mutation-id";
import { writeFrontMatter, type MutationHost } from "../../core/mutation/process";

/** 卡面：只有这四个字段做字段级合并。 */
export const MERGEABLE_FIELDS = ["last_contact", "channel", "cadence_days", "order_ids"] as const;
export type MergeableField = (typeof MERGEABLE_FIELDS)[number];

/** 其余受管字段：冲突即提示、不猜（本模块不改它们）。 */
export const NON_MERGEABLE_FIELDS = [
  "client_kind",
  "last_contact_source",
  "ignored_sources",
  "type",
  "schemaVersion",
] as const;

export function isMergeableField(field: string): field is MergeableField {
  return (MERGEABLE_FIELDS as readonly string[]).includes(field);
}

/** 一次「编辑开始时」的磁盘快照（base 由调用方在用户动手前读一次）。 */
export interface FieldSnapshot {
  readonly path: string;
  /** 受管字段的浅拷贝（只含解析得到的那几个键）。 */
  readonly fields: Record<string, unknown>;
  /** 文件 mtime（毫秒；拿不到为 null）。 */
  readonly mtime: number | null;
  /** 全文哈希（`fnv1a64`，仅作「盘上确实变了」的旁证）。 */
  readonly text_hash: string;
  /** 快照时间（毫秒）。 */
  readonly at: number;
}

export interface FieldWinner {
  readonly field: string;
  readonly winner: "mine" | "disk";
  readonly base: unknown;
  readonly disk: unknown;
  readonly mine: unknown;
}

export interface MergeConflict {
  readonly field: string;
  readonly reason: "same_field" | "non_mergeable";
  readonly base: unknown;
  readonly disk: unknown;
  readonly mine: unknown;
  /** 同字段冲突：保留本次写入并提示（不静默覆盖、也不猜对方意图）。 */
  readonly resolution: "last_write_with_notice" | "kept_disk";
}

export interface MergePlan {
  readonly path: string;
  readonly ok: true;
  /** 真正要写回平台的字段（只含本次要改的键）。 */
  readonly merged: Record<string, unknown>;
  /** 本次提交的字段（升序）。 */
  readonly fields: string[];
  /** 已合并、且对方没碰过的字段。 */
  readonly merged_fields: string[];
  /** 自己没改、保留磁盘值的字段（字段级合并的直接证据）。 */
  readonly preserved_fields: string[];
  readonly field_winners: FieldWinner[];
  readonly conflicts: MergeConflict[];
  /** 冲突/并发提示文案；无并发为 null。 */
  readonly notice: string | null;
  /** 0 或 1（一次合并操作最多提示一次）。 */
  readonly notice_count: 0 | 1;
  /** 本次是否检测到「磁盘在我们读 base 之后变了」。 */
  readonly concurrent: boolean;
  /** 结构性保证：永不整文件覆盖（只写 patch 键）。 */
  readonly whole_file_overwrite: false;
  /** 平台 `processFrontMatter` 调用次数（dry-run/无变更时为 0）。 */
  readonly process_frontmatter_calls: 0 | 1;
}

export interface MergeWriteResult extends MergePlan {
  readonly mutation_id: string;
  readonly written: number;
  readonly bytes: number;
  readonly write_ok: boolean;
  readonly disk_before: Record<string, unknown> | null;
  readonly disk_after: Record<string, unknown> | null;
  readonly verify: {
    readonly merged_applied: boolean;
    readonly others_preserved: boolean;
    readonly changed_other_fields: string[];
  };
  readonly error: string | null;
}

export interface MergeHost extends MutationHost {
  readonly clock?: () => number;
}

/* --------------------------- 读盘（fresh） --------------------- */

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "" || text === '""' || text === "''") {
    return "";
  }
  if (text === "[]") {
    return [];
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    try {
      return JSON.parse(text.replace(/'/g, '"')) as unknown;
    } catch {
      return text;
    }
  }
  if (text === "true" || text === "false") {
    return text === "true";
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * 最小 frontmatter 解析（只为并发判定的字段值）。
 * 写回不走这里：平台 `processFrontMatter` 自己解析/序列化，未知字段逐字保留。
 */
export function parseManagedFields(text: string): Record<string, unknown> {
  const match = FRONTMATTER_RE.exec(text);
  if (match === null) {
    return {};
  }
  const lines = (match[1] ?? "").split(/\r?\n/);
  const fields: Record<string, unknown> = {};
  let blockKey: string | null = null;
  for (const line of lines) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item !== null && blockKey !== null) {
      const bucket = fields[blockKey];
      if (Array.isArray(bucket)) {
        bucket.push(parseScalar(item[1] ?? ""));
      }
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+):(\s*)(.*)$/.exec(line);
    if (pair === null) {
      continue;
    }
    const key = pair[1] ?? "";
    const raw = pair[3] ?? "";
    if (raw.trim() === "") {
      fields[key] = [];
      blockKey = key;
      continue;
    }
    fields[key] = parseScalar(raw);
    blockKey = null;
  }
  const managed: Record<string, unknown> = {};
  for (const field of [...MERGEABLE_FIELDS, ...NON_MERGEABLE_FIELDS, "contact_log", "last-updated"]) {
    if (fields[field] !== undefined) {
      managed[field] = fields[field];
    }
  }
  return managed;
}

function fileRef(host: MutationHost, path: string): { path: string } {
  try {
    return (host.vault.getAbstractFileByPath?.(path) as { path: string } | null) ?? { path };
  } catch {
    return { path };
  }
}

function statMtime(host: MutationHost, path: string): number | null {
  try {
    const file = host.vault.getAbstractFileByPath?.(path) as { stat?: { mtime?: number } } | null;
    const mtime = file?.stat?.mtime;
    return typeof mtime === "number" ? mtime : null;
  } catch {
    return null;
  }
}

/** 读盘快照：`vault.read` 拿**磁盘最新**文本（不用 metadataCache，避免刚写完的异步重解析滞后）。 */
export async function readFieldSnapshot(
  host: MergeHost,
  path: string,
  now?: () => number,
): Promise<FieldSnapshot> {
  const at = now === undefined ? Date.now() : now();
  let text = "";
  try {
    text = await host.vault.read(fileRef(host, path));
  } catch {
    text = "";
  }
  return {
    path,
    fields: parseManagedFields(text),
    mtime: statMtime(host, path),
    text_hash: fnv1a64(text),
    at,
  };
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  }
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/* --------------------------- 合并计划 -------------------------- */

export interface PlanInput {
  readonly path: string;
  readonly base: Pick<FieldSnapshot, "fields" | "mtime">;
  readonly disk: Pick<FieldSnapshot, "fields" | "mtime">;
  /** 本次编辑要写的字段（`channel` / `cadence_days` / `last_contact` / `order_ids`）。 */
  readonly patch: Record<string, unknown>;
}

/**
 * 纯函数：base（编辑开始时的快照）vs disk（写前最新盘）vs patch（本次要写的字段）。
 *
 * 规则：
 *  - patch 里的**可合并字段**：盘上该字段等于 base（对方没碰）→ 写本次值；盘上已变 → 同字段冲突，
 *    记 `same_field` + 提示，仍按 last-write 写本次值（不猜对方意图，但也不丢本次编辑）；
 *  - patch 里的**不可合并字段**：盘上该字段变了 → 冲突、保留磁盘值（不写）；
 *  - 对方改了、本次没碰的字段 → 保留磁盘值（`preserved_fields`，字段级合并的直接证据）；
 *  - 只有检测到「至少一个受管字段与 base 不同」才提示一次（`notice_count = 1`）。
 */
export function planFieldMerge(input: PlanInput): MergePlan {
  const merged: Record<string, unknown> = {};
  const fields: string[] = [];
  const mergedFields: string[] = [];
  const preservedFields: string[] = [];
  const fieldWinners: FieldWinner[] = [];
  const conflicts: MergeConflict[] = [];
  const changedOnDisk: string[] = [];

  for (const key of Object.keys(input.disk.fields)) {
    if (!sameValue(input.disk.fields[key], input.base.fields[key])) {
      changedOnDisk.push(key);
    }
  }

  for (const [field, mine] of Object.entries(input.patch)) {
    if (mine === undefined) {
      continue;
    }
    const baseValue = input.base.fields[field];
    const diskValue = input.disk.fields[field];
    const changed = !sameValue(diskValue, baseValue);
    if (isMergeableField(field)) {
      fields.push(field);
      if (!changed || sameValue(diskValue, mine)) {
        merged[field] = mine;
        mergedFields.push(field);
        fieldWinners.push({ field, winner: "mine", base: baseValue, disk: diskValue, mine });
        continue;
      }
      conflicts.push({ field, reason: "same_field", base: baseValue, disk: diskValue, mine, resolution: "last_write_with_notice" });
      merged[field] = mine;
      mergedFields.push(field);
      fieldWinners.push({ field, winner: "mine", base: baseValue, disk: diskValue, mine });
      continue;
    }
    fields.push(field);
    if (!changed) {
      merged[field] = mine;
      mergedFields.push(field);
      fieldWinners.push({ field, winner: "mine", base: baseValue, disk: diskValue, mine });
    } else {
      conflicts.push({ field, reason: "non_mergeable", base: baseValue, disk: diskValue, mine, resolution: "kept_disk" });
      fieldWinners.push({ field, winner: "disk", base: baseValue, disk: diskValue, mine });
    }
  }

  for (const key of Object.keys(input.disk.fields)) {
    if (Object.prototype.hasOwnProperty.call(input.patch, key)) {
      continue;
    }
    if (changedOnDisk.includes(key)) {
      preservedFields.push(key);
    }
  }

  const concurrent = changedOnDisk.length > 0;
  const changedLabel = changedOnDisk.length === 0 ? "" : changedOnDisk.join(", ");
  const notice = concurrent
    ? conflicts.length === 0
      ? `检测到并发修改（${changedLabel}）：已按字段合并，未覆盖对方字段`
      : `检测到并发修改（${changedLabel}）：按字段合并；同字段冲突 ${conflicts.length} 处，已保留本次值并提示`
    : null;

  fields.sort();
  mergedFields.sort();
  preservedFields.sort();
  return {
    path: input.path,
    ok: true,
    merged,
    fields,
    merged_fields: mergedFields,
    preserved_fields: preservedFields,
    field_winners: fieldWinners,
    conflicts,
    notice,
    notice_count: concurrent ? 1 : 0,
    concurrent,
    whole_file_overwrite: false,
    process_frontmatter_calls: Object.keys(merged).length === 0 ? 0 : 1,
  };
}

/* --------------------------- 路径锁 + 落盘 --------------------- */

const pathLocks = new Map<string, Promise<unknown>>();

/** 同路径串行化（同进程两窗口共享模块单例；跨设备不共享，靠字段级合并）。 */
export async function withPathLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = pathLocks.get(path) ?? Promise.resolve();
  const run = previous.then(task, task);
  // 保证链不因异常断开。
  const settled = run.then(
    (value) => value,
    () => undefined,
  );
  pathLocks.set(path, settled);
  try {
    return await run;
  } finally {
    if (pathLocks.get(path) === settled) {
      pathLocks.delete(path);
    }
  }
}

/** 测试/证据用：清空锁表。 */
export function resetPathLocks(): void {
  pathLocks.clear();
}

export interface ApplyMergeInput {
  readonly path: string;
  readonly base: Pick<FieldSnapshot, "fields" | "mtime">;
  readonly patch: Record<string, unknown>;
  /** 注入 mutationId（证据/测试用）；默认分配新 id。 */
  readonly mutationId?: string;
}

/**
 * 应用字段级合并：锁内「读最新盘 → 计划 → 只写 patch 键 → 复核」。
 * 返回 `merge.notice_count` 供调用方**只提示一次**。
 */
export async function applyFieldMerge(host: MergeHost, input: ApplyMergeInput): Promise<MergeWriteResult> {
  const mutationId = input.mutationId ?? nextMutationId();
  return withPathLock(input.path, async () => {
    const disk = await readFieldSnapshot(host, input.path, host.clock);
    const plan = planFieldMerge({ path: input.path, base: input.base, disk, patch: input.patch });
    if (Object.keys(plan.merged).length === 0) {
      return {
        ...plan,
        mutation_id: mutationId,
        written: 0,
        bytes: 0,
        write_ok: true,
        disk_before: disk.fields,
        disk_after: disk.fields,
        verify: { merged_applied: true, others_preserved: true, changed_other_fields: [] },
        error: null,
      };
    }
    const written = await writeFrontMatter(host, input.path, plan.merged, mutationId, { now: host.clock });
    if (!written.ok) {
      return {
        ...plan,
        mutation_id: mutationId,
        written: 0,
        bytes: 0,
        write_ok: false,
        disk_before: disk.fields,
        disk_after: disk.fields,
        verify: { merged_applied: false, others_preserved: false, changed_other_fields: [] },
        error: written.reason ?? "io",
      };
    }
    const after = await readFieldSnapshot(host, input.path, host.clock);
    const mergedApplied = plan.fields.every((field) =>
      Object.prototype.hasOwnProperty.call(plan.merged, field)
        ? sameValue(after.fields[field], plan.merged[field])
        : true,
    );
    const changedOtherFields: string[] = [];
    for (const key of Object.keys(disk.fields)) {
      if (Object.prototype.hasOwnProperty.call(plan.merged, key)) {
        continue;
      }
      if (!sameValue(after.fields[key], disk.fields[key])) {
        changedOtherFields.push(key);
      }
    }
    return {
      ...plan,
      mutation_id: mutationId,
      written: written.written,
      bytes: written.bytes,
      write_ok: true,
      disk_before: disk.fields,
      disk_after: after.fields,
      verify: {
        merged_applied: mergedApplied,
        others_preserved: changedOtherFields.length === 0,
        changed_other_fields: changedOtherFields,
      },
      error: null,
    };
  });
}
