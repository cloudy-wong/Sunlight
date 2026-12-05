/**
 * P-44 · 大纲面板：`metadataCache.getFileCache(file).headings` 一次建树 + 点击跳转 + 滚动位置入视图状态。
 *
 * 口径（卡面「动作序列 5」+ 边界表第 2 行 + C-02 §3）：
 *  - `buildOutline(headings)`：一遍扫描 + 栈，O(n)；任意输入不抛异常；0 标题 → `[]`。
 *  - `OutlineNode.line` 是 **0-based editor 行号**（Obsidian `CachedMetadata.headings[].position.start.line`
 *    的原值），点击直接 `editor.setCursor({ line, ch: 0 })`，A3 断言 `getCursor().line` 等于该行号。
 *  - 空态文案固定 `无标题`（边界表第 2 行），不抛异常。
 *  - 滚动位置：挂载时从 `getViewState().scrollTop` 恢复；滚动时写回 `setViewState({ scrollTop })`
 *    （C-02 §3 的 `scrollTop` 字段；纯函数口径由调用方的 state 适配层保证）。
 */

import { t } from "../../core/i18n/index";

export interface HeadingLike {
  level: number;
  text: string;
  /** 0-based editor 行号。 */
  line: number;
}

export interface OutlineNode extends HeadingLike {
  children: OutlineNode[];
}

/** 0 标题时的空态文案（边界表第 2 行）。 */
export const OUTLINE_EMPTY_TEXT = t("features.research.5ad97023");
export const OUTLINE_ITEM_CLASS = "sunlight-outline-item";
export const OUTLINE_EMPTY_CLASS = "sunlight-outline-empty";

function clampLevel(level: number): number {
  if (!Number.isFinite(level)) {
    return 1;
  }
  const integer = Math.trunc(level);
  if (integer < 1) {
    return 1;
  }
  return integer > 6 ? 6 : integer;
}

/** 一次建树：栈里只留当前祖先链；不递归、不改入参。 */
export function buildOutline(headings: readonly HeadingLike[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const heading of headings ?? []) {
    if (heading === null || heading === undefined) {
      continue;
    }
    const level = clampLevel(heading.level);
    const node: OutlineNode = {
      level,
      text: typeof heading.text === "string" ? heading.text : "",
      line: Number.isInteger(heading.line) && heading.line >= 0 ? heading.line : 0,
      children: [],
    };
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(node);
    } else {
      parent.children.push(node);
    }
    stack.push(node);
  }
  return roots;
}

/** 先序遍历（点击第 N 项 = 这个数组的第 N-1 个）。 */
export function flattenOutline(nodes: readonly OutlineNode[]): OutlineNode[] {
  const out: OutlineNode[] = [];
  const stack = [...nodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      continue;
    }
    out.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return out;
}

interface CachedHeadingLike {
  heading?: string;
  level?: number;
  position?: { start?: { line?: number } };
}

/** `metadataCache.getFileCache(file)` 的形状子集；null/无 headings → `[]`。 */
export function outlineFromCache(
  cache: { headings?: readonly CachedHeadingLike[] } | null | undefined,
): OutlineNode[] {
  const headings = cache?.headings;
  if (!Array.isArray(headings)) {
    return [];
  }
  return buildOutline(
    headings.map((heading) => ({
      level: clampLevel(Number(heading.level ?? 1)),
      text: typeof heading.heading === "string" ? heading.heading : "",
      line: Math.max(0, Math.trunc(Number(heading.position?.start?.line ?? 0))),
    })),
  );
}

/* ------------------------------------------------------------------------- */
/* 面板 DOM                                                                   */
/* ------------------------------------------------------------------------- */

interface StyleBag {
  [key: string]: string;
}

interface ElementLike {
  className?: string;
  textContent?: string;
  style?: StyleBag;
  scrollTop?: number;
  setAttribute?(name: string, value: string): void;
  appendChild?(node: unknown): unknown;
  replaceChildren?(...nodes: unknown[]): void;
  addEventListener?(type: string, handler: (event: unknown) => void): void;
  removeChild?(node: unknown): unknown;
  firstChild?: unknown;
}

interface DocumentLike {
  createElement(tag: string): ElementLike;
  createDocumentFragment(): ElementLike;
}

export interface OutlineEditorLike {
  setCursor(pos: { line: number; ch: number }): void;
}

export interface OutlinePanelHost {
  root: ElementLike;
  doc?: DocumentLike;
  getEditor(): OutlineEditorLike | null;
  getViewState?(): { scrollTop?: number } | null;
  setViewState?(next: { scrollTop: number }): void;
  onEmptyState?(text: string): void;
}

export interface OutlineRenderResult {
  /** 节点数（= `flattenOutline(...).length`）。 */
  count: number;
  empty: boolean;
  /** 挂载后的 `scrollTop`（从视图状态恢复）。 */
  scrollTop: number;
}

const SCROLL_BOUND = new WeakSet<object>();

function documentOf(host: OutlinePanelHost): DocumentLike {
  const doc = host.doc ?? (host.root as { ownerDocument?: DocumentLike }).ownerDocument;
  if (doc === undefined) {
    throw new Error("P-44 renderOutlinePanel: 面板根节点缺少 ownerDocument");
  }
  return doc;
}

function clearRoot(root: ElementLike): void {
  if (typeof root.replaceChildren === "function") {
    root.replaceChildren();
    return;
  }
  if (typeof root.removeChild !== "function") {
    return;
  }
  while (root.firstChild !== undefined && root.firstChild !== null) {
    root.removeChild(root.firstChild);
  }
}

/**
 * 渲染面板：空态 / 列表 / 点击跳转 / 滚动位置恢复与回写。
 * 只挂一次 scroll 监听（WeakSet 去重），满足 C-02 §2.6 的监听清理口径。
 */
export function renderOutlinePanel(
  host: OutlinePanelHost,
  nodes: readonly OutlineNode[],
): OutlineRenderResult {
  const doc = documentOf(host);
  const root = host.root;
  const items = flattenOutline(nodes);
  clearRoot(root);

  if (items.length === 0) {
    const empty = doc.createElement("div");
    empty.className = OUTLINE_EMPTY_CLASS;
    empty.textContent = OUTLINE_EMPTY_TEXT;
    root.appendChild?.(empty);
    host.onEmptyState?.(OUTLINE_EMPTY_TEXT);
    const restored = Math.max(0, Number(host.getViewState?.()?.scrollTop ?? 0));
    if (typeof root.scrollTop === "number") {
      root.scrollTop = restored;
    }
    return { count: 0, empty: true, scrollTop: typeof root.scrollTop === "number" ? root.scrollTop : restored };
  }

  const fragment = doc.createDocumentFragment();
  const list = doc.createElement("ul");
  list.className = "sunlight-outline";
  for (const item of items) {
    const entry = doc.createElement("li");
    entry.className = OUTLINE_ITEM_CLASS;
    entry.setAttribute?.("data-outline-line", String(item.line));
    entry.setAttribute?.("data-outline-level", String(item.level));
    if (entry.style !== undefined) {
      entry.style.paddingLeft = `${(item.level - 1) * 12}px`;
    }
    entry.textContent = item.text;
    const targetLine = item.line;
    entry.addEventListener?.("click", () => {
      host.getEditor()?.setCursor({ line: targetLine, ch: 0 });
    });
    list.appendChild?.(entry);
  }
  fragment.appendChild?.(list);
  root.appendChild?.(fragment);

  const restored = Math.max(0, Number(host.getViewState?.()?.scrollTop ?? 0));
  if (typeof root.scrollTop === "number") {
    root.scrollTop = restored;
  }

  if (!SCROLL_BOUND.has(root as object)) {
    SCROLL_BOUND.add(root as object);
    const target = root;
    root.addEventListener?.("scroll", () => {
      const scrollTop = Number(target.scrollTop ?? 0);
      host.setViewState?.({ scrollTop: Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0 });
    });
  }

  return { count: items.length, empty: false, scrollTop: typeof root.scrollTop === "number" ? root.scrollTop : restored };
}
