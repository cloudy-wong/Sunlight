/**
 * P-17 · 批量导入（A2/A5/A6）：每 20 条一次批量写、每批一个 mutationId、
 * 已写条按 `dedupeKey` 幂等跳过。
 *
 * 设计要点（对应卡面「数据流与复杂度」）：
 * - 读文件 → `parseClipboard`（P-17）→ `dedupeKey`（P-13）→ 采集目录倒排查 → `buildNote` → 分块写；
 * - 每块 20 条 `Promise.all(vault.create)`，成功后发**一条** `sunlight:write{paths,mutationId}`，
 *   paths 长度 ≤20（C-04 §1 单条信封 ≤200 的约束天然满足）；
 * - 幂等零状态：每次导入先扫目标目录已有 `type: source` 笔记重建 `dedupeKey → path` Map，
 *   重跑同一文件时已写条计入 `deduped`，不新建文件（边界表第 5 行）；
 * - 坏 URL 在写前短路，逐条进 `skipped` 并记 `CAP-BAD-URL`，不中断剩余条（A6）；
 * - 不变式：`newlyWritten + deduped + skipped.length === 输入条数`（entries + skipped）。
 *
 * 平台解耦：本文件不 import 任何 obsidian 运行时值；`CaptureVaultLike` 由装配层注入。
 */
import { nextMutationId } from "../../core/mutation/mutation-id";
import {
  isoTimestamp,
  type CaptureVaultLike,
  type CaptureWriteEvent,
} from "./capture";
import { dedupeKey } from "./dedupe";
import { buildNote, notePath, parseCaptureNote, type CaptureStatus } from "./templates";
import { CAP_BAD_URL, parseClipboard, type ParsedClipboard } from "./parse-clipboard";

/** 卡面动作 4：每 20 条一次批量写。 */
export const IMPORT_CHUNK_SIZE = 20 as const;

/** C-04 §1 单条信封 paths 上限（再大就不是「一批」而是「一库」）。 */
export const IMPORT_CHUNK_MAX = 200 as const;

/** 采集落点（dev-vault 真实目录名小写 `inbox`；与 P-13 同口径，卡面写 `Inbox/`）。 */
export const IMPORT_DEFAULT_FOLDER = "inbox" as const;

export interface ImportSkipped {
  url: string;
  code: string;
  line?: number;
  reason?: string;
}

export interface ImportBatchResult {
  /** 处理成功（含幂等命中）的条数 = newlyWritten + deduped。 */
  imported: number;
  newlyWritten: number;
  deduped: number;
  skipped: ImportSkipped[];
  /** 实际写盘批数（ceil(newlyWritten / chunk)）。 */
  batches: number;
  /** 发出去的 `sunlight:write` 信封数（每批 1 条）。 */
  envelopes: number;
  mutationIds: string[];
  /** 新写入的笔记路径（按写入顺序）。 */
  paths: string[];
  /** 导入耗时（ms，注入时钟）。 */
  ms: number;
  /** 导入完成后触发全量重建的次数（0 或 1）。 */
  rebuilds: number;
}

export interface ImportBatchOptions {
  /** 每批条数（默认 20；上限 200 = C-04 单条信封 paths 上限）。 */
  chunk?: number;
  /** 目标目录（默认 `Inbox`）。 */
  folder?: string;
  /** 注入时钟（单测/证据用）。 */
  now?: () => Date;
  /** 注入毫秒时钟（耗时口径）。 */
  clock?: () => number;
  /** C-04 信封出口（装配层接 event-bus）。 */
  emit?: (event: CaptureWriteEvent) => void;
  /** 导入完成后只重建一次索引（A5：1k 导入的索引重建次数=1）。 */
  index?: { rebuild: () => unknown };
  /** 导入笔记的 `capture_status`（URL 列表导入默认 `ok`）。 */
  captureStatus?: CaptureStatus;
  /**
   * 逐条 URL 抓取器（生产注入 `captureFromUri`）：给定后不再写「只含 URL」的笔记，
   * 由抓取器负责正文/去重/信封；返回值用于汇总。
   */
  urlCapture?: (url: string) => Promise<{ ok: boolean; path?: string; deduped?: boolean }>;
}

export interface VaultHost {
  vault: CaptureVaultLike;
}

export interface FileRefLike {
  path: string;
}

function defaultClock(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/** 扫目标目录已有采集笔记：`dedupeKey → path`（幂等判据，零状态续跑）。 */
async function loadExistingKeys(vault: CaptureVaultLike, folder: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const path of vault.listMarkdown(folder)) {
    try {
      const parsed = parseCaptureNote(await vault.read(path));
      const frontmatter = parsed.frontmatter;
      if (frontmatter.type !== "source") {
        continue;
      }
      const url = typeof frontmatter.url === "string" ? frontmatter.url : "";
      if (url.length === 0) {
        continue;
      }
      map.set(dedupeKey(url), path);
    } catch {
      // 读不了/坏 YAML 的单文件跳过，不阻断整批
    }
  }
  return map;
}

/**
 * 复用库内已存在目录的实际大小写（Windows/dev-vault：设置 `Inbox/Sunlight`，磁盘是 `inbox/Sunlight`）。
 * 逐段做大小写不敏感匹配；不存在的段保留调用方写法，由 `ensureCaptureFolder` 创建。
 */
export function resolveFolderCase(folder: string, existingFolders: readonly string[]): string {
  let current = "";
  for (const segment of folder.split("/").filter((part) => part.length > 0)) {
    const candidate = current.length === 0 ? segment : `${current}/${segment}`;
    const match = existingFolders.find((path) => path.toLowerCase() === candidate.toLowerCase());
    current = match ?? candidate;
  }
  return current.length === 0 ? folder : current;
}

function clampChunk(chunk: number | undefined): number {
  const value = Math.floor(chunk ?? IMPORT_CHUNK_SIZE);
  if (!Number.isFinite(value) || value < 1) {
    return IMPORT_CHUNK_SIZE;
  }
  return Math.min(IMPORT_CHUNK_MAX, value);
}

/**
 * 核心入口：解析结果 → 幂等查重 → 分块写 → 每批一条信封。
 * `parsed` 的 `skipped` 原样并入返回值（A6：坏 URL 逐条记，不中断）。
 */
export async function writeParsedClipboard(
  vault: CaptureVaultLike,
  parsed: ParsedClipboard,
  options: ImportBatchOptions = {},
): Promise<ImportBatchResult> {
  const clock = options.clock ?? defaultClock;
  const startedAt = clock();
  const now = options.now ?? (() => new Date());
  const folder = (options.folder ?? IMPORT_DEFAULT_FOLDER).replace(/\/+$/, "") || IMPORT_DEFAULT_FOLDER;
  const chunk = clampChunk(options.chunk);
  const captureStatus: CaptureStatus = options.captureStatus ?? "ok";

  // P1a：装配层注入 URL 抓取器（生产 = `captureFromUri`）时，逐条抓页落正文；
  // 不注入则保持历史行为（只写 URL 笔记），旧单测/离线路径不变。
  if (options.urlCapture !== undefined) {
    const paths: string[] = [];
    let newlyWritten = 0;
    let deduped = 0;
    const captureFailed: string[] = [];
    // 同一次导入里的重复 URL 只抓一次：captureFromUri 的 state 是逐调用新建的，
    // 不能依赖它看到上一秒刚写的文件（Windows 大小写/索引延迟会写出 .md 与 -1.md）。
    const seen = new Map<string, { ok: boolean; path?: string }>();
    for (const entry of parsed.entries) {
      let key: string | null = null;
      try {
        key = dedupeKey(entry.url);
      } catch {
        key = null;
      }
      if (key !== null) {
        const prior = seen.get(key);
        if (prior !== undefined) {
          if (prior.ok) {
            if (prior.path !== undefined) {
              paths.push(prior.path);
            }
            deduped += 1;
          } else {
            captureFailed.push(entry.url);
          }
          continue;
        }
      }
      const result = await options.urlCapture(entry.url);
      if (!result.ok) {
        captureFailed.push(entry.url);
        if (key !== null) {
          seen.set(key, { ok: false });
        }
        continue;
      }
      if (result.path !== undefined) {
        paths.push(result.path);
      }
      if (key !== null) {
        seen.set(key, { ok: true, ...(result.path === undefined ? {} : { path: result.path }) });
      }
      if (result.deduped === true) {
        deduped += 1;
      } else {
        newlyWritten += 1;
      }
    }
    const skipped = [
      ...parsed.skipped.map((item) => ({ url: item.url, code: CAP_BAD_URL, line: item.line, reason: item.reason })),
      ...captureFailed.map((url) => ({ url, code: CAP_BAD_URL, line: 0, reason: "capture-failed" })),
    ];
    return {
      imported: newlyWritten + deduped,
      newlyWritten,
      deduped,
      skipped,
      batches: 0,
      envelopes: newlyWritten,
      mutationIds: [],
      paths,
      ms: Math.round((clock() - startedAt) * 1000) / 1000,
      rebuilds: 0,
    };
  }

  const existing = await loadExistingKeys(vault, folder);
  const reserved = new Set<string>();
  const exists = (path: string): boolean => reserved.has(path) || vault.exists(path);

  const pending: Array<{ path: string; text: string }> = [];
  let deduped = 0;
  for (const entry of parsed.entries) {
    if (existing.has(entry.key)) {
      deduped += 1;
      continue;
    }
    const capturedAt = isoTimestamp(now());
    const draft = buildNote({
      sourceKind: "web",
      url: entry.url,
      text: entry.url,
      capturedAt,
      captureStatus,
    });
    const path = notePath(folder, draft.frontmatter.title, exists);
    reserved.add(path);
    // 同一次导入里的重复 URL 也按幂等命中处理
    existing.set(entry.key, path);
    pending.push({ path, text: draft.text });
  }

  const mutationIds: string[] = [];
  const paths: string[] = [];
  let envelopes = 0;
  let batches = 0;
  let newlyWritten = 0;
  for (let offset = 0; offset < pending.length; offset += chunk) {
    const slice = pending.slice(offset, offset + chunk);
    await Promise.all(slice.map((item) => vault.create(item.path, item.text)));
    newlyWritten += slice.length;
    batches += 1;
    const writtenPaths = slice.map((item) => item.path);
    paths.push(...writtenPaths);
    const mutationId = nextMutationId();
    mutationIds.push(mutationId);
    envelopes += 1;
    options.emit?.({
      name: "sunlight:write",
      mutationId,
      source: "feature.capture",
      paths: writtenPaths,
      ts: isoTimestamp(now()),
    });
  }

  let rebuilds = 0;
  if (options.index !== undefined && newlyWritten > 0) {
    try {
      options.index.rebuild();
      rebuilds = 1;
    } catch {
      rebuilds = 0;
    }
  }

  const imported = newlyWritten + deduped;
  const inputTotal = parsed.entries.length + parsed.skipped.length;
  if (imported + parsed.skipped.length !== inputTotal) {
    throw new Error(
      `import invariant broken: imported(${imported}) + skipped(${parsed.skipped.length}) != input(${inputTotal})`,
    );
  }

  return {
    imported,
    newlyWritten,
    deduped,
    skipped: parsed.skipped.map((item) => ({
      url: item.url,
      code: CAP_BAD_URL,
      line: item.line,
      reason: item.reason,
    })),
    batches,
    envelopes,
    mutationIds,
    paths,
    ms: Math.round((clock() - startedAt) * 1000) / 1000,
    rebuilds,
  };
}

/**
 * 卡面接口契约：`importBatch(app, file, opts:{chunk:number})`。
 * 从 vault 读文件（URL 列表，一行一条），解析后走 `writeParsedClipboard`。
 */
export async function importBatch(
  app: VaultHost,
  file: FileRefLike,
  options: ImportBatchOptions = {},
): Promise<ImportBatchResult> {
  const text = await app.vault.read(file.path);
  return writeParsedClipboard(app.vault, parseClipboard(text), options);
}

/* ------------------------- Obsidian 装配适配（类型只在编译期） ------------------------- */

export interface ObsidianVaultLike {
  create(path: string, data: string): Promise<unknown>;
  read(file: unknown): Promise<string>;
  getAbstractFileByPath(path: string): unknown;
  getMarkdownFiles(): Array<{ path: string }>;
}

/** 把 `app.vault` 适配成 `CaptureVaultLike`；`listMarkdown` 只看目标目录的直系 `.md`。 */
export function captureVaultOf(app: { vault: ObsidianVaultLike }): CaptureVaultLike {
  const vault = app.vault;
  return {
    create: (path, data) => vault.create(path, data),
    read: async (path) => {
      const file = vault.getAbstractFileByPath(path);
      if (file === null || file === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return vault.read(file);
    },
    exists: (path) => {
      const file = vault.getAbstractFileByPath(path);
      if (file !== null && file !== undefined) {
        return true;
      }
      // Obsidian 的 getAbstractFileByPath 对路径大小写敏感；vault.create 在 Windows 上不敏感。
      // 用 getMarkdownFiles 的大小写不敏感比较兜底，避免选到“看似不存在、实际已存在”的文件名。
      const lower = path.toLowerCase();
      return (vault.getMarkdownFiles?.() ?? []).some((entry) => entry.path.toLowerCase() === lower);
    },
    listMarkdown: (folder) => {
      const root = folder.replace(/\/+$/, "");
      return vault
        .getMarkdownFiles()
        .filter((file) => {
          const cut = file.path.lastIndexOf("/");
          const parent = cut === -1 ? "" : file.path.slice(0, cut);
          // Windows/dev-vault 常见大小写差异（设置 Inbox/Sunlight，实际 inbox/Sunlight）；
          // 去重扫描必须大小写不敏感，否则同一 URL 会被重复写入。
          return parent.toLowerCase() === root.toLowerCase();
        })
        .map((file) => file.path)
        .sort();
    },
  };
}
