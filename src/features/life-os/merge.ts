/**
 * P-65 / F7-L4 · Oura 日数据按日期合并进日记（幂等 + 冲突保留 + 批量 + 并发去重）。
 *
 * 四条硬口径（卡片「动作序列」第 3 步、「失败模式」②③④、深度附录边界表）：
 *  1. **按日期合并**：`{date, sleep_hours, readiness}` → `Journal/<date>.md`；缺字段不写、不补 0。
 *  2. **冲突保留手改**：目标日记已存在且 `source: user`，或已有非 Oura 来源的同名字段值时，
 *     整天跳过写入并记 `conflicts`（`conflict_days` 计数）；用户值原样保留，`source` 仍是 `user`。
 *  3. **先算完整计划再批量写**：`buildMergePlan()` 是纯函数，先把要写的 27 天、跳过的 2 天、
 *     冲突的 1 天全部算完；`applyMergePlan()` 按**自适应批**落盘：每批最多 `MERGE_BATCH_DAYS`
 *     （30）天，并按实测单批墙钟（含 `Vault.process`/`Vault.create` 落盘）把下一批收缩到
 *     `MERGE_BATCH_BUDGET_MS`（200ms）以内；单批永远不超过 30 天。
 *     任何一条失败即停批并返回 `E-OURA-WRITE`（不做半截静默继续）。
 *  4. **按 `source_hash` 判重（不是文件名）**：`Sunlight/oura-imports.json` 台账按 sha256 记账，
 *     同一文件再导入 `merged=0`；两个会话并发时用 `.oura-import.lock` 互斥，后到的会话等锁后
 *     复查台账 → 判重退出（A6：合并只发生一次）。
 *
 * 写入只走注入的 `MergeVault`（生产 = `app.vault`，单测/证据 = 替身），本模块不 import obsidian、
 * 不 import 任何出网能力：导入是**零出网**路径（`network-guard.ts` 是唯一出网通道，本文件不引用它）。
 */
import type { EventBus } from "../../core/event-bus/bus";
import { deriveMutationId } from "../../core/mutation/mutation-id";
import { splitRawFrontmatter, OURA_HASH_KEY, OURA_SOURCE_KEY, USER_SOURCE_TAG } from "./entry";
import { OURA_SOURCE_TAG, dayFields, parseOuraExport, type OuraDay } from "./oura-import";

/** 手改标记值（卡片 A5：`source: user`）与判重指纹键的定义在 `entry.ts`（导入/手改共用一份字面量）。 */
export { OURA_HASH_KEY, OURA_SOURCE_KEY, USER_SOURCE_TAG };
/** 导入台账（按 `source_hash` 记账；放库内而不是插件 `data.json`，被否方案③）。 */
export const OURA_LEDGER_PATH = "Sunlight/oura-imports.json" as const;
export const OURA_LEDGER_FOLDER = "Sunlight" as const;
/** 并发互斥锁（跨设备共用同一库文件；60s 过期，同 P-49 的 `.export.lock` 口径）。 */
export const OURA_LOCK_PATH = ".oura-import.lock" as const;
export const OURA_LOCK_TTL_MS = 60_000 as const;
/** 边界表第 4 行：单批最多 30 天。 */
export const MERGE_BATCH_DAYS = 30 as const;
/** 边界表第 4 行：单批实测墙钟（含落盘）≤200ms。 */
export const MERGE_BATCH_BUDGET_MS = 200 as const;
/** 自适应批的收缩目标 = 预算 × 该系数（给单条写的平台抖动留余量，宁小勿大）。 */
export const MERGE_BATCH_SAFETY = 0.6 as const;
/** 首批校准天数：先写 1 天量出单条落盘成本，再放大/收缩（冷启动成本由取锁写吸收，不进批次）。 */
export const MERGE_BATCH_CALIBRATION_DAYS = 1 as const;
/** C-04 事件来源名（`<feature>.<part>`）。 */
export const OURA_EVENT_SOURCE = "feature.oura" as const;

export interface MergeNoteSnapshot {
  readonly path: string;
  readonly date: string;
  readonly source: string;
  readonly source_hash: string;
  readonly sleep_hours: number | null;
  readonly readiness: number | null;
}

export interface MergeVault {
  /** 现有日记快照（`merge.ts` 不自己遍历 vault，宿主给）。 */
  listJournalNotes(): Promise<readonly MergeNoteSnapshot[]>;
  /** 不存在返回 `null`。 */
  readText(path: string): Promise<string | null>;
  create(path: string, text: string): Promise<unknown>;
  createFolder?(path: string): Promise<unknown>;
  process(path: string, fn: (text: string) => string): Promise<unknown>;
  deleteFile?(path: string): Promise<unknown>;
}

function frontmatterEntries(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const split = splitRawFrontmatter(text);
  for (const line of split.block ?? []) {
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    out.set(key, (match[2] ?? "").trim());
  }
  return out;
}

function toNumber(value: string | undefined): number | null {
  if (value === undefined || value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 文件名里的日期；不是 `YYYY-MM-DD.md` 返回 `""`。 */
export function dateFromJournalPath(path: string): string {
  const base = path.split("/").pop() ?? "";
  const stem = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
  return /^\d{4}-\d{2}-\d{2}$/.test(stem) ? stem : "";
}

/** 一条日记的合并视图：`source` 决定它是否算「用户手改」。 */
export function parseJournalSnapshot(path: string, text: string): MergeNoteSnapshot {
  const entries = frontmatterEntries(text);
  const date = entries.get("date") ?? dateFromJournalPath(path);
  return {
    path,
    date,
    source: entries.get(OURA_SOURCE_KEY) ?? "",
    source_hash: entries.get(OURA_HASH_KEY) ?? "",
    sleep_hours: toNumber(entries.get("sleep_hours")),
    readiness: toNumber(entries.get("readiness")),
  };
}

function yamlScalar(value: number | string): string {
  return typeof value === "number" ? String(value) : value;
}

/**
 * 把值写进 frontmatter：命中的键原地换值、没命中的插在 `---` 前；
 * 其余字节（未知键、缩进、行尾、正文）逐字不动（与 `entry.ts` 的 `patchFrontmatterText` 同构，
 * 区别是本函数同时支持字符串值，用于 `source` / `oura_source_hash`）。
 */
export function patchFrontmatterValues(text: string, patch: Record<string, number | string>): string {
  const split = splitRawFrontmatter(text);
  const eol = split.eol;
  if (split.block === null) {
    const lines = Object.entries(patch).map(([key, value]) => `${key}: ${yamlScalar(value)}`);
    return `---${eol}${lines.join(eol)}${eol}---${eol}${text}`;
  }
  const block = [...split.block];
  const pending = new Map(Object.entries(patch));
  for (let index = 0; index < block.length; index += 1) {
    const match = /^([A-Za-z_][\w-]*)\s*:/.exec(block[index] ?? "");
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    const value = pending.get(key);
    if (value === undefined) {
      continue;
    }
    block[index] = `${key}: ${yamlScalar(value)}`;
    pending.delete(key);
  }
  for (const [key, value] of pending) {
    block.push(`${key}: ${yamlScalar(value)}`);
  }
  return `${split.head}${block.join(eol)}${eol}---${eol}${split.tail}`;
}

/** 新建日记的最小头（`C-01` §1.2：`type` + `schemaVersion` + `date`，其余只写本次有值的字段）。 */
export function buildOuraNoteText(date: string, values: Record<string, number>, sourceHash: string): string {
  const lines = ["---", "type: journal", "schemaVersion: 2", `date: ${date}`];
  for (const [key, value] of Object.entries(values)) {
    lines.push(`${key}: ${String(value)}`);
  }
  lines.push(`${OURA_SOURCE_KEY}: ${OURA_SOURCE_TAG}`);
  lines.push(`${OURA_HASH_KEY}: ${sourceHash}`);
  lines.push("---", "");
  return lines.join("\n");
}

/** A5 的手改入口：改值并把 `source` 置 `user`（之后导入不得覆盖）。 */
export function applyUserEdit(text: string, patch: Record<string, number>): string {
  return patchFrontmatterValues(text, { ...patch, [OURA_SOURCE_KEY]: USER_SOURCE_TAG });
}

export interface MergePlanEntry {
  readonly date: string;
  readonly path: string;
  readonly kind: "create" | "update";
  readonly patch: Record<string, number>;
}

export interface MergeConflict {
  readonly date: string;
  readonly path: string;
  /** 本次本会写、但被用户值挡下的字段。 */
  readonly fields: string[];
  /** 用户保留的值（证据用）。 */
  readonly kept: Record<string, number>;
  readonly source: string;
}

export interface MergePlan {
  readonly source_hash: string;
  readonly dedupe: boolean;
  readonly dedupe_reason: string;
  readonly writes: readonly MergePlanEntry[];
  readonly conflicts: readonly MergeConflict[];
  readonly merged: number;
  readonly conflict_days: number;
  readonly skipped_missing_note: number;
  readonly skipped_future: number;
  readonly missing: readonly string[];
  readonly batch_size: number;
  /** 只按 30 天/批上限估算的批数；真实落盘批数由 `applyMergePlan()` 的自适应结果给出。 */
  readonly planned_batches: number;
  readonly notes_seen: number;
}

export interface BuildMergePlanInput {
  readonly days: readonly OuraDay[];
  readonly notes: readonly MergeNoteSnapshot[];
  readonly sourceHash: string;
  readonly missing?: readonly string[];
  readonly skippedFuture?: number;
  /** 台账里记过的日期：这些天的日记若已被用户删掉 → 不重建（边界表第 5 行）。 */
  readonly previousImportedDates?: readonly string[];
  /** 台账里记过的 sha256（含本次之前导入过的同一文件）。 */
  readonly importedHashes?: readonly string[];
  /** 日记目录（`settings.journal.folder`，默认 `Journal`）。 */
  readonly folder?: string;
}

function journalPathOf(folder: string, date: string): string {
  const base = folder.replace(/^\/+|\/+$/g, "");
  return base === "" ? `${date}.md` : `${base}/${date}.md`;
}

/**
 * 纯计划：不碰 vault，只算「写哪些天、跳过哪些天、冲突哪些天」。A2/A3 的 `merged` 就是这里
 * 的 `writes.length`（A3 判重后 = 0）。
 */
export function buildMergePlan(input: BuildMergePlanInput): MergePlan {
  const folder = input.folder ?? "Journal";
  const importedHashes = input.importedHashes ?? [];
  const previous = new Set(input.previousImportedDates ?? []);
  const stamped = input.notes.some((note) => note.source_hash === input.sourceHash);
  const dedupe = stamped || importedHashes.includes(input.sourceHash);
  const byDate = new Map<string, MergeNoteSnapshot>();
  for (const note of input.notes) {
    if (note.date !== "") {
      byDate.set(note.date, note);
    }
  }

  const writes: MergePlanEntry[] = [];
  const conflicts: MergeConflict[] = [];
  let skippedMissingNote = 0;

  if (!dedupe) {
    for (const day of input.days) {
      const fields = dayFields(day);
      if (fields.length === 0) {
        continue;
      }
      const path = journalPathOf(folder, day.date);
      const note = byDate.get(day.date);
      const incoming: Record<string, number> = {};
      if (day.sleep_hours !== null) {
        incoming["sleep_hours"] = day.sleep_hours;
      }
      if (day.readiness !== null) {
        incoming["readiness"] = day.readiness;
      }
      if (note === undefined) {
        if (previous.has(day.date)) {
          // 用户删掉了这一天：不重建（边界表第 5 行）。
          skippedMissingNote += 1;
          continue;
        }
        writes.push({ date: day.date, path, kind: "create", patch: incoming });
        continue;
      }
      const userOwned =
        note.source === USER_SOURCE_TAG ||
        (note.source !== OURA_SOURCE_TAG &&
          ((note.sleep_hours !== null && incoming["sleep_hours"] !== undefined) ||
            (note.readiness !== null && incoming["readiness"] !== undefined)));
      if (userOwned) {
        const kept: Record<string, number> = {};
        const blocked: string[] = [];
        for (const field of Object.keys(incoming)) {
          const existing = field === "sleep_hours" ? note.sleep_hours : note.readiness;
          if (existing !== null) {
            kept[field] = existing;
            blocked.push(field);
          }
        }
        conflicts.push({
          date: day.date,
          path,
          fields: blocked.length > 0 ? blocked : Object.keys(incoming),
          kept,
          source: note.source === "" ? USER_SOURCE_TAG : note.source,
        });
        continue;
      }
      const patch: Record<string, number> = {};
      for (const [field, value] of Object.entries(incoming)) {
        const existing = field === "sleep_hours" ? note.sleep_hours : note.readiness;
        if (existing !== value) {
          patch[field] = value;
        }
      }
      if (Object.keys(patch).length === 0) {
        continue;
      }
      writes.push({ date: day.date, path, kind: "update", patch });
    }
  }

  return {
    source_hash: input.sourceHash,
    dedupe,
    dedupe_reason: importedHashes.includes(input.sourceHash) ? "ledger" : stamped ? "note_stamp" : "",
    writes,
    conflicts,
    merged: writes.length,
    conflict_days: conflicts.length,
    skipped_missing_note: skippedMissingNote,
    skipped_future: input.skippedFuture ?? 0,
    missing: input.missing ?? [],
    batch_size: MERGE_BATCH_DAYS,
    planned_batches: Math.ceil(writes.length / MERGE_BATCH_DAYS),
    notes_seen: input.notes.length,
  };
}

export interface ApplyMergePlanOptions {
  readonly mutationId: string;
  readonly sourceHash: string;
  readonly bus?: EventBus;
  readonly now?: () => number;
}

export interface MergeResult {
  readonly ok: boolean;
  readonly code?: "E-OURA-WRITE";
  readonly message?: string;
  readonly mutationId: string;
  readonly source_hash: string;
  readonly dedupe: boolean;
  readonly dedupe_reason: string;
  readonly merged: number;
  readonly conflict_days: number;
  readonly conflicts: readonly MergeConflict[];
  readonly skipped_missing_note: number;
  readonly skipped_future: number;
  readonly missing: readonly string[];
  readonly written_paths: readonly string[];
  /** 每批实际天数（自适应；≤ `batch_days_max`）。 */
  readonly batch_sizes: readonly number[];
  /** 每批实测墙钟（含 `Vault.create`/`Vault.process` 落盘；毫秒）。 */
  readonly batch_ms: readonly number[];
  /** 边界表第 4 行的批上限（30 天/批），不是实际批大小。 */
  readonly batch_days_max: number;
  /** 实测最大的单批墙钟（毫秒）。 */
  readonly batch_measured_max_ms: number;
  readonly batch_budget_ok: boolean;
  readonly batches: number;
  /** 各批墙钟之和（毫秒；`= batch_ms.reduce(sum)`）。 */
  readonly total_ms: number;
  readonly write_calls: number;
  readonly events: number;
  readonly event_paths: readonly string[];
}

/**
 * 按计划落盘：**自适应批**（最多 30 天/批，按实测单批墙钟收缩到 ≤200ms），逐条原子写
 * （`create` / `process`），每批计时（含落盘）。每条写成功后把 `source: oura` +
 * `oura_source_hash` 写进同一份 frontmatter（同一次写，不二次写）。
 * 每批成功发 1 条 C-04 `sunlight:write`（`paths` = 本批路径；`mutationId` 派生，避免同 id 被
 * loop-guard 丢弃；`paths` 上限 200，所以 730 天也不能合成一条事件）。
 *
 * 自适应规则（口径见 `docs/privacy.md` 与 `run.log`）：
 *  - 首批 = 1 天，先量出单条落盘成本（冷启动成本在取锁写里，不在批次里）；
 *  - 之后每批目标 `200 × 0.6 = 120ms`：`下一批 = floor(120 / 实测单条最大毫秒)`，且每轮最多 +2 天；
 *  - 某批实测 >200ms → 下一批减半（最低 1 天），并如实记 `batch_budget_ok=false`；
 *  - 任何情况下 `batch_sizes[i] ≤ 30`。
 */
export async function applyMergePlan(
  vault: MergeVault,
  plan: MergePlan,
  options: ApplyMergePlanOptions,
): Promise<MergeResult> {
  const now = options.now ?? (() => Date.now());
  const written: string[] = [];
  const batchMs: number[] = [];
  const batchSizes: number[] = [];
  const eventPaths: string[] = [];
  let events = 0;
  let writeCalls = 0;
  let failure: { code: "E-OURA-WRITE"; message: string } | null = null;

  const base: MergeResult = {
    ok: true,
    mutationId: options.mutationId,
    source_hash: options.sourceHash,
    dedupe: plan.dedupe,
    dedupe_reason: plan.dedupe_reason,
    merged: 0,
    conflict_days: plan.conflict_days,
    conflicts: plan.conflicts,
    skipped_missing_note: plan.skipped_missing_note,
    skipped_future: plan.skipped_future,
    missing: plan.missing,
    written_paths: [],
    batch_sizes: [],
    batch_ms: [],
    batch_days_max: MERGE_BATCH_DAYS,
    batch_measured_max_ms: 0,
    batch_budget_ok: true,
    batches: 0,
    total_ms: 0,
    write_calls: 0,
    events: 0,
    event_paths: [],
  };

  let cursor = 0;
  let batchSize: number = MERGE_BATCH_CALIBRATION_DAYS;
  /** 实测单条落盘墙钟的保守上界（取历史最大值；单条抖动大时宁可把批压小）。 */
  let perItemMsMax = 0;

  while (cursor < plan.writes.length) {
    const size = Math.min(batchSize, MERGE_BATCH_DAYS, plan.writes.length - cursor);
    const slice = plan.writes.slice(cursor, cursor + size);
    const batchIndex = batchMs.length;
    const started = now();
    const batchPaths: string[] = [];
    for (const entry of slice) {
      try {
        if (entry.kind === "create") {
          await vault.create(entry.path, buildOuraNoteText(entry.date, entry.patch, options.sourceHash));
        } else {
          await vault.process(entry.path, (text) =>
            patchFrontmatterValues(text, {
              ...entry.patch,
              [OURA_SOURCE_KEY]: OURA_SOURCE_TAG,
              [OURA_HASH_KEY]: options.sourceHash,
            }),
          );
        }
        writeCalls += 1;
        written.push(entry.path);
        batchPaths.push(entry.path);
      } catch (error) {
        failure = {
          code: "E-OURA-WRITE",
          message: `${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
        };
        break;
      }
    }
    const elapsed = Math.max(0, now() - started);
    batchMs.push(elapsed);
    batchSizes.push(slice.length);
    cursor += slice.length;
    if (failure !== null) {
      break;
    }
    if (batchPaths.length > 0 && options.bus !== undefined) {
      const receipt = options.bus.emit(
        "sunlight:write",
        {
          mutationId: deriveMutationId(options.mutationId, batchIndex),
          source: OURA_EVENT_SOURCE,
          paths: batchPaths,
        },
        // 本模块就是这一批写的 mutation 层：写已提交，事件不再过 loop/echo 守卫
        // （C-04「batchWrite 自己的事件带 authorized:true」的同构口径）。回环防护靠
        // 「导入端不订阅 sunlight:write」+ 台账判重，见 `importOuraFile`。
        { authorized: true },
      );
      if (receipt.delivered) {
        events += 1;
        eventPaths.push(...batchPaths);
      }
    }
    // 用「已发生的批」量下一次批大小：超预算就减半，否则按单条成本反推并缓慢放大。
    const perItemMs = slice.length > 0 ? elapsed / slice.length : 0;
    perItemMsMax = Math.max(perItemMsMax, perItemMs);
    if (elapsed > MERGE_BATCH_BUDGET_MS) {
      batchSize = Math.max(1, Math.floor(slice.length / 2));
    } else {
      const conservative = Math.max(perItemMsMax, 1);
      const predicted = Math.floor((MERGE_BATCH_BUDGET_MS * MERGE_BATCH_SAFETY) / conservative);
      batchSize = Math.max(1, Math.min(MERGE_BATCH_DAYS, Math.max(1, predicted), slice.length + 2));
    }
  }

  const batchMeasuredMaxMs = batchMs.length === 0 ? 0 : Math.max(...batchMs);
  const batchBudgetOk = batchMs.every((ms) => ms <= MERGE_BATCH_BUDGET_MS);
  const result: MergeResult = {
    ...base,
    merged: written.length,
    written_paths: written,
    batch_sizes: batchSizes,
    batch_ms: batchMs,
    batch_measured_max_ms: batchMeasuredMaxMs,
    batch_budget_ok: batchBudgetOk,
    batches: batchMs.length,
    total_ms: batchMs.reduce((sum, ms) => sum + ms, 0),
    write_calls: writeCalls,
    events,
    event_paths: eventPaths,
  };
  if (failure !== null) {
    return {
      ...result,
      ok: false,
      code: failure.code,
      message: failure.message,
    };
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * 台账（按 source_hash 记账）与并发锁
 * ------------------------------------------------------------------ */

export interface OuraImportRecord {
  readonly source_hash: string;
  readonly first_imported_at: string;
  readonly last_imported_at: string;
  readonly days: number;
  readonly merged: number;
  readonly conflicts: number;
  /** 本次覆盖的日期（用户删日记 → 不重建的判据）。 */
  readonly dates: readonly string[];
  readonly seen: number;
  readonly file?: string;
}

export interface OuraLedger {
  readonly version: 1;
  readonly imports: readonly OuraImportRecord[];
}

export function emptyOuraLedger(): OuraLedger {
  return { version: 1, imports: [] };
}

/** 台账解析：坏文件按空台账启动（不静默丢历史，但也不阻断导入）。 */
export function parseOuraLedger(text: string | null): OuraLedger {
  if (text === null || text.trim() === "") {
    return emptyOuraLedger();
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return emptyOuraLedger();
    }
    const imports = (parsed as { imports?: unknown }).imports;
    if (!Array.isArray(imports)) {
      return emptyOuraLedger();
    }
    const records: OuraImportRecord[] = [];
    for (const item of imports) {
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (typeof record["source_hash"] !== "string") {
        continue;
      }
      records.push({
        source_hash: record["source_hash"],
        first_imported_at: typeof record["first_imported_at"] === "string" ? record["first_imported_at"] : "",
        last_imported_at: typeof record["last_imported_at"] === "string" ? record["last_imported_at"] : "",
        days: typeof record["days"] === "number" ? record["days"] : 0,
        merged: typeof record["merged"] === "number" ? record["merged"] : 0,
        conflicts: typeof record["conflicts"] === "number" ? record["conflicts"] : 0,
        dates: Array.isArray(record["dates"]) ? record["dates"].filter((d): d is string => typeof d === "string") : [],
        seen: typeof record["seen"] === "number" ? record["seen"] : 1,
        ...(typeof record["file"] === "string" ? { file: record["file"] } : {}),
      });
    }
    return { version: 1, imports: records };
  } catch {
    return emptyOuraLedger();
  }
}

export async function readOuraLedger(vault: MergeVault): Promise<OuraLedger> {
  try {
    return parseOuraLedger(await vault.readText(OURA_LEDGER_PATH));
  } catch {
    return emptyOuraLedger();
  }
}

/** 台账里所有记过的日期（并集）。 */
export function ledgerDates(ledger: OuraLedger): string[] {
  const set = new Set<string>();
  for (const record of ledger.imports) {
    for (const date of record.dates) {
      set.add(date);
    }
  }
  return [...set];
}

export interface OuraLockHandle {
  readonly ok: true;
  readonly token: string;
  release(): Promise<void>;
}

export interface OuraLockFail {
  readonly ok: false;
  readonly code: "E-OURA-LOCK";
  readonly message: string;
  readonly holder: string;
}

interface LockPayload {
  readonly token: string;
  readonly at: number;
  readonly expires_at: number;
}

function parseLock(text: string | null): LockPayload | null {
  if (text === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed["token"] !== "string" || typeof parsed["expires_at"] !== "number") {
      return null;
    }
    return {
      token: parsed["token"],
      at: typeof parsed["at"] === "number" ? parsed["at"] : 0,
      expires_at: parsed["expires_at"],
    };
  } catch {
    return null;
  }
}

/**
 * 取导入锁：`create` 的「已存在即抛错」是原子判据（同一库两个会话同时 create，只有一个成功）。
 * 过期锁（>60s，通常是崩溃残留）允许抢占。
 */
export async function acquireOuraImportLock(
  vault: MergeVault,
  options: { owner: string; now?: () => number; ttlMs?: number; settleMs?: number },
): Promise<OuraLockHandle | OuraLockFail> {
  const now = options.now ?? (() => Date.now());
  const ttl = options.ttlMs ?? OURA_LOCK_TTL_MS;
  const settle = options.settleMs ?? 30;
  const at = now();
  const token = `${options.owner}@${String(at)}`;
  const payload = JSON.stringify({ token, at, expires_at: at + ttl });
  const existing = parseLock(await vault.readText(OURA_LOCK_PATH).catch(() => null));
  if (existing !== null && existing.expires_at > at) {
    return { ok: false, code: "E-OURA-LOCK", message: `导入锁被 ${existing.token} 持有`, holder: existing.token };
  }
  try {
    await vault.create(OURA_LOCK_PATH, payload);
  } catch (error) {
    // 并发下 create 失败 = 别人先拿到：**只**在复查发现锁已过期时才抢占，否则直接认输。
    const recheck = parseLock(await vault.readText(OURA_LOCK_PATH).catch(() => null));
    if (recheck !== null && recheck.expires_at > now()) {
      return {
        ok: false,
        code: "E-OURA-LOCK",
        message: `导入锁被 ${recheck.token} 持有`,
        holder: recheck.token,
      };
    }
    try {
      await vault.process(OURA_LOCK_PATH, () => payload);
    } catch {
      return {
        ok: false,
        code: "E-OURA-LOCK",
        message: `导入锁竞争失败：${error instanceof Error ? error.message : String(error)}`,
        holder: recheck?.token ?? "",
      };
    }
  }
  // 写后复查：跨渲染进程（两个窗口）时 `exists → write` 不是原子的，因此写完锁文件后
  // 停一拍再读回 token；读回的不是自己 → 认输（另一个窗口刚好抢先），避免双写。
  if (settle > 0) {
    await sleepSync(settle);
    const check = parseLock(await vault.readText(OURA_LOCK_PATH).catch(() => null));
    if (check === null || check.token !== token) {
      return {
        ok: false,
        code: "E-OURA-LOCK",
        message: `导入锁写后复查失败（当前持有者 ${check?.token ?? "无"}）`,
        holder: check?.token ?? "",
      };
    }
  }
  return {
    ok: true,
    token,
    release: async (): Promise<void> => {
      const current = parseLock(await vault.readText(OURA_LOCK_PATH).catch(() => null));
      if (current === null || current.token !== token) {
        return;
      }
      if (vault.deleteFile !== undefined) {
        await vault.deleteFile(OURA_LOCK_PATH).catch(() => undefined);
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * 入口：解析 → 取锁 → 复查台账 → 计划 → 批量写 → 记账 → 事件
 * ------------------------------------------------------------------ */

export interface ImportOuraOptions {
  readonly text: string;
  readonly vault: MergeVault;
  readonly bus?: EventBus;
  readonly mutationId: string;
  readonly sessionId?: string;
  readonly today?: string;
  readonly fileName?: string;
  readonly folder?: string;
  readonly now?: () => number;
  /** 等锁上限（A6 两会话同 5 秒内：后到者等锁、再按 source_hash 判重）。 */
  readonly lockWaitMs?: number;
  /** 互斥实现替换点（单测/证据可注入内存锁；生产走 vault 锁）。 */
  readonly lock?: {
    acquire(): Promise<OuraLockHandle | OuraLockFail>;
  };
}

export interface ImportOuraResult {
  readonly ok: boolean;
  readonly code?: "E-OURA-PARSE" | "E-OURA-WRITE" | "E-OURA-LOCK";
  readonly message?: string;
  readonly format: string;
  readonly days: number;
  readonly empty_days: number;
  readonly missing: readonly string[];
  readonly skipped_future: number;
  readonly source_hash: string;
  readonly source_range: { readonly start: string; readonly end: string };
  readonly dedupe: boolean;
  readonly dedupe_reason: string;
  readonly merged: number;
  readonly conflict_days: number;
  readonly conflicts: readonly MergeConflict[];
  readonly skipped_missing_note: number;
  readonly written_paths: readonly string[];
  readonly batch_sizes: readonly number[];
  readonly batch_ms: readonly number[];
  /** 边界表第 4 行：单批最多 30 天（上限，不是实际批大小）。 */
  readonly batch_days_max: number;
  /** 实测最大的单批墙钟（含落盘，毫秒）。 */
  readonly batch_measured_max_ms: number;
  readonly batch_budget_ok: boolean;
  readonly batches: number;
  readonly write_calls: number;
  /** 解析 + 计划（纯计算）耗时。 */
  readonly plan_ms: number;
  /** 真实落盘耗时（各批 `batch_ms` 之和）。 */
  readonly commit_ms: number;
  /** 落盘各批墙钟总和（与 `commit_ms` 同值，边界表第 4 行的 `total_ms` 口径）。 */
  readonly total_ms: number;
  readonly events: number;
  readonly event_paths: readonly string[];
  readonly lock: { acquired: boolean; waited_ms: number; released: boolean };
  readonly ledger: { readonly path: string; readonly created: boolean; readonly event: boolean; readonly seen: number };
  readonly mutationId: string;
  readonly sessionId: string;
  readonly duration_ms: number;
}

const ISO_WITH_OFFSET = (ms: number): string => {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string => String(Math.trunc(Math.abs(value))).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}${offset}`
  );
};

function sleepSync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 台账写盘：created + 1 条 C-04 事件（这就是 A3 的「事件数 1（导入本身）」）。 */
async function writeLedger(
  vault: MergeVault,
  ledger: OuraLedger,
  options: { mutationId: string; bus?: EventBus; at: number; derivedIndex: number },
): Promise<{ ok: boolean; created: boolean; event: boolean }> {
  const body = `${JSON.stringify(ledger, null, 2)}\n`;
  const existing = await vault.readText(OURA_LEDGER_PATH).catch(() => null);
  if (existing === null) {
    if (vault.createFolder !== undefined) {
      await vault.createFolder(OURA_LEDGER_FOLDER).catch(() => undefined);
    }
    await vault.create(OURA_LEDGER_PATH, body);
  } else {
    await vault.process(OURA_LEDGER_PATH, () => body);
  }
  let event = false;
  if (options.bus !== undefined) {
    const receipt = options.bus.emit(
      "sunlight:write",
      {
        mutationId: deriveMutationId(options.mutationId, options.derivedIndex),
        source: OURA_EVENT_SOURCE,
        paths: [OURA_LEDGER_PATH],
        ts: ISO_WITH_OFFSET(options.at),
      },
      // 与批次事件同理：台账写已提交，是这次导入自身的写事件（A3 的「事件数 1」）。
      { authorized: true },
    );
    event = receipt.delivered;
  }
  return { ok: true, created: existing === null, event };
}

/**
 * 一次完整导入。顺序固定：解析（失败零写入）→ 取锁 → 复查台账/笔记指纹 → 计划 → 批量写 → 记账 → 放锁。
 * 解析失败时连锁都不取（A4 式「零写入」口径）。
 */
export async function importOuraFile(options: ImportOuraOptions): Promise<ImportOuraResult> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const sessionId = options.sessionId ?? options.mutationId;
  const parseStarted = now();
  const parsed = parseOuraExport(options.text, {
    today: options.today,
    fileName: options.fileName,
  });

  const blank: ImportOuraResult = {
    ok: false,
    format: parsed.ok ? parsed.format : "unknown",
    days: parsed.ok ? parsed.days.length : 0,
    empty_days: parsed.ok ? parsed.empty_days : 0,
    missing: parsed.ok ? parsed.missing : [],
    skipped_future: parsed.ok ? parsed.skipped_future : 0,
    source_hash: parsed.source_hash,
    source_range: parsed.ok ? parsed.range : { start: "", end: "" },
    dedupe: false,
    dedupe_reason: "",
    merged: 0,
    conflict_days: 0,
    conflicts: [],
    skipped_missing_note: 0,
    written_paths: [],
    batch_sizes: [],
    batch_ms: [],
    batch_days_max: MERGE_BATCH_DAYS,
    batch_measured_max_ms: 0,
    batch_budget_ok: true,
    batches: 0,
    write_calls: 0,
    plan_ms: 0,
    commit_ms: 0,
    total_ms: 0,
    events: 0,
    event_paths: [],
    lock: { acquired: false, waited_ms: 0, released: false },
    ledger: { path: OURA_LEDGER_PATH, created: false, event: false, seen: 0 },
    mutationId: options.mutationId,
    sessionId,
    duration_ms: 0,
  };

  if (!parsed.ok) {
    // 边界表第 2 行：坏文件 → E-OURA-PARSE、零写入、连锁都不取。
    return {
      ...blank,
      code: "E-OURA-PARSE",
      message: `${parsed.message}；${parsed.hint}`,
      duration_ms: now() - startedAt,
    };
  }

  const lockStart = now();
  let acquired: OuraLockHandle | OuraLockFail;
  let waitedMs = 0;
  const deadline = lockStart + (options.lockWaitMs ?? 3000);
  for (;;) {
    const handle = options.lock !== undefined
      ? await options.lock.acquire()
      : await acquireOuraImportLock(options.vault, { owner: sessionId, now });
    if (handle.ok) {
      acquired = handle;
      break;
    }
    if (now() >= deadline) {
      return {
        ...blank,
        code: "E-OURA-LOCK",
        message: handle.message,
        lock: { acquired: false, waited_ms: now() - lockStart, released: false },
        duration_ms: now() - startedAt,
      };
    }
    waitedMs = now() - lockStart;
    await sleepSync(40);
  }
  const lock = acquired as OuraLockHandle;
  let out: ImportOuraResult = { ...blank, lock: { acquired: true, waited_ms: waitedMs, released: false } };

  try {
    const ledger = await readOuraLedger(options.vault);
    const notes = await options.vault.listJournalNotes();
    const plan = buildMergePlan({
      days: parsed.days,
      notes,
      sourceHash: parsed.source_hash,
      missing: parsed.missing,
      skippedFuture: parsed.skipped_future,
      previousImportedDates: ledgerDates(ledger),
      importedHashes: ledger.imports.map((record) => record.source_hash),
      folder: options.folder,
    });

    const planMs = now() - parseStarted;
    const result = await applyMergePlan(options.vault, plan, {
      mutationId: options.mutationId,
      sourceHash: parsed.source_hash,
      bus: options.bus,
      now,
    });

    if (!result.ok) {
      out = {
        ...blank,
        ...result,
        format: parsed.format,
        days: parsed.days.length,
        empty_days: parsed.empty_days,
        missing: plan.missing,
        skipped_future: plan.skipped_future,
        skipped_missing_note: plan.skipped_missing_note,
        batches: result.batches,
        plan_ms: planMs,
        commit_ms: result.total_ms,
        lock: { acquired: true, waited_ms: waitedMs, released: false },
        duration_ms: now() - startedAt,
      };
      return out;
    }

    // 记账：同一 source_hash 只保留一条记录（`seen` 自增），A3 复导入即走这里。
    const at = now();
    const existingRecord = ledger.imports.find((record) => record.source_hash === parsed.source_hash);
    const record: OuraImportRecord = {
      source_hash: parsed.source_hash,
      first_imported_at: existingRecord?.first_imported_at ?? ISO_WITH_OFFSET(at),
      last_imported_at: ISO_WITH_OFFSET(at),
      // 判重命中不改写历史：`days`/`merged`/`conflicts` 保留首次导入的结果，只把 `seen` 自增。
      days: plan.dedupe ? (existingRecord?.days ?? parsed.days.length) : parsed.days.length,
      merged: plan.dedupe ? (existingRecord?.merged ?? 0) : result.merged,
      conflicts: plan.dedupe ? (existingRecord?.conflicts ?? plan.conflict_days) : plan.conflict_days,
      dates: plan.dedupe
        ? (existingRecord?.dates ?? parsed.days.map((day) => day.date))
        : parsed.days.map((day) => day.date),
      seen: (existingRecord?.seen ?? 0) + 1,
      ...(options.fileName === undefined ? {} : { file: options.fileName }),
    };
    const nextLedger: OuraLedger = {
      version: 1,
      imports: [...ledger.imports.filter((item) => item.source_hash !== parsed.source_hash), record],
    };
    const ledgerWrite = await writeLedger(options.vault, nextLedger, {
      mutationId: options.mutationId,
      bus: options.bus,
      at,
      derivedIndex: result.batches + 1,
    });

    out = {
      ok: true,
      format: parsed.format,
      days: parsed.days.length,
      empty_days: parsed.empty_days,
      missing: plan.missing,
      skipped_future: plan.skipped_future,
      source_hash: parsed.source_hash,
      source_range: parsed.range,
      dedupe: plan.dedupe,
      dedupe_reason: plan.dedupe_reason,
      merged: result.merged,
      conflict_days: plan.conflict_days,
      conflicts: plan.conflicts,
      skipped_missing_note: plan.skipped_missing_note,
      written_paths: result.written_paths,
      batch_sizes: result.batch_sizes,
      batch_ms: result.batch_ms,
      batch_days_max: result.batch_days_max,
      batch_measured_max_ms: result.batch_measured_max_ms,
      batch_budget_ok: result.batch_budget_ok,
      batches: result.batches,
      write_calls: result.write_calls,
      plan_ms: planMs,
      commit_ms: result.total_ms,
      total_ms: result.total_ms,
      events: result.events + (ledgerWrite.event ? 1 : 0),
      event_paths: ledgerWrite.event ? [...result.event_paths, OURA_LEDGER_PATH] : [...result.event_paths],
      lock: { acquired: true, waited_ms: waitedMs, released: false },
      ledger: { path: OURA_LEDGER_PATH, created: ledgerWrite.created, event: ledgerWrite.event, seen: record.seen },
      mutationId: options.mutationId,
      sessionId,
      duration_ms: now() - startedAt,
    };
    return out;
  } finally {
    try {
      await lock.release();
      out.lock.released = true;
    } catch {
      out.lock.released = false;
    }
  }
}
