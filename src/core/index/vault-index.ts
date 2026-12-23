/**
 * 全库索引（P-10 / C-04）：
 * - 双层倒排由 `FieldIndex` 承担（field → 值键 → path 集合）；
 * - 本文件负责「路径 → 文件快照」与失效重建：订阅 `metadataCache` 的 `resolved` 与 `changed`，
 *   按路径集合求差集做增量（只重算变更文件的字段键），坏 frontmatter 单列一集合、不进倒排；
 * - `rebuild()` 前后各发 1 次 `sunlight:index-updated`（C-04 信封），增量批次完成后再发 1 次。
 *
 * 平台解耦：本文件不 import 任何 obsidian 运行时值。Obsidian 侧用
 * `createMetadataCacheSource(app.vault, app.metadataCache, normalizePath)` 适配，
 * `normalizeIndexPath` 是等价纯函数（ANCHORS#normalizePath 的语义：`/` 分隔、去重斜杠、去首尾斜杠）。
 */
import { FieldIndex } from "./field-index";

export interface VaultFileSnapshot {
  readonly frontmatter: Record<string, unknown> | null;
  readonly bad: boolean;
  /** v1.1 P1c：文件 mtime（epoch ms，来自平台 `TFile.stat.mtime`）；缺省 = 不支持 file.mtime。 */
  readonly mtime?: number;
}

/** 索引数据源：生产=Obsidian（metadataCache），测试/证据=夹具或真实目录。 */
export interface VaultIndexSource {
  listPaths(): string[];
  /** 返回 null 表示该路径已不存在（删除/改名后旧路径）。 */
  load(path: string): VaultFileSnapshot | null;
  subscribe?(handlers: { onChanged: (paths: string[]) => void; onResolved: () => void }): () => void;
}

export interface VaultIndexEntry {
  readonly frontmatter: Record<string, unknown> | null;
  readonly fields: Record<string, unknown[]>;
  readonly bad: boolean;
  /** v1.1 P1c：`file.mtime` 谓词/排序用；来源没给时为 null。 */
  readonly mtimeMs?: number | null;
}

export interface RebuildResult {
  ok: boolean;
  files: number;
  badFrontmatter: number;
  ms: number;
  rebuildCount: number;
}

export interface SunlightIndexEvent {
  name: "sunlight:index-updated";
  mutationId: string;
  source: string;
  paths: string[];
  ts: string;
}

export type IndexEventSink = (event: SunlightIndexEvent) => void;

export interface VaultIndexOptions {
  source: VaultIndexSource;
  emit?: IndexEventSink;
  /** 单调时钟注入点（性能计时段用）。 */
  now?: () => number;
  /** changed 合并窗口；卡面要求「变更后 300ms 内完成增量更新」。 */
  debounceMs?: number;
  /** 只索引该前缀下的路径（证据脚本用于把 10k 语料从 dev-vault 其余笔记里切出来）。 */
  pathPrefix?: string;
}

const SOURCE_ID = "core.vault-index";

let mutationSeq = 0;
let sessionStartedAtMs = Date.now();

/** C-04 §1：`m-<hex8>-<hex8>`，会话内单调递增。 */
export function makeMutationId(): string {
  mutationSeq += 1;
  const hex8 = (value: number): string => (value >>> 0).toString(16).padStart(8, "0").toLowerCase();
  return `m-${hex8(sessionStartedAtMs)}-${hex8(mutationSeq)}`;
}

/** 测试/证据用：重置序号（同一次运行内不应重置，避免重号）。 */
export function resetIndexEventState(startedAtMs = Date.now()): void {
  sessionStartedAtMs = startedAtMs;
  mutationSeq = 0;
}

/** ISO-8601 带本地偏移、毫秒精度（C-04 §1）。 */
export function isoTimestamp(ms: number = Date.now()): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string => String(Math.trunc(Math.abs(value))).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset}`
  );
}

/** Obsidian `normalizePath` 的等价纯函数：`/` 分隔、去重斜杠、去首尾斜杠。 */
export function normalizeIndexPath(path: string): string {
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

function expandFieldValues(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      out.push(...expandFieldValues(item));
    }
    return out;
  }
  return [value];
}

function toFieldArrays(frontmatter: Record<string, unknown>): Record<string, unknown[]> {
  const fields: Record<string, unknown[]> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) {
      continue;
    }
    fields[key] = expandFieldValues(value);
  }
  return fields;
}

function filePseudoFields(path: string): Record<string, unknown[]> {
  const segments = path.split("/");
  const name = segments[segments.length - 1] ?? path;
  const folder = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  return {
    "file.path": [path],
    "file.name": [name.replace(/\.md$/i, "")],
    "file.folder": [folder],
  };
}

/**
 * 全库索引。`size` = 已索引文件数（含坏 frontmatter）；`fieldIndex` 只含可解析文件。
 */
export class VaultIndex {
  readonly fieldIndex = new FieldIndex();
  readonly events: SunlightIndexEvent[] = [];

  private readonly source: VaultIndexSource;
  private readonly emitSink: IndexEventSink | undefined;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly pathPrefix: string | null;

  private readonly byPath = new Map<string, VaultIndexEntry>();
  private readonly badPaths = new Set<string>();
  private readonly pendingPaths = new Set<string>();
  private rebuilds = 0;
  private timer: number | null = null;
  private rebuilding = false;
  private trailingRebuild = false;
  private resolvedQueued = false;
  private unsubscribe: (() => void) | null = null;

  constructor(options: VaultIndexOptions) {
    this.source = options.source;
    this.emitSink = options.emit;
    this.now = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? 40;
    this.pathPrefix = options.pathPrefix === undefined ? null : normalizeIndexPath(options.pathPrefix);
  }

  get size(): number {
    return this.byPath.size;
  }

  get rebuildCount(): number {
    return this.rebuilds;
  }

  get badFrontmatter(): number {
    return this.badPaths.size;
  }

  get(path: string): VaultIndexEntry | undefined {
    return this.byPath.get(normalizeIndexPath(path));
  }

  paths(): string[] {
    return [...this.byPath.keys()].sort();
  }

  entries(): Array<{ path: string; entry: VaultIndexEntry }> {
    return this.paths().map((path) => {
      const entry = this.byPath.get(path);
      if (entry === undefined) {
        throw new Error(`index entry missing: ${path}`);
      }
      return { path, entry };
    });
  }

  /** 坏 frontmatter 路径（10k 语料里 1000 条）。 */
  badFrontmatterPaths(): string[] {
    return [...this.badPaths].sort();
  }

  /**
   * 冷重建：清空后按 `listPaths()` 全量重算。整库重建前后各发 1 次 `sunlight:index-updated`。
   * 坏 frontmatter 单文件进坏集合，不中断整库（失败模式④）。
   */
  rebuild(): RebuildResult {
    const startedAt = this.now();
    const paths = this.collectPaths();
    this.emitIndexUpdated(paths);
    this.rebuilding = true;
    try {
      this.byPath.clear();
      this.badPaths.clear();
      this.fieldIndex.clear();
      this.pendingPaths.clear();
      for (const path of paths) {
        this.indexOne(path);
      }
      this.rebuilds += 1;
    } finally {
      this.rebuilding = false;
    }
    const ms = this.now() - startedAt;
    this.emitIndexUpdated(paths);
    if (this.trailingRebuild) {
      // 重建进行中收到的 changed：合并为 1 次尾随重建（rebuildCount 只 +1）。
      this.trailingRebuild = false;
      this.scheduleTrailingRebuild();
    }
    return { ok: true, files: this.byPath.size, badFrontmatter: this.badPaths.size, ms, rebuildCount: this.rebuilds };
  }

  /** metadataCache 事件入口：按路径集合求差集做增量。 */
  notifyChanged(paths: string[]): void {
    const normalized = paths.map((path) => normalizeIndexPath(path)).filter((path) => this.accept(path));
    if (normalized.length === 0) {
      return;
    }
    for (const path of normalized) {
      this.pendingPaths.add(path);
    }
    if (this.rebuilding) {
      // 重建中再收到变更：不并发第二个重建，记 1 个尾随标记。
      this.trailingRebuild = true;
      return;
    }
    this.scheduleMaintenance();
  }

  /**
   * `resolved` 事件：按路径集合求差集（新增/删除/改名），不是全量重建。
   * 无差集时不发 `sunlight:index-updated`（A1：一次变更恰 1 次事件）。
   */
  notifyResolved(): void {
    if (this.rebuilding) {
      this.trailingRebuild = true;
      return;
    }
    this.resolvedQueued = true;
    this.scheduleMaintenance();
  }

  private syncPathDiff(): void {
    const current = this.collectPaths();
    const currentSet = new Set(current);
    const added = current.filter((path) => !this.byPath.has(path));
    const removed: string[] = [];
    for (const path of this.byPath.keys()) {
      if (!currentSet.has(path)) {
        removed.push(path);
      }
    }
    if (added.length === 0 && removed.length === 0) {
      return;
    }
    for (const path of added) {
      this.indexOne(path);
    }
    for (const path of removed) {
      this.byPath.delete(path);
      this.badPaths.delete(path);
      this.fieldIndex.remove(path);
    }
    this.emitIndexUpdated([...added, ...removed].sort());
  }

  /** 订阅数据源事件（`metadataCache` 的 changed / resolved）。 */
  start(): void {
    if (this.unsubscribe !== null || this.source.subscribe === undefined) {
      return;
    }
    this.unsubscribe = this.source.subscribe({
      onChanged: (paths) => this.notifyChanged(paths),
      onResolved: () => this.notifyResolved(),
    });
  }

  dispose(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** 立即排空增量脏集（单测/证据脚本用；正常路径由 debounce 触发）。 */
  flushPending(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.flushPendingInternal();
    if (this.resolvedQueued) {
      this.resolvedQueued = false;
      this.syncPathDiff();
    }
  }

  private flushPendingInternal(): void {
    if (this.pendingPaths.size === 0) {
      return;
    }
    const batch = [...this.pendingPaths].sort();
    this.pendingPaths.clear();
    const changed: string[] = [];
    for (const path of batch) {
      const existed = this.byPath.has(path);
      this.byPath.delete(path);
      this.fieldIndex.remove(path);
      this.badPaths.delete(path);
      const snapshot = this.loadSnapshot(path);
      if (snapshot === null) {
        if (existed) {
          changed.push(path);
        }
        continue;
      }
      this.applySnapshot(path, snapshot);
      changed.push(path);
    }
    if (changed.length === 0) {
      return;
    }
    if (this.rebuilding) {
      this.trailingRebuild = true;
      return;
    }
    this.emitIndexUpdated(changed);
  }

  private collectPaths(): string[] {
    const seen = new Set<string>();
    for (const raw of this.source.listPaths()) {
      const path = normalizeIndexPath(raw);
      if (this.accept(path)) {
        seen.add(path);
      }
    }
    return [...seen].sort();
  }

  private accept(path: string): boolean {
    if (path.length === 0) {
      return false;
    }
    return this.pathPrefix === null || path === this.pathPrefix || path.startsWith(`${this.pathPrefix}/`);
  }

  private loadSnapshot(path: string): VaultFileSnapshot | null {
    try {
      return this.source.load(path);
    } catch {
      // 坏数据不阻断整库：单文件进坏集合。
      return { frontmatter: null, bad: true };
    }
  }

  private indexOne(path: string): void {
    const snapshot = this.loadSnapshot(path);
    if (snapshot !== null) {
      this.applySnapshot(path, snapshot);
    }
  }

  private applySnapshot(path: string, snapshot: VaultFileSnapshot): void {
    if (snapshot.bad || snapshot.frontmatter === null) {
      this.byPath.set(path, { frontmatter: null, fields: {}, bad: true });
      this.badPaths.add(path);
      return;
    }
    const frontmatter = snapshot.frontmatter;
    const fields = toFieldArrays(frontmatter);
    const mtimeMs = typeof snapshot.mtime === "number" && Number.isFinite(snapshot.mtime) ? snapshot.mtime : null;
    this.byPath.set(path, { frontmatter, fields, bad: false, mtimeMs });
    this.fieldIndex.add(path, { ...fields, ...filePseudoFields(path) });
    this.badPaths.delete(path);
  }

  /** 合并窗口：changed 的脏集与 resolved 的路径差集共用 1 个定时器，避免并发 2 次维护。 */
  private scheduleMaintenance(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      if (this.rebuilding) {
        this.trailingRebuild = true;
        return;
      }
      this.flushPendingInternal();
      if (this.resolvedQueued) {
        this.resolvedQueued = false;
        this.syncPathDiff();
      }
      if (this.pendingPaths.size > 0) {
        this.scheduleMaintenance();
      }
    }, this.debounceMs);
  }

  private scheduleTrailingRebuild(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.rebuild();
    }, 0);
  }

  private emitIndexUpdated(paths: string[]): void {
    const event: SunlightIndexEvent = {
      name: "sunlight:index-updated",
      mutationId: makeMutationId(),
      source: SOURCE_ID,
      paths: [...paths],
      ts: isoTimestamp(),
    };
    this.events.push(event);
    this.emitSink?.(event);
  }
}

/* ------------------------------- Obsidian 适配 ------------------------------- */

export interface FileRefLike {
  path: string;
}

export interface VaultLike {
  getMarkdownFiles(): FileRefLike[];
}

export interface MetadataCacheLike {
  getFileCache(file: FileRefLike): { frontmatter?: Record<string, unknown> } | null;
  on(name: "changed", callback: (file: FileRefLike) => void): unknown;
  on(name: "resolved", callback: () => void): unknown;
}

/**
 * 生产适配：`metadataCache` 的 `changed` / `resolved` 转成索引路径差集。
 * `normalize` 由装配层传 Obsidian 的 `normalizePath`（ANCHORS#normalizePath），默认用等价纯函数。
 */
export function createMetadataCacheSource(
  vault: VaultLike,
  cache: MetadataCacheLike,
  normalize: (path: string) => string = normalizeIndexPath,
): VaultIndexSource {
  const filesByPath = new Map<string, FileRefLike>();
  return {
    listPaths(): string[] {
      filesByPath.clear();
      const paths: string[] = [];
      for (const file of vault.getMarkdownFiles()) {
        const path = normalize(file.path);
        filesByPath.set(path, file);
        paths.push(path);
      }
      return paths;
    },
    load(path: string): VaultFileSnapshot | null {
      let file = filesByPath.get(path);
      if (file === undefined) {
        for (const candidate of vault.getMarkdownFiles()) {
          if (normalize(candidate.path) === path) {
            file = candidate;
            filesByPath.set(path, candidate);
            break;
          }
        }
      }
      if (file === undefined) {
        return null;
      }
      const cached = cache.getFileCache(file);
      const frontmatter = cached?.frontmatter;
      const mtime = (file as { stat?: { mtime?: number } }).stat?.mtime;
      const withMtime = typeof mtime === "number" ? { mtime } : {};
      if (frontmatter === undefined || frontmatter === null || Object.keys(frontmatter).length === 0) {
        return { frontmatter: null, bad: true, ...withMtime };
      }
      return { frontmatter, bad: false, ...withMtime };
    },
    subscribe(handlers): () => void {
      const ref = cache.on("changed", (file) => {
        const path = normalize(file.path);
        filesByPath.set(path, file);
        handlers.onChanged([path]);
      });
      cache.on("resolved", () => {
        handlers.onResolved();
      });
      return () => {
        const cacheWithOff = cache as MetadataCacheLike & { offref?: (ref: unknown) => void };
        cacheWithOff.offref?.(ref);
      };
    },
  };
}
