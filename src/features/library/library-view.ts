/**
 * P-20 / P-29 · `sunlight-library` 收藏库视图。
 *
 * P-20：`metadataCache` 里 `type: library` 的 frontmatter → `buildLibraryRows` 归一 →
 * `sortLibrary`（`rating desc` + `status != done`）→ `renderLibrary` 只挂窗口行。
 * P-29：窄屏（≤600px 或 `Platform.isMobile`）改用 `mobile-list.ts` 单列 56px 行 + 44px 星标；
 * 顶部加「筛选」入口，底部 `filter-sheet.ts` 面板；筛选状态进 `getViewState()/setViewState()`。
 *
 * 为什么视图代码/pieces 不在 `main.ts`：`main.ts` 是 ≤120 行的装配层，业务全在 `features/`；
 * `attachLibraryView(plugin)` 是 main.ts 唯一入口（与 P-15 的 `attachTaskTable` 同口径）。
 * 新增 viewType 的契约同步（C-02 §1 / D1 §6 / INDEX）由 waiver OPEN-20 记为契约 v1.1 待办。
 */
import { ItemView, Platform, type App, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import {
  DEFAULT_ROW_HEIGHT,
  ScrollFrameCoalescer,
  type MountedRow,
  type RowMount,
} from "../../core/view-kit/virtual-list";
import { loadDeferredLeaf } from "../../core/view-kit/workbench";
import { mediaKindGroup, type LibraryFields } from "./schema";
import { buildLibraryRows, computeSortKey, sortLibrary, type LibraryFilter, type LibraryRow } from "./sort-filter";
import { renderLibrary } from "./view";
import {
  buildFilterSheet,
  filterChipLabel,
  filterStateToFilters,
  libraryFilterOf,
  normalizeFilterState,
  type FilterSheetHandle,
  type FilterState,
} from "./filter-sheet";
import {
  MOBILE_ROW_HEIGHT,
  applyRating,
  isNarrowViewport,
  mobileWindowBounds,
  mountMobileList,
  nextRating,
  previousRating,
  type CoverStats,
  type CoverStore,
  type MobileListStats,
} from "./mobile-list";
import { t } from "../../core/i18n/index";
import { mountViewHeader } from "../../ui/view-header";

export const LIBRARY_VIEW_TYPE = "sunlight-library";
export const LIBRARY_COMMAND_ID = "open-library";
/** C-02 §3 视图状态版本（唯一合法值）。 */
export const LIBRARY_VIEW_SCHEMA_VERSION = 1 as const;

/** C-02 §3 的收藏库子集（`viewType` 不在 C-02 §1 表里，按 waiver OPEN-20 记一条 v1.1 待办）。 */
export interface LibraryViewState {
  schemaVersion: 1;
  viewType: string;
  query: string;
  sort: { field: string; dir: "asc" | "desc" };
  filters: Record<string, string | string[]>;
  scrollTop: number;
  selection: string[];
  pageSize: number;
}

/** CDP/证据快照：打开视图后直接读 `globalThis.__SL_LIBRARY_STATS__`。 */
export interface LibraryViewStats {
  viewType: string;
  /** 全库 `type: library` 笔记数。 */
  total: number;
  /** 排序 + 筛选后（未读完）的行数。 */
  filtered: number;
  /** `[data-row]` 节点数（A6 量的就是这个数）。 */
  domRows: number;
  windowStart: number;
  windowEnd: number;
  offsetY: number;
  totalHeight: number;
  viewportHeight: number;
  rowHeight: number;
  /** P-29：`mobile` = 窄屏单列；`desktop` = 虚拟窗口。 */
  mode: "desktop" | "mobile";
  /** P-29：当前筛选（A4 的 `media_kind=paper` 从这里读）。 */
  filter: FilterState;
  /** P-29：筛选 chip 文案（`paper` → 「论文」）。 */
  chip: string;
  /** P-29：封面统计（A3 的 50/50 占位）。 */
  covers: CoverStats | null;
  /** P-29：本次 `onOpen` → 首屏渲染完成的毫秒数（A3 内部时钟）。 */
  openMs: number | null;
  at: string;
}

interface MountedRowHandle extends MountedRow {
  el?: HTMLElement;
}

/**
 * 审计 p1d F1：滚动换窗时的取值顺序。
 * `override` 是 coalescer 在**清空之前**捕获的 scrollTop；没有 override 时才读当前容器。
 * 单测可注入一个「清空后恒为 0」的 reader，验证 override 优先。
 */
/** 审计 p1d F1（第 3 轮）：`empty()` 会同步把滚动容器的 scrollTop 夹回 0，挂载窗口后必须写回。 */
export function restoreMobileScrollTop(el: { scrollTop: number } | null, top: number): void {
  if (el === null || !Number.isFinite(top) || top <= 0 || el.scrollTop === top) {
    return;
  }
  el.scrollTop = top;
}

export function resolveMobileScrollTop(override: number | undefined, read: () => number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return override;
  }
  return Math.max(0, read());
}

export class LibraryView extends ItemView {
  private rows: LibraryRow[] = [];
  private visible: LibraryRow[] = [];
  private shellEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private canvasEl: HTMLElement | null = null;
  private layerEl: HTMLElement | null = null;
  private summaryEl: HTMLElement | null = null;
  private toolbarEl: HTMLElement | null = null;
  private chipEl: HTMLElement | null = null;
  private mobileHostEl: HTMLElement | null = null;
  private mountedRows: Map<string, MountedRow> = new Map();
  private scroller: ScrollFrameCoalescer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportH = 0;
  private scrollTop = 0;
  private filter: FilterState = {};
  private sheet: FilterSheetHandle | null = null;
  private mobileMode = false;
  private mobileStats: MobileListStats | null = null;
  private lastOpenMs: number | null = null;
  private lastDesktopStats = { domRows: 0, windowStart: 0, windowEnd: 0, offsetY: 0, totalHeight: 0 };

  override getViewType(): string {
    return LIBRARY_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "收藏库";
  }

  override getIcon(): string {
    return "library";
  }

  override async onOpen(): Promise<void> {
    const openedAt = typeof performance === "object" ? performance.now() : Date.now();
    this.contentEl.empty();
    this.shellEl = this.contentEl.createDiv({ cls: "sl-library" });
    this.shellEl.style.display = "flex";
    this.shellEl.style.flexDirection = "column";
    this.shellEl.style.height = "100%";
    this.shellEl.style.overflow = "hidden";
    this.shellEl.style.position = "relative";
    mountViewHeader(this.shellEl, t("features.library.fe3416b5"));
    this.summaryEl = this.shellEl.createDiv({ cls: "sl-library-summary" });
    this.toolbarEl = this.shellEl.createDiv({ cls: "sl-library-toolbar" });
    const filterButton = this.toolbarEl.createEl("button", { cls: "sl-library-filter touch-target", text: t("features.library.dcce9a14") });
    filterButton.setAttribute("data-action", "filter");
    filterButton.setAttribute("aria-label", t("features.library.35dd92c7"));
    // R2-V5：触控 44 由 `.touch-target` 类给；桌面降到控件高（styles.css 里按断点覆盖）。
    filterButton.addEventListener("click", () => this.toggleFilterSheet());
    this.chipEl = this.toolbarEl.createDiv({ cls: "sl-filter-chip" });
    this.chipEl.setAttribute("data-filter-chip", "1");
    this.chipEl.style.display = "none";
    this.bodyEl = this.shellEl.createDiv({ cls: "sl-library-body" });
    this.bodyEl.style.flex = "1 1 auto";
    this.bodyEl.style.minHeight = "0";
    this.bodyEl.style.overflowY = "auto";
    this.bodyEl.style.position = "relative";
    this.mobileHostEl = this.bodyEl.createDiv({ cls: "sl-library-mobile-host" });
    this.mobileHostEl.style.display = "none";
    this.canvasEl = this.bodyEl.createDiv({ cls: "sl-library-canvas" });
    this.canvasEl.style.position = "relative";
    this.layerEl = this.canvasEl.createDiv({ cls: "sl-library-layer" });
    this.layerEl.style.position = "absolute";
    this.layerEl.style.top = "0";
    this.layerEl.style.left = "0";
    this.layerEl.style.right = "0";
    // scroll 只写 pendingScrollTop，单 rAF 内读一次（与 P-16 表格同口径）。
    // 审计 p1d F1：移动端滚动必须换窗口，不能再走只渲染桌面的 `paint()`。
    this.scroller = new ScrollFrameCoalescer((top) => {
      if (this.mobileMode) {
        // 用 coalescer 传来的 top（已在清空前捕获），避免 empty() 后 scrollTop 被夹回 0。
        this.renderMobile(top);
        this.publishStats();
        return;
      }
      this.paint(top);
    }, {
      request: (handler) => window.requestAnimationFrame(handler),
      cancel: (handle) => window.cancelAnimationFrame(handle),
    });
    // P1d：移动端窗口化后滚动也要换窗口（>120 行时只挂窗口 + spacer）。
    this.registerDomEvent(this.bodyEl, "scroll", () => {
      this.scroller?.push(this.bodyEl?.scrollTop ?? 0);
    });
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.renderView());
      this.resizeObserver.observe(this.bodyEl);
    }
    this.reloadRows();
    // 首屏同步渲染：A3 断网口径下不等封面、不进 rAF（rAF 在隐藏窗口会停摆）。
    this.renderView();
    this.lastOpenMs = Math.round(((typeof performance === "object" ? performance.now() : Date.now()) - openedAt) * 100) / 100;
    this.publishStats();
    // 冷启动时 metadataCache 可能还在补 frontmatter：resolved 后再刷一次（C-04 §2）。
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        this.reloadRows();
        this.renderView();
      }),
    );
  }

  override async onClose(): Promise<void> {
    // C-02 §2.6：先停 rAF / 观察器，再清 DOM。
    this.closeFilterSheet();
    this.scroller?.dispose();
    this.scroller = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mountedRows.clear();
    this.mobileStats = null;
    this.contentEl.empty();
    this.shellEl = null;
    this.bodyEl = null;
    this.canvasEl = null;
    this.layerEl = null;
    this.summaryEl = null;
    this.toolbarEl = null;
    this.chipEl = null;
    this.mobileHostEl = null;
  }

  /** 从 `metadataCache` 重建行集：只收 `type: library`，坏 frontmatter 不参与（平台已跳过）。 */
  private reloadRows(): void {
    const notes: { path: string; title: string; frontmatter: Record<string, unknown> }[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined || frontmatter["type"] !== "library") {
        continue;
      }
      notes.push({
        path: file.path,
        title: (file as TFile).basename,
        frontmatter: frontmatter as Record<string, unknown>,
      });
    }
    this.rows = buildLibraryRows(notes);
  }

  /** 视口高：只在 open/resize 读一次；隐藏 leaf 或测不到时按 800px 兜底（不除零）。 */
  private measureViewport(): number {
    const measured = this.bodyEl?.clientHeight ?? 0;
    const height = measured > 0 ? measured : 800;
    return Math.min(height, 2400);
  }

  /** 窄屏判定每次都按当前容器宽复算（CDP 375×667 与真机都走这里）。 */
  private syncMode(): void {
    const width = this.bodyEl?.clientWidth ?? this.contentEl.clientWidth ?? 0;
    this.mobileMode = isNarrowViewport(width, Platform.isMobile);
  }

  /** 桌面「未读完」默认谓词保留；移动端默认展示全部（A1/A4 的 50 行口径）。 */
  private effectiveFilter(): LibraryFilter {
    const user = libraryFilterOf(this.filter);
    if (this.mobileMode) {
      return user;
    }
    return user.status !== undefined ? user : { ...user, statusNot: "done" };
  }

  private applyRowFilter(): void {
    this.visible = sortLibrary(this.rows, { key: "rating", dir: "desc" }, this.effectiveFilter());
  }

  /** 渲染入口：模式切换、筛选、resize 都走这里。 */
  private renderView(): void {
    if (this.bodyEl === null) {
      return;
    }
    this.syncMode();
    this.applyRowFilter();
    if (this.mobileMode) {
      this.renderMobile();
    } else {
      this.renderDesktop();
    }
    this.updateChrome();
    this.publishStats();
  }

  private renderMobile(scrollTopOverride?: number): void {
    if (this.mobileHostEl === null) {
      return;
    }
    // 审计 p1d F1：必须先读 scrollTop 再 empty() —— 清空子节点会让滚动容器夹回 0（实测 5000→0）。
    const scrollTop = resolveMobileScrollTop(scrollTopOverride, () => this.bodyEl?.scrollTop ?? 0);
    const viewportH = this.measureViewport();
    if (this.canvasEl !== null) {
      this.canvasEl.style.display = "none";
    }
    this.mobileHostEl.style.display = "";
    this.mobileHostEl.empty();
    this.mobileStats = mountMobileList(this.mobileHostEl, {
      rows: this.visible,
      filter: {},
      networkEnabled: this.networkEnabled(),
      coverStore: this.coverStore(),
      viewportH,
      scrollTop,
      onRate: (path, next) => void this.handleRate(path, next),
    });
    // 挂载后把滚动位置写回：否则窗口内容在 4424px 的顶部 spacer 下，视口停在 0 看到空白。
    restoreMobileScrollTop(this.bodyEl, scrollTop);
  }

  private renderDesktop(): void {
    if (this.mobileHostEl !== null) {
      this.mobileHostEl.style.display = "none";
    }
    if (this.canvasEl !== null) {
      this.canvasEl.style.display = "";
    }
    this.mobileStats = null;
    this.paint(this.scrollTop);
  }

  /** 渲染一窗：滚动/筛选/写回后都走这里，行差异由 `mountVirtualRows` 做 O(Δ)。 */
  private paint(top: number): void {
    if (this.bodyEl === null || this.layerEl === null || this.canvasEl === null) {
      return;
    }
    this.scrollTop = Math.max(0, top);
    this.viewportH = this.measureViewport();
    const stats = renderLibrary(
      {
        viewportH: this.viewportH,
        scrollTop: this.scrollTop,
        columns: this.columnsForWidth(),
        mount: this.mountAdapter(),
      },
      this.visible,
    );
    this.lastDesktopStats = {
      domRows: stats.domRows,
      windowStart: stats.window.start,
      windowEnd: stats.window.end,
      offsetY: stats.window.offsetY,
      totalHeight: stats.window.totalHeight,
    };
    this.publishStats();
  }

  /** R2-B2：宽度 → 列数（≥1100 三列、≥760 两列、其余单列；移动端恒单列）。 */
  private columnsForWidth(): number {
    const width = this.measureViewportWidth();
    if (width >= 1100) {
      return 3;
    }
    return width >= 760 ? 2 : 1;
  }

  private measureViewportWidth(): number {
    const el = this.bodyEl as unknown as { clientWidth?: number } | null;
    return Math.max(0, Math.floor(el?.clientWidth ?? 0));
  }

  private mountAdapter(): RowMount {
    return {
      mounted: this.mountedRows,
      create: (row) => {
        const data = this.visible[row.index];
        const el = this.layerEl?.createDiv({ cls: "sl-library-row" });
        if (el === undefined) {
          return { key: row.key, setTop: () => undefined };
        }
        el.dataset["row"] = String(row.index + 1);
        el.dataset["path"] = data?.path ?? "";
        const perLine = this.columnsForWidth();
        const column = perLine === 1 ? 0 : row.index % perLine;
        el.style.position = "absolute";
        el.style.left = perLine === 1 ? "0" : `${(column * 100) / perLine}%`;
        el.style.right = "auto";
        el.style.width = perLine === 1 ? "100%" : `${100 / perLine}%`;
        el.style.height = `${DEFAULT_ROW_HEIGHT}px`;
        el.style.top = `${row.top}px`;
        el.toggleClass("is-multi", perLine > 1);
        el.addClass("is-desktop");
        if (data !== undefined && data.flagged) {
          el.addClass("is-flagged");
          el.style.color = "var(--sl-ink-danger, #b42318)";
        }
        // P1d：桌面行可点击打开笔记（原先只能看）。
        el.addEventListener("click", () => {
          if (data !== undefined) {
            this.openRow(data.path);
          }
        });
        const title = el.createDiv({ cls: "sl-library-cell sl-col-title" });
        title.setText(data?.title ?? "ROW-BAD-FM");
        const meta = el.createDiv({ cls: "sl-library-cell sl-col-meta" });
        meta.setText(
          data === undefined
            ? "—"
            : `rating ${data.issues.length === 0 ? String(data.fields.rating) : "—"} · ${data.fields.status} · ${mediaKindGroup(data.fields)}`,
        );
        if (data !== undefined) {
          // P1d：桌面也能改评分（click = +2，右键 = −2），与移动端同一写回路径。
          const star = meta.createEl("button", { cls: "sl-library-star touch-target" });
          star.setAttr("data-action", "rate");
          star.setAttr("data-path", data.path);
          star.setAttr("data-value", String(nextRating(data.fields.rating)));
          star.setText("★");
          star.addEventListener("click", (event: Event) => {
            event.stopPropagation();
            void this.handleRate(data.path, nextRating(data.fields.rating));
          });
          star.addEventListener("contextmenu", (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            void this.handleRate(data.path, previousRating(data.fields.rating));
          });
        }
        const handle: MountedRowHandle = {
          key: row.key,
          el,
          setTop: (top: number) => {
            el.style.top = `${top}px`;
          },
        };
        return handle;
      },
      remove: (row) => (row as MountedRowHandle).el?.remove(),
      update: (row, handle) => handle.setTop(row.top),
      setOffset: (offsetY) => {
        if (this.layerEl !== null) {
          this.layerEl.style.transform = `translateY(${offsetY}px)`;
        }
      },
      setTotalHeight: (height) => {
        if (this.canvasEl !== null) {
          this.canvasEl.style.height = `${height}px`;
        }
      },
    };
  }

  private updateChrome(): void {
    if (this.summaryEl !== null) {
      const suffix = this.mobileMode ? t("features.library.6fead5fb") : "";
      this.summaryEl.setText(t("features.library.270f619c", { v0: this.rows.length, v1: this.visible.length, v2: suffix }));
    }
    if (this.chipEl !== null) {
      const chip = filterChipLabel(this.filter);
      this.chipEl.setText(chip);
      this.chipEl.style.display = chip === "" ? "none" : "";
    }
  }

  private publishStats(): void {
    const base = {
      viewType: LIBRARY_VIEW_TYPE,
      total: this.rows.length,
      filtered: this.visible.length,
      filter: { ...this.filter },
      chip: filterChipLabel(this.filter),
      openMs: this.lastOpenMs,
      at: new Date().toISOString(),
    };
    if (this.mobileMode) {
      const mobile = this.mobileStats;
      const covers = mobile?.covers ?? null;
      const bounds = mobileWindowBounds(mobile, this.visible.length);
      (globalThis as Record<string, unknown>).__SL_LIBRARY_COVERS__ = covers;
      (globalThis as Record<string, unknown>).__SL_LIBRARY_STATS__ = {
        ...base,
        domRows: mobile?.rows ?? this.visible.length,
        windowStart: bounds.windowStart,
        windowEnd: bounds.windowEnd,
        offsetY: 0,
        totalHeight: bounds.totalHeight,
        viewportHeight: this.measureViewport(),
        rowHeight: MOBILE_ROW_HEIGHT,
        mode: "mobile",
        covers,
      } satisfies LibraryViewStats;
      return;
    }
    const stats = this.lastDesktopStats;
    (globalThis as Record<string, unknown>).__SL_LIBRARY_COVERS__ = null;
    (globalThis as Record<string, unknown>).__SL_LIBRARY_STATS__ = {
      ...base,
      domRows: stats.domRows,
      windowStart: stats.windowStart,
      windowEnd: stats.windowEnd,
      offsetY: stats.offsetY,
      totalHeight: stats.totalHeight,
      viewportHeight: this.measureViewport(),
      rowHeight: DEFAULT_ROW_HEIGHT,
      mode: "desktop",
      covers: null,
    } satisfies LibraryViewStats;
  }

  private toggleFilterSheet(): void {
    if (this.sheet !== null) {
      this.closeFilterSheet();
      return;
    }
    if (this.shellEl === null) {
      return;
    }
    this.sheet = buildFilterSheet(this.filter, {
      host: this.shellEl,
      onChange: (state) => {
        this.filter = state;
        this.renderView();
      },
      onClose: () => this.closeFilterSheet(),
    });
  }

  private closeFilterSheet(): void {
    this.sheet?.close();
    this.sheet = null;
  }

  /** 点星：写回 `rating` + `updated`，成功后本地更新该行并重渲染。 */
  /** P1d：桌面行点击 → 打开对应笔记（不改内容，交给平台打开）。 */
  private openRow(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file !== null) {
      void this.app.workspace.getLeaf(false).openFile(file as TFile);
    }
  }

  private async handleRate(path: string, next: number): Promise<void> {
    const result = await applyRating(
      { app: this.app, workspace: this.app.workspace, now: () => new Date() },
      path,
      next,
    );
    if (!result.ok) {
      (globalThis as Record<string, unknown>).__SL_LIBRARY_LAST_WRITE_ERROR__ = result.reason;
      return;
    }
    this.setRowRating(path, result.rating);
    this.renderView();
  }

  private setRowRating(path: string, rating: number): void {
    this.rows = this.rows.map((row) => {
      if (row.path !== path) {
        return row;
      }
      const fields: LibraryFields = { ...row.fields, rating };
      return { ...row, fields, sortKey: computeSortKey(fields, row.title) };
    });
  }

  private networkEnabled(): boolean {
    const plugin = (
      this.app as unknown as {
        plugins?: { plugins?: Record<string, { settings?: { privacy?: { networkEnabled?: boolean } } }> };
      }
    ).plugins?.plugins?.["sunlight"];
    return plugin?.settings?.privacy?.networkEnabled ?? false;
  }

  private coverStore(): CoverStore | null {
    try {
      return (globalThis as { localStorage?: CoverStore }).localStorage ?? null;
    } catch {
      return null;
    }
  }

  /** C-02 §4：纯函数（不读时钟、不读随机数、不触发写）。 */
  getViewState(): LibraryViewState {
    return {
      schemaVersion: LIBRARY_VIEW_SCHEMA_VERSION,
      viewType: LIBRARY_VIEW_TYPE,
      query: "",
      sort: { field: "rating", dir: "desc" },
      filters: filterStateToFilters(this.filter),
      scrollTop: Math.max(0, Math.round(this.scrollTop)),
      selection: [],
      pageSize: 200,
    };
  }

  /** C-02 §2.5：缺字段补默认、未知字段丢弃计数、不识别 schemaVersion 整体回默认。 */
  setViewState(next: unknown): { dropped: number } {
    const normalized = normalizeLibraryViewState(next);
    this.filter = normalized.state;
    if (this.bodyEl !== null) {
      this.renderView();
    }
    return { dropped: normalized.dropped };
  }

  override getState(): Record<string, unknown> {
    return { ...this.getViewState() } as unknown as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    this.setViewState(state);
  }
}

/** `LibraryViewState` 归一（纯函数，单测直接对拍；未知字段/旧版本按 C-02 VW02 丢弃）。 */
export function normalizeLibraryViewState(raw: unknown): { state: FilterState; dropped: number } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { state: {}, dropped: 1 };
  }
  const record = raw as Record<string, unknown>;
  if (record["schemaVersion"] !== LIBRARY_VIEW_SCHEMA_VERSION) {
    return { state: {}, dropped: Object.keys(record).length };
  }
  let dropped = 0;
  const viewType = record["viewType"];
  if (viewType !== undefined && viewType !== LIBRARY_VIEW_TYPE) {
    dropped += 1;
  }
  const normalized = normalizeFilterState(record["filters"]);
  return { state: normalized.state, dropped: dropped + normalized.dropped };
}

/** 打开收藏库视图（命令 `open-library` 与 CDP 共用）。 */
export async function openLibrary(app: App): Promise<WorkspaceLeaf> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: LIBRARY_VIEW_TYPE, active: true });
  await loadDeferredLeaf(leaf);
  return leaf;
}

export interface LibraryPluginHost {
  app: App;
  registerView(type: string, factory: (leaf: WorkspaceLeaf) => LibraryView): void;
  addCommand(command: { id: string; name: string; callback: () => void }): void;
}

/** main.ts 只加一行：注册 `sunlight-library` 视图 + `open-library` 命令。 */
export function attachLibraryView(plugin: LibraryPluginHost): void {
  plugin.registerView(LIBRARY_VIEW_TYPE, (leaf) => new LibraryView(leaf));
  plugin.addCommand({
    id: LIBRARY_COMMAND_ID,
    name: "打开收藏库",
    callback: () => void openLibrary(plugin.app),
  });
}

/** C-02：卸载/禁用时反注册——关掉本插件的收藏库 leaf。 */
export function detachLibrary(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[] } }): number {
  const leaves = app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE);
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}
