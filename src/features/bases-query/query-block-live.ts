/**
 * 查询块接线（P-19 动作 4 的生产装配 / C-05 §4 §5、C-02 §2.2）。
 *
 * `registerMarkdownCodeBlockProcessor("sunlight-query")` 把 `query-block.ts` 的三分支渲染接到真实库：
 *   `parseQuery(src, blockStartLine)` → `VaultIndex`（`from` 作 pathPrefix，等价 C-05 §5 的 folder 过滤）
 *   → `evaluate` → `describeQueryBlock` / `renderQueryBlock`。
 * 结果表每行带「改 status」按钮，写回走 `writeStatusBack`：只读库（`attrib +R`）返回 `QUERY-READONLY`，
 * 不改文件、mtime 不变；只读由 mutation 层的写入失败捕获，不再用 Node `fs` 预探测（社区扫描要求）。
 *
 * 本文件只做装配与 DOM，解析/求值/错误码全在 `core/query`，渲染模型全在 `query-block.ts`。
 */
import type { App, MarkdownPostProcessorContext } from "obsidian";
import { createMetadataCacheSource, VaultIndex, type VaultIndexSource } from "../../core/index/vault-index";
import { evaluate } from "../../core/query/evaluate";
import { parseQuery } from "../../core/query/parser";
import type { MutationHost } from "../../core/mutation/process";
import {
  QUERY_RESULT_CLASS,
  describeQueryBlock,
  renderQueryBlock,
  writeStatusBack,
  type BaseStore,
  type QueryBlockModel,
  type QueryWriteBackResult,
} from "./query-block";
import { t } from "../../core/i18n/index";

export const QUERY_BLOCK_LANGUAGE = "sunlight-query";
export const QUERY_LIVE_CLASS = "sl-query-live";
export const QUERY_TABLE_CLASS = "sl-query-table";
export const QUERY_STATUS_VALUES = ["todo", "doing", "done"] as const;
/** 结果表列（≥6 列：A5 要求容器内能滚到第 6 列）。 */
export const QUERY_TABLE_COLUMNS = ["file.name", "status", "priority", "due", "owner", "estimate_min"] as const;
const COLUMN_WIDTH_PX = 120;

export interface QueryBlockPluginHost {
  app: App;
  registerMarkdownCodeBlockProcessor(
    language: string,
    handler: (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => Promise<void>,
    sortOrder?: number,
  ): void;
  register(callback: () => void): void;
}

/** 查询块渲染状态快照（CDP 证据读 `globalThis.__SL_QUERY_BLOCKS__`）。 */
export interface QueryLiveStats {
  at: number;
  src: string;
  blockStartLine: number;
  kind: string;
  rows: number;
  error: string;
  readOnly: boolean;
  from: string;
  ms: number;
}

const stats: QueryLiveStats[] = [];
const writes: QueryWriteBackResult[] = [];
/** 每篇笔记最近一次写回结果：重渲染后仍能在块内显示 `QUERY-READONLY`（A3 截图要看得见）。 */
const lastWrites = new Map<string, { code: string; before: number; after: number; at: number }>();

function publish(statsEntry: QueryLiveStats): void {
  stats.push(statsEntry);
  if (stats.length > 200) {
    stats.splice(0, stats.length - 200);
  }
  (globalThis as Record<string, unknown>).__SL_QUERY_BLOCKS__ = stats;
  (globalThis as Record<string, unknown>).__SL_QUERY_WRITES__ = writes;
}

export function queryLiveStats(): QueryLiveStats[] {
  return [...stats];
}

/** `from` 前缀（C-05 §1：`/` 分隔、不限层级；空串 = 全库）。 */
function acceptsPath(path: string, from: string): boolean {
  const prefix = from.replace(/^\/+|\/+$/g, "");
  return prefix.length === 0 || path === prefix || path.startsWith(`${prefix}/`);
}

/** 用平台 metadataCache 建索引；`from` 走 `VaultIndex.pathPrefix`（与证据脚本同口径）。 */
export function buildQueryIndex(app: App, from: string): VaultIndex {
  const source = createMetadataCacheSource(app.vault, app.metadataCache);
  const filtered: VaultIndexSource = {
    listPaths: () => source.listPaths().filter((path) => acceptsPath(path, from)),
    load: (path) => source.load(path),
  };
  const index = new VaultIndex({ source: filtered });
  index.rebuild();
  return index;
}

interface BaseStoreLike {
  mtimeMs(path: string): Promise<number>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
}

/** 写前/写后 mtime：走 Obsidian `adapter.stat`，不再使用 Node `fs`。 */
export async function fileMtimeMs(app: App, path: string): Promise<number | undefined> {
  try {
    const stat = await app.vault.adapter.stat(path);
    return stat?.mtime ?? undefined;
  } catch {
    return undefined;
  }
}

/** `.base` 的异步 store（`rebaseBaseWrite` 会 await 每一步）。 */
export function vaultBaseStore(app: App, path: string): BaseStore {
  const adapter = app.vault.adapter;
  const store: BaseStoreLike = {
    mtimeMs: async () => (await adapter.stat(path))?.mtime ?? 0,
    read: () => adapter.read(path),
    write: (_path: string, text: string) => adapter.write(path, text),
  };
  return store;
}

function cellText(row: { path: string; frontmatter: Record<string, unknown> | null }, column: string): string {
  if (column === "file.name") {
    const name = row.path.split("/").pop() ?? row.path;
    return name.replace(/\.md$/i, "");
  }
  if (column === "file.path") {
    return row.path;
  }
  const value = row.frontmatter?.[column];
  if (value === undefined || value === null) {
    return "";
  }
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** 结果表：6 列固定宽（总宽 > 375px），容器 `overflow-x:auto` → A5 可在容器内滚到第 6 列。 */
function renderRowsTable(container: HTMLElement, rows: readonly { path: string; frontmatter: Record<string, unknown> | null }[], host: QueryBlockPluginHost): void {
  const table = container.createDiv({ cls: QUERY_TABLE_CLASS });
  table.style.setProperty("display", "inline-block");
  table.style.setProperty("min-width", "100%");
  const head = table.createDiv({ cls: "sl-query-row sl-query-head" });
  head.style.setProperty("white-space", "nowrap");
  for (const column of QUERY_TABLE_COLUMNS) {
    const cell = head.createDiv({ cls: "sl-query-cell" });
    cell.dataset.column = column;
    cell.setText(column);
    cell.style.setProperty("width", `${COLUMN_WIDTH_PX}px`);
    cell.style.setProperty("display", "inline-block");
  }
  for (const row of rows) {
    const rowEl = table.createDiv({ cls: "sl-query-row" });
    rowEl.dataset.path = row.path;
    rowEl.style.setProperty("white-space", "nowrap");
    for (const column of QUERY_TABLE_COLUMNS) {
      const cell = rowEl.createDiv({ cls: "sl-query-cell" });
      cell.dataset.column = column;
      cell.style.setProperty("width", `${COLUMN_WIDTH_PX}px`);
      cell.style.setProperty("display", "inline-block");
      if (column === "status") {
        const label = cellText(row, column);
        const button = cell.createEl("button", { cls: "sl-query-write", text: t("features.bases-query.c3a3e23f") });
        button.dataset.action = "write-status";
        button.dataset.path = row.path;
        const current = QUERY_STATUS_VALUES.indexOf(label as (typeof QUERY_STATUS_VALUES)[number]);
        const next = QUERY_STATUS_VALUES[(current + 1) % QUERY_STATUS_VALUES.length] ?? "todo";
        button.addEventListener("click", () => {
          void runWriteStatus(host, row.path, next, button);
        });
        cell.createSpan({ cls: "sl-query-status", text: label });
        const recorded = lastWrites.get(row.path);
        if (recorded !== undefined) {
          button.dataset.code = recorded.code;
          button.dataset.mtimeBefore = String(recorded.before);
          button.dataset.mtimeAfter = String(recorded.after);
          button.setText(recorded.code === "WRITTEN" ? t("features.bases-query.c08bc042") : recorded.code);
        }
        continue;
      }
      cell.setText(cellText(row, column));
    }
  }
}

async function runWriteStatus(host: QueryBlockPluginHost, path: string, status: string, button: HTMLButtonElement): Promise<void> {
  const beforeMtime = await fileMtimeMs(host.app, path);
  const result = await writeStatusBack(
    host.app as unknown as MutationHost,
    { mtimeMs: async (target) => (await fileMtimeMs(host.app, target)) ?? 0 },
    path,
    status,
  );
  writes.push(result);
  const code = result.ok ? "WRITTEN" : result.code;
  const before = Number(result.beforeMtimeMs ?? beforeMtime ?? 0);
  const after = Number(result.afterMtimeMs ?? 0);
  lastWrites.set(path, { code, before, after, at: Date.now() });
  button.dataset.code = code;
  button.dataset.mtimeBefore = String(result.beforeMtimeMs ?? beforeMtime ?? "");
  button.dataset.mtimeAfter = String(result.afterMtimeMs ?? "");
  button.setText(result.ok ? t("features.bases-query.3ed4ef5d", { v0: status }) : code);
  const block = button.closest<HTMLElement>(`.${QUERY_LIVE_CLASS}`);
  block?.setAttr("data-query-write-code", code);
  block?.setAttr("data-query-write-mtime-before", String(result.beforeMtimeMs ?? beforeMtime ?? ""));
  block?.setAttr("data-query-write-mtime-after", String(result.afterMtimeMs ?? ""));
  publishWriteStatus({ code, path, status, result });
}

function publishWriteStatus(entry: { code: string; path: string; status: string; result: QueryWriteBackResult }): void {
  (globalThis as Record<string, unknown>).__SL_QUERY_WRITES__ = writes;
  (globalThis as Record<string, unknown>).__SL_QUERY_LAST_WRITE__ = { at: Date.now(), ...entry };
}

function mount(container: HTMLElement, model: QueryBlockModel, rows: readonly { path: string; frontmatter: Record<string, unknown> | null }[], host: QueryBlockPluginHost): void {
  renderQueryBlock(container, model);
  if (model.kind !== "rows" && model.kind !== "readonly") {
    container.setAttr("data-query-kind", model.kind);
    return;
  }
  container.setAttr("data-query-kind", model.kind);
  const result = container.querySelector<HTMLElement>(`[data-query-result]`);
  if (result === null) {
    return;
  }
  result.addClass(QUERY_RESULT_CLASS);
  renderRowsTable(result, rows, host);
  applyLastWrite(container, rows);
}

/** 重渲染后仍带上最近一次写回结果（A3：改 status → QUERY-READONLY 要能在块上读到）。 */
function applyLastWrite(panel: HTMLElement, rows: readonly { path: string }[]): void {
  let latest: { code: string; before: number; after: number; at: number } | undefined;
  for (const row of rows) {
    const record = lastWrites.get(row.path);
    if (record !== undefined && (latest === undefined || record.at > latest.at)) {
      latest = record;
    }
  }
  if (latest === undefined) {
    return;
  }
  panel.setAttr("data-query-write-code", latest.code);
  panel.setAttr("data-query-write-mtime-before", String(latest.before));
  panel.setAttr("data-query-write-mtime-after", String(latest.after));
}

/** 代码块处理器：块内行号按 `ctx.getSectionInfo(el).lineStart + 1`（``` 行占 1 行，C-05 §4）。 */
export async function processQueryBlock(
  host: QueryBlockPluginHost,
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
): Promise<void> {
  const startedAt = Date.now();
  const section = ctx.getSectionInfo(el);
  const blockStartLine = section === null || section === undefined ? 1 : section.lineStart + 1;
  el.empty();
  const panel = el.createDiv({ cls: QUERY_LIVE_CLASS });
  const parsed = parseQuery(source, blockStartLine);
  if ("error" in parsed) {
    mount(panel, describeQueryBlock({ src: source, rows: [], blockStartLine }), [], host);
    publish({ at: startedAt, src: source, blockStartLine, kind: "error", rows: 0, error: parsed.error.code, readOnly: false, from: "", ms: Date.now() - startedAt });
    return;
  }
  const index = buildQueryIndex(host.app, parsed.ast.from);
  const result = evaluate(parsed.ast, index);
  // 只读库不再用 Node `fs.access` 预探测；首次写回由 mutation 层捕获 EACCES 并返回 QUERY-READONLY。
  const readOnly = false;
  const model = describeQueryBlock({ src: source, rows: result.rows, readOnly, blockStartLine, sums: result.sums });
  mount(panel, model, result.rows, host);
  publish({
    at: startedAt,
    src: source,
    blockStartLine,
    kind: model.kind,
    rows: model.rows,
    error: "",
    readOnly,
    from: parsed.ast.from,
    ms: Date.now() - startedAt,
  });
}

/** 装配：注册代码块处理器 + 卸载时清缓存（`plugin.register` 由平台在 unload 调）。 */
export function attachQueryBlocks(host: QueryBlockPluginHost): void {
  (globalThis as Record<string, unknown>).__SL_QUERY_BLOCKS__ = stats;
  host.registerMarkdownCodeBlockProcessor(QUERY_BLOCK_LANGUAGE, (source, el, ctx) => processQueryBlock(host, source, el, ctx));
  (globalThis as Record<string, unknown>).__SL_QUERY_LIVE__ = { language: QUERY_BLOCK_LANGUAGE, columns: [...QUERY_TABLE_COLUMNS] };
  host.register(() => {
    delete (globalThis as Record<string, unknown>).__SL_QUERY_LIVE__;
  });
}
