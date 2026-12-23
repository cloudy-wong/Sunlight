import * as CmView from "@codemirror/view";
/**
 * P-45 · 断链检测、状态栏计数与编辑器行内标记（`[data-broken]`）。
 *
 * 口径（卡面「算法」+ 边界表第 1/3 行 + 失败模式①）：
 *  - **只认 `@` 起点 token**：复用 P-43 `scanCitations()` 的单遍扫描（跳过 frontmatter / fenced code /
 *    行内 code），结果与来源 `citekey` 集合做差集，复杂度 O(c + s)；`[[wiki 链接]]` 不在扫描结果里，
 *    因此不会被误标红（失败模式①：不要把 `resolvedLinks` 与 `@` token 混用——它只索引 wiki 链接，
 *    且缓存有 2s 延迟）。
 *  - `findBrokenCitations(docPath)` 返回 `{citekey, line}[]`（line 为 1-based，沿用 P-43）；
 *    内部另有 `scanBrokenCitations()` 带 `offset`，供编辑器装饰按字符区间标红。
 *  - `S004` 计数 = 本次扫描命中的断链**出现次数**（同一 citekey 出现两次算 2；A1 期望 3）。
 *  - `S003` 只统计「来源笔记之间的 citekey 重复」：`CitekeyRegistry.add()` 折叠 `doe2024`/`Doe2024`，
 *    第二条返回 `{code:"S003", existingPath}`；两篇正文各引用同一来源 1 次 **不算** 重复（A6）。
 *  - 状态栏显示「断链 N · 重复 M」；点击跳到第 1 条断链行（P1 第 ③ 步）。
 *  - 编辑器装饰用 CodeMirror 6 的 `Decoration.mark`（`data-broken="true"` + `.sl-broken-cite`），
 *    渲染进程里由 Obsidian 提供 `@codemirror/view`（esbuild 已 external）。Node 单测不 import 这个
 *    模块的装饰装配路径（`require` 在函数内惰性执行），因此 vitest 不需要 codemirror 包。
 *
 * 不 import obsidian 的运行时值（只用 `type`）：Node 单测可直接 import 纯函数。
 */
import type { App, EventRef, Plugin } from "obsidian";
import { scanCitations, type CitationRef } from "./cite-resolve";
import { normalizeCitekey, type SourceCitekeyEntry } from "./write-guard";
import { t } from "../../core/i18n/index";

/** 断链行内标记的 CSS 类与属性（A1 的 `[data-broken]` 节点数断言）。 */
export const BROKEN_CITE_CLASS = "sl-broken-cite";
export const BROKEN_ATTR = "data-broken";
/** 状态栏项类名（与 `.sl-status` 并列，不覆盖域计数）。 */
export const BROKEN_STATUS_CLASS = "sl-broken-status";

/** 卡面接口：`findBrokenCitations()` 的元素形状。 */
export interface BrokenCitation {
  citekey: string;
  /** 1-based 行号。 */
  line: number;
}

/** 内部用：多带 `offset`（`@` 的字符下标）供编辑器装饰。 */
export interface BrokenCitationRef extends BrokenCitation {
  offset: number;
}

export interface BrokenScan {
  path: string;
  /** 断链（按行号升序；同一 citekey 多次出现就多条）。 */
  broken: BrokenCitationRef[];
  /** 正文里重复引用的条数（总引用数 - 去重后 citekey 数）。 */
  duplicates: number;
  /** 正文引用总数（含已解析与断链）。 */
  total: number;
  /** 本次扫描的 `S004` 计数（= broken.length）。 */
  s004: number;
}

/** 卡面接口（同步）：从文档正文与来源集合算断链。 */
export interface BrokenCitationDeps {
  /** 同步读正文（生产 = 插件维护的正文缓存；单测 = 内存 map）。 */
  read(docPath: string): string;
  /** 已归一（小写）的来源 citekey 集合。 */
  sourceKeys(): ReadonlySet<string>;
}

let defaultDeps: BrokenCitationDeps | null = null;

/** 生产装配时调一次（`attachBrokenCitations` 内）；单测直接传第二参数。 */
export function configureBrokenCitations(deps: BrokenCitationDeps): void {
  defaultDeps = deps;
}

export function resetBrokenCitations(): void {
  defaultDeps = null;
}

/**
 * 卡面接口：`findBrokenCitations(docPath: string): { citekey: string; line: number }[]`。
 * 第二参数仅为可注入上下文（生产路径不传，用 `configureBrokenCitations` 注册的默认值）。
 */
export function findBrokenCitations(docPath: string, deps?: BrokenCitationDeps): BrokenCitation[] {
  const host = deps ?? defaultDeps;
  if (host === null) {
    throw new Error("P-45 findBrokenCitations: 未配置 BrokenCitationDeps（先调 configureBrokenCitations）");
  }
  return scanBrokenRefs(host.read(docPath), host.sourceKeys()).map((ref) => ({
    citekey: ref.citekey,
    line: ref.line,
  }));
}

/** 纯函数：正文 + 来源集合 → 断链（带 offset），按出现顺序。 */
export function scanBrokenRefs(body: string, sourceKeys: ReadonlySet<string>): BrokenCitationRef[] {
  const refs = scanCitations(body);
  const broken: BrokenCitationRef[] = [];
  for (const ref of refs) {
    if (!sourceKeys.has(ref.citekey)) {
      broken.push({ citekey: ref.citekey, offset: ref.offset, line: ref.line });
    }
  }
  return broken;
}

/** 纯函数：一次完整扫描（断链 + 重复数 + S004 计数）。 */
export function scanBrokenCitations(body: string, sourceKeys: ReadonlySet<string>, path = ""): BrokenScan {
  const refs: CitationRef[] = scanCitations(body);
  const unique = new Set<string>();
  const broken: BrokenCitationRef[] = [];
  for (const ref of refs) {
    unique.add(ref.citekey);
    if (!sourceKeys.has(ref.citekey)) {
      broken.push({ citekey: ref.citekey, offset: ref.offset, line: ref.line });
    }
  }
  return {
    path,
    broken,
    duplicates: refs.length - unique.size,
    total: refs.length,
    s004: broken.length,
  };
}

/* ------------------------------------------------------------------------- */
/* 来源 citekey 折叠索引（A2/A5/A6 的 S003 口径）                              */
/* ------------------------------------------------------------------------- */

export type CitekeyAddResult =
  | { ok: true; citekey: string }
  | { ok: false; code: "S003"; existingPath: string };

/**
 * 可变的 citekey 索引：**先到先得 + 小写折叠**。
 * `doe2024` 与 `Doe2024` 折叠为同一个键 `doe2024`，第二条来源返回 `S003` + 首条路径。
 * 同一 path 重复登记视为更新（幂等，不产生重复）。
 */
export class CitekeyRegistry {
  private readonly byKey = new Map<string, SourceCitekeyEntry>();
  private readonly keySet = new Set<string>();
  private duplicates = 0;

  add(entry: SourceCitekeyEntry): CitekeyAddResult {
    const key = normalizeCitekey(entry.citekey);
    const existing = this.byKey.get(key);
    if (existing !== undefined && existing.path !== entry.path) {
      this.duplicates += 1;
      return { ok: false, code: "S003", existingPath: existing.path };
    }
    if (existing === undefined) {
      this.byKey.set(key, { path: entry.path, citekey: key });
      this.keySet.add(key);
    }
    return { ok: true, citekey: key };
  }

  /** 直接替换整批来源（扫描 vault 后调用）；重复项进 `duplicateEntries()`。 */
  reset(entries: readonly SourceCitekeyEntry[]): void {
    this.byKey.clear();
    this.keySet.clear();
    this.duplicates = 0;
    for (const entry of entries) {
      this.add(entry);
    }
  }

  /** 归一后的键（O(1)）。 */
  get(citekey: string): SourceCitekeyEntry | undefined {
    return this.byKey.get(normalizeCitekey(citekey));
  }

  pathOf(citekey: string): string | undefined {
    return this.get(citekey)?.path;
  }

  get size(): number {
    return this.byKey.size;
  }

  get duplicateCount(): number {
    return this.duplicates;
  }

  /** 只读键集合（跨扫描复用同一 Set，调用方不得修改）。 */
  keys(): ReadonlySet<string> {
    return this.keySet;
  }

  entries(): SourceCitekeyEntry[] {
    return [...this.byKey.values()].sort((left, right) => left.path.localeCompare(right.path));
  }
}

/* ------------------------------------------------------------------------- */
/* 状态栏文案                                                                  */
/* ------------------------------------------------------------------------- */

/** 状态栏文本：`断链 3 · 重复 0`（A1 读「断链 3」）。 */
export function brokenStatusText(broken: number, duplicates: number): string {
  return `断链 ${broken} · 重复 ${duplicates}`;
}

/** A1 断言用的计数快照。 */
export interface CitationCounts {
  /** 当前文档断链出现次数（= S004 计数）。 */
  broken: number;
  /** 当前文档重复引用条数（同一 citekey 第 2 次起）。 */
  duplicates: number;
  /** 当前文档引用总数。 */
  total: number;
  /** 来源笔记之间被折叠的重复 citekey 次数（S003）。 */
  S003: number;
  /** 断链出现次数（A1 期望 3）。 */
  S004: number;
}

export function createCitationCounts(): CitationCounts {
  return { broken: 0, duplicates: 0, total: 0, S003: 0, S004: 0 };
}

/* ------------------------------------------------------------------------- */
/* 编辑器装饰（CodeMirror 6；运行时由 Obsidian 提供 @codemirror/view）          */
/* ------------------------------------------------------------------------- */

interface CmDecorationRange {
  from: number;
  to: number;
}

interface CmDecoration {
  range(from: number, to: number): unknown;
}

interface CmDecorationSpec {
  class?: string;
  attributes?: Record<string, string>;
}

interface CmDecorationModule {
  mark(spec: CmDecorationSpec): CmDecoration;
  set(ranges: readonly unknown[], sort?: boolean): unknown;
}

interface CmEditorViewLike {
  state: { doc: { toString(): string } };
}

interface CmViewUpdateLike {
  docChanged: boolean;
  viewportChanged: boolean;
  view: CmEditorViewLike;
}

interface CmViewPluginModule {
  fromClass<T>(value: new (view: CmEditorViewLike) => T, spec: { decorations: (value: T) => unknown }): unknown;
}

interface CmViewModule {
  Decoration: CmDecorationModule;
  ViewPlugin: CmViewPluginModule;
}

/** Obsidian 运行时提供 @codemirror/view（构建时外置）；这里收窄到本文件使用的最小面。 */
function loadCmView(): CmViewModule {
  return CmView as unknown as CmViewModule;
}

function decorationsFor(
  cm: CmViewModule,
  mark: CmDecoration,
  view: CmEditorViewLike,
  sourceKeys: ReadonlySet<string>,
): unknown {
  const body = view.state.doc.toString();
  const ranges: CmDecorationRange[] = [];
  for (const ref of scanBrokenRefs(body, sourceKeys)) {
    ranges.push({ from: ref.offset, to: ref.offset + 1 + ref.citekey.length });
  }
  return cm.Decoration.set(
    ranges.map((range) => mark.range(range.from, range.to)),
    true,
  );
}

/** 装饰构建（导出供证据探针在 Obsidian 渲染进程里单测装饰数）。 */
export function brokenMarkCount(body: string, sourceKeys: ReadonlySet<string>): number {
  return scanBrokenRefs(body, sourceKeys).length;
}

/**
 * 编辑器扩展工厂：每次文档变化/视口变化重算断链并标红。
 * 返回 Obsidian `registerEditorExtension()` 可直接接收的 Extension。
 */
export function buildBrokenDecorationExtension(sourceKeys: () => ReadonlySet<string>): unknown {
  const cm = loadCmView();
  const mark = cm.Decoration.mark({
    class: BROKEN_CITE_CLASS,
    attributes: { [BROKEN_ATTR]: "true" },
  });
  class BrokenDecorationPlugin {
    decorations: unknown;
    constructor(view: CmEditorViewLike) {
      this.decorations = decorationsFor(cm, mark, view, sourceKeys());
    }
    update(update: CmViewUpdateLike): void {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = decorationsFor(cm, mark, update.view, sourceKeys());
      }
    }
  }
  return cm.ViewPlugin.fromClass(BrokenDecorationPlugin, {
    decorations: (value) => value.decorations,
  });
}

/* ------------------------------------------------------------------------- */
/* 插件装配                                                                    */
/* ------------------------------------------------------------------------- */

type MarkdownFileLike = { path: string };

interface ResearchAppLike {
  vault: {
    getMarkdownFiles(): MarkdownFileLike[];
    getAbstractFileByPath(path: string): unknown;
    cachedRead(file: unknown): Promise<string>;
    on(name: string, callback: (...args: unknown[]) => void): EventRef;
  };
  metadataCache: {
    getFileCache(file: unknown): { frontmatter?: Record<string, unknown> } | null;
    on(name: string, callback: (...args: unknown[]) => void): EventRef;
  };
  workspace: {
    getActiveFile(): MarkdownFileLike | null;
    on(name: string, callback: (...args: unknown[]) => void): EventRef;
    getLeaf(newLeaf?: boolean): { openFile(file: unknown): Promise<void> };
    activeLeaf: { view?: unknown } | null;
  };
}

/** `attachBrokenCitations()` 的宿主（生产 = `Plugin`；测试不装配）。 */
export interface BrokenCitationsHost {
  app: App;
  addStatusBarItem(): HTMLElement;
  registerEditorExtension(extension: unknown): void;
  registerMarkdownPostProcessor(
    processor: (el: HTMLElement, ctx: { sourcePath: string }) => void | Promise<void>,
  ): unknown;
  registerEvent(eventRef: EventRef): void;
}

export interface BrokenCitationsAttachment {
  /** 重扫当前（或指定）文档；返回最近一次扫描。 */
  refresh(docPath?: string): Promise<BrokenScan | null>;
  counts(): CitationCounts;
  registry(): CitekeyRegistry;
  last(): BrokenScan | null;
  detach(): void;
}

const REFRESH_DEBOUNCE_MS = 150;

/**
 * 装配：来源索引（metadataCache）→ 状态栏 → 编辑器装饰 → 事件刷新。
 * 只在 `flags.research=true` 时由 `main.ts` 调用。
 */
export function attachBrokenCitations(
  plugin: Plugin,
  options: { enabled?: boolean } = {},
): BrokenCitationsAttachment | null {
  if (options.enabled === false) {
    return null;
  }
  const app = plugin.app as unknown as ResearchAppLike;
  const registry = new CitekeyRegistry();
  const counts = createCitationCounts();
  const bodyCache = new Map<string, string>();
  let lastScan: BrokenScan | null = null;
  let indexDirty = true;
  let refreshTimer: number | null = null;

  configureBrokenCitations({
    read: (docPath: string) => bodyCache.get(docPath) ?? "",
    sourceKeys: () => registry.keys(),
  });

  const sourceEntries = (): SourceCitekeyEntry[] => {
    const entries: SourceCitekeyEntry[] = [];
    for (const file of app.vault.getMarkdownFiles()) {
      const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter !== undefined && frontmatter["type"] === "source") {
        const citekey = frontmatter["citekey"];
        if (typeof citekey === "string" && citekey.trim().length > 0) {
          entries.push({ path: file.path, citekey });
        }
      }
    }
    return entries;
  };

  const ensureIndex = (): void => {
    if (!indexDirty) {
      return;
    }
    registry.reset(sourceEntries());
    counts.S003 = registry.duplicateCount;
    indexDirty = false;
  };

  const el = plugin.addStatusBarItem();
  el.addClass(BROKEN_STATUS_CLASS);
  el.setAttr("aria-label", t("features.research.6ce45b80"));
  el.setText(brokenStatusText(0, 0));

  let currentPath = "";

  const applyScan = (scan: BrokenScan): void => {
    lastScan = scan;
    counts.broken = scan.broken.length;
    counts.duplicates = scan.duplicates;
    counts.total = scan.total;
    counts.S004 = scan.s004;
    el.setText(brokenStatusText(scan.broken.length, scan.duplicates));
    el.setAttr("data-broken-count", String(scan.broken.length));
    el.setAttr("data-duplicate-count", String(scan.duplicates));
    el.setAttr("data-s004-count", String(scan.s004));
    el.setAttr("data-doc-path", scan.path);
  };

  const refresh = async (docPath?: string): Promise<BrokenScan | null> => {
    ensureIndex();
    const path = docPath ?? app.workspace.getActiveFile()?.path ?? currentPath;
    if (typeof path !== "string" || !path.toLowerCase().endsWith(".md")) {
      lastScan = null;
      el.setText(brokenStatusText(0, 0));
      el.setAttr("data-broken-count", "0");
      return null;
    }
    currentPath = path;
    const file = app.vault.getAbstractFileByPath(path);
    if (file === null || file === undefined) {
      return null;
    }
    const body = await app.vault.cachedRead(file);
    bodyCache.set(path, body);
    const scan = scanBrokenCitations(body, registry.keys(), path);
    applyScan(scan);
    return scan;
  };

  const scheduleRefresh = (): void => {
    if (refreshTimer !== null) {
      window.clearTimeout(refreshTimer);
    }
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, REFRESH_DEBOUNCE_MS);
  };

  // 编辑器行内标红：每次文档变化重算断链（O(L)，与 P-43 的扫描同量级）。
  plugin.registerEditorExtension(
    buildBrokenDecorationExtension(() => registry.keys()) as Parameters<
      Plugin["registerEditorExtension"]
    >[0],
  );

  // 阅读视图兜底：Markdown 后处理器把断链 token 换成 `[data-broken]` span（A1 的另一种视图形态）。
  plugin.registerMarkdownPostProcessor((container, ctx) => {
    void decoratePreview(container, ctx.sourcePath, registry, bodyCache);
  });

  plugin.registerEvent(app.workspace.on("active-leaf-change", () => scheduleRefresh()));
  plugin.registerEvent(app.workspace.on("editor-change", () => scheduleRefresh()));
  plugin.registerEvent(
    app.metadataCache.on("changed", () => {
      indexDirty = true;
      scheduleRefresh();
    }),
  );
  plugin.registerEvent(
    app.metadataCache.on("deleted", () => {
      indexDirty = true;
      scheduleRefresh();
    }),
  );
  plugin.registerEvent(
    app.metadataCache.on("resolved", () => {
      indexDirty = true;
      scheduleRefresh();
    }),
  );

  el.addEventListener("click", () => {
    void jumpToFirstBroken(app, lastScan);
  });

  (window as unknown as Record<string, unknown>)["__SL_BROKEN__"] = {
    refresh: (docPath?: string) => refresh(docPath),
    counts: () => ({ ...counts }),
    last: () => lastScan,
    registrySize: () => registry.size,
    registryEntries: () => registry.entries(),
    statusText: () => el.textContent ?? "",
    brokenMarkCount: (body: string) => brokenMarkCount(body, registry.keys()),
  };

  void refresh();

  return {
    refresh,
    counts: () => ({ ...counts }),
    registry: () => registry,
    last: () => lastScan,
    detach() {
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      el.remove();
      delete (window as unknown as Record<string, unknown>)["__SL_BROKEN__"];
    },
  };
}

/** 阅读视图：把文本节点里的 `@citekey`（仅断链）换成 `[data-broken]` span。 */
async function decoratePreview(
  container: HTMLElement,
  sourcePath: string,
  registry: CitekeyRegistry,
  bodyCache: Map<string, string>,
): Promise<void> {
  const brokenKeys = new Set<string>();
  for (const ref of scanBrokenRefs(bodyCache.get(sourcePath) ?? "", registry.keys())) {
    brokenKeys.add(ref.citekey);
  }
  if (brokenKeys.size === 0) {
    return;
  }
  const doc = container.ownerDocument;
  if (doc === null) {
    return;
  }
  const selector = "p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote";
  for (const block of Array.from(container.querySelectorAll(selector))) {
    for (const node of Array.from(block.childNodes)) {
      if (node.nodeType !== 3) {
        continue;
      }
      const text = node.textContent ?? "";
      if (!text.includes("@")) {
        continue;
      }
      const parts = splitBrokenTokens(text, brokenKeys);
      if (parts.length <= 1) {
        continue;
      }
      const fragment = createFragment();
      for (const part of parts) {
        if (part.broken) {
          const span = createSpan();
          span.className = BROKEN_CITE_CLASS;
          span.setAttr(BROKEN_ATTR, "true");
          span.textContent = part.text;
          fragment.appendChild(span);
        } else {
          fragment.appendChild(doc.createTextNode(part.text));
        }
      }
      node.parentNode?.replaceChild(fragment, node);
    }
  }
}

interface SplitPart {
  text: string;
  broken: boolean;
}

/** 把文本按 `@citekey` 切开；只有 `brokenKeys` 里的 token 标 broken（其余原样文本）。 */
export function splitBrokenTokens(text: string, brokenKeys: ReadonlySet<string>): SplitPart[] {
  const parts: SplitPart[] = [];
  const re = /@([A-Za-z0-9_-]+)/g;
  let cursor = 0;
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    const start = match.index;
    const key = (match[1] ?? "").toLowerCase();
    if (!brokenKeys.has(key)) {
      continue;
    }
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), broken: false });
    }
    parts.push({ text: match[0], broken: true });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), broken: false });
  }
  return parts.length === 0 ? [{ text, broken: false }] : parts;
}

/** 状态栏点击：打开文档并把光标放到第 1 条断链行（0-based editor 行 = line-1）。 */
async function jumpToFirstBroken(app: ResearchAppLike, scan: BrokenScan | null): Promise<void> {
  if (scan === null || scan.broken.length === 0) {
    return;
  }
  const first = scan.broken[0];
  if (first === undefined) {
    return;
  }
  const file = app.vault.getAbstractFileByPath(scan.path);
  if (file !== null && file !== undefined) {
    await app.workspace.getLeaf(false).openFile(file);
  }
  const view = app.workspace.activeLeaf?.view as
    | { editor?: { setCursor(position: { line: number; ch: number }): void } }
    | undefined;
  view?.editor?.setCursor({ line: Math.max(0, first.line - 1), ch: 0 });
}

/** 供 main.ts 判断是否装配（settings.flags.research）。 */
export function researchEnabled(host: { settings: { flags: Record<string, boolean> } }): boolean {
  return host.settings.flags["research"] === true;
}
