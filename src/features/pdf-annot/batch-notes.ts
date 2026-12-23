import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-53 · C-01 `type: source` 字段表 · 批量文献笔记（plan / apply 两段，dry-run 零写入）。
 *
 * 卡面口径：
 *  - `planBatchNotes(pdfs, existing)` 是**纯函数**：只算 `{matched, written, skipped, dangling}`，
 *    不碰磁盘、不建文件；`written` 在计划阶段恒为 0（A4 的 dry-run 读数就是它）；
 *  - `applyBatchNotes(plan, {batch:20, dryRun, mutationId})` 才落盘，且只在 `dryRun === false` 时；
 *  - 每 20 篇一批、**每批一个 mutationId**（C-04 §1 合法 `m-hex8-hex8`），一批一个
 *    `sunlight:write` 信封，`paths` 为该批真实落盘的笔记路径（≤200 项）；
 *  - 幂等键 `(pdf_path, citekey)`：目标笔记已存在 → 计入 `skipped`，**不覆盖正文**（A4 重复执行
 *    `written=0 skipped=50`），并发下 `create` 撞到 EEXIST 同样归 skipped（`silent_overwrite=0`）；
 *  - `pdf_path` 不存在 → 计入 `dangling`，**不建空笔记**（A4/A6 的「0 篇空笔记」是前置判断）；
 *  - 只生成 `type: source` 的壳（元数据 + 批注引用块），引用样式与大纲归 F3，不在本文件实现。
 *
 * 平台 API 说明：新建笔记走 `Vault.create`（`ANCHORS#VaultProcess` 之外的表外符号，按 ANCHORS
 * §5.7 记 OPEN-72），测试/证据宿主用 `adapter.write` 替身；两者都只经注入的 `vault` 接口，
 * 本文件不 import obsidian 运行时。
 */
import { normalizeVaultPath, type AnnotationFm } from "./anchor";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { EventBus, toIsoTimestamp } from "../../core/event-bus/bus";

/** 卡面：每批 20 篇（50 篇 → 3 批 20/20/10）。 */
export const BATCH_NOTES_BATCH_SIZE = 20 as const;

/** 事件 `source`：`<feature>.<part>`，小写（C-04 §1）。 */
export const BATCH_NOTES_SOURCE = "feature.pdf-annot-batch" as const;

/** 目标笔记文件名后缀（`paper-001.pdf` → `paper-001 文献笔记.md`）。 */
export const SOURCE_NOTE_SUFFIX = "文献笔记" as const;

/** 卡面接口契约：`type Plan = { matched, written, skipped, dangling }`（附带逐篇明细）。 */
export interface Plan {
  /** 命中（PDF 存在）的 PDF 数；不计 skipped（重复执行时仍为 50）。 */
  matched: number;
  /** 计划阶段恒 0；apply 之后 = 实际新建篇数。 */
  written: number;
  /** 目标笔记已存在（幂等键命中）的篇数。 */
  skipped: number;
  /** `pdf_path` 不存在的篇数（AN05，不建空笔记）。 */
  dangling: number;
  /** 待写/已写的逐篇计划（dry-run 也带，供 UI 预览）。 */
  items: PlanItem[];
  /** 跳过的逐篇明细（含跳过原因与已有文件摘要，边界表第 3 行要 diff 摘要）。 */
  skippedItems: SkippedItem[];
  /** 悬空的逐篇明细。 */
  danglingItems: DanglingItem[];
}

export interface PlanItem {
  pdfPath: string;
  notePath: string;
  citekey: string;
  annotations: AnnotationFm[];
}

export interface SkippedItem {
  pdfPath: string;
  notePath: string;
  citekey: string;
  reason: "note-exists";
  /** 已有笔记的摘要（`type`/`citekey`/字节数），用于「给 diff 摘要，不覆盖正文」。 */
  existing: { type: string; citekey: string; bytes: number } | null;
}

export interface DanglingItem {
  pdfPath: string;
  /** 该 PDF 是否已有文献笔记（有也不能写成空壳，只计数）。 */
  noteExists: boolean;
}

export interface PlanOptions {
  /** 目标 PDF 是否在库内；缺省 = 全部视为存在。 */
  pdfExists?: (pdfPath: string) => boolean;
  /** 笔记是否已存在；缺省用 `existing` 集合。 */
  noteExists?: (notePath: string) => boolean;
  /** 全库批注（按 `pdf_path` 分组后写进引用块）。 */
  annotations?: readonly AnnotationFm[];
  /** 覆盖目标笔记路径（证据/隔离目录用）。 */
  notePathFor?: (pdfPath: string) => string;
  /** 覆盖 `citekey` 基数（默认取 PDF 文件名）。 */
  citekeyFor?: (pdfPath: string) => string;
  /**
   * 已存在笔记的摘要（边界表第 3 行：`skipped=1` 并给 diff 摘要，不覆盖正文）。
   * 只读，不写盘；缺省时 `skippedItems[].existing = null`。
   */
  readExisting?: (notePath: string) => SkippedItem["existing"];
}

/** 目标笔记路径：同目录 + `<basename> 文献笔记.md`。 */
export function sourceNotePath(pdfPath: string): string {
  const normalized = normalizeVaultPath(pdfPath);
  const withoutExt = normalized.replace(/\.pdf$/i, "");
  return `${withoutExt} ${SOURCE_NOTE_SUFFIX}.md`;
}

/** `citekey` 合法域：`[A-Za-z0-9:_-]{1,64}`（C-01 §2）。 */
export function sanitizeCitekey(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9:_-]/g, "");
  const value = cleaned.length === 0 ? "source" : cleaned;
  return value.length > 64 ? value.slice(0, 64) : value;
}

function pdfBaseName(pdfPath: string): string {
  const normalized = normalizeVaultPath(pdfPath);
  const index = normalized.lastIndexOf("/");
  const name = index < 0 ? normalized : normalized.slice(index + 1);
  return name.replace(/\.pdf$/i, "");
}

/** 年份：文件名里的四位年份（`attention-2017` → 2017），没有则 0（C-01 默认值「未知」）。 */
export function yearFromPath(pdfPath: string): number {
  const match = /(?:^|\D)(\d{4})(?:\D|$)/.exec(pdfBaseName(pdfPath));
  if (match === null) {
    return 0;
  }
  const year = Number(match[1]);
  return Number.isInteger(year) ? year : 0;
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    const normalized = normalizeVaultPath(path);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * 卡面契约：`planBatchNotes(pdfs: string[], existing: Set<string>): Plan`。
 * 纯计算；`existing` 是**已存在的目标笔记路径**集合（幂等键的可观测面）。
 */
export function planBatchNotes(
  pdfs: readonly string[],
  existing: ReadonlySet<string>,
  options: PlanOptions = {},
): Plan {
  const byPdf = new Map<string, AnnotationFm[]>();
  for (const ann of options.annotations ?? []) {
    const key = normalizeVaultPath(ann.pdf_path);
    const list = byPdf.get(key);
    if (list === undefined) {
      byPdf.set(key, [ann]);
    } else {
      list.push(ann);
    }
  }
  const noteExists = options.noteExists ?? ((notePath: string) => existing.has(notePath));
  const pdfExists = options.pdfExists ?? (() => true);
  const usedCitekeys = new Set<string>();

  const plan: Plan = {
    matched: 0,
    written: 0,
    skipped: 0,
    dangling: 0,
    items: [],
    skippedItems: [],
    danglingItems: [],
  };

  for (const pdfPath of dedupe(pdfs)) {
    const base = sanitizeCitekey(
      options.citekeyFor !== undefined ? options.citekeyFor(pdfPath) : pdfBaseName(pdfPath),
    );
    const notePath =
      options.notePathFor !== undefined ? options.notePathFor(pdfPath) : sourceNotePath(pdfPath);
    const annotations = byPdf.get(pdfPath) ?? [];

    if (!pdfExists(pdfPath)) {
      plan.dangling += 1;
      plan.danglingItems.push({ pdfPath, noteExists: noteExists(notePath) });
      continue;
    }

    plan.matched += 1;

    let citekey = base;
    let suffix = 2;
    while (usedCitekeys.has(citekey)) {
      const trimmed = base.slice(0, 60);
      citekey = `${trimmed}-${suffix}`;
      suffix += 1;
    }
    usedCitekeys.add(citekey);

    if (noteExists(notePath)) {
      plan.skipped += 1;
      plan.skippedItems.push({
        pdfPath,
        notePath,
        citekey,
        reason: "note-exists",
        existing: options.readExisting?.(notePath) ?? null,
      });
      continue;
    }
    plan.items.push({ pdfPath, notePath, citekey, annotations });
  }

  return plan;
}

/** `type: source` 的壳：C-01 §2 字段 + 批注引用块；未定义的 `title`/`pdf_path` 属未知字段（写时保留）。 */
export function buildSourceNote(item: PlanItem): string {
  const base = pdfBaseName(item.pdfPath);
  const year = yearFromPath(item.pdfPath);
  const quoteLines =
    item.annotations.length === 0
      ? ["> （该 PDF 暂无批注）"]
      : item.annotations.map((ann) => {
          const quote = ann.quote.length > 0 ? ann.quote : "（无引文）";
          return `> - p.${ann.page} · ${quote} · [[${ann.annotation_id}]]`;
        });
  const frontmatter = [
    "---",
    "type: source",
    "schemaVersion: 2",
    "source_kind: paper",
    `title: ${yamlString(base)}`,
    `year: ${year}`,
    "authors: []",
    'doi: ""',
    'url: ""',
    `citekey: ${item.citekey}`,
    "read_status: unread",
    `pdf_path: ${item.pdfPath}`,
    `annotation_count: ${item.annotations.length}`,
    "---",
  ];
  return `${frontmatter.join("\n")}\n\n# ${base}\n\n> [!quote] 批注引用（${item.annotations.length} 条）\n${quoteLines.join("\n")}\n`;
}

function yamlString(value: string): string {
  const plainSafe =
    /^[A-Za-z0-9][A-Za-z0-9 ._/@()+-]*$/.test(value) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
    !/^-?\d+(?:\.\d+)?$/.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

/** 批量落盘需要的 `vault` 最小面（真实 Obsidian 有 `create`；测试替身用 `adapter.write`）。 */
export interface BatchNotesVault {
  getAbstractFileByPath?(path: string): unknown;
  create?(path: string, data: string): Promise<unknown>;
  adapter?: { write?(path: string, data: string): Promise<void> };
}

export interface BatchNotesHost {
  vault: BatchNotesVault;
}

export interface ApplyOptions {
  /** 每批篇数，默认 20。 */
  batch?: number;
  /** true = 只回计划、零写入（A4 第一段）。 */
  dryRun: boolean;
  /** 基 mutationId；不传则每批现分配（每批一个合法 id）。 */
  mutationId?: string;
  host?: BatchNotesHost;
  bus?: EventBus;
  now?: () => number;
}

export interface WriteRecord {
  path: string;
  mutationId: string;
  at: number;
  ms: number;
}

export interface ApplyResult extends Plan {
  /** 本次真实落盘路径（按写序）。 */
  writtenPaths: string[];
  /** 每批的 mutationId（1 个/批）。 */
  mutationIds: string[];
  /** 逐条写记录（并发证据的 `write_count` 来源）。 */
  writeLog: WriteRecord[];
  /** 撞到 EEXIST 的并发冲突数（`silent_overwrite` 恒 0：从不覆盖）。 */
  conflicts: number;
  /** 发到总线上的 `sunlight:write` 信封数。 */
  envelopes: number;
  /** 失败的行（正常为空）。 */
  failed: Array<{ path: string; error: string }>;
}

function errorCode(error: unknown): string {
  return stringifyUnknown((error as { code?: unknown } | null)?.code ?? "");
}

/**
 * 卡面契约：`applyBatchNotes(plan, {batch, dryRun, mutationId})`。
 * `dryRun=true` 走的是**同一个**函数，只是不调用 `writeOne()`（失败模式①：dry-run 分支不得提前 await 写入）。
 */
export async function applyBatchNotes(plan: Plan, options: ApplyOptions): Promise<ApplyResult> {
  const now = options.now ?? (() => Date.now());
  const batchSize = Math.max(1, Math.floor(options.batch ?? BATCH_NOTES_BATCH_SIZE));
  const result: ApplyResult = {
    matched: plan.matched,
    written: 0,
    skipped: plan.skipped,
    dangling: plan.dangling,
    items: [...plan.items],
    skippedItems: [...plan.skippedItems],
    danglingItems: [...plan.danglingItems],
    writtenPaths: [],
    mutationIds: [],
    writeLog: [],
    conflicts: 0,
    envelopes: 0,
    failed: [],
  };

  if (options.dryRun) {
    return result;
  }
  const host = options.host;
  if (host === undefined) {
    throw new Error("applyBatchNotes: apply 需要 host（dry-run 不需要）");
  }
  const vault = host.vault;

  const batches: PlanItem[][] = [];
  for (let index = 0; index < plan.items.length; index += batchSize) {
    batches.push(plan.items.slice(index, index + batchSize));
  }

  for (const batch of batches) {
    const mutationId = options.mutationId ?? nextMutationId();
    result.mutationIds.push(mutationId);
    const batchPaths: string[] = [];
    for (const item of batch) {
      const startedAt = now();
      const created = await writeOne(vault, item);
      const elapsed = Math.round((now() - startedAt) * 1000) / 1000;
      if (created === "written") {
        result.written += 1;
        result.writtenPaths.push(item.notePath);
        batchPaths.push(item.notePath);
        result.writeLog.push({ path: item.notePath, mutationId, at: now(), ms: elapsed });
      } else if (created === "conflict") {
        result.conflicts += 1;
        result.skipped += 1;
      } else {
        result.failed.push({ path: item.notePath, error: created });
      }
    }
    if (batchPaths.length > 0 && options.bus !== undefined) {
      options.bus.emit("sunlight:write", {
        mutationId,
        source: BATCH_NOTES_SOURCE,
        paths: batchPaths,
        ts: toIsoTimestamp(now()),
      });
      result.envelopes += 1;
    }
  }

  return result;
}

async function writeOne(
  vault: BatchNotesVault,
  item: PlanItem,
): Promise<string> {
  if (vault.getAbstractFileByPath !== undefined && vault.getAbstractFileByPath(item.notePath) != null) {
    return "conflict";
  }
  const content = buildSourceNote(item);
  try {
    if (vault.create !== undefined) {
      await vault.create(item.notePath, content);
      return "written";
    }
    const adapter = vault.adapter;
    if (adapter?.write === undefined) {
      return "no-create-api";
    }
    await adapter.write(item.notePath, content);
    return "written";
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") {
      return "conflict";
    }
    return `${code === "" ? "io" : code}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** 事件总线实例的唯一来源（证据脚本从 bundle 里拿同一个类，避免两份实现）。 */
export { EventBus };
