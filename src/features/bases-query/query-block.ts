/**
 * 查询块视图层（P-19 动作 4 / C-05 §4 与 §5）。
 *
 * 三个分支 + 一个正常分支，**按优先级短路**：
 * 1. `error`：解析失败 → 不执行、保留上次结果、块内画「源码行 + 下一行 `^` 重复 length 次」，
 *    并给出 `hint`（Q001 候选字段 / Q002 合法运算符 / Q003 期望类型 / Q005 上限 / Q006 asc|desc）；
 * 2. `empty`：`rows.length === 0` → 取字段前提前 return，显示空态文案，**不发 `sunlight:write`**
 *    （C-05 §6 不变式；空库白屏的 D8-04 防线）；
 * 3. `readonly`：库只读（`attrib +R` / EACCES）→ 结果可看、写回被拒，错误码 `QUERY-READONLY`；
 * 4. `rows`：正常结果，容器带 `data-query-result`，供 P-19 A5 的 375px 扫描选中。
 *
 * 并发写 `.base`（P-19 A6 / D8-03）：`rebaseBaseWrite` 写前 `stat` 比 `mtime`，变了先重读最新文本，
 * 再**只合并本次视图键**，不拿内存态整段覆盖（被否方案③）。
 *
 * 本文件不直接碰磁盘：写 frontmatter 走 `core/mutation` 的 `writeFrontMatter`（平台 `processFrontMatter`），
 * 写 `.base` 走注入的 `BaseStore`（生产=平台 Vault，证据/单测=真实文件或替身）。
 */
import type { QueryError } from "../../core/query/errors";
import { makeMutationId } from "../../core/index/vault-index";
import { writeFrontMatter, type MutationHost } from "../../core/mutation/process";
import { parseQuery, type ParseOptions } from "../../core/query/parser";
import { t } from "../../core/i18n/index";

export const QUERY_EMPTY_TEXT = t("features.bases-query.7c68fb49");
export const QUERY_READONLY_CODE = "QUERY-READONLY";
export const QUERY_READONLY_TEXT = t("features.bases-query.1d49aeb0");
export const QUERY_WRITE_FAILED_CODE = "QUERY-WRITE-FAILED";
export const QUERY_ERROR_CLASS = "sl-query-error";
export const QUERY_SOURCE_CLASS = "sl-query-source";
export const QUERY_CARET_CLASS = "sl-query-caret";
export const QUERY_EMPTY_CLASS = "sl-query-empty";
export const QUERY_READONLY_CLASS = "sl-query-readonly";
export const QUERY_RESULT_CLASS = "sl-query-result";

export type QueryBlockKind = "error" | "empty" | "readonly" | "rows";

export interface QueryBlockModel {
  kind: QueryBlockKind;
  /** 命中行数（error/empty 恒 0）。 */
  rows: number;
  /** P1c：`sum` 合计（字段 → 数值）；rows 分支渲染成合计行。 */
  sums?: Record<string, number>;
  error?: QueryError;
  /** 错误分支：出错行的源码原文。 */
  sourceLine?: string;
  /** 错误分支：与 `sourceLine` 等宽的插入符行（`^` 重复 `length` 次，至少 1 个）。 */
  caretLine?: string;
  /** empty / readonly 分支的文案。 */
  text?: string;
}

export interface QueryBlockInput {
  src: string;
  rows: readonly unknown[];
  /** P1c：`sum` 合计（来自 `evaluate().sums`）。 */
  sums?: Record<string, number>;
  readOnly?: boolean;
  blockStartLine?: number;
  parseOptions?: ParseOptions;
}

/** 出错行原文；行号超出块长度时回退到最后一行（错误对象保证 line ≥1）。 */
export function sourceLineOf(error: QueryError, src: string): string {
  const lines = src.split("\n");
  const index = Math.min(Math.max(error.line - 1, 0), Math.max(lines.length - 1, 0));
  return (lines[index] ?? "").replace(/\r$/, "");
}

/** `^` 插入符行：列按 UTF-16 码元左对齐，长度取 `error.length`（0 时至少 1 个）。 */
export function caretLineOf(error: QueryError, src: string): string {
  const line = sourceLineOf(error, src);
  const col = Math.min(Math.max(error.col, 1), line.length + 1);
  const width = Math.max(error.length, 1);
  return `${" ".repeat(col - 1)}${"^".repeat(width)}`;
}

/**
 * 纯函数：源码 + 结果 → 渲染模型。不抛异常（空库/坏语法都走分支），便于套 `renderSafe` 后仍计数 0。
 */
export function describeQueryBlock(input: QueryBlockInput): QueryBlockModel {
  const parsed = parseQuery(input.src, input.blockStartLine ?? 1, input.parseOptions ?? {});
  if ("error" in parsed) {
    return {
      kind: "error",
      rows: 0,
      error: parsed.error,
      sourceLine: sourceLineOf(parsed.error, input.src),
      caretLine: caretLineOf(parsed.error, input.src),
    };
  }
  // C-05 §6 不变式：rows.length=0 必走 empty 分支（且不发 sunlight:write）。
  if (input.rows.length === 0) {
    return { kind: "empty", rows: 0, text: QUERY_EMPTY_TEXT };
  }
  if (input.readOnly === true) {
    return { kind: "readonly", rows: input.rows.length, text: QUERY_READONLY_TEXT };
  }
  return { kind: "rows", rows: input.rows.length, sums: input.sums ?? {} };
}

/** DOM 渲染：错误分支画源码行与插入符；空态/只读态各一段文案；正常分支标 `data-query-result`。 */
export function renderQueryBlock(container: HTMLElement, model: QueryBlockModel): void {
  container.empty();
  if (model.kind === "error") {
    const panel = container.createDiv({ cls: QUERY_ERROR_CLASS });
    panel.setAttr("role", "alert");
    const error = model.error as QueryError;
    panel.createDiv({ cls: "sl-query-error-code", text: t("features.bases-query.f1d702aa", { v0: error.code, v1: error.line, v2: error.col }) });
    panel.createDiv({ cls: "sl-query-error-message", text: error.message });
    if (model.sourceLine !== undefined) {
      panel.createEl("pre", { cls: QUERY_SOURCE_CLASS, text: model.sourceLine });
    }
    if (model.caretLine !== undefined) {
      panel.createEl("pre", { cls: QUERY_CARET_CLASS, text: model.caretLine });
    }
    if (error.hint.length > 0) {
      panel.createDiv({ cls: "sl-query-hint", text: t("features.bases-query.bc86a575", { v0: error.hint.join(" / ") }) });
    }
    return;
  }
  if (model.kind === "empty") {
    const empty = container.createDiv({ cls: QUERY_EMPTY_CLASS, text: model.text ?? QUERY_EMPTY_TEXT });
    empty.dataset.queryEmpty = "1";
    return;
  }
  if (model.kind === "readonly") {
    const panel = container.createDiv({ cls: QUERY_READONLY_CLASS, text: model.text ?? QUERY_READONLY_TEXT });
    panel.dataset.queryReadonly = QUERY_READONLY_CODE;
    panel.setAttr("data-query-result", String(model.rows));
    return;
  }
  const result = container.createDiv({ cls: QUERY_RESULT_CLASS });
  result.dataset.queryResult = String(model.rows);
  result.style.setProperty("overflow-x", "auto");
  // P1c：sum 合计行（无 sum 时 0 行 DOM，不占位）。
  for (const [field, value] of Object.entries(model.sums ?? {})) {
    const sum = container.createDiv({ cls: "sl-query-sum", text: `${field} = ${value}` });
    sum.dataset.querySum = field;
  }
}

/* ---------------- 写回：只读 → QUERY-READONLY ---------------- */

export interface QueryWriteBackOptions {
  mutationId?: string;
  now?: () => number;
}

export interface QueryWriteBackResult {
  ok: boolean;
  /** 失败码：只读=`QUERY-READONLY`，其余=`QUERY-WRITE-FAILED`；成功为空串。 */
  code: string;
  reason: string;
  written: number;
  mutationId: string;
  /** 写前读到的 mtime（只读库的「mtime 不变」由调用方逐秒比对）。 */
  beforeMtimeMs?: number;
  afterMtimeMs?: number;
}

export interface QueryWriteBackStore {
  /** 只读探测：Windows `attrib +R` 的文件 stat 仍可读，写入才抛 EACCES。 */
  mtimeMs?(path: string): MaybePromise<number>;
}

/**
 * 把「改 status」落到 frontmatter；只读库映射为 `QUERY-READONLY`（不重试、不改文件）。
 * mtime 由调用方注入的 store 读（真实平台用 `adapter.stat`，单测用替身）。
 */
export async function writeStatusBack(
  host: MutationHost,
  store: QueryWriteBackStore,
  path: string,
  status: string,
  options: QueryWriteBackOptions = {},
): Promise<QueryWriteBackResult> {
  const mutationId = options.mutationId ?? makeMutationId();
  const beforeMtimeMs = store.mtimeMs === undefined ? undefined : await store.mtimeMs(path);
  const result = await writeFrontMatter(host, path, { status }, mutationId, options.now === undefined ? {} : { now: options.now });
  const afterMtimeMs = store.mtimeMs === undefined ? undefined : await store.mtimeMs(path);
  if (result.ok) {
    return { ok: true, code: "", reason: "", written: result.written, mutationId, beforeMtimeMs, afterMtimeMs };
  }
  if (result.reason === "read-only") {
    return { ok: false, code: QUERY_READONLY_CODE, reason: "read-only", written: 0, mutationId, beforeMtimeMs, afterMtimeMs };
  }
  return {
    ok: false,
    code: QUERY_WRITE_FAILED_CODE,
    reason: result.reason ?? "io",
    written: 0,
    mutationId,
    beforeMtimeMs,
    afterMtimeMs,
  };
}

/* ---------------- `.base` 并发写：mtime 重读 + 只合并本次键 ---------------- */

export interface BaseSort {
  property: string;
  direction: "ASC" | "DESC";
}

export interface BaseViewSpec {
  type: string;
  name: string;
  order: string[];
  sort: BaseSort[];
  limit: number;
}

/** 同步（单测替身）或异步（Obsidian `vault.adapter`）都接受。 */
export type MaybePromise<T> = T | Promise<T>;

export interface BaseStore {
  mtimeMs(path: string): MaybePromise<number>;
  read(path: string): MaybePromise<string>;
  write(path: string, text: string): MaybePromise<void>;
}

export interface BaseRebasePatch {
  name: string;
  sort?: BaseSort[];
  limit?: number;
}

export interface BaseRebaseResult {
  ok: boolean;
  /** 写前 mtime 变了 = 走了「重读最新再合并」。 */
  rebased: boolean;
  /** 丢失的视图配置数（A6 阈值 0）。 */
  lost: number;
  views: string[];
  text: string;
}

/** 从 `views:` 段解析视图块；只认 C-05 §5 的四键（type/name/order/sort/limit 中的查询块子集）。 */
export function parseBaseViews(text: string): BaseViewSpec[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^views:\s*$/.test(line));
  if (start === -1) {
    return [];
  }
  const views: BaseViewSpec[] = [];
  let current: BaseViewSpec | null = null;
  let section = "";
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (/^\S/.test(line) && line.trim().length > 0) {
      break; // 顶层键结束 views 段
    }
    const item = /^ {2}- (.*)$/.exec(line);
    if (item !== null) {
      current = { type: "table", name: "", order: [], sort: [], limit: 200 };
      views.push(current);
      section = "";
      const inline = /^(\w+):\s*(.*)$/.exec(item[1] as string);
      if (inline !== null) {
        applyViewScalar(current, inline[1] as string, (inline[2] ?? "").trim());
        section = inline[1] as string;
      }
      continue;
    }
    if (current === null) {
      continue;
    }
    const keyLine = /^ {4}(\w+):\s*(.*)$/.exec(line);
    if (keyLine !== null) {
      section = keyLine[1] as string;
      const value = (keyLine[2] ?? "").trim();
      if (value.length > 0 && value !== "") {
        applyViewScalar(current, section, value);
      }
      continue;
    }
    const ordered = /^ {6}- (.*)$/.exec(line);
    if (ordered !== null && current !== null) {
      const value = (ordered[1] as string).trim();
      if (section === "order") {
        current.order.push(value);
      } else if (section === "sort") {
        // `      - property: priority` / 也容忍裸值写法
        const property = /^property:\s*(.+)$/.exec(value);
        current.sort.push({ property: property === null ? value : (property[1] as string).trim(), direction: "ASC" });
      }
      continue;
    }
    const sortDirection = /^ {8}direction:\s*(ASC|DESC|asc|desc)\s*$/.exec(line);
    if (sortDirection !== null && current !== null) {
      const last = current.sort[current.sort.length - 1];
      if (last !== undefined) {
        last.direction = (sortDirection[1] as string).toUpperCase() as "ASC" | "DESC";
      }
    }
    const sortProperty = /^ {8}property:\s*(.+)\s*$/.exec(line);
    if (sortProperty !== null && current !== null) {
      const last = current.sort[current.sort.length - 1];
      if (last !== undefined) {
        last.property = (sortProperty[1] as string).trim();
      }
    }
  }
  return views;
}

function applyViewScalar(view: BaseViewSpec, key: string, value: string): void {
  if (key === "type") {
    view.type = value;
    return;
  }
  if (key === "name") {
    view.name = unquote(value);
    return;
  }
  if (key === "limit") {
    const parsed = Number(value);
    view.limit = Number.isFinite(parsed) ? parsed : 200;
  }
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1);
  }
  return text;
}

function serializeView(view: BaseViewSpec): string[] {
  const lines = [`  - type: ${view.type}`, `    name: ${view.name}`];
  if (view.order.length === 0) {
    lines.push("    order: []");
  } else {
    lines.push("    order:");
    for (const order of view.order) {
      lines.push(`      - ${order}`);
    }
  }
  if (view.sort.length === 0) {
    lines.push("    sort: []");
  } else {
    lines.push("    sort:");
    for (const sort of view.sort) {
      lines.push(`      - property: ${sort.property}`, `        direction: ${sort.direction}`);
    }
  }
  lines.push(`    limit: ${view.limit}`);
  return lines;
}

/**
 * 把 `views:` 段按 name 做并集合并：未出现在本次补丁里的视图块**逐字节保留**，
 * 只在命中 name 的视图上改 `sort`/`limit`（其余键原样），新视图追加在后。
 */
export function mergeBaseViews(text: string, patches: readonly BaseRebasePatch[]): string {
  const existing = parseBaseViews(text);
  const merged: BaseViewSpec[] = existing.map((view) => ({ ...view, order: [...view.order], sort: view.sort.map((item) => ({ ...item })) }));
  for (const patch of patches) {
    const hit = merged.find((view) => view.name === patch.name);
    if (hit === undefined) {
      merged.push({ type: "table", name: patch.name, order: [], sort: patch.sort ?? [], limit: patch.limit ?? 200 });
      continue;
    }
    if (patch.sort !== undefined) {
      hit.sort = patch.sort.map((item) => ({ ...item }));
    }
    if (patch.limit !== undefined) {
      hit.limit = patch.limit;
    }
  }
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^views:\s*$/.test(line));
  if (start === -1) {
    return `${text.replace(/\n$/, "")}\nviews:\n${merged.flatMap((view) => serializeView(view)).join("\n")}\n`;
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (/^\S/.test(line) && line.trim().length > 0) {
      end = index;
      break;
    }
  }
  const head = lines.slice(0, start + 1);
  const tail = lines.slice(end);
  const body = merged.flatMap((view) => serializeView(view));
  return [...head, ...body, ...tail].join("\n");
}

/**
 * 写 `.base`：`stat` → 读 → 合并 → 再 `stat`；mtime 变了先重读最新文本再只合并本次键，
 * 避免「两 leaf 各改一次丢 1 个视图配置」。返回 `lost` 供 A6 计数。
 */
export async function rebaseBaseWrite(
  store: BaseStore,
  path: string,
  patches: readonly BaseRebasePatch[],
  options: { beforeWrite?: () => void } = {},
): Promise<BaseRebaseResult> {
  const first = await store.mtimeMs(path);
  let text = mergeBaseViews(await store.read(path), patches);
  let rebased = false;
  options.beforeWrite?.();
  if ((await store.mtimeMs(path)) !== first) {
    text = mergeBaseViews(await store.read(path), patches);
    rebased = true;
  }
  await store.write(path, text);
  const views = parseBaseViews(await store.read(path)).map((view) => view.name);
  const lost = patches.filter((patch) => !views.includes(patch.name)).length;
  return { ok: lost === 0, rebased, lost, views, text };
}
