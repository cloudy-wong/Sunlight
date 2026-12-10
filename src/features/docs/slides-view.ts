/**
 * P-48 · 幻灯片渲染（覆盖 F6/L3 A3、F6/L5 A1、F6/L6 A5）。
 *
 * 设计（卡面动作 2/3 + 深附录「虚拟分页」）：
 *  - 只挂载 `[current-1, current+1]`（夹在 1..total），同一时刻 `[data-slide]` 节点 ≤3；
 *  - 滚动容器用 `scroll-snap-type: y mandatory` + 100 个吸附锚（锚不是 `[data-slide]`），
 *    `scrollTop → page = round(scrollTop / H) + 1`，页高 = `container.clientHeight`；
 *    页面变化时只增删 1 页（O(1) DOM 操作，`mountSlideWindow` 的 added/removed 计数可证）；
 *  - 预热：`requestIdleCallback`（无此 API 退 `setTimeout(…, 200)`）逐页解析相邻页，
 *    单次空闲片预算 8ms，不抢首屏；
 *  - 键盘：`ArrowDown/PageDown/Space` 下一页、`ArrowUp/PageUp` 上一页、`Home` 第 1 页、
 *    `End` 第 100 页；触控：`touch-action: pan-y`，轻扫（≥44px、<300ms）翻一页，长按不翻页；
 *  - 状态：`getViewState()` 返回 `{file,page}`（纯函数、同输入逐字节相等），
 *    `setViewState()` 容忍缺字段/未知字段（C-02 §2 第 4/5 条），`onClose/onunload` 清 rAF 与监听。
 *
 * 纯函数与 DOM 分离：`slideWindow` / `pageForScroll` / `keyToPage` / `swipeTarget` /
 * `restoreViewState` 不碰 `obsidian`，单测（tests/unit/slides-virtual.spec.ts）直接调；
 * 视图类只做装配，DOM 渲染走 `mountSlideWindow`（单测用 `tests/mocks/obsidian.ts` 的 MockEl）。
 */
import { ItemView, type App, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { docsEnabled, parseDocStructure, parseFrontmatter, type SlideBlock } from "./doc-schema";
import { ScrollFrameCoalescer } from "../../core/view-kit/virtual-list";
import { checklistFilesForDeck, openPublishChecklist } from "./publish-checklist";
import { t } from "../../core/i18n/index";
import { pickMarkdownFile } from "../../ui/file-picker";
import { mountViewHeader } from "../../ui/view-header";

export const SLIDES_VIEW_TYPE = "sunlight-slides";
export const SLIDES_COMMAND_ID = "open-slides";
export const SLIDES_COMMAND_NAME = t("features.docs.e1325b8b");
/** 同时挂载的页数上界（卡面 A2：`[data-slide]` ≤3）。 */
export const SLIDES_MAX_MOUNTED = 3 as const;
/** 触控轻扫判据：位移 ≥44px、时长 <300ms（长按不翻页）。 */
export const SLIDES_SWIPE_PX = 44 as const;
export const SLIDES_LONG_PRESS_MS = 300 as const;
/** 单页段落上界：8000 字页的 DOM 节点 ≤120（section + h2 + ≤40 段 + 截断提示）。 */
export const SLIDE_PARAGRAPH_LIMIT = 40 as const;
/** 空闲预热单帧预算（8ms）。 */
export const SLIDE_IDLE_BUDGET_MS = 8 as const;
export const SLIDES_EMPTY_TEXT = t("features.docs.007ace05");

/* ------------------------------------------------------------------------- */
/* 视图状态（纯函数）                                                         */
/* ------------------------------------------------------------------------- */

export interface SlidesState {
  /** 库内相对路径；空串表示未绑定文件（打开时取活动笔记）。 */
  file: string;
  /** 1-based 页码。 */
  page: number;
}

export function defaultSlidesState(file = ""): SlidesState {
  return { file, page: 1 };
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.floor(value);
  return rounded >= 1 ? rounded : fallback;
}

/**
 * 卡面接口契约 `restoreViewState(state): {page}`：只回页号、容忍任意输入。
 * 缺字段/坏值 → 1；小数向下取整；负数/0 → 1（越界上界由视图按 total 夹）。
 */
export function restoreViewState(state: unknown): { page: number } {
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    return { page: 1 };
  }
  return { page: positiveInt((state as Record<string, unknown>)["page"], 1) };
}

/** 完整状态反序列化：`file` 只接受字符串（缺省空串），未知字段丢弃。 */
export function parseSlidesState(raw: unknown): SlidesState {
  const page = restoreViewState(raw).page;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { file: "", page };
  }
  const file = (raw as Record<string, unknown>)["file"];
  return { file: typeof file === "string" ? file : "", page };
}

/** getViewState 的序列化：深拷贝 + 归一，两次调用逐字节相等（C-02 §2 第 4 条）。 */
export function serializeSlidesState(state: SlidesState): SlidesState {
  return { file: typeof state.file === "string" ? state.file : "", page: positiveInt(state.page, 1) };
}

/* ------------------------------------------------------------------------- */
/* 虚拟分页几何（纯函数）                                                     */
/* ------------------------------------------------------------------------- */

export interface SlideWindowRange {
  /** 第一个挂载页（1-based，含）。 */
  start: number;
  /** 最后一个挂载页（1-based，含）。 */
  end: number;
  /** 挂载页数 = end − start + 1，恒 ≤3。 */
  count: number;
}

function clampPage(page: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(Math.max(1, Math.floor(page)), total);
}

/**
 * 挂载窗口 `[current-1, current+1]` 与 `1..total` 求交：
 * 第 1 页 → 1..2、中间页 → ±1、末页 → total-1..total；恒 ≤3。
 */
export function slideWindow(current: number, total: number): SlideWindowRange {
  const pages = Math.max(0, Math.floor(total));
  if (pages === 0) {
    return { start: 0, end: 0, count: 0 };
  }
  const page = clampPage(Number.isFinite(current) ? current : 1, pages);
  // [current-1, current+1] 与 1..total 求交（首页 2 页、中间页 3 页、末页 2 页）。
  const start = Math.max(1, page - 1);
  const end = Math.min(pages, page + 1);
  return { start, end, count: end - start + 1 };
}

/** `scrollTop → page`：卡面 `page = round(scrollTop / H)`（1-based），越界夹到 1..total。 */
export function pageForScroll(scrollTop: number, pageHeight: number, total: number): number {
  const pages = Math.max(0, Math.floor(total));
  if (pages === 0) {
    return 0;
  }
  if (!Number.isFinite(scrollTop) || !Number.isFinite(pageHeight) || pageHeight <= 0) {
    return 1;
  }
  return clampPage(Math.round(Math.max(0, scrollTop) / pageHeight) + 1, pages);
}

/** 键盘按键 → 目标页；不处理的键返回当前页（`keyHandled` 为 false）。 */
export function keyToPage(key: string, current: number, total: number): number {
  const pages = Math.max(0, Math.floor(total));
  if (pages === 0) {
    return 0;
  }
  const page = clampPage(current, pages);
  switch (key) {
    case "ArrowDown":
    case "PageDown":
    case " ":
    case "Space":
      return clampPage(page + 1, pages);
    case "ArrowUp":
    case "PageUp":
      return clampPage(page - 1, pages);
    case "Home":
      return 1;
    case "End":
      return pages;
    default:
      return page;
  }
}

/** 只有翻页键会被 `preventDefault`（避免 Space 同时滚动页面翻两页）。 */
export function keyHandled(key: string): boolean {
  return (
    key === "ArrowDown" ||
    key === "PageDown" ||
    key === " " ||
    key === "Space" ||
    key === "ArrowUp" ||
    key === "PageUp" ||
    key === "Home" ||
    key === "End"
  );
}

/**
 * 触控判定：竖向位移 ≥44px 且是主方向、时长 <300ms → ±1 页；
 * 长按（≥300ms）/ 横向轻扫 / 位移不足 → 不翻页（返回当前页）。
 */
export function swipeTarget(
  dx: number,
  dy: number,
  durationMs: number,
  current: number,
  total: number,
): number {
  const pages = Math.max(0, Math.floor(total));
  if (pages === 0) {
    return 0;
  }
  const page = clampPage(current, pages);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(durationMs)) {
    return page;
  }
  if (durationMs >= SLIDES_LONG_PRESS_MS) {
    return page;
  }
  if (Math.abs(dy) < SLIDES_SWIPE_PX || Math.abs(dy) <= Math.abs(dx)) {
    return page;
  }
  return clampPage(page + (dy < 0 ? 1 : -1), pages);
}

/* ------------------------------------------------------------------------- */
/* 页内容（纯函数）                                                           */
/* ------------------------------------------------------------------------- */

export interface SlidePage {
  index: number;
  heading: string;
  paragraphs: string[];
  /** 原文行数（证据用）。 */
  lines: number;
}

const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;

/** frontmatter 结束行（0-based，含结束行）；无 frontmatter 返回 -1。 */
export function frontmatterEndLine(text: string): number {
  const lines = text.split(/\r?\n/);
  if ((lines[0] ?? "").replace(/^\uFEFF/, "").trim() !== "---") {
    return -1;
  }
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "").trim() === "---") {
      return index;
    }
  }
  return -1;
}

/**
 * 取一页的标题 + 段落：跳过 frontmatter 行；连续非空行合成一段；段落数 ≤40，
 * 超出加一条截断提示（保证 8000 字页 DOM ≤120 节点）。
 */
export function slidePageFromBlock(text: string, block: SlideBlock): SlidePage {
  const lines = text.split(/\r?\n/);
  const fmEnd = frontmatterEndLine(text);
  const from = Math.max(block.fromLine, fmEnd + 1);
  const to = Math.min(block.toLine, lines.length - 1);
  let heading = "";
  const paragraphs: string[] = [];
  let group: string[] = [];
  const flush = (): void => {
    if (group.length > 0) {
      paragraphs.push(group.join(" "));
      group = [];
    }
  };
  for (let index = from; index <= to; index += 1) {
    const raw = lines[index] ?? "";
    const line = index === 0 ? raw.replace(/^\uFEFF/, "") : raw;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      flush();
      continue;
    }
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch !== null) {
      flush();
      if (heading.length === 0) {
        heading = (headingMatch[2] ?? "").trim();
      } else {
        paragraphs.push((headingMatch[2] ?? "").trim());
      }
      continue;
    }
    group.push(trimmed);
  }
  flush();
  let truncated = false;
  if (paragraphs.length > SLIDE_PARAGRAPH_LIMIT) {
    paragraphs.length = SLIDE_PARAGRAPH_LIMIT;
    truncated = true;
  }
  if (truncated) {
    paragraphs.push("……（本页内容超出单页预算，已截断）");
  }
  return { index: block.index, heading, paragraphs, lines: Math.max(0, to - from + 1) };
}

/** 整篇按分页块切片（仅测试/证据用；视图按需逐页解析）。 */
export function extractSlidePages(text: string, slides: readonly SlideBlock[]): SlidePage[] {
  return slides.map((block) => slidePageFromBlock(text, block));
}

/* ------------------------------------------------------------------------- */
/* DOM 渲染（纯函数式，宿主只要求 Obsidian 的 createEl 子集）                 */
/* ------------------------------------------------------------------------- */

export function countDescendants(element: HTMLElement): number {
  let count = 0;
  for (let index = 0; index < element.children.length; index += 1) {
    const child = element.children[index] as HTMLElement | undefined;
    if (child !== undefined) {
      count += 1 + countDescendants(child);
    }
  }
  return count;
}

export interface SlideMountStats {
  mounted: number;
  added: number;
  removed: number;
  kept: number;
  /** 本窗口内 `[data-slide]` 页元素的节点总数（含自身）。 */
  nodes: number;
}

/** 建一个 `[data-slide]` 页元素：禁止 innerHTML → 一律 `createEl` + `text`（边界表第 3 行）。 */
export function buildSlideElement(
  track: HTMLElement,
  page: SlidePage,
  pageHeight: number,
): HTMLElement {
  const section = track.createEl("section", {
    cls: "sl-slide",
    attr: {
      "data-slide": String(page.index),
      "data-slide-index": String(page.index),
      "aria-label": t("features.docs.873fc26d", { v0: page.index }),
    },
  });
  section.style.position = "absolute";
  section.style.left = "0";
  section.style.right = "0";
  section.style.height = `${pageHeight}px`;
  section.style.top = `${(page.index - 1) * pageHeight}px`;
  section.style.boxSizing = "border-box";
  section.style.overflow = "hidden";
  if (page.heading.length > 0) {
    section.createEl("h2", { cls: "sl-slide-heading", text: page.heading });
  }
  for (const paragraph of page.paragraphs) {
    section.createEl("p", { cls: "sl-slide-text", text: paragraph });
  }
  return section;
}

/**
 * 差异挂载：只增删窗口差集（页变化 1 页时 added+removed 各 ≤1，O(1) DOM 操作）。
 * `mounted` 由调用方持有，键 = 1-based 页码；窗口外元素 `remove()`。
 */
export function mountSlideWindow(
  track: HTMLElement,
  range: SlideWindowRange,
  getPage: (index: number) => SlidePage,
  mounted: Map<number, HTMLElement>,
  pageHeight: number,
): SlideMountStats {
  let added = 0;
  let removed = 0;
  let kept = 0;
  for (const [index, element] of [...mounted]) {
    if (index < range.start || index > range.end) {
      element.remove();
      mounted.delete(index);
      removed += 1;
    }
  }
  for (let index = range.start; index <= range.end; index += 1) {
    if (mounted.has(index)) {
      kept += 1;
      continue;
    }
    const element = buildSlideElement(track, getPage(index), pageHeight);
    mounted.set(index, element);
    added += 1;
  }
  let nodes = 0;
  for (const element of mounted.values()) {
    nodes += 1 + countDescendants(element);
  }
  return { mounted: mounted.size, added, removed, kept, nodes };
}

/* ------------------------------------------------------------------------- */
/* 视图                                                                       */
/* ------------------------------------------------------------------------- */

export interface SlidesOpenRecord {
  at: string;
  file: string;
  page: number;
  total: number;
  /** onOpen 开始 → 第一页挂载完成（首屏可见）。 */
  firstFrameMs: number;
  /** onOpen 开始 → 目标页恢复完成。 */
  restoreMs: number;
  /** 打开动作（setViewState）总耗时；由 openSlides 回填。 */
  openTotalMs: number;
  mounted: number;
  deckNodes: number;
}

interface SlidesViewInternals {
  getDiagnostics(): SlidesDiagnostics;
  goToPage(page: number): void;
  getViewState(): SlidesState;
  setViewState(state: unknown): Promise<void>;
  getState(): Record<string, unknown>;
  setState(state: unknown, result: ViewStateResult): Promise<void>;
  onClose(): Promise<void>;
  onunload(): void;
}

export interface SlidesDiagnostics {
  page: number;
  total: number;
  mounted: number;
  nodes: number;
  indicator: string;
  file: string;
  firstFrameMs: number;
  restoreMs: number;
  deckNodes: number;
}

let lastOpen: SlidesOpenRecord | null = null;
/** 本次 `openSlides` 的总耗时（onOpen 可能早于 setViewState 返回，先记下再回填）。 */
let pendingOpenTotalMs: number | null = null;
/** 会话内「最后打开的课件」：没给文件、活动笔记也不是 md 时用它，避免空白视图。 */
let lastDeckFile = "";
/** 会话内「每个文件最后停留页」：关闭视图再打开时恢复（A6）。 */
const lastPageByFile = new Map<string, number>();

export function getLastSlidesOpen(): SlidesOpenRecord | null {
  return lastOpen === null ? null : { ...lastOpen };
}

export function slidesLastPage(file: string): number | undefined {
  return lastPageByFile.get(file);
}

/** 主动打开幻灯片视图：file 缺省取活动笔记；page 缺省取会话内该文件最后停留页。 */
export async function openSlides(app: App, file?: string, page?: number): Promise<void> {
  const resolvedFile = file ?? app.workspace.getActiveFile()?.path ?? "";
  const restored = page ?? (resolvedFile.length > 0 ? lastPageByFile.get(resolvedFile) : undefined) ?? 1;
  const started = performance.now();
  pendingOpenTotalMs = null;
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({
    type: SLIDES_VIEW_TYPE,
    active: true,
    state: { file: resolvedFile, page: restored },
  });
  // 证据/命令入口都要保证新 leaf 真的在前台（否则截图/命中区量到的是别的 tab）。
  try {
    app.workspace.setActiveLeaf(leaf, { focus: true });
  } catch {
    // 老版本平台没有对象签名时忽略：setViewState({active:true}) 已尽力。
  }
  const total = Math.round((performance.now() - started) * 100) / 100;
  pendingOpenTotalMs = total;
  if (lastOpen !== null) {
    lastOpen = { ...lastOpen, openTotalMs: total };
  }
}

export function detachSlides(app: App): void {
  app.workspace.detachLeavesOfType(SLIDES_VIEW_TYPE);
}

/** GUI/证据入口：找开着的幻灯片视图，读一次诊断（不改状态）。 */
export function inspectSlides(app: App): SlidesDiagnostics | null {
  for (const leaf of app.workspace.getLeavesOfType(SLIDES_VIEW_TYPE)) {
    const view = leaf.view as unknown as Partial<SlidesViewInternals>;
    if (typeof view.getDiagnostics === "function") {
      return view.getDiagnostics();
    }
  }
  return null;
}

/** GUI/证据入口：对开着的幻灯片视图翻页（走与键盘同一条 `goToPage`）。 */
export function setSlidesPage(app: App, page: number): boolean {
  for (const leaf of app.workspace.getLeavesOfType(SLIDES_VIEW_TYPE)) {
    const view = leaf.view as unknown as Partial<SlidesViewInternals>;
    if (typeof view.goToPage === "function") {
      view.goToPage(page);
      return true;
    }
  }
  return false;
}

/** GUI/证据入口：读开着的幻灯片视图的 `getViewState()`（C-02 纯函数口径）。 */
export function slidesViewState(app: App): SlidesState | null {
  for (const leaf of app.workspace.getLeavesOfType(SLIDES_VIEW_TYPE)) {
    const view = leaf.view as unknown as Partial<SlidesViewInternals>;
    if (typeof view.getViewState === "function") {
      return view.getViewState();
    }
  }
  return null;
}

export class SlidesView extends ItemView {
  private state: SlidesState = defaultSlidesState();
  private text = "";
  private slides: SlideBlock[] = [];
  private pageCache = new Map<number, SlidePage>();
  private mounted = new Map<number, HTMLElement>();
  private scrollEl: HTMLElement | null = null;
  private trackEl: HTMLElement | null = null;
  private indicatorEl: HTMLElement | null = null;
  private rootEl: HTMLElement | null = null;
  private coalescer: ScrollFrameCoalescer | null = null;
  private idleHandle: number | null = null;
  private idleMode: "idle" | "timeout" | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pageHeight = 600;
  private firstFrameMs = 0;
  private restoreMs = 0;
  private touchStart: { x: number; y: number; at: number } | null = null;
  private closed = false;
  private rendering = false;
  private openStartedAt = 0;
  private emptyEl: HTMLElement | null = null;
  private loadedFile = "";

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  override getViewType(): string {
    return SLIDES_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "幻灯片";
  }

  override getIcon(): string {
    return "gallery-horizontal";
  }

  /** C-02 §2 第 2 条：onload 只保留声明，不建 DOM、不读盘。 */
  override onload(): void {
    // 无需提前注册的事件；保留覆写对齐生命周期口径。
  }

  override async onOpen(): Promise<void> {
    this.closed = false;
    const started = performance.now();
    this.openStartedAt = started;
    // 平台可能已用 setState 注入持久化状态（workspace.json）；这里只补默认，不覆盖。
    this.state = parseSlidesState(this.state);
    this.contentEl.empty();

    const root = this.contentEl.createDiv({ cls: "sl-slides" });
    root.style.position = "relative";
    root.style.height = "100%";
    root.style.maxWidth = "100%";
    root.style.minWidth = "0";
    root.style.overflow = "hidden";
    this.rootEl = root;

    mountViewHeader(root, t("features.docs.6a640a8b"));
    const scroll = root.createDiv({ cls: "sl-slides-scroll" });
    scroll.style.position = "relative";
    // R2-V9：页头占一行，舞台按剩余高度铺开（不再写死 100%）
    scroll.style.height = "auto";
    scroll.style.flex = "1 1 auto";
    scroll.style.maxWidth = "100%";
    scroll.style.overflowY = "auto";
    scroll.style.overflowX = "hidden";
    scroll.style.scrollSnapType = "y mandatory";
    scroll.style.touchAction = "pan-y";
    scroll.setAttr("tabindex", "0");
    scroll.setAttr("data-slides-scroll", "1");
    this.scrollEl = scroll;

    const track = scroll.createDiv({ cls: "sl-slides-track" });
    track.style.position = "relative";
    track.style.width = "100%";
    this.trackEl = track;

    const indicator = root.createDiv({ cls: "sl-slides-page", text: "0 / 0" });
    indicator.setAttr("data-slide-page", "1");
    this.indicatorEl = indicator;

    const prev = root.createEl("button", {
      cls: "sl-slides-nav sl-slides-prev",
      text: t("features.docs.b41561d8"),
      attr: { "data-slide-prev": "1", "aria-label": t("features.docs.b41561d8") },
    });
    const next = root.createEl("button", {
      cls: "sl-slides-nav sl-slides-next",
      text: t("features.docs.67a246a3"),
      attr: { "data-slide-next": "1", "aria-label": t("features.docs.67a246a3") },
    });
    for (const button of [prev, next]) {
      button.style.minWidth = "var(--sl-row-h-touch)";
      button.style.minHeight = "var(--sl-row-h-touch)";
      button.style.width = "var(--sl-row-h-touch)";
      button.style.height = "var(--sl-row-h-touch)";
      button.style.touchAction = "manipulation";
    }
    // 人机交接 ②：发布清单按钮 → 12 行清单（第 9 项 blocked-paid，零网络）。
    const checklistButton = root.createEl("button", {
      cls: "sl-slides-checklist",
      text: t("features.docs.7c26bb30"),
      attr: { "data-publish-checklist": "1", "aria-label": t("features.docs.2f54eee8") },
    });
    checklistButton.style.minWidth = "var(--sl-row-h-touch)";
    checklistButton.style.minHeight = "var(--sl-row-h-touch)";
    checklistButton.addEventListener("click", () => {
      openPublishChecklist(this.app, {
        files: checklistFilesForDeck(this.state.file),
        version: "0.1.0",
        subscribed: false,
      });
    });

    this.attachEvents(prev, next);
    this.observeResize();
    await this.renderDeck(started);
  }

  /**
   * 读文件 → 建吸附锚 → 挂 3 页 → 去目标页。`setViewState` 发现文件变了会重进这里
   * （平台先 onOpen 后 setState 时，首帧可能用的是活动笔记，必须按新状态重载）。
   */
  private async renderDeck(openedAt: number, depth = 0): Promise<void> {
    if (this.trackEl === null || this.rootEl === null) {
      return;
    }
    this.rendering = true;
    try {
      this.emptyEl?.remove();
      this.emptyEl = null;
      this.mounted.clear();
      this.pageCache.clear();
      this.slides = [];
      this.text = "";
      this.trackEl.empty();
      this.trackEl.style.height = "0";

      const loaded = await this.loadDeck();
      if (!loaded.ok) {
        this.showEmpty(`${loaded.code}：${loaded.message}`);
        this.firstFrameMs = performance.now() - openedAt;
        this.restoreMs = performance.now() - (this.openStartedAt || openedAt);
        this.finishOpen(0);
        return;
      }
      if (this.slides.length === 0) {
        this.showEmpty(SLIDES_EMPTY_TEXT, this.loadedFile === "");
        this.updateIndicator(0);
        this.firstFrameMs = performance.now() - openedAt;
        this.restoreMs = performance.now() - (this.openStartedAt || openedAt);
        this.finishOpen(0);
        return;
      }

      this.pageHeight = this.measurePageHeight();
      this.trackEl.style.height = `${this.slides.length * this.pageHeight}px`;
      for (let index = 1; index <= this.slides.length; index += 1) {
        const spacer = this.trackEl.createDiv({ cls: "sl-slide-snap" });
        spacer.style.height = `${this.pageHeight}px`;
        spacer.style.scrollSnapAlign = "start";
        spacer.style.width = "100%";
        spacer.setAttr("data-slide-snap", String(index));
      }
      this.mountWindow(this.state.page);
      this.firstFrameMs = performance.now() - openedAt;
      this.goToPage(this.state.page);
      this.schedulePrewarm();
    } finally {
      this.rendering = false;
    }
    // 读盘期间平台把状态换成了另一个文件（先 onOpen 后 setState）：按新状态重载一次。
    if (this.loadedFile !== this.state.file && depth < 2) {
      await this.renderDeck(openedAt, depth + 1);
      return;
    }
    // 最后一次渲染完成才记录（平台可能在 onOpen 之后才 setState 注入 lecture-100）。
    this.restoreMs = performance.now() - (this.openStartedAt || openedAt);
    this.finishOpen(this.slides.length);
  }

  private showEmpty(text: string, pick = false): void {
    if (this.rootEl === null) {
      return;
    }
    this.emptyEl?.remove();
    this.emptyEl = this.rootEl.createEl("p", { cls: "sl-slides-empty", text });
    if (pick) {
      const button = this.rootEl.createEl("button", {
        cls: "sl-slides-pick",
        text: t("features.life-os.21a6f5a8"),
      });
      button.setAttribute("data-slides-pick", "1");
      button.addEventListener("click", () => {
        pickMarkdownFile(this.app, t("features.life-os.21a6f5a8"), (file) => {
          this.state = { ...this.state, file: file.path, page: 1 };
          void this.renderDeck(performance.now());
        });
      });
    }
    this.updateIndicator(0);
  }

  override async onClose(): Promise<void> {
    this.cleanup();
  }

  override onunload(): void {
    this.cleanup();
  }

  /** C-02 §2 第 4 条：纯函数、深拷贝、同输入两次逐字节相等。 */
  getViewState(): SlidesState {
    return serializeSlidesState(this.state);
  }

  /** C-02 §2 第 5 条：缺字段补默认 / 未知字段丢弃 / 坏页号回 1；文件变了就重载 deck。 */
  async setViewState(next: unknown): Promise<void> {
    const parsed = parseSlidesState(next);
    const fileChanged = parsed.file !== this.state.file;
    this.state = parsed;
    if (this.scrollEl === null || this.rendering) {
      // onOpen 还没建 DOM / 正在渲染：状态已写入，renderDeck 会用最新 state.page。
      return;
    }
    if (fileChanged) {
      await this.renderDeck(this.openStartedAt ?? performance.now());
      return;
    }
    if (this.slides.length > 0) {
      this.goToPage(parsed.page);
    }
  }

  /** 平台持久化（workspace.json 的 leaf.state）→ 与 getViewState 同源。 */
  override getState(): Record<string, unknown> {
    return { ...serializeSlidesState(this.state) };
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    await this.setViewState(state);
  }

  goToPage(page: number): void {
    const total = this.slides.length;
    if (total === 0) {
      return;
    }
    const target = Math.min(Math.max(1, Math.floor(page)), total);
    this.state = { ...this.state, page: target };
    if (this.state.file.length > 0) {
      lastPageByFile.set(this.state.file, target);
    }
    if (this.scrollEl !== null) {
      this.scrollEl.scrollTop = (target - 1) * this.pageHeight;
    }
    this.mountWindow(target);
    this.updateIndicator(target);
    this.schedulePrewarm();
  }

  getDiagnostics(): SlidesDiagnostics {
    let mountedNodes = 0;
    for (const element of this.mounted.values()) {
      mountedNodes += 1 + countDescendants(element);
    }
    return {
      page: this.state.page,
      total: this.slides.length,
      mounted: this.mounted.size,
      nodes: mountedNodes,
      indicator: this.indicatorEl?.textContent ?? "",
      file: this.state.file,
      firstFrameMs: Math.round(this.firstFrameMs * 100) / 100,
      restoreMs: Math.round(this.restoreMs * 100) / 100,
      deckNodes: this.deckNodeCount(),
    };
  }

  /* ------------------------------------------------------------------ */

  private async loadDeck(): Promise<
    { ok: true } | { ok: false; code: "D001" | "D004"; message: string }
  > {
    const activePath = this.app.workspace.getActiveFile()?.path ?? "";
    const path = this.state.file.length > 0 ? this.state.file : activePath.length > 0 ? activePath : lastDeckFile;
    if (path.length === 0) {
      this.loadedFile = "";
      return { ok: true };
    }
    this.loadedFile = path;
    lastDeckFile = path;
    this.state = { ...this.state, file: path };
    const file = this.app.vault.getAbstractFileByPath(path) as TFile | null;
    if (file === null) {
      return { ok: true };
    }
    this.text = await this.app.vault.read(file);
    const frontmatter = parseFrontmatter(this.text);
    const bodyText = this.bodyAfterFrontmatter(this.text);
    if (bodyText.trim().length === 0) {
      // 边界表第 2 行：只有 frontmatter 的文档 → 空态「0 页」。
      this.slides = [];
      return { ok: true };
    }
    const parsed = parseDocStructure(this.text, frontmatter);
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        message: parsed.code === "D001" ? "章节结构不合法（一级标题须恰好 1 个）" : "export_format 只接受 1",
      };
    }
    if (frontmatter["slides"] !== true) {
      return { ok: false, code: "D001", message: "该文档没有 slides: true，无法进入幻灯片模式" };
    }
    this.slides = parsed.doc.slides;
    return { ok: true };
  }

  private bodyAfterFrontmatter(text: string): string {
    const fmEnd = frontmatterEndLine(text);
    if (fmEnd < 0) {
      return text;
    }
    return text.split(/\r?\n/).slice(fmEnd + 1).join("\n");
  }

  private measurePageHeight(): number {
    const measured = this.scrollEl?.clientHeight ?? 0;
    return measured > 0 ? Math.round(measured) : 600;
  }

  private pageAt(index: number): SlidePage {
    const cached = this.pageCache.get(index);
    if (cached !== undefined) {
      return cached;
    }
    const block = this.slides[index - 1] ?? { index, fromLine: 0, toLine: 0 };
    const page = slidePageFromBlock(this.text, { ...block, index });
    this.pageCache.set(index, page);
    return page;
  }

  private mountWindow(page: number): void {
    if (this.trackEl === null) {
      return;
    }
    const range = slideWindow(page, this.slides.length);
    mountSlideWindow(this.trackEl, range, (index) => this.pageAt(index), this.mounted, this.pageHeight);
  }

  private updateIndicator(page: number): void {
    if (this.indicatorEl === null) {
      return;
    }
    const total = this.slides.length;
    this.indicatorEl.setText(`${page} / ${total}`);
    this.indicatorEl.setAttr("data-slide-page", String(page));
  }

  private attachEvents(prev: HTMLElement, next: HTMLElement): void {
    const scroll = this.scrollEl;
    if (scroll === null) {
      return;
    }
    const scheduler = {
      request: (handler: () => void): number => window.requestAnimationFrame(handler),
      cancel: (handle: number): void => window.cancelAnimationFrame(handle),
    };
    this.coalescer = new ScrollFrameCoalescer((scrollTop) => {
      const page = pageForScroll(scrollTop, this.pageHeight, this.slides.length);
      if (page > 0 && page !== this.state.page) {
        this.state = { ...this.state, page };
        if (this.state.file.length > 0) {
          lastPageByFile.set(this.state.file, page);
        }
        this.mountWindow(page);
        this.updateIndicator(page);
        this.schedulePrewarm();
      }
    }, scheduler);
    scroll.addEventListener("scroll", this.onScroll, { passive: true });
    scroll.addEventListener("keydown", this.onKeyDown);
    scroll.addEventListener("touchstart", this.onTouchStart, { passive: true });
    scroll.addEventListener("touchend", this.onTouchEnd, { passive: false });
    prev.addEventListener("click", this.onPrevClick);
    next.addEventListener("click", this.onNextClick);
  }

  private readonly onScroll = (): void => {
    this.coalescer?.push(this.scrollEl?.scrollTop ?? 0);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!keyHandled(event.key)) {
      return;
    }
    event.preventDefault();
    this.goToPage(keyToPage(event.key, this.state.page, this.slides.length));
  };

  private readonly onTouchStart = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (touch === undefined) {
      return;
    }
    this.touchStart = { x: touch.clientX, y: touch.clientY, at: performance.now() };
  };

  private readonly onTouchEnd = (event: TouchEvent): void => {
    const start = this.touchStart;
    this.touchStart = null;
    if (start === null) {
      return;
    }
    const touch = event.changedTouches[0];
    if (touch === undefined) {
      return;
    }
    const target = swipeTarget(
      touch.clientX - start.x,
      touch.clientY - start.y,
      performance.now() - start.at,
      this.state.page,
      this.slides.length,
    );
    if (target !== this.state.page) {
      event.preventDefault();
      this.goToPage(target);
    }
  };

  private readonly onPrevClick = (): void => {
    this.goToPage(this.state.page - 1);
  };

  private readonly onNextClick = (): void => {
    this.goToPage(this.state.page + 1);
  };

  private readonly handleResize = (): void => {
    if (this.scrollEl === null || this.trackEl === null || this.slides.length === 0) {
      return;
    }
    const height = this.measurePageHeight();
    if (height === this.pageHeight) {
      return;
    }
    this.pageHeight = height;
    this.trackEl.style.height = `${this.slides.length * this.pageHeight}px`;
    const spacers = this.trackEl.querySelectorAll("[data-slide-snap]");
    for (let index = 0; index < spacers.length; index += 1) {
      const spacer = spacers[index] as HTMLElement | undefined;
      if (spacer !== undefined) {
        spacer.style.height = `${this.pageHeight}px`;
      }
    }
    for (const [index, element] of this.mounted) {
      element.style.height = `${this.pageHeight}px`;
      element.style.top = `${(index - 1) * this.pageHeight}px`;
    }
    this.goToPage(this.state.page);
  };

  private observeResize(): void {
    if (typeof ResizeObserver === "undefined" || this.scrollEl === null) {
      return;
    }
    this.resizeObserver = new ResizeObserver(this.handleResize);
    this.resizeObserver.observe(this.scrollEl);
  }

  /**
   * 空闲预热：`requestIdleCallback` 逐页解析相邻页（+1、+2），单帧预算 8ms；
   * 无该 API 时退 `setTimeout(…, 200)`（卡面动作 2 的降级口径）。
   */
  private schedulePrewarm(): void {
    if (this.closed || this.slides.length === 0 || this.idleHandle !== null) {
      return;
    }
    const run = (): void => {
      this.idleHandle = null;
      this.idleMode = null;
      if (this.closed) {
        return;
      }
      const started = performance.now();
      for (let page = this.state.page + 1; page <= this.state.page + 2 && page <= this.slides.length; page += 1) {
        if (!this.pageCache.has(page)) {
          this.pageAt(page);
        }
        if (performance.now() - started > SLIDE_IDLE_BUDGET_MS) {
          break;
        }
      }
    };
    const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback;
    if (typeof idle === "function") {
      this.idleMode = "idle";
      this.idleHandle = idle(run, { timeout: 500 });
    } else {
      this.idleMode = "timeout";
      this.idleHandle = window.setTimeout(run, 200);
    }
  }

  private cancelPrewarm(): void {
    if (this.idleHandle === null) {
      return;
    }
    if (this.idleMode === "idle") {
      const cancel = (window as unknown as { cancelIdleCallback?: (handle: number) => void }).cancelIdleCallback;
      cancel?.(this.idleHandle);
    } else {
      window.clearTimeout(this.idleHandle);
    }
    this.idleHandle = null;
    this.idleMode = null;
  }

  private deckNodeCount(): number {
    if (this.rootEl === null) {
      return 0;
    }
    return 1 + countDescendants(this.rootEl);
  }

  private finishOpen(total: number): void {
    lastOpen = {
      at: new Date().toISOString(),
      file: this.state.file,
      page: this.state.page,
      total,
      firstFrameMs: Math.round(this.firstFrameMs * 100) / 100,
      restoreMs: Math.round(this.restoreMs * 100) / 100,
      openTotalMs: pendingOpenTotalMs ?? 0,
      mounted: this.mounted.size,
      deckNodes: this.deckNodeCount(),
    };
  }

  private cleanup(): void {
    this.closed = true;
    this.cancelPrewarm();
    this.coalescer?.dispose();
    this.coalescer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    const scroll = this.scrollEl;
    if (scroll !== null) {
      scroll.removeEventListener("scroll", this.onScroll);
      scroll.removeEventListener("keydown", this.onKeyDown);
      scroll.removeEventListener("touchstart", this.onTouchStart);
      scroll.removeEventListener("touchend", this.onTouchEnd);
    }
    this.mounted.clear();
    this.pageCache.clear();
    this.contentEl.empty();
    this.rootEl = null;
    this.scrollEl = null;
    this.trackEl = null;
    this.indicatorEl = null;
    this.emptyEl = null;
    this.loadedFile = "";
    this.rendering = false;
    this.touchStart = null;
  }
}

/** 命令回调：打开当前活动笔记的幻灯片；`flags.docs=false` 时命令不会被注册（防御一次）。 */
export async function openSlidesForActiveFile(app: App, settings: { flags?: Record<string, boolean> } | null | undefined): Promise<void> {
  if (!docsEnabled(settings)) {
    return;
  }
  await openSlides(app);
}
