/**
 * v1.1 · 真实 PDF 文字层选区 → 归一化锚点（P-52 范围补口的纯函数层）。
 *
 * 口径（工单 §2.1 A）：
 *  - 只认 Obsidian PDF.js 视图的文字层：`.page[data-page-number]` 内的 `.textLayer`；
 *  - **归一化用 `.textLayer` 的矩形，不用 `.page` 的边框盒**。实测第 1 页 textLayer
 *    `928×1200.94`、`.page` 因 1px 边框是 `940×1212`，用后者会把 `rect` 整体偏 0.003–0.004
 *    （`QA/v1.1-pdf-render/probe.json` 的 `normByLayer` vs `normByPage`）；
 *  - `Range.getClientRects()` 可能一条选区跨多行：取所有行的并集，再裁到 textLayer；
 *  - 零面积（折叠/空白行/纯空白 span）一律返回 null，调用方回落到「打开页边注」原行为；
 *  - 本文件不 import `obsidian` 运行时；DOM 入口在 Node 单测里没有 `window` 时安全返回 null。
 */
import { normalizeQuote, normalizeRect, round3, type Rect } from "./anchor";

/** 只读的矩形读数（`getBoundingClientRect()` / `getClientRects()` 的公共子集）。 */
export interface BoxLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 文字层矩形：保留绝对坐标，供证据脚本记录（`pageHeight` 为它的 CSS 高度）。 */
export interface TextLayerRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 伪 DOM 的最小面：真实 `Element` / `Text` 都结构化兼容。 */
export interface ElementLike {
  parentElement?: ElementLike | null;
  nodeType?: number;
  getAttribute?(name: string): string | null;
  classList?: { contains(name: string): boolean };
  matches?(selector: string): boolean;
  closest?(selector: string): ElementLike | null;
  getBoundingClientRect?(): BoxLike;
}

export interface RangeLike {
  startContainer?: ElementLike | null;
  endContainer?: ElementLike | null;
  getClientRects?(): ArrayLike<BoxLike>;
}

export interface SelectionLike {
  rangeCount: number;
  isCollapsed: boolean;
  getRangeAt(index: number): RangeLike;
  toString(): string;
}

export interface SelectionWindowLike {
  getSelection(): SelectionLike | null;
  /** 真实 `Window.document`；单测可注入。缺省读 `globalThis.document`。 */
  document?: SelectionDocumentLike | null;
}

/** `selectionchange` 监听所需的最小 document 面（真实 `Document` 结构化兼容）。 */
export interface SelectionDocumentLike {
  addEventListener?(type: string, listener: (event?: unknown) => void): void;
  removeEventListener?(type: string, listener: (event?: unknown) => void): void;
}

export interface SelectionEnvironment {
  /** 单测可注入；缺省读 `globalThis.window`（Obsidian 渲染进程）。 */
  window?: SelectionWindowLike | null;
}

/** `findActivePdfLeaf()` / `findPdfLeafContaining()` 只认这三个成员（`view.file` 是 FileView 的稳定面）。 */
export interface PdfLeafLike {
  view?: {
    getViewType?(): string;
    file?: { path?: string; extension?: string } | null;
    containerEl?: { contains?(node: unknown): boolean } | null;
  } | null;
}

export interface PdfSelectionHost {
  workspace?: {
    activeLeaf?: PdfLeafLike | null;
    getMostRecentLeaf?(): PdfLeafLike | null;
    getLeavesOfType?(type: string): PdfLeafLike[];
    setActiveLeaf?(leaf: PdfLeafLike, options?: { focus?: boolean }): void;
  } | null;
  vault?: {
    getAbstractFileByPath?(path: string): unknown | null;
    getFiles?(): Array<{ path: string; extension?: string }>;
  } | null;
}

export interface ActivePdfLeaf {
  leaf: PdfLeafLike;
  pdfPath: string;
}

/** `findPdfSelection()` 的返回值；`page` 为 1 基（C-06 §1）。 */
export interface PdfSelection {
  pdfPath: string;
  page: number;
  rect: Rect;
  quote: string;
  /** `.textLayer` 的实际 CSS 高度（不是 margin view 的 792 虚拟页高）。 */
  pageHeight: number;
  textLayerRect: TextLayerRect;
}

function isPdfPath(value: unknown): value is string {
  return typeof value === "string" && /\.pdf$/i.test(value.trim());
}

function matchesClass(element: ElementLike, name: string): boolean {
  if (element.classList?.contains(name) === true) {
    return true;
  }
  return element.matches?.(`.${name}`) === true;
}

function elementOf(node: ElementLike | null | undefined): ElementLike | null {
  if (node === null || node === undefined) {
    return null;
  }
  // 文本节点没有 classList/matches；它的文字层由父元素决定。真实 Element 直接返回自身。
  if (node.classList !== undefined || typeof node.matches === "function" || typeof node.getAttribute === "function") {
    return node;
  }
  return node.parentElement ?? null;
}

function closestWithClass(node: ElementLike | null | undefined, name: string): ElementLike | null {
  let current = elementOf(node);
  while (current !== null) {
    if (matchesClass(current, name)) {
      return current;
    }
    current = current.parentElement ?? null;
  }
  return null;
}

/**
 * 从最近的 `.page[data-page-number]` 取 1 基页号；无 `.page` / 非法值返回 null。
 * 不读 `data-page-number` 的祖先不算（防止把外层滚动容器的杂项属性当页号）。
 */
export function pageNumberFromElement(element: ElementLike | null | undefined): number | null {
  let current = elementOf(element);
  while (current !== null) {
    if (matchesClass(current, "page")) {
      const raw = current.getAttribute?.("data-page-number") ?? null;
      if (raw === null || !/^[1-9]\d{0,3}$/.test(raw.trim())) {
        return null;
      }
      const page = Number.parseInt(raw.trim(), 10);
      return Number.isInteger(page) && page >= 1 && page <= 9999 ? page : null;
    }
    current = current.parentElement ?? null;
  }
  return null;
}

function isFiniteBox(box: BoxLike): boolean {
  return (
    Number.isFinite(box.left) &&
    Number.isFinite(box.top) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height)
  );
}

/**
 * `Range.getClientRects()` → 归一化 `[x,y,w,h]`。
 *
 * - 多行选区取并集（`min(left) / min(top) / max(right) / max(bottom)`）；
 * - 裁到 `layerRect`；零面积返回 null；
 * - 结果过 `normalizeRect()`（三位小数、0…1、`x+w≤1`/`y+h≤1` 钳位）。
 *
 * `layerRect` 必须是 `.textLayer` 的矩形，不是 `.page` 边框盒（见文件头）。
 */
export function normalizeSelectionRects(
  rects: ArrayLike<BoxLike> | null | undefined,
  layerRect: BoxLike | null | undefined,
): Rect | null {
  if (rects === null || rects === undefined || layerRect === null || layerRect === undefined) {
    return null;
  }
  if (!isFiniteBox(layerRect) || layerRect.width <= 0 || layerRect.height <= 0) {
    return null;
  }
  if (rects.length <= 0) {
    return null;
  }
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < rects.length; index += 1) {
    const rect = rects[index];
    if (rect === undefined || !isFiniteBox(rect)) {
      continue;
    }
    const rectRight = rect.left + rect.width;
    const rectBottom = rect.top + rect.height;
    if (rectRight <= rect.left || rectBottom <= rect.top) {
      continue;
    }
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rectRight);
    bottom = Math.max(bottom, rectBottom);
  }
  if (!(right > left) || !(bottom > top)) {
    return null;
  }
  const layerRight = layerRect.left + layerRect.width;
  const layerBottom = layerRect.top + layerRect.height;
  const clippedLeft = Math.max(left, layerRect.left);
  const clippedTop = Math.max(top, layerRect.top);
  const clippedRight = Math.min(right, layerRight);
  const clippedBottom = Math.min(bottom, layerBottom);
  if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) {
    return null;
  }
  const normalized = normalizeRect([
    round3((clippedLeft - layerRect.left) / layerRect.width),
    round3((clippedTop - layerRect.top) / layerRect.height),
    round3((clippedRight - clippedLeft) / layerRect.width),
    round3((clippedBottom - clippedTop) / layerRect.height),
  ]);
  return normalized[2] > 0 && normalized[3] > 0 ? normalized : null;
}

function leafPdfPath(leaf: PdfLeafLike | null | undefined): string | null {
  const path = leaf?.view?.file?.path;
  return isPdfPath(path) ? path.trim() : null;
}

/**
 * 当前 PDF leaf：优先 `activeLeaf`，其次 `getMostRecentLeaf()`，最后在唯一 PDF leaf 时取它。
 * 多 PDF 且没有 active/最近线索 → null（歧义不猜，C-06 §4.3 同口径）。
 */
export function findActivePdfLeaf(app: PdfSelectionHost | null | undefined): ActivePdfLeaf | null {
  const workspace = app?.workspace;
  if (workspace === null || workspace === undefined) {
    return null;
  }
  const active = workspace.activeLeaf ?? null;
  const activePath = leafPdfPath(active);
  if (active !== null && activePath !== null) {
    return { leaf: active, pdfPath: activePath };
  }
  const recent = workspace.getMostRecentLeaf?.() ?? null;
  const recentPath = leafPdfPath(recent);
  if (recent !== null && recentPath !== null) {
    return { leaf: recent, pdfPath: recentPath };
  }
  const leaves = (workspace.getLeavesOfType?.("pdf") ?? []).filter((leaf) => leafPdfPath(leaf) !== null);
  if (leaves.length === 1) {
    const only = leaves[0];
    const onlyPath = leafPdfPath(only);
    if (only !== undefined && onlyPath !== null) {
      return { leaf: only, pdfPath: onlyPath };
    }
  }
  return null;
}

/**
 * 选区实际所在的 PDF leaf：遍历 `getLeavesOfType("pdf")`，返回
 * `view.containerEl.contains(node)` 为 true 的那个。
 *
 * 这是 F3 的归属证明：多个 PDF pane 同时打开时，`activeLeaf` 可能已经切走，
 * 但文字层节点仍属于另一个 leaf；不能用 active leaf 的 path 给选区记账。
 * 找不到（如嵌入块/残留节点）返回 null，调用方回落 `findActivePdfLeaf()`。
 */
export function findPdfLeafContaining(
  app: PdfSelectionHost | null | undefined,
  node: ElementLike | null | undefined,
): PdfLeafLike | null {
  if (node === null || node === undefined) {
    return null;
  }
  const leaves = app?.workspace?.getLeavesOfType?.("pdf") ?? [];
  for (const leaf of leaves) {
    const container = leaf.view?.containerEl;
    if (container?.contains?.(node) === true) {
      return leaf;
    }
  }
  return null;
}

function pdfInVault(app: PdfSelectionHost | null | undefined, pdfPath: string): boolean {
  const vault = app?.vault;
  if (vault === null || vault === undefined) {
    return false;
  }
  const direct = vault.getAbstractFileByPath?.(pdfPath);
  if (direct !== undefined && direct !== null) {
    return true;
  }
  const files = vault.getFiles?.() ?? [];
  return files.some((file) => file.path === pdfPath && isPdfPath(file.path));
}

function normalizeLayerRect(box: BoxLike): TextLayerRect {
  return {
    left: round3(box.left),
    top: round3(box.top),
    width: round3(box.width),
    height: round3(box.height),
  };
}

function getSelectionWindow(environment: SelectionEnvironment): SelectionWindowLike | null {
  return (
    environment.window ??
    ((globalThis as { window?: SelectionWindowLike }).window ?? null)
  );
}

/** 是否有「非折叠」DOM 选区（用于区分「没选」与「选了但不在 PDF 文字层」）。 */
export function hasDomSelection(environment: SelectionEnvironment = {}): boolean {
  const win = getSelectionWindow(environment);
  if (win === null || win === undefined || typeof win.getSelection !== "function") {
    return false;
  }
  const selection = win.getSelection();
  return selection !== null && !selection.isCollapsed && selection.rangeCount > 0;
}

/**
 * 读 `window.getSelection()` → 校验 → 归一化锚点。
 *
 * 校验（任一不满足返回 null，不抛）：
 *  1. 有非折叠选区、rangeCount > 0；
 *  2. 选区起止都在同一个 `.textLayer` 内；
 *  3. 能从 `.textLayer` 的祖先 `.page[data-page-number]` 取到 1 基页号；
 *  4. 当前 active/最近 leaf 是库内 `.pdf`（不是反链/嵌入块）。
 */
export function findPdfSelection(
  app: PdfSelectionHost | null | undefined,
  environment: SelectionEnvironment = {},
): PdfSelection | null {
  const win = getSelectionWindow(environment);
  if (win === null || win === undefined || typeof win.getSelection !== "function") {
    return null;
  }
  const selection = win.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount <= 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const startLayer = closestWithClass(range.startContainer, "textLayer");
  const endLayer = closestWithClass(range.endContainer, "textLayer");
  if (startLayer === null || endLayer === null || startLayer !== endLayer) {
    return null;
  }
  const page = pageNumberFromElement(startLayer);
  if (page === null) {
    return null;
  }
  const layerBox = startLayer.getBoundingClientRect?.();
  if (layerBox === undefined) {
    return null;
  }
  const rect = normalizeSelectionRects(range.getClientRects?.(), layerBox);
  if (rect === null) {
    return null;
  }
  // F3：先按节点归属找 leaf（多 PDF pane 时 activeLeaf 可能不是选区所在）；找不到才回落 active。
  const containing = findPdfLeafContaining(app, startLayer);
  let ownerPath = leafPdfPath(containing);
  if (ownerPath === null) {
    const active = findActivePdfLeaf(app);
    if (active === null) {
      return null;
    }
    ownerPath = active.pdfPath;
  }
  if (!pdfInVault(app, ownerPath)) {
    return null;
  }
  return {
    pdfPath: ownerPath,
    page,
    rect,
    quote: normalizeQuote(selection.toString()),
    pageHeight: round3(layerBox.height),
    textLayerRect: normalizeLayerRect(layerBox),
  };
}

/* ------------------------------------------------------------------------- */
/* 最近一次有效 PDF 选区缓存（手机命令面板清选区后的回退，30s TTL）           */
/* ------------------------------------------------------------------------- */

/** 手机命令面板打开时 Obsidian 会清空 DOM 选区；缓存只在这段时间内兜底。 */
export const PDF_SELECTION_CACHE_TTL_MS = 30_000;

interface PdfSelectionCacheEntry {
  selection: PdfSelection;
  at: number;
}

let CACHED_SELECTION: PdfSelectionCacheEntry | null = null;

function clonePdfSelection(selection: PdfSelection): PdfSelection {
  return {
    ...selection,
    rect: [...selection.rect],
    textLayerRect: { ...selection.textLayerRect },
  };
}

/** 记一条有效选区；`null`/`undefined` 不覆盖旧缓存（选区被清空时保留最近一次）。 */
export function rememberPdfSelection(
  selection: PdfSelection | null | undefined,
  now: number = Date.now(),
): boolean {
  if (selection === null || selection === undefined) {
    return false;
  }
  CACHED_SELECTION = { selection: clonePdfSelection(selection), at: now };
  return true;
}

/**
 * 取缓存：必须同时满足
 *  1. 未过期（`now - at <= ttl`，默认 30s）；
 *  2. 缓存 PDF 仍是当前 active PDF（多 pane/切换文件后不串）；
 *  3. 缓存 PDF 仍在库内（移动/删除后不写孤儿批注）。
 */
export function cachedPdfSelection(
  app: PdfSelectionHost | null | undefined,
  now: number = Date.now(),
  ttl: number = PDF_SELECTION_CACHE_TTL_MS,
): PdfSelection | null {
  const entry = CACHED_SELECTION;
  if (entry === null) {
    return null;
  }
  const age = now - entry.at;
  if (age < 0 || age > ttl) {
    return null;
  }
  const active = findActivePdfLeaf(app);
  if (active === null || active.pdfPath !== entry.selection.pdfPath) {
    return null;
  }
  if (!pdfInVault(app, entry.selection.pdfPath)) {
    return null;
  }
  return entry.selection;
}

/** 清缓存（测试/插件 detach 用）。 */
export function clearPdfSelectionCache(): void {
  CACHED_SELECTION = null;
}

/**
 * 监听 `selectionchange`，只在**得到有效 PdfSelection** 时写入；选区被清空时不覆盖旧缓存。
 * 120ms 防抖，避免拖选过程中每条 DOM 变更都跑一次归一化。
 *
 * 无 `document`（Node 单测）或没有 addEventListener 时返回 noop dispose。
 */
export function installPdfSelectionCache(
  app: PdfSelectionHost | null | undefined,
  environment: SelectionEnvironment = {},
): () => void {
  const win = getSelectionWindow(environment);
  const doc = win?.document ?? (globalThis as { document?: SelectionDocumentLike }).document ?? null;
  if (win === null || doc === null || doc.addEventListener === undefined) {
    return () => {
      /* no document: noop */
    };
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const onChange = (): void => {
    if (disposed) {
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (disposed) {
        return;
      }
      const found = findPdfSelection(app, { window: win });
      if (found !== null) {
        rememberPdfSelection(found);
      }
    }, 120);
  };
  doc.addEventListener("selectionchange", onChange);
  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    doc.removeEventListener?.("selectionchange", onChange);
  };
}

/* ------------------------------------------------------------------------- */
/* 真实 PDF 跳页（A8 真机修复）：点页边注 → 对应 PDF 页                      */
/* ------------------------------------------------------------------------- */

/** PDF.js viewer 的最小面（Obsidian 内部 `viewer.child.pdfViewer.pdfViewer`）。 */
export interface PdfJsViewerLike {
  scrollPageIntoView?(options: { pageNumber: number }): void;
  currentPageNumber?: number;
}

export interface PdfRevealResult {
  revealed: boolean;
  reason: "scrolled" | "no-leaf" | "no-viewer" | "bad-page";
}

/** R2-B3：定位结果额外带「是否为此新开了 PDF 叶」。 */
export interface PdfOpenResult extends PdfRevealResult {
  opened: boolean;
}

/** R2-B3：打开/复用 PDF 叶并滚到指定页；没有 PDF 叶时先开再用 revealPdfPage 定位。 */
export async function openPdfAtPage(
  app: PdfSelectionHost | null | undefined,
  pdfPath: string,
  page: number,
): Promise<PdfOpenResult> {
  if (pdfPath === "") {
    return { revealed: false, reason: "no-leaf", opened: false };
  }
  if (!Number.isFinite(page) || page < 1) {
    return { revealed: false, reason: "bad-page", opened: false };
  }
  const workspace = app?.workspace as
    | (NonNullable<PdfSelectionHost["workspace"]> & {
        getLeaf?(newLeaf?: boolean): (PdfLeafLike & { setViewState?(state: unknown): Promise<void> }) | null;
      })
    | null
    | undefined;
  if (workspace === null || workspace === undefined) {
    return { revealed: false, reason: "no-leaf", opened: false };
  }
  const existing = (workspace.getLeavesOfType?.("pdf") ?? []).find(
    (candidate) => (candidate.view?.file?.path ?? "") === pdfPath,
  );
  if (existing !== undefined) {
    const result = await revealPdfPage(app, pdfPath, page);
    return { ...result, opened: false };
  }
  const leaf = workspace.getLeaf?.(true) ?? null;
  if (leaf === null || leaf.setViewState === undefined) {
    return { revealed: false, reason: "no-leaf", opened: false };
  }
  await leaf.setViewState({ type: "pdf", active: true, state: { file: pdfPath } });
  // 等布局把 PDF 叶挂上再滚页；否则 scrollPageIntoView 打在尚未挂载的 viewer 上。
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 200);
  });
  const result = await revealPdfPage(app, pdfPath, page);
  return { ...result, opened: true };
}

/** 从 PDF leaf 取 PDF.js viewer；取不到返回 null（不抛、不猜别的 leaf）。 */
export function pdfViewerOf(leaf: PdfLeafLike | null | undefined): PdfJsViewerLike | null {
  const view = leaf?.view as
    | (PdfLeafLike["view"] & {
        viewer?: { child?: { pdfViewer?: { pdfViewer?: PdfJsViewerLike } } };
      })
    | undefined;
  const viewer = view?.viewer?.child?.pdfViewer?.pdfViewer;
  return viewer !== undefined && typeof viewer.scrollPageIntoView === "function" ? viewer : null;
}

/**
 * 点页边注后把对应 PDF 滚到第 `page` 页（1 基）。
 *
 * 为什么要走内部 viewer：Obsidian 的 pdf 视图没有公开的 page-scroll API；`view.viewer.child.pdfViewer.pdfViewer`
 * 是 PDF.js 实例（`scrollPageIntoView`）。取不到时返回 `no-viewer`，由调用方保留页边注自身的滚动兜底。
 * 会 `setActiveLeaf({focus:false})` 把 PDF 叶显出来（移动端是切标签页，桌面是激活分栏），
 * 否则后台标签里的 PDF 滚了也看不见。
 */
export async function revealPdfPage(
  app: PdfSelectionHost | null | undefined,
  pdfPath: string,
  page: number,
): Promise<PdfRevealResult> {
  if (!Number.isFinite(page) || page < 1) {
    return { revealed: false, reason: "bad-page" };
  }
  const workspace = app?.workspace;
  if (workspace === null || workspace === undefined) {
    return { revealed: false, reason: "no-leaf" };
  }
  const leaves = workspace.getLeavesOfType?.("pdf") ?? [];
  const leaf = leaves.find((candidate) => candidate.view?.file?.path === pdfPath) ?? null;
  if (leaf === null) {
    return { revealed: false, reason: "no-leaf" };
  }
  const viewer = pdfViewerOf(leaf);
  if (viewer === null) {
    return { revealed: false, reason: "no-viewer" };
  }
  // 先激活 PDF 叶，再等布局稳定后滚页：后台标签激活时会按旧 state 重渲染，
  // 若先滚后激活，页号会被重置回旧值（2026-12-06 真机 A8 复现）。
  if (workspace.activeLeaf !== leaf) {
    workspace.setActiveLeaf?.(leaf, { focus: false });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  viewer.scrollPageIntoView?.({ pageNumber: Math.max(1, Math.round(page)) });
  return { revealed: true, reason: "scrolled" };
}
