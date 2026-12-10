/**
 * P-52 · F11 页边注视图（`sunlight-pdf-margin`）：不遮正文 / 首屏预算 / 触控命中区 / 跳页。
 *
 * 形态（工单 §3「动作序列 2」+「布局不变量」）：
 *
 *   .sl-margin ── .sl-margin-scroll ── .sl-margin-grid（三列 CSS grid）
 *                                        ├─ .sl-margin-rail[data-side=left]   ← 左 gutter
 *                                        ├─ .sl-margin-body                   ← 正文容器（页面平面）
 *                                        └─ .sl-margin-rail[data-side=right]  ← 右 gutter
 *
 * 三条硬约束的实现办法：
 *  1. **不遮正文**：gutter 是**定宽列**（`G = clamp(200px, 22vw, 280px)`，写进 `--sl-gutter`），
 *     与正文**同处一个 grid**，不是浮层；批注内部 `overflow-wrap: anywhere` 换行，不把列撑宽。
 *     读数层是 `overlap-check.measureOverlap()` 的真实 `getBoundingClientRect()`，不按 CSS 推断。
 *  2. **首屏与总数无关**：只挂当前页 ±1 页（`PAGE_WINDOW_SPAN`）的批注节点，节点池复用，
 *     上界 `3 × 当页最大密度`；500 条样本实测 90 节点（见 QA/P-52/margin.json）。
 *  3. **窄屏单列**：`W_view < 640`（或 `Platform.isMobile`）改单列，正文在上、页边注堆到下方
 *     （`R_body.bottom + 8 ≤ R_note.top`），横向不产生溢出。
 *
 * 卸载（C-02 §2.6 / A3）：`mountMarginView()` 返回的卸载函数**必须**由 `onClose`/`onunload` 调；
 * 它注销 scroll 监听、取消未执行的 rAF、断开 ResizeObserver、清空 DOM 与节点池，并把计数写进
 * `marginDiagnostics()`（`.sl-margin-note` 归零、监听数归零、断开数 +1）。
 */
import { ItemView, MarkdownRenderer, Notice, Platform, type App, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import type { AnnotationFm } from "./anchor";
import {
  PDF_ANNOT_VIEW_TYPE,
  attachPdfAnnot,
  parseAnnotation,
  pdfAnnotEnabled,
  type PdfAnnotAttachment,
  type PdfAnnotHost,
} from "./annotation-schema";
import { measureOverlap, rectOf, type OverlapReport, type Rect, type RectReadable } from "./overlap-check";
import { BODY_GAP_PX, MIN_TOUCH_PX, measureHitAreas, type HitAreaReport } from "./hit-area";
import { t } from "../../core/i18n/index";
import { pickPdfFile } from "../../ui/file-picker";
import { findPdfSelection, hasDomSelection, cachedPdfSelection, clearPdfSelectionCache, installPdfSelectionCache, findActivePdfLeaf, openPdfAtPage, type PdfSelection, type PdfSelectionHost } from "./selection";
import { PdfAnnotationModal } from "./annotation-modal";

// 布局常量对外复用（单测/证据脚本按同一份阈值断言，不另抄一份数字）。
export { BODY_GAP_PX, MIN_TOUCH_PX } from "./hit-area";
import {
  PAGE_HEIGHT_PX,
  PAGE_TOLERANCE,
  resolveScrollTarget,
  scrollToAnchor,
  topToPage,
  type AnchorScrollHost,
  type AnchorScrollResult,
} from "./scroll-to-anchor";

import { mountViewHeader } from "../../ui/view-header";

/* ------------------------------------------------------------------------- */
/* 常量：布局与阈值（工单 §3「布局不变量」/「虚拟化与预算」逐字）              */
/* ------------------------------------------------------------------------- */

export const MARGIN_VIEW_TYPE = PDF_ANNOT_VIEW_TYPE;
export const MARGIN_VIEW_DISPLAY = t("features.pdf-annot.2ae88365");
export const MARGIN_VIEW_ICON = "columns";

/** `G = clamp(200px, 22vw, 280px)`。 */
export const GUTTER_MIN_PX = 200;
export const GUTTER_VW = 22;
export const GUTTER_MAX_PX = 280;

/** `W_view < 640px` → 单列（页边注堆到正文下方）。 */
export const NARROW_BREAKPOINT_PX = 640;

/** 只渲染当前页 ±1 页。 */
export const PAGE_WINDOW_SPAN = 1;

/** 缩放档（A1 的三档）。 */
export const PAGE_ZOOM_LEVELS = [100, 150, 200] as const;

/** 页边注视觉块高度（<44，命中区由 `hit-area.ts` 向外补到 44）。 */
export const NOTE_BLOCK_HEIGHT_PX = 38;

/** 单页内批注重叠时的最小错位间距（边界表：4px）。 */
export const NOTE_STAGGER_PX = 4;

/** AN05：目标 PDF 缺失（C-06 §7）。 */
export const AN05 = "AN05";
export const DANGLE_TEXT = t("features.pdf-annot.d7d478fd");

/* ------------------------------------------------------------------------- */
/* 纯函数：布局几何（单测与证据共用，不碰 DOM）                                */
/* ------------------------------------------------------------------------- */

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/** gutter 定宽：`clamp(200px, 22vw, 280px)`，取整到 px。 */
export function gutterWidthPx(viewWidth: number): number {
  return Math.round(clampNumber(viewWidth * (GUTTER_VW / 100), GUTTER_MIN_PX, GUTTER_MAX_PX));
}

/**
 * 单列判定：`W_view < 640` 或移动端（`Platform.isMobile`）。
 *
 * 严格按工单 §3「布局不变量」的写法：`W_view < 640px` 时改单列，不做别的附加阈值
 * （早先版本加过「正文列 <240 也退单列」的兜底，会把 651px 也判成单列，与卡面不符，已删）。
 */
export function layoutMode(viewWidth: number, isMobile: boolean = false): "split" | "stacked" {
  return isMobile || viewWidth < NARROW_BREAKPOINT_PX ? "stacked" : "split";
}

/** 当前窗口的页集合（1 基，含当前页 ±1，钳在 `1…totalPages`）。 */
export function windowPages(currentPage: number, totalPages: number, span: number = PAGE_WINDOW_SPAN): number[] {
  const total = Math.max(1, Math.round(totalPages));
  const current = clampNumber(Math.round(currentPage), 1, total);
  const pages: number[] = [];
  for (let page = Math.max(1, current - span); page <= Math.min(total, current + span); page += 1) {
    pages.push(page);
  }
  return pages;
}

/** 稳定排序：`page` 升序 → `rect.y` 升序 → `annotation_id` 升序（A5 的「顺序按 rect.y 未变」靠它）。 */
export function sortAnnotations(annotations: readonly AnnotationFm[]): AnnotationFm[] {
  return [...annotations].sort((left, right) => {
    if (left.page !== right.page) {
      return left.page - right.page;
    }
    if (left.rect[1] !== right.rect[1]) {
      return left.rect[1] - right.rect[1];
    }
    return left.annotation_id < right.annotation_id ? -1 : left.annotation_id > right.annotation_id ? 1 : 0;
  });
}

export type NoteSide = "left" | "right";

export interface MarginNoteModel {
  /** 全局渲染序号（0 基，排序后）。 */
  index: number;
  id: string;
  /** 1 基页号（与 C-06 一致，视图出口不再换算）。 */
  page: number;
  /** `rect.y`（0…1）。 */
  y: number;
  color: string;
  quote: string;
  side: NoteSide;
  /** 目标 PDF 不在库内（AN05）：置灰 + 「PDF 已移动」。 */
  dangling: boolean;
  /** 页码超出 PDF 页数（扫描件页码偏移）：贴边缘显示并标 approx。 */
  approx: boolean;
  /** 进不进 overlap 统计（`rect` 为 `[0,0,0,0]` 的 D3 占位不进）。 */
  plot: boolean;
  /** 是否可点（D3 占位仍可点，只是不进统计）。 */
  label: string;
}

export interface BuildNoteOptions {
  /** 目标 PDF 是否在库内；缺省视为在（单测/纯函数调用）。 */
  pdfExists?: (pdfPath: string) => boolean;
  /** PDF 总页数；给了才能判 approx。 */
  pdfPages?: number;
  /** 左右栏分配：缺省按序号交替。 */
  sideOf?: (index: number) => NoteSide;
}

export interface BuildNoteResult {
  models: MarginNoteModel[];
  /** AN05 条数（A6 的计数口径）。 */
  an05: number;
  approx_count: number;
  by_page: Map<number, MarginNoteModel[]>;
  max_page_density: number;
  total_pages: number;
}

/**
 * 批注 → 视图模型。
 *
 * `dangling`：`pdf_path` 不在库内（C-06 §4.3 / AN05），仍然列出（灰色 + 「PDF 已移动」），
 * 这既是 A6 的 50 条，也保证「不自动猜测同名文件」。
 */
export function buildNoteModels(
  annotations: readonly AnnotationFm[],
  options: BuildNoteOptions = {},
): BuildNoteResult {
  const pdfExists = options.pdfExists ?? (() => true);
  const pdfPages = options.pdfPages;
  const sideOf = options.sideOf ?? ((index: number): NoteSide => (index % 2 === 0 ? "left" : "right"));
  const sorted = sortAnnotations(annotations);
  const byPage = new Map<number, MarginNoteModel[]>();
  let an05 = 0;
  let approxCount = 0;
  let maxDensity = 0;
  let totalPages = pdfPages ?? 0;
  const models = sorted.map((annotation, index) => {
    const dangling = !pdfExists(annotation.pdf_path);
    const page = annotation.page;
    if (page > totalPages) {
      totalPages = page;
    }
    const approx = pdfPages !== undefined && !dangling && page > pdfPages;
    const [x, y, w, h] = annotation.rect;
    const plot = !(x === 0 && y === 0 && w === 0 && h === 0);
    const model: MarginNoteModel = {
      index,
      id: annotation.annotation_id,
      page,
      y,
      color: annotation.color,
      quote: annotation.quote,
      side: sideOf(index),
      dangling,
      approx,
      plot,
      label: `p.${page} · #${index + 1}${dangling ? ` · ${AN05}` : ""}${approx ? " · approx" : ""}`,
    };
    if (dangling) {
      an05 += 1;
    }
    if (approx) {
      approxCount += 1;
    }
    const bucket = byPage.get(page);
    if (bucket === undefined) {
      byPage.set(page, [model]);
    } else {
      bucket.push(model);
    }
    if ((bucket ?? []).length > maxDensity) {
      maxDensity = (bucket ?? []).length;
    }
    return model;
  });
  return {
    models,
    an05,
    approx_count: approxCount,
    by_page: byPage,
    max_page_density: maxDensity,
    total_pages: Math.max(1, totalPages),
  };
}

/**
 * 单页内的纵向错位：同侧相邻两条间距 < `NOTE_STAGGER_PX` 时往下推（边界表第 1 行）。
 * 只是布局修正，不改变 `index`/`id`/排序（A5 的「顺序未变」不受影响）。
 * 返回的是**页内相对**偏移（0…pageHeight），`positionNote()` 再叠加 `(page-1)×H` 与缩放。
 */
export function staggerTops(
  models: readonly MarginNoteModel[],
  blockHeight: number = NOTE_BLOCK_HEIGHT_PX,
  gap: number = NOTE_STAGGER_PX,
  pageHeight: number = PAGE_HEIGHT_PX,
): Map<number, number> {
  const tops = new Map<number, number>();
  const lastBottom = new Map<string, number>();
  for (const model of models) {
    const key = `${model.side}:${model.page}`;
    const derived = model.y * pageHeight;
    const previous = lastBottom.get(key);
    const top = previous === undefined ? derived : Math.max(derived, previous + gap);
    tops.set(model.index, top);
    lastBottom.set(key, top + blockHeight);
  }
  return tops;
}

/* ------------------------------------------------------------------------- */
/* 诊断计数（A3 的四个数从同一处出；只读接口给证据脚本）                       */
/* ------------------------------------------------------------------------- */

export interface MarginUnloadSnapshot {
  notes_in_dom: number;
  scroll_listeners: number;
  pending_frames: number;
  resize_disconnects: number;
  at: string;
}

export interface MarginCounters {
  mounted: number;
  unloaded: number;
  scroll_listeners: number;
  resize_observers: number;
  resize_disconnects: number;
  pending_frames: number;
  an05: number;
  exceptions: number;
  notes_rendered: number;
  detached: number;
  last_unload: MarginUnloadSnapshot | null;
}

const COUNTERS: MarginCounters = {
  mounted: 0,
  unloaded: 0,
  scroll_listeners: 0,
  resize_observers: 0,
  resize_disconnects: 0,
  pending_frames: 0,
  an05: 0,
  exceptions: 0,
  notes_rendered: 0,
  detached: 0,
  last_unload: null,
};

export function marginDiagnostics(): Readonly<MarginCounters> {
  return { ...COUNTERS, last_unload: COUNTERS.last_unload === null ? null : { ...COUNTERS.last_unload } };
}

export function resetMarginDiagnostics(): void {
  COUNTERS.mounted = 0;
  COUNTERS.unloaded = 0;
  COUNTERS.scroll_listeners = 0;
  COUNTERS.resize_observers = 0;
  COUNTERS.resize_disconnects = 0;
  COUNTERS.pending_frames = 0;
  COUNTERS.an05 = 0;
  COUNTERS.exceptions = 0;
  COUNTERS.notes_rendered = 0;
  COUNTERS.detached = 0;
  COUNTERS.last_unload = null;
}

/* ------------------------------------------------------------------------- */
/* 可注入的宿主能力（Node 单测给替身；Obsidian 用全局实现）                    */
/* ------------------------------------------------------------------------- */

export interface MarginFrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

export interface ResizeObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

export interface ResizeObserverCtor {
  new (callback: (entries: unknown[]) => void): ResizeObserverLike;
}

export interface MarginMountOptions {
  zoom?: number;
  isMobile?: boolean;
  viewWidth?: number;
  pageHeight?: number;
  pdfPages?: number;
  /** 目标 PDF 是否在库内（A6 的 AN05 判定）；缺省视为都在。 */
  pdfExists?: (pdfPath: string) => boolean;
  scheduler?: MarginFrameScheduler;
  resizeObserver?: ResizeObserverCtor | null;
  /** 点一条页边注（默认走 `scrollToAnchor()`）。 */
  onNoteClick?: (model: MarginNoteModel) => void;
  /** 点一条页边注后，把对应 PDF 滚到该页（A8 真机修复；无 PDF 宿主时静默跳过）。 */
  onRevealPdf?: (model: MarginNoteModel) => void;
  /** 目标 PDF 缺失时的定位提示（默认 `console` + DOM 状态行，不写盘）。 */
  onLocate?: (model: MarginNoteModel) => void;
  /** 首帧回调（A2 的「首条批注 rAF 后可见」）。 */
  onFirstPaint?: (ms: number, notes: number) => void;
  /** R2-C3：视图自持 PDF 目标——状态行右侧的「当前目标 + 选择 PDF + 全部」。 */
  target?: MarginTargetBar;
}

export interface MarginTargetBar {
  /** 当前 PDF 路径；null = 全部标注。 */
  pdfPath: string | null;
  onPick?: () => void;
  onShowAll?: () => void;
}

export interface SweepOverlapResult {
  pages: number;
  measured: number;
  overlap_count: number;
  overlap_area_max: number;
  per_page: Array<{ page: number; notes: number; overlap_count: number; overlap_area_max: number }>;
}

export interface MarginControls {
  models(): readonly MarginNoteModel[];
  noteElements(): HTMLElement[];
  bodyRect(): Rect;
  currentPage(): number;
  totalPages(): number;
  renderedCount(): number;
  renderWindow(page?: number): void;
  setZoom(zoom: number): void;
  zoom(): number;
  layout(): "split" | "stacked";
  setViewport(width: number, isMobile?: boolean): void;
  scrollToPage(page: number): void;
  scrollHost(): AnchorScrollHost;
  measureOverlap(): OverlapReport;
  measureHitArea(limit?: number): HitAreaReport;
  sweepOverlap(): SweepOverlapResult;
  diagnostics(): Readonly<MarginCounters>;
}

/** `mountMarginView()` 的返回值：**可调用**（卸载）且带 `.controls`（证据读数）。 */
export interface MarginUnmount {
  (): void;
  controls: MarginControls;
}

const defaultScheduler: MarginFrameScheduler = {
  request(callback: () => void): number {
    const raf = (globalThis as { requestAnimationFrame?: (cb: FrameRequestCallback) => number })
      .requestAnimationFrame;
    if (typeof raf === "function") {
      return raf(() => callback());
    }
    return setTimeout(callback, 0) as unknown as number;
  },
  cancel(handle: number): void {
    const caf = (globalThis as { cancelAnimationFrame?: (handle: number) => void }).cancelAnimationFrame;
    if (typeof caf === "function") {
      caf(handle);
      return;
    }
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  },
};

/** `Platform.isMobile` 或证据侧的强制开关（`__SL_FORCE_MOBILE__`，只在 QA 里置位）。 */
export function platformIsMobile(): boolean {
  const forced = (globalThis as Record<string, unknown>).__SL_FORCE_MOBILE__;
  if (forced === true) {
    return true;
  }
  try {
    return Platform.isMobile === true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------- */
/* 视图挂载                                                                   */
/* ------------------------------------------------------------------------- */

interface MarginState {
  zoom: number;
  isMobile: boolean;
  viewWidth: number;
  pageHeight: number;
  currentPage: number;
  totalPages: number;
  layout: "split" | "stacked";
  unloaded: boolean;
}

/**
 * 把页边注视图挂到 `el` 上（**唯一** DOM 写入入口），返回卸载函数。
 *
 * 契约（工单 §3）：`mountMarginView(el: HTMLElement, anns: AnnotationFm[]): () => void`。
 * 返回值多带一个 `.controls` 属性给证据脚本读数，不影响「可调用 = 卸载」这条语义。
 */
export function mountMarginView(
  el: HTMLElement,
  annotations: readonly AnnotationFm[],
  options: MarginMountOptions = {},
): MarginUnmount {
  const scheduler = options.scheduler ?? defaultScheduler;
  const pageHeight = options.pageHeight ?? PAGE_HEIGHT_PX;
  const built = buildNoteModels(annotations, {
    pdfPages: options.pdfPages,
    pdfExists: options.pdfExists,
  });
  const state: MarginState = {
    zoom: options.zoom ?? 100,
    isMobile: options.isMobile ?? platformIsMobile(),
    viewWidth: options.viewWidth ?? 800,
    pageHeight,
    currentPage: 1,
    totalPages: built.total_pages,
    layout: layoutMode(options.viewWidth ?? 800, options.isMobile ?? platformIsMobile()),
    unloaded: false,
  };
  COUNTERS.mounted += 1;
  COUNTERS.an05 = built.an05;

  el.empty();
  mountViewHeader(el, t("features.pdf-annot.2ae88365"));
  const root = el.createDiv({ cls: "sl-margin" });
  const status = root.createDiv({ cls: "sl-margin-status" });
  const statusText = status.createEl("span", { cls: "sl-margin-status-text" });
  statusText.setText(
    t("features.pdf-annot.85d2b6cb", { v0: built.models.length, v1: state.totalPages, v2: built.an05, v3: built.approx_count > 0 ? ` · approx ${built.approx_count}` : "" }),
  );
  if (options.target !== undefined) {
    const bar = status.createDiv({ cls: "sl-margin-target" });
    const label = bar.createEl("span", { cls: "sl-margin-target-path" });
    label.setText(options.target.pdfPath === null ? t("features.library.778fc8f9") : options.target.pdfPath);
    const pick = bar.createEl("button", { cls: "sl-margin-target-pick", text: t("features.life-os.21a6f5a8") });
    pick.setAttribute("data-margin-pick", "1");
    if (options.target.onPick !== undefined) {
      pick.addEventListener("click", () => options.target?.onPick?.());
    }
    if (options.target.pdfPath !== null) {
      const all = bar.createEl("button", { cls: "sl-margin-target-all", text: t("features.library.778fc8f9") });
      all.setAttribute("data-margin-all", "1");
      if (options.target.onShowAll !== undefined) {
        all.addEventListener("click", () => options.target?.onShowAll?.());
      }
    }
  }
  const scrollEl = root.createDiv({ cls: "sl-margin-scroll" });
  const grid = scrollEl.createDiv({ cls: "sl-margin-grid" });
  const leftRail = grid.createDiv({ cls: "sl-margin-rail" });
  leftRail.dataset["side"] = "left";
  const bodyEl = grid.createDiv({ cls: "sl-margin-body" });
  bodyEl.dataset["role"] = "body";
  const rightRail = grid.createDiv({ cls: "sl-margin-rail" });
  rightRail.dataset["side"] = "right";
  // 节点池宿主：`display: none`，只在池里造节点、再 appendChild 到左右栏（复用，不重建）。
  const poolEl = root.createDiv({ cls: "sl-margin-pool" });

  const live = new Map<number, HTMLElement>();
  const pool: HTMLElement[] = [];
  const tops = staggerTops(built.models, NOTE_BLOCK_HEIGHT_PX, NOTE_STAGGER_PX, pageHeight);

  const applyChrome = (): void => {
    root.dataset["layout"] = state.layout;
    root.dataset["zoom"] = String(state.zoom);
    const gutter = gutterWidthPx(state.viewWidth);
    root.style.setProperty("--sl-gutter", `${gutter}px`);
    root.style.setProperty("--sl-gap", `${BODY_GAP_PX}px`);
    root.style.setProperty("--sl-page-h", `${pageHeight * (state.zoom / 100)}px`);
    root.style.setProperty("--sl-note-h", `${NOTE_BLOCK_HEIGHT_PX}px`);
    // 分栏：正文平面按总页数拉高（页边注按页对齐）；单列：正文平面高度归 0。
    // P-71b：单列（移动端）没有 PDF 页面可渲染，若仍保留「一页高」的空白平面，
    // 首屏会被 792px 的空白 box 占满、批注要下滑才可见（真机 F11 复现）。
    // 归 0 后 rail 紧跟状态条，首条批注落在首屏；分栏几何（R_body）不变。
    const bodyPages = state.layout === "split" ? Math.max(1, state.totalPages) : 0;
    bodyEl.style.height = `${bodyPages * pageHeight * (state.zoom / 100)}px`;
    root.dataset["viewport"] = String(Math.round(state.viewWidth));
    grid.dataset["pages"] = String(state.totalPages);
  };

  const positionNote = (note: HTMLElement, model: MarginNoteModel): void => {
    const top = tops.get(model.index) ?? 0;
    if (state.layout === "split") {
      // 对齐到该页平面：`(page-1)×H + 页内错位`，再按缩放折算。
      const pageTop = (model.page - 1) * (pageHeight + 0);
      note.style.top = `${Math.round((pageTop + top) * (state.zoom / 100))}px`;
      note.style.bottom = "auto";
    } else {
      note.style.top = "auto";
      note.style.bottom = "auto";
    }
  };

  const paint = (note: HTMLElement, model: MarginNoteModel): void => {
    note.className = `sl-margin-note${model.dangling ? " is-dangling" : ""}${model.approx ? " is-approx" : ""}`;
    note.dataset["annotationId"] = model.id;
    note.dataset["page"] = String(model.page);
    note.dataset["index"] = String(model.index);
    note.dataset["plot"] = model.plot ? "1" : "0";
    note.dataset["dangling"] = model.dangling ? "1" : "0";
    note.dataset["approx"] = model.approx ? "1" : "0";
    note.style.setProperty("--sl-note-color", `#${model.color}`);
    note.empty();
    const head = note.createDiv({ cls: "sl-margin-note-head" });
    head.createEl("span", { cls: "sl-margin-note-page", text: `p.${model.page}` });
    head.createEl("span", { cls: "sl-margin-note-color", text: `#${model.color}` });
    if (model.quote.length > 0) {
      note.createDiv({ cls: "sl-margin-note-quote", text: model.quote });
    } else {
      note.createDiv({ cls: "sl-margin-note-quote is-empty", text: t("features.pdf-annot.43129c06", { v0: model.page }) });
    }
    if (model.dangling) {
      note.createDiv({ cls: "sl-margin-note-dangling", text: DANGLE_TEXT });
    }
    if (model.approx) {
      note.createDiv({ cls: "sl-margin-note-approx", text: "approx" });
    }
  };

  const findModel = (index: number): MarginNoteModel | undefined =>
    built.models.find((model) => model.index === index);

  const createNote = (): HTMLElement => {
    // 从池宿主建（不进 rail、未 paint 前没有 `.sl-margin-note` 类，不会被 A3 的节点数误计）。
    const note = poolEl.createDiv();
    note.className = "sl-margin-note-hidden";
    note.addEventListener("click", () => {
      const raw = note.dataset["index"];
      const model = raw === undefined ? undefined : findModel(Number(raw));
      if (model === undefined || state.unloaded) {
        return;
      }
      if (options.onNoteClick !== undefined) {
        options.onNoteClick(model);
        return;
      }
      if (model.dangling) {
        // AN05：只给定位提示（C-06 §4.3「不自动猜测同名文件」），不写盘、不改 id。
        status.setText(t("features.pdf-annot.e7ef7534", { v0: AN05, v1: DANGLE_TEXT, v2: model.id, v3: model.page }));
        if (options.onLocate !== undefined) {
          options.onLocate(model);
        } else {
          console.warn(`[sunlight] ${AN05} ${DANGLE_TEXT}：${model.id}（p.${model.page}）`);
        }
        return;
      }
      void scrollToAnchor(
        { view: { getViewType: () => MARGIN_VIEW_TYPE, getAnchorScrollHost: () => controls.scrollHost() } },
        { page: model.page, rect: [0, model.y, 1, 0.01] },
      );
      options.onRevealPdf?.(model);
    });
    return note;
  };

  const rail = (side: NoteSide): HTMLElement => (side === "left" ? leftRail : rightRail);

  const detachNote = (note: HTMLElement): void => {
    note.remove();
  };

  const renderWindow = (page?: number): void => {
    if (state.unloaded) {
      return;
    }
    if (page !== undefined) {
      state.currentPage = Math.min(state.totalPages, Math.max(1, Math.round(page)));
    }
    const pages = new Set(windowPages(state.currentPage, state.totalPages));
    const wanted = built.models.filter((model) => pages.has(model.page));
    const wantedIndex = new Set(wanted.map((model) => model.index));
    for (const [index, note] of [...live.entries()]) {
      if (!wantedIndex.has(index)) {
        detachNote(note);
        live.delete(index);
        pool.push(note);
      }
    }
    for (const model of wanted) {
      const existing = live.get(model.index);
      if (existing !== undefined) {
        paint(existing, model);
        positionNote(existing, model);
        continue;
      }
      const note = pool.pop() ?? createNote();
      paint(note, model);
      rail(model.side).appendChild(note);
      positionNote(note, model);
      live.set(model.index, note);
    }
    COUNTERS.notes_rendered = live.size;
  };

  let frame: number | null = null;
  const cancelFrame = (): void => {
    if (frame === null) {
      return;
    }
    scheduler.cancel(frame);
    frame = null;
    COUNTERS.pending_frames = Math.max(0, COUNTERS.pending_frames - 1);
  };
  const scheduleFrame = (): void => {
    if (frame !== null || state.unloaded) {
      return;
    }
    COUNTERS.pending_frames += 1;
    frame = scheduler.request(() => {
      frame = null;
      COUNTERS.pending_frames = Math.max(0, COUNTERS.pending_frames - 1);
      if (state.unloaded) {
        return;
      }
      // 单列模式不按滚动换页：正文只占一页高、批注是它下方的一列，滚动不再代表「翻页」，
      // 页窗口只由 `renderWindow()`/`scrollToPage()` 显式驱动（否则滚一下第 42 页的批注就没了）。
      if (state.layout !== "split") {
        return;
      }
      const page = topToPage(scrollEl.scrollTop, pageHeight * (state.zoom / 100));
      const next = Math.min(state.totalPages, Math.max(1, Math.round(page)));
      if (next !== state.currentPage) {
        renderWindow(next);
      }
    });
  };

  const onScroll = (): void => {
    scheduleFrame();
  };
  scrollEl.addEventListener("scroll", onScroll, { passive: true });
  COUNTERS.scroll_listeners += 1;

  let observer: ResizeObserverLike | null = null;
  const observerCtor = options.resizeObserver ?? (globalThis as { ResizeObserver?: ResizeObserverCtor }).ResizeObserver;
  if (typeof observerCtor === "function") {
    observer = new observerCtor(() => {
      const width = readWidth(root) || state.viewWidth;
      if (Math.abs(width - state.viewWidth) >= 1) {
        state.viewWidth = width;
        state.layout = layoutMode(width, state.isMobile);
        applyChrome();
        renderWindow();
      }
    });
    observer.observe(root);
    COUNTERS.resize_observers += 1;
  }

  const controls: MarginControls = {
    models: () => built.models,
    noteElements: () => [...live.values()],
    bodyRect: () => rectOf(bodyEl as unknown as RectReadable),
    currentPage: () => state.currentPage,
    totalPages: () => state.totalPages,
    renderedCount: () => live.size,
    renderWindow,
    setZoom(zoom: number): void {
      state.zoom = clampNumber(Math.round(zoom), 50, 400);
      applyChrome();
      for (const [index, note] of live.entries()) {
        const model = findModel(index);
        if (model !== undefined) {
          positionNote(note, model);
        }
      }
    },
    zoom: () => state.zoom,
    layout: () => state.layout,
    setViewport(width: number, isMobile?: boolean): void {
      state.viewWidth = Math.max(1, Math.round(width));
      if (isMobile !== undefined) {
        state.isMobile = isMobile;
      }
      state.layout = layoutMode(state.viewWidth, state.isMobile);
      applyChrome();
      renderWindow();
    },
    scrollToPage(page: number): void {
      const height = pageHeight * (state.zoom / 100);
      scrollEl.scrollTop = Math.round((Math.max(1, Math.round(page)) - 1) * height);
      state.currentPage = Math.max(1, Math.round(page));
      renderWindow(state.currentPage);
    },
    scrollHost(): AnchorScrollHost {
      return {
        getPageHeight: () => pageHeight * (state.zoom / 100),
        getScrollTop: () => scrollEl.scrollTop,
        setScrollTop: (next: number) => {
          scrollEl.scrollTop = next;
        },
      };
    },
    measureOverlap: () => measureOverlap(bodyEl as unknown as RectReadable, [...live.values()] as unknown as RectReadable[]),
    measureHitArea: (limit?: number): HitAreaReport => {
      const notes = [...live.values()];
      const picked = limit === undefined ? notes : notes.slice(0, limit);
      return measureHitAreas(picked as unknown as RectReadable[], rectOf(bodyEl as unknown as RectReadable), MIN_TOUCH_PX);
    },
    sweepOverlap(): SweepOverlapResult {
      const measuredIds = new Set<string>();
      const perPage: Array<{ page: number; notes: number; overlap_count: number; overlap_area_max: number }> = [];
      let overlapCount = 0;
      let areaMax = 0;
      for (let page = 1; page <= state.totalPages; page += 1) {
        renderWindow(page);
        const report = measureOverlap(bodyEl as unknown as RectReadable, [...live.values()] as unknown as RectReadable[]);
        for (const note of live.values()) {
          const id = note.dataset["annotationId"];
          if (id !== undefined) {
            measuredIds.add(id);
          }
        }
        overlapCount += report.overlap_count;
        areaMax = Math.max(areaMax, report.overlap_area_max);
        perPage.push({
          page,
          notes: live.size,
          overlap_count: report.overlap_count,
          overlap_area_max: report.overlap_area_max,
        });
      }
      renderWindow(state.currentPage);
      return {
        pages: state.totalPages,
        measured: measuredIds.size,
        overlap_count: overlapCount,
        overlap_area_max: areaMax,
        per_page: perPage,
      };
    },
    diagnostics: () => marginDiagnostics(),
  };

  const unload = () => {
    if (state.unloaded) {
      return;
    }
    state.unloaded = true;
    cancelFrame();
    scrollEl.removeEventListener("scroll", onScroll);
    COUNTERS.scroll_listeners = Math.max(0, COUNTERS.scroll_listeners - 1);
    if (observer !== null) {
      observer.disconnect();
      COUNTERS.resize_disconnects += 1;
      COUNTERS.resize_observers = Math.max(0, COUNTERS.resize_observers - 1);
      observer = null;
    }
    for (const note of live.values()) {
      note.remove();
    }
    live.clear();
    pool.length = 0;
    el.empty();
    COUNTERS.unloaded += 1;
    COUNTERS.notes_rendered = 0;
    COUNTERS.last_unload = {
      notes_in_dom: el.querySelectorAll(".sl-margin-note").length,
      scroll_listeners: COUNTERS.scroll_listeners,
      pending_frames: COUNTERS.pending_frames,
      resize_disconnects: COUNTERS.resize_disconnects,
      at: new Date().toISOString(),
    };
  };

  applyChrome();
  renderWindow(1);
  const handle = unload as MarginUnmount;
  handle.controls = controls;
  const firstPaint = options.onFirstPaint;
  if (firstPaint !== undefined) {
    COUNTERS.pending_frames += 1;
    scheduler.request(() => {
      COUNTERS.pending_frames = Math.max(0, COUNTERS.pending_frames - 1);
      firstPaint(state.zoom, live.size);
    });
  }
  return handle;
}

function readWidth(el: { getBoundingClientRect?(): { width: number }; clientWidth?: number }): number {
  if (typeof el.clientWidth === "number" && el.clientWidth > 0) {
    return el.clientWidth;
  }
  const box = el.getBoundingClientRect?.();
  return box === undefined ? 0 : Math.round(box.width);
}

/* ------------------------------------------------------------------------- */
/* 视图：读库、装载、卸载（C-02 §2 生命周期）                                 */
/* ------------------------------------------------------------------------- */

export interface MarginViewHost {
  app: App;
  settings?: { flags?: Record<string, boolean> } | undefined;
}

export interface AnnotationReadResult {
  anns: AnnotationFm[];
  total: number;
  invalid: number;
  /** `pdf_path` 不在库内的条数（AN05）。 */
  missing_pdf: number;
}

/**
 * 从 `metadataCache` 读全库 `type: annotation` 笔记（不读文件内容、不写盘）。
 *
 * 用 `vault.getMarkdownFiles()` + `metadataCache.getFileCache()`（1.10.2 的 `MetadataCache`
 * 没有公开 `getCachedFiles()`，见 `ANCHORS#MetadataCache` 现场核验）；解析复用 P-51 的
 * `parseAnnotation()`，失败计入 `invalid`，不抛。
 */
export function readVaultAnnotations(
  app: App,
  options: { pdfPath?: string; pdfPaths?: Set<string> } = {},
): AnnotationReadResult {
  const pdfPaths = options.pdfPaths ?? new Set<string>();
  const anns: AnnotationFm[] = [];
  let total = 0;
  let invalid = 0;
  let missing = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    const frontmatter = cache?.frontmatter;
    if (frontmatter === undefined || frontmatter["type"] !== "annotation") {
      continue;
    }
    total += 1;
    const parsed = parseAnnotation(frontmatter);
    if (!parsed.ok) {
      invalid += 1;
      continue;
    }
    if (options.pdfPath !== undefined && parsed.fm.pdf_path !== options.pdfPath) {
      continue;
    }
    if (!pdfPaths.has(parsed.fm.pdf_path)) {
      missing += 1;
    }
    anns.push(parsed.fm);
  }
  return { anns, total, invalid, missing_pdf: missing };
}

/** vault 内所有 PDF 的路径集合（一次扫描，避免逐条 O(n) 查找）。 */
function vaultPdfPaths(app: App): Set<string> {
  const paths = new Set<string>();
  for (const file of app.vault.getFiles()) {
    if (file.extension === "pdf") {
      paths.add(file.path);
    }
  }
  return paths;
}

export interface MarginViewState {
  schemaVersion: 1;
  viewType: string;
  pdfPath: string | null;
  zoom: number;
  scrollTop: number;
}

export function defaultMarginViewState(): MarginViewState {
  return { schemaVersion: 1, viewType: MARGIN_VIEW_TYPE, pdfPath: null, zoom: 100, scrollTop: 0 };
}

export function normalizeMarginViewState(raw: unknown): MarginViewState {
  const next = defaultMarginViewState();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return next;
  }
  const source = raw as Record<string, unknown>;
  if (source["schemaVersion"] !== undefined && source["schemaVersion"] !== 1) {
    console.warn("[sunlight] VW02 不认识的页边注视图 schemaVersion，整体回默认");
    return next;
  }
  if (typeof source["pdfPath"] === "string" && source["pdfPath"].length > 0) {
    next.pdfPath = source["pdfPath"];
  }
  if (typeof source["zoom"] === "number" && Number.isFinite(source["zoom"])) {
    next.zoom = Math.min(400, Math.max(50, Math.round(source["zoom"])));
  }
  if (typeof source["scrollTop"] === "number" && Number.isFinite(source["scrollTop"]) && source["scrollTop"] >= 0) {
    next.scrollTop = source["scrollTop"];
  }
  return next;
}

/** C-02 §2.3 / 边界表：deferred leaf 先挂骨架，`loadIfDeferred()` 完成后才渲染。 */
export async function mountDeferredSafe(
  leaf: { isDeferred?: boolean; loadIfDeferred?: () => Promise<void> } | null | undefined,
  skeleton: () => void,
  mount: () => void,
): Promise<{ deferred: boolean }> {
  skeleton();
  if (leaf?.isDeferred !== true) {
    mount();
    return { deferred: false };
  }
  try {
    await leaf.loadIfDeferred?.();
  } catch (error) {
    COUNTERS.exceptions += 1;
    console.warn("[sunlight] VW03 loadIfDeferred 失败", error);
  }
  mount();
  return { deferred: true };
}

export class MarginView extends ItemView {
  private readonly host: MarginViewHost;
  private state: MarginViewState = defaultMarginViewState();
  private unmount: MarginUnmount | null = null;
  /** R2-C3：「全部标注」选中后保持 null，不再回落到活动 PDF。 */
  private showAll = false;
  /** R2 整改：中间的内嵌 PDF（Obsidian 原生 embed，不弹新窗口）；批注点击只改页。 */
  private pdfHostEl: HTMLElement | null = null;
  private pdfTarget = "";
  private pdfRenderToken = 0;
  private skeletonEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, host: MarginViewHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return MARGIN_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return MARGIN_VIEW_DISPLAY;
  }

  override getIcon(): string {
    return MARGIN_VIEW_ICON;
  }

  override getState(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.state)) as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    const next = normalizeMarginViewState(state);
    const changed = JSON.stringify(next) !== JSON.stringify(this.state);
    this.state = next;
    if (changed && this.unmount !== null) {
      this.render();
    }
  }

  getViewState(): MarginViewState {
    return JSON.parse(JSON.stringify(this.state)) as MarginViewState;
  }

  async setViewState(next: unknown): Promise<void> {
    this.state = normalizeMarginViewState(next);
    this.render();
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    const leaf = this.leaf as WorkspaceLeaf & { isDeferred?: boolean; loadIfDeferred?: () => Promise<void> };
    await mountDeferredSafe(
      leaf,
      () => {
        this.skeletonEl = this.contentEl.createDiv({ cls: "sl-margin-skeleton" });
        this.skeletonEl.setText(t("features.pdf-annot.9e1104f5"));
      },
      () => this.render(),
    );
  }

  override async onClose(): Promise<void> {
    this.teardown();
  }

  /** `onunload` 路径（C-02 §2.6）：反注册视图前先清自己挂的一切。 */
  teardown(): void {
    if (this.unmount !== null) {
      this.unmount();
      this.unmount = null;
    }
    this.skeletonEl = null;
    this.statusEl = null;
    this.contentEl.empty();
    COUNTERS.detached += 1;
  }

  /** 证据入口：CDP 侧拿挂载句柄（未挂载返回 null）。 */
  controls(): MarginControls | null {
    return this.unmount?.controls ?? null;
  }

  /**
   * 在中间正文格挂 Obsidian 原生 PDF 嵌入（`![[x.pdf#page=N]]`）。
   * 不新开标签：app:// iframe 在 Electron 子框里是黑屏（跨源且 PDF 插件不渲染），
   * 原生 embed 才能拿到真正的 PDF.js 画布；换页只重新渲染嵌入，不碰工作区。
   */
  private mountPdfFrame(pdfPath: string | null, page = 1): void {
    const body = this.contentEl.querySelector(".sl-margin-body");
    const host = this.pdfHostEl !== null && this.pdfHostEl.isConnected ? this.pdfHostEl : null;
    const target = pdfPath === null ? "" : `${pdfPath}#${Math.max(1, page)}`;
    if (host !== null && this.pdfTarget === target) {
      return;
    }
    if (body === null || pdfPath === null) {
      host?.remove();
      this.pdfHostEl = null;
      this.pdfTarget = "";
      return;
    }
    const container = host ?? body.createDiv({ cls: "sl-margin-pdf" });
    this.pdfHostEl = container;
    container.empty();
    this.pdfTarget = target;
    const token = (this.pdfRenderToken += 1);
    void MarkdownRenderer.render(
      this.host.app,
      `![[${pdfPath}#page=${Math.max(1, page)}&height=1600]]`,
      container,
      "",
      this,
    ).then(() => {
      if (token !== this.pdfRenderToken) {
        container.empty();
      }
    });
  }

  private render(): void {
    if (this.unmount !== null) {
      this.unmount();
      this.unmount = null;
    }
    this.contentEl.empty();
    this.skeletonEl = null;
    // 重渲染会清空 DOM：旧宿主已脱离，必须让 mountPdfFrame 重新建。
    this.pdfHostEl = null;
    this.pdfTarget = "";
    try {
      const pdfPaths = vaultPdfPaths(this.host.app);
      const resolvedPdfPath = this.showAll
        ? null
        : this.state.pdfPath ??
          findActivePdfLeaf(this.host.app as unknown as PdfSelectionHost)?.pdfPath ??
          null;
      if (!this.showAll && this.state.pdfPath === null && resolvedPdfPath !== null) {
        this.state.pdfPath = resolvedPdfPath;
      }
      const read = readVaultAnnotations(this.host.app, {
        pdfPath: resolvedPdfPath ?? undefined,
        pdfPaths,
      });
      // R2-B3：「全部标注」下每条批注属于不同 PDF，点击时按它自己的 pdf_path 打开/定位。
      const pdfPathById = new Map(read.anns.map((annotation) => [annotation.annotation_id, annotation.pdf_path]));
      this.unmount = mountMarginView(this.contentEl, read.anns, {
        zoom: this.state.zoom,
        isMobile: platformIsMobile(),
        viewWidth: readWidth(this.contentEl as unknown as { clientWidth?: number }) || 800,
        pdfPages: undefined,
        pdfExists: (path) => pdfPaths.has(path),
        target: {
          pdfPath: resolvedPdfPath,
          onPick: () => {
            pickPdfFile(this.host.app, t("features.life-os.21a6f5a8"), (file) => {
              this.showAll = false;
              this.state.pdfPath = file.path;
              this.render();
            });
          },
          onShowAll: () => {
            this.showAll = true;
            this.state.pdfPath = null;
            this.render();
          },
        },
        onRevealPdf: (model) => {
          if (model.dangling) {
            return;
          }
          const pdfPath = pdfPathById.get(model.id) ?? resolvedPdfPath;
          if (pdfPath === null || pdfPath === undefined || pdfPath === "") {
            return;
          }
          // R2 整改：优先在中间预览里跳页；仅当预览不可用时才打开独立 PDF 叶。
          if (this.pdfHostEl !== null) {
            this.mountPdfFrame(pdfPath, model.page);
            return;
          }
          void openPdfAtPage(this.host.app as unknown as PdfSelectionHost, pdfPath, model.page);
        },
      });
      this.mountPdfFrame(resolvedPdfPath, 1);
      const controls = this.unmount.controls;
      if (this.state.scrollTop > 0) {
        controls.scrollHost().setScrollTop(this.state.scrollTop);
      }
    } catch (error) {
      COUNTERS.exceptions += 1;
      this.statusEl = this.contentEl.createDiv({ cls: "sl-margin-error" });
      this.statusEl.setText(t("features.pdf-annot.caf5f12f", { v0: String(error) }));
      console.warn("[sunlight] VW-E52", error);
    }
  }
}

/* ------------------------------------------------------------------------- */
/* 注册与卸载（`flags.pdfAnnot` 三处门控之一：视图 + 命令）                    */
/* ------------------------------------------------------------------------- */

export interface MarginPluginHost {
  app: App;
  settings: { flags?: Record<string, boolean> } | undefined;
  addCommand?: (command: { id: string; name: string; callback: () => void }) => void;
  registerView?: (type: string, create: (leaf: WorkspaceLeaf) => ItemView) => void;
}

export interface MarginAttachment extends PdfAnnotAttachment {
  detach: () => void;
}

/** 找到本视图实例（多个 leaf 时取第一个）。 */
export function getMarginView(app: App): MarginView | null {
  for (const leaf of app.workspace.getLeavesOfType(MARGIN_VIEW_TYPE)) {
    const view = leaf.view;
    if (view instanceof MarginView) {
      return view;
    }
  }
  return null;
}

/** 打开（或复用）页边注视图（C-06 §4.2：同一文件复用 leaf，不重建 DOM）。 */
export async function openMarginView(app: App, state?: Partial<MarginViewState>): Promise<MarginView | null> {
  const existing = app.workspace.getLeavesOfType(MARGIN_VIEW_TYPE);
  if (existing.length > 0) {
    const leaf = existing[0];
    if (leaf === undefined) {
      return null;
    }
    await leaf.setViewState({ type: MARGIN_VIEW_TYPE, active: true, state: { ...defaultMarginViewState(), ...state } });
    return getMarginView(app);
  }
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: MARGIN_VIEW_TYPE, active: true, state: { ...defaultMarginViewState(), ...state } });
  return getMarginView(app);
}

/** `onunload`：`detachLeavesOfType` + 反注册（C-02 §2.6）。 */
export function detachMarginView(app: App): number {
  const leaves = app.workspace.getLeavesOfType(MARGIN_VIEW_TYPE);
  for (const leaf of leaves) {
    const view = leaf.view;
    if (view instanceof MarginView) {
      view.teardown();
    }
  }
  app.workspace.detachLeavesOfType(MARGIN_VIEW_TYPE);
  return leaves.length;
}

/**
 * `sunlight:open-pdf-annotations` 的唯一 callback（v1.1 起复用，不新增命令）：
 *
 *  - active PDF 有可归一化选区 → 打开「添加 PDF 批注」Modal（写库内批注笔记）；
 *  - 无选区/选区不可归一化 → 保持 P-52 原行为，打开页边注视图（0 写入）。
 *
 * 抽成独立函数是为了让单测直接断言两条分支，不必在 Node 里伪造整个 Modal/DOM。
 */
export type PdfAnnotCommandRoute = "modal" | "margin";

export interface PdfAnnotCommandHooks {
  findSelection?: (app: App) => PdfSelection | null;
  /** 当前选区为空时读最近一次有效选区缓存（手机命令面板会清选区）。 */
  findCachedSelection?: (app: App) => PdfSelection | null;
  showModal?: (app: App, selection: PdfSelection) => void;
  openMargin?: (app: App, state?: Partial<MarginViewState>) => void;
  /** 「有选区但不在 PDF 文字层」的提示；缺省 `new Notice()`。 */
  notice?: (message: string) => void;
}

export function handlePdfAnnotCommand(app: App, hooks: PdfAnnotCommandHooks = {}): PdfAnnotCommandRoute {
  const find = hooks.findSelection ?? ((target: App) => findPdfSelection(target as unknown as PdfSelectionHost));
  const findCached =
    hooks.findCachedSelection ??
    ((target: App) => cachedPdfSelection(target as unknown as PdfSelectionHost));
  const selection = find(app) ?? findCached(app);
  if (selection !== null) {
    if (hooks.showModal !== undefined) {
      hooks.showModal(app, selection);
    } else {
      new PdfAnnotationModal(app, selection).open();
    }
    return "modal";
  }
  // A5：选了文字但归一到不了 PDF 文字层（例如在 Markdown 里选了一段）→ Notice + 0 写入；
  // 完全没选区时保持原行为静默打开页边注，不打扰。
  if (hasDomSelection()) {
    const message = t("features.pdf-annot.408f21f2");
    if (hooks.notice !== undefined) {
      hooks.notice(message);
    } else {
      new Notice(message);
    }
  }
  const activePdf = findActivePdfLeaf(app as unknown as PdfSelectionHost);
  const marginState = activePdf !== null ? { pdfPath: activePdf.pdfPath } : undefined;
  if (hooks.openMargin !== undefined) {
    hooks.openMargin(app, marginState);
  } else {
    void openMarginView(app, marginState);
  }
  return "margin";
}

/**
 * 装配：`flags.pdfAnnot=true` 才注册 `sunlight-pdf-margin` 视图 + `sunlight:open-pdf-annotations` 命令。
 * 判定复用 P-51 的 `attachPdfAnnot()`（视图 / 命令 / 设置段三处同一入口，C-03 §4.4）。
 */
export function attachPdfAnnotView(plugin: MarginPluginHost): MarginAttachment {
  const pdfHost: PdfAnnotHost = {
    settings: plugin.settings,
    // P-51 的 `PDF_ANNOT_COMMAND_ID` 自带 `sunlight:` 前缀，而平台注册时又会按插件 id 再加一次，
    // 实际会变成 `sunlight:sunlight:open-pdf-annotations`（命令面板里能看到）。装配层这里去掉
    // 自带前缀，得到契约想要的 `sunlight:open-pdf-annotations`；P-51 的常量与单测不动。
    addCommand:
      plugin.addCommand === undefined
        ? undefined
        : (command) =>
            plugin.addCommand?.({
              ...command,
              id: command.id.replace(/^sunlight:/, ""),
            }),
    registerView:
      plugin.registerView === undefined
        ? undefined
        : (type, create) => plugin.registerView?.(type, create as (leaf: WorkspaceLeaf) => ItemView),
    createView: (leaf) => new MarginView(leaf as WorkspaceLeaf, plugin),
    open: () => {
      handlePdfAnnotCommand(plugin.app);
    },
  };
  const attachment = attachPdfAnnot(pdfHost);
  let disposeSelectionCache: (() => void) | null = null;
  if (attachment.enabled) {
    // 手机命令面板打开时会清空 DOM 选区；缓存监听只在 flag 开启时安装（flag=false 零副作用）。
    disposeSelectionCache = installPdfSelectionCache(plugin.app as unknown as PdfSelectionHost);
    installMarginProbe(plugin.app);
  }
  return {
    ...attachment,
    detach: () => {
      disposeSelectionCache?.();
      disposeSelectionCache = null;
      clearPdfSelectionCache();
      detachMarginView(plugin.app);
      uninstallMarginProbe();
    },
  };
}

/** CDP/GUI 证据入口（GUI-BRIDGE 的一部分，不对外承诺）。 */
export interface MarginProbe {
  viewType: string;
  commandId: string;
  open: (state?: Partial<MarginViewState>) => Promise<boolean>;
  close: () => number;
  controls: () => MarginControls | null;
  diagnostics: () => Readonly<MarginCounters>;
  reset: () => void;
  /** QA 专用：清空最近选区缓存（用于验证「无缓存 → 原行为」）。 */
  clearSelectionCache: () => void;
  setViewport: (width: number, isMobile?: boolean) => boolean;
  setZoom: (zoom: number) => number;
  scrollToPage: (page: number) => boolean;
  clickIndex: (index: number) => boolean;
  state: () => MarginViewState | null;
  readAnnotations: (pdfPath?: string) => { total: number; invalid: number; missing_pdf: number; anns: number };
}

function installMarginProbe(app: App): void {
  const probe: MarginProbe = {
    viewType: MARGIN_VIEW_TYPE,
    commandId: "sunlight:open-pdf-annotations",
    open: async (state) => (await openMarginView(app, state)) !== null,
    close: () => detachMarginView(app),
    controls: () => getMarginView(app)?.controls() ?? null,
    diagnostics: () => marginDiagnostics(),
    reset: () => resetMarginDiagnostics(),
    clearSelectionCache: () => clearPdfSelectionCache(),
    setViewport: (width, isMobile) => {
      const controls = getMarginView(app)?.controls();
      if (controls === null || controls === undefined) {
        return false;
      }
      controls.setViewport(width, isMobile);
      return true;
    },
    setZoom: (zoom) => {
      const controls = getMarginView(app)?.controls();
      if (controls === null || controls === undefined) {
        return 0;
      }
      controls.setZoom(zoom);
      return controls.zoom();
    },
    scrollToPage: (page) => {
      const controls = getMarginView(app)?.controls();
      if (controls === null || controls === undefined) {
        return false;
      }
      controls.scrollToPage(page);
      return true;
    },
    clickIndex: (index) => {
      const controls = getMarginView(app)?.controls();
      if (controls === null || controls === undefined) {
        return false;
      }
      const note = controls.noteElements().find((element) => element.dataset["index"] === String(index));
      if (note === undefined) {
        return false;
      }
      note.click();
      return true;
    },
    state: () => getMarginView(app)?.getViewState() ?? null,
    readAnnotations: (pdfPath) => {
      const read = readVaultAnnotations(app, { pdfPath, pdfPaths: vaultPdfPaths(app) });
      return { total: read.total, invalid: read.invalid, missing_pdf: read.missing_pdf, anns: read.anns.length };
    },
  };
  (globalThis as Record<string, unknown>).__SL_MARGIN__ = probe;
}

function uninstallMarginProbe(): void {
  delete (globalThis as Record<string, unknown>).__SL_MARGIN__;
}

/** 门控读数（A6 of P-51 / OPEN-61 复验用）：`flags.pdfAnnot=false` 时三处调用数必须为 0。 */
export function pdfAnnotGateReport(settings: { flags?: Record<string, boolean> } | undefined): {
  enabled: boolean;
  viewType: string | null;
  commandId: string | null;
} {
  const enabled = pdfAnnotEnabled(settings);
  return {
    enabled,
    viewType: enabled ? MARGIN_VIEW_TYPE : null,
    commandId: enabled ? "sunlight:open-pdf-annotations" : null,
  };
}

/** 供 A1 的证据脚本直接复用纯函数解算（不依赖 DOM）。 */
export function previewScrollTarget(annotation: Pick<AnnotationFm, "page" | "rect">, zoom: number = 100): {
  page: number;
  scrollTop: number;
  tolerance: number;
  viewport_page: number;
} {
  const target = resolveScrollTarget(annotation, PAGE_HEIGHT_PX * (zoom / 100));
  return {
    page: target.page,
    scrollTop: target.scrollTop,
    tolerance: PAGE_TOLERANCE,
    viewport_page: topToPage(target.scrollTop, PAGE_HEIGHT_PX * (zoom / 100)),
  };
}

export type { AnchorScrollResult };
