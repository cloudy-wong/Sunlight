/**
 * P-23 · `sunlight-gantt` 甘特视图（F9）：依赖顺延、延迟加载、视图状态恢复。
 *
 * 分层（与 P-16 表格同口径）：
 *  - 纯函数在 `bar-layout.ts`（几何）与 `view-state.ts`（状态序列化），本文件只做 DOM / 事件 / 写库；
 *  - 依赖顺延**直接 import** P-24 的 `buildDag → topoOrder → shiftByDependencies`（不重复实现）；
 *  - 顺延值只进 `bar.shifted`，**不写回 frontmatter**（被否方案 ③）；唯一写路径是拖条右端改 `due`，
 *    经 `core/mutation/process.ts` 的 `writeFrontMatter` 单键写（C-04 §2）。
 *
 * 卡面 3 条硬要求：
 *  1) `onload`/`onOpen` 先判 `leaf.isDeferred` → 先渲染 8 行骨架 → 再 `await leaf.loadIfDeferred()`
 *     （失败模式 ①：`await` 放在首帧前 → 首帧 >1000ms 且骨架为 0）；
 *  2) `getViewState()/setViewState()` 与平台 `getState()/setState()` 成对，`onOpen` **末尾**恢复
 *     `setViewState`（失败模式 ②：重开后缩放回到 week）；
 *  3) `topoOrder` 报 `DEPS-CYCLE` → 顶部横幅 `DEPS-CYCLE`，条按原 `start` 画，不递归、不白屏。
 */
import { ItemView, type App, type TFile, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import { addDays, daysBetween, weekdayOf } from "../../../core/time/dates";
import { ROW_OVERSCAN } from "../../../core/view-kit/virtual-list";
import { loadDeferredLeaf } from "../../../core/view-kit/workbench";
import { deriveMutationId, nextMutationId } from "../../../core/mutation/mutation-id";
import { writeFrontMatter } from "../../../core/mutation/process";
import type { SunlightSettings } from "../../../core/settings/schema";
import { buildDag, normalizeDependencyRef, type TaskRow } from "../deps/graph";
import { topoOrder } from "../deps/topo";
import { shiftByDependencies, type ShiftedStart } from "../deps/shift";
import type { DepsCycleResult } from "../deps/errors";
import {
  GANTT_ROW_HEIGHT,
  GANTT_SKELETON_ROWS,
  GANTT_WINDOW_DAYS,
  barWindow,
  dayWidthFor,
  ganttCanvasWidth,
  layoutBars,
  resizeDue,
  type Bar,
  type BarRow,
  type GanttZoom,
} from "./bar-layout";
import {
  defaultGanttState,
  parseGanttState,
  serializeGanttState,
  type GanttState,
} from "./view-state";
import type { SameSourceRow } from "../../../core/view-kit/row-snapshot";
import { exportSnapshot } from "./export-snapshot";
import { t } from "../../../core/i18n/index";

export const GANTT_VIEW_TYPE = "sunlight-gantt";
export const GANTT_COMMAND_ID = "open-gantt";

/** 条高与行内左边距（渲染常量；行高 28 见 `bar-layout.GANTT_ROW_HEIGHT`）。 */
const BAR_HEIGHT = 18;
const BAR_TOP = 5;
const LABEL_WIDTH = 180;

export interface GanttViewHost {
  app: App;
  settings: SunlightSettings;
}

/** 数据管道输入（`buildGanttModel` 纯函数，perf spec 直接调它量首帧）。 */
export interface GanttModelOptions {
  rangeStart: string;
  zoom: GanttZoom;
  /** `settings.tasks.dependencyShift`：`workday` 按 C-07 顺延，`calendar` 只按自然日。 */
  mode: "workday" | "calendar";
  weekend?: ReadonlySet<number>;
  holidays?: readonly string[];
  extra_workdays?: readonly string[];
}

export interface GanttModel {
  bars: Bar[];
  /** 顺延结果（只读快照；`bar.shifted` 的来源）。 */
  shifts: Map<string, ShiftedStart>;
  cycle: DepsCycleResult | null;
  orphans: string[];
  dayWidth: number;
  canvasWidth: number;
  totalHeight: number;
  missingDeps: number;
  badDate: number;
  badRange: number;
  buildMs: number;
}

/**
 * `Vault 索引 → rows(start/due/depends_on) → shiftByDependencies → layoutBars`（深度附录「数据流」）。
 * 纯函数：不读 DOM / 时钟（`performance` 只量耗时，不影响结果）；有环时跳过顺延，条按原 `start` 画。
 */
export function buildGanttModel(
  taskRows: readonly TaskRow[],
  options: GanttModelOptions,
): GanttModel {
  const started = performance.now();
  const dag = buildDag(taskRows);
  const topo = topoOrder(dag);
  let cycle: DepsCycleResult | null = null;
  let shifts = new Map<string, ShiftedStart>();
  if ("error" in topo) {
    // A6：成环 → 顶部横幅，条按原 start 画；不递归求顺延（否则又会踩环）。
    cycle = topo;
  } else {
    shifts = shiftByDependencies(dag, topo.order, {
      mode: options.mode,
      weekend: options.weekend,
      holidays: options.holidays,
      extra_workdays: options.extra_workdays,
    });
  }
  const orphanSet = new Set(dag.orphans);
  const rows: BarRow[] = [];
  for (const path of dag.nodes) {
    const task = dag.tasks.get(path);
    if (task === undefined) {
      continue;
    }
    const refs = (task.depends_on ?? [])
      .map((raw) => normalizeDependencyRef(raw))
      .filter((ref) => ref.length > 0);
    // 边界表第 4 行：refs 里命中 P-24 的 orphans（解析不到笔记）的条数 → DEP-MISSING。
    const missingDeps = refs.filter((ref) => orphanSet.has(ref)).length;
    rows.push({
      path,
      title: task.title,
      status: task.status,
      start: task.start,
      due: task.due,
      missingDeps,
      shift: shifts.get(path),
    });
  }
  const dayWidth = dayWidthFor(options.zoom);
  const bars = layoutBars(rows, { rangeStart: options.rangeStart, dayWidth });
  let missingDeps = 0;
  let badDate = 0;
  let badRange = 0;
  for (const bar of bars) {
    if (bar.issues.includes("DEP-MISSING")) {
      missingDeps += 1;
    }
    if (bar.issues.includes("BAR-BAD-DATE")) {
      badDate += 1;
    }
    if (bar.issues.includes("BAR-BAD-RANGE")) {
      badRange += 1;
    }
  }
  return {
    bars,
    shifts,
    cycle,
    orphans: dag.orphans,
    dayWidth,
    canvasWidth: ganttCanvasWidth(bars, dayWidth, GANTT_WINDOW_DAYS),
    totalHeight: bars.length * GANTT_ROW_HEIGHT,
    missingDeps,
    badDate,
    badRange,
    buildMs: performance.now() - started,
  };
}

/** CDP/证据快照：读 `globalThis.__SL_GANTT_STATS__`（`bars.json` / `deferred.log` 的取值点）。 */
export interface GanttStats {
  viewType: string;
  openedAt: string;
  zoom: GanttZoom;
  dayWidth: number;
  rangeStart: string;
  rows: number;
  bars: number;
  domBars: number;
  windowStart: number;
  windowEnd: number;
  offsetY: number;
  totalHeight: number;
  canvasWidth: number;
  scrollLeft: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  cycle: { error: string; cycle: string[] } | null;
  orphans: number;
  missingDeps: number;
  badRange: number;
  badDate: number;
  skeletonRows: number;
  firstFrameMs: number;
  openToBarsMs: number;
  deferredAtOnOpen: boolean;
  buildMs: number;
  lastEdit: { path: string; field: string; from: string; to: string; ok: boolean; code: string } | null;
}

interface DragState {
  path: string;
  startX: number;
  originalDue: string;
  bar: Bar;
  preview: string;
  moved: boolean;
}

export class GanttView extends ItemView {
  private readonly host: GanttViewHost;
  private state: GanttState = defaultGanttState();
  private model: GanttModel | null = null;
  private shellEl: HTMLElement | null = null;
  private headerEl: HTMLElement | null = null;
  private ticksEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private labelsLayerEl: HTMLElement | null = null;
  private canvasEl: HTMLElement | null = null;
  private layerEl: HTMLElement | null = null;
  private skeletonEl: HTMLElement | null = null;
  private mounted = new Map<number, { row: HTMLElement; label: HTMLElement }>();
  private frameHandle: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private viewportH = 0;
  private scrollTop = 0;
  private scrollLeft = 0;
  private windowStart = 0;
  private windowEnd = 0;
  private offsetY = 0;
  private skeletonRows = 0;
  private firstFrameMs = 0;
  private openToBarsMs = 0;
  private deferredAtOnOpen = false;
  private buildMs = 0;
  private drag: DragState | null = null;
  private writeIndex = 0;
  private refreshTimer: number | null = null;
  private lastEdit: GanttStats["lastEdit"] = null;

  constructor(leaf: WorkspaceLeaf, host: GanttViewHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return GANTT_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "甘特";
  }

  override getIcon(): string {
    return "gantt-chart";
  }

  /**
   * C-02 §2 第 2 条：`onload` 只做注册与事件，不读索引、不建 DOM。
   * 首屏由 `onOpen` 自己拉；deferred 判断也在 `onOpen` 里（见 `openSkeletonThenLoad`）。
   */
  override onload(): void {
    // 视图内没有需要提前注册的事件；保留覆写以对齐 C-02 §2 的生命周期口径。
  }

  override async onOpen(): Promise<void> {
    const openedAt = performance.now();
    const openedIso = new Date().toISOString();
    this.contentEl.empty();
    this.shellEl = this.contentEl.createDiv({ cls: "sl-gantt" });
    this.shellEl.style.display = "flex";
    this.shellEl.style.flexDirection = "column";
    this.shellEl.style.height = "100%";
    this.shellEl.style.overflow = "hidden";

    // 平台会先把持久化状态交给 `setState`；这里再兜一次（新建 leaf 时为空 → 默认值）。
    this.state = this.readPersistedState();

    // 失败模式 ①：先出骨架，绝不在首帧前 await。
    this.renderSkeleton();
    this.firstFrameMs = performance.now() - openedAt;
    this.deferredAtOnOpen = this.leaf?.isDeferred === true;
    if (this.deferredAtOnOpen) {
      // A3：deferred leaf 先给 8 行骨架，再让平台把视图加载完。
      await this.leaf.loadIfDeferred();
    }
    // 让出一拍（宏任务）：骨架必须是可观测的「首帧」，而不是同一任务里的中间态。
    // 这里用 setTimeout 而不是 rAF——后台窗口的 rAF 会被节流甚至不回调（实测 CDP 后台页会挂住）。
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 0);
    });

    this.buildChrome();
    this.reloadModel();
    this.paint(0);
    this.openToBarsMs = performance.now() - openedAt;
    // 失败模式 ②：在 `onOpen` **末尾**恢复 setViewState（zoom / scrollLeft / scrollTop / rangeStart）。
    await this.setViewState(this.state);
    this.writeStats(openedIso);
  }

  override async onClose(): Promise<void> {
    // C-02 §2 第 6 条：清 rAF、观察器、挂载表、DOM。
    if (this.frameHandle !== null) {
      window.cancelAnimationFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mounted.clear();
    this.drag = null;
    this.contentEl.empty();
    this.shellEl = null;
    this.headerEl = null;
    this.ticksEl = null;
    this.bannerEl = null;
    this.bodyEl = null;
    this.labelsLayerEl = null;
    this.canvasEl = null;
    this.layerEl = null;
    this.skeletonEl = null;
    this.model = null;
  }

  /** C-02 §2 第 4 条：纯函数、深拷贝、同输入逐字节相等。 */
  getViewState(): GanttState {
    return serializeGanttState(this.state);
  }

  /**
   * P-26：同源门禁的甘特侧出口 —— 只读当前内存模型 `model.bars`，不重读 vault、不改状态。
   * 未建模型（还没 `onOpen` 完 / 渲染失败置 null）时返回空数组，由门禁按「缺行」处理。
   */
  exportSnapshot(): SameSourceRow[] {
    return exportSnapshot(this.model?.bars ?? []);
  }

  /** C-02 §2 第 5 条：容忍缺字段 / 未知字段 / 非法 zoom（`parseGanttState` 回退 week）。 */
  async setViewState(next: unknown): Promise<void> {
    const previous = this.state;
    const parsed = parseGanttState(next);
    this.state = parsed;
    if (this.bodyEl === null) {
      return;
    }
    const layoutChanged =
      dayWidthFor(previous.zoom) !== dayWidthFor(parsed.zoom) ||
      previous.rangeStart !== parsed.rangeStart;
    if (layoutChanged) {
      // 缩放过档或时间窗左端变了：条坐标全部重算（x 依赖 rangeStart × DAYW），
      // 且必须强制重建已挂载行——只改 top 会让已有条停在旧 x/宽（zoom 切档看得最明显）。
      this.reloadModel();
    }
    this.applyScroll(parsed.scrollLeft, parsed.scrollTop);
    this.paint(this.scrollTop, true);
    this.writeStats();
  }

  /** 平台持久化（`workspace.json` 的 leaf.state）→ 与 `getViewState()` 同源。 */
  override getState(): Record<string, unknown> {
    return { ...serializeGanttState(this.state) };
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    const previous = this.state;
    this.state = parseGanttState(state);
    if (this.bodyEl !== null) {
      const layoutChanged =
        dayWidthFor(previous.zoom) !== dayWidthFor(this.state.zoom) ||
        previous.rangeStart !== this.state.rangeStart;
      if (layoutChanged) {
        this.reloadModel();
      }
      this.applyScroll(this.state.scrollLeft, this.state.scrollTop);
      this.paint(this.scrollTop, true);
      this.writeStats();
    }
  }

  /* ------------------------------------------------------------------ *
   * 首帧骨架（A3）
   * ------------------------------------------------------------------ */

  private renderSkeleton(): void {
    if (this.shellEl === null) {
      return;
    }
    const skeleton = this.shellEl.createDiv({ cls: "sl-gantt-skeleton" });
    skeleton.setAttr("aria-busy", "true");
    for (let index = 0; index < GANTT_SKELETON_ROWS; index += 1) {
      const row = skeleton.createDiv({ cls: "sl-gantt-skeleton-row" });
      row.dataset["ganttSkeleton"] = "1";
      row.dataset["row"] = String(index + 1);
      const label = row.createDiv({ cls: "sl-gantt-skeleton-label" });
      label.style.height = "10px";
      label.style.width = `${60 + ((index * 37) % 120)}px`;
      label.style.background = "var(--background-modifier-border, #ddd)";
      label.style.borderRadius = "3px";
      const bar = row.createDiv({ cls: "sl-gantt-skeleton-bar" });
      bar.style.height = "10px";
      bar.style.width = `${90 + ((index * 53) % 160)}px`;
      bar.style.marginLeft = `${24 + ((index * 41) % 140)}px`;
      bar.style.background = "var(--background-modifier-border, #ddd)";
      bar.style.borderRadius = "3px";
      row.style.height = `${GANTT_ROW_HEIGHT}px`;
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.gap = "8px";
    }
    this.skeletonEl = skeleton;
    this.skeletonRows = skeleton.querySelectorAll("[data-gantt-skeleton]").length;
  }

  private dropSkeleton(): void {
    this.skeletonEl?.remove();
    this.skeletonEl = null;
  }

  /* ------------------------------------------------------------------ *
   * 外壳 / 头部 / 横幅
   * ------------------------------------------------------------------ */

  private buildChrome(): void {
    this.dropSkeleton();
    if (this.shellEl === null) {
      return;
    }
    const header = this.shellEl.createDiv({ cls: "sl-gantt-header" });
    header.style.display = "flex";
    header.style.flexDirection = "column";
    header.style.gap = "0";
    header.style.padding = "4px 0 0";
    header.style.borderBottom = "1px solid var(--background-modifier-border, #ddd)";
    const controls = header.createDiv({ cls: "sl-gantt-controls" });
    controls.style.display = "flex";
    controls.style.alignItems = "center";
    controls.style.gap = "8px";
    controls.style.padding = "0 8px 4px";
    const range = controls.createDiv({ cls: "sl-gantt-range" });
    range.dataset["ganttRange"] = "1";
    range.style.fontSize = "12px";
    range.style.minWidth = "180px";
    for (const zoom of ["day", "week", "quarter"] as const) {
      const button = controls.createEl("button", { cls: "sl-gantt-zoom", text: zoom });
      button.dataset["zoom"] = zoom;
      button.style.fontSize = "12px";
      button.addEventListener("click", () => {
        void this.setViewState({ ...this.state, zoom });
      });
    }
    // 刻度行必须与 body 的左边缘对齐（否则 m3 的「条左端落在 2026-11-30 那一列」会错位）。
    const ticks = header.createDiv({ cls: "sl-gantt-ticks" });
    ticks.style.position = "relative";
    ticks.style.overflow = "hidden";
    ticks.style.height = "22px";
    ticks.style.width = "100%";
    const ticksLayer = ticks.createDiv({ cls: "sl-gantt-ticks-layer" });
    ticksLayer.style.position = "absolute";
    ticksLayer.style.top = "0";
    ticksLayer.style.left = "0";
    ticksLayer.style.height = "100%";
    this.headerEl = header;
    this.ticksEl = ticksLayer;

    this.bannerEl = this.shellEl.createDiv({ cls: "sl-gantt-banner" });
    this.bannerEl.style.padding = "2px 8px";
    this.bannerEl.style.fontSize = "12px";

    // 左列（行首标签）与右列（时间轴）分离：标签不随水平滚动跑掉，条也不会被白色标签盖住。
    const body = this.shellEl.createDiv({ cls: "sl-gantt-body" });
    body.style.position = "relative";
    body.style.display = "flex";
    body.style.flex = "1 1 auto";
    body.style.minHeight = "0";
    body.style.overflow = "hidden";
    const labels = body.createDiv({ cls: "sl-gantt-labels" });
    labels.style.position = "relative";
    labels.style.flex = `0 0 ${LABEL_WIDTH}px`;
    labels.style.width = `${LABEL_WIDTH}px`;
    labels.style.overflow = "hidden";
    const labelsLayer = labels.createDiv({ cls: "sl-gantt-labels-layer" });
    labelsLayer.style.position = "absolute";
    labelsLayer.style.top = "0";
    labelsLayer.style.left = "0";
    labelsLayer.style.right = "0";
    const scroller = body.createDiv({ cls: "sl-gantt-scroller" });
    scroller.style.position = "relative";
    scroller.style.flex = "1 1 auto";
    scroller.style.minWidth = "0";
    scroller.style.overflow = "auto";
    const canvas = scroller.createDiv({ cls: "sl-gantt-canvas" });
    canvas.style.position = "relative";
    const layer = canvas.createDiv({ cls: "sl-gantt-layer" });
    layer.style.position = "absolute";
    layer.style.top = "0";
    layer.style.left = "0";
    this.bodyEl = scroller;
    this.labelsLayerEl = labelsLayer;
    this.canvasEl = canvas;
    this.layerEl = layer;

    this.viewportH = this.measureViewport();
    this.registerDomEvent(scroller, "scroll", () => this.onScroll());
    this.registerDomEvent(layer, "pointerdown", (event) => this.onPointerDown(event));
    this.registerDomEvent(document, "pointermove", (event) => this.onPointerMove(event));
    this.registerDomEvent(document, "pointerup", (event) => void this.onPointerUp(event));
    this.registerEvent(
      this.host.app.metadataCache.on("resolved", () => {
        if (this.bodyEl === null) {
          return;
        }
        this.reloadModel();
        this.paint(this.scrollTop, true);
      }),
    );
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => {
        this.viewportH = this.measureViewport();
        this.paint(this.scrollTop);
      });
      this.resizeObserver.observe(scroller);
    }
  }

  private measureViewport(): number {
    const measured = this.bodyEl?.clientHeight ?? 0;
    return measured > 0 ? measured : 600;
  }

  private readPersistedState(): GanttState {
    try {
      const platform = this.leaf?.getViewState?.();
      return parseGanttState(platform?.state);
    } catch {
      return defaultGanttState();
    }
  }

  /* ------------------------------------------------------------------ *
   * 数据管道
   * ------------------------------------------------------------------ */

  private collectTaskRows(): TaskRow[] {
    const rows: TaskRow[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined || frontmatter["type"] !== "task") {
        continue;
      }
      rows.push({
        path: file.path,
        title: (file as TFile).basename,
        status: typeof frontmatter["status"] === "string" ? frontmatter["status"] : undefined,
        start: typeof frontmatter["start"] === "string" ? frontmatter["start"] : undefined,
        due: typeof frontmatter["due"] === "string" ? frontmatter["due"] : undefined,
        depends_on: toDependencyList(frontmatter["depends_on"]),
      });
    }
    return rows;
  }

  private reloadModel(): void {
    try {
      const rows = this.collectTaskRows();
      this.model = buildGanttModel(rows, {
        rangeStart: this.state.rangeStart,
        zoom: this.state.zoom,
        mode: this.host.settings.tasks.dependencyShift,
      });
      this.buildMs = this.model.buildMs;
      this.renderHeader();
      this.renderBanner();
      this.updateCanvas();
    } catch (error) {
      // C-02 §2 第 7 条：不白屏、不吞异常，显示卡号化错误码。
      console.error("[sunlight] VW-E23 甘特渲染失败", error);
      this.model = null;
      if (this.bannerEl !== null) {
        this.bannerEl.setText(t("features.tasks.bdc840b4"));
      }
    }
  }

  private renderHeader(): void {
    const range = this.headerEl?.querySelector("[data-gantt-range]") as HTMLElement | null;
    const model = this.model;
    if (range === null || model === null) {
      return;
    }
    const end = addDays(this.state.rangeStart, Math.max(1, Math.ceil(model.canvasWidth / model.dayWidth)));
    range.setText(t("features.tasks.b4cec4b3", { v0: this.state.rangeStart, v1: end, v2: this.state.zoom, v3: model.dayWidth }));
    if (this.headerEl !== null) {
      for (const button of Array.from(this.headerEl.querySelectorAll("[data-zoom]"))) {
        const element = button as HTMLElement;
        element.toggleClass("is-active", element.dataset["zoom"] === this.state.zoom);
        element.style.fontWeight = element.dataset["zoom"] === this.state.zoom ? "700" : "400";
      }
    }
    this.renderTicks(model);
  }

  /** 头部日期刻度：每 7 天一个 `MM-DD` 标签（周一对齐），随水平滚动一起平移。 */
  private renderTicks(model: GanttModel): void {
    if (this.ticksEl === null) {
      return;
    }
    this.ticksEl.empty();
    this.ticksEl.style.width = `${LABEL_WIDTH + model.canvasWidth}px`;
    const rangeStart = this.state.rangeStart;
    const weekday = weekdayOf(rangeStart); // 0=周日
    const toMonday = (8 - weekday) % 7;
    let cursor = addDays(rangeStart, toMonday);
    const days = Math.ceil(model.canvasWidth / model.dayWidth);
    while (daysBetween(rangeStart, cursor) <= days) {
      const tick = this.ticksEl.createDiv({ cls: "sl-gantt-tick" });
      tick.dataset["ganttTick"] = cursor;
      tick.style.position = "absolute";
      tick.style.left = `${LABEL_WIDTH + daysBetween(rangeStart, cursor) * model.dayWidth}px`;
      tick.style.top = "0";
      tick.style.fontSize = "10px";
      tick.style.color = "var(--text-muted, #888)";
      tick.style.borderLeft = "1px solid var(--background-modifier-border, #ddd)";
      tick.style.paddingLeft = "3px";
      tick.setText(cursor.slice(5));
      cursor = addDays(cursor, 7);
    }
    this.ticksEl.style.transform = `translateX(${-this.scrollLeft}px)`;
  }

  private renderBanner(): void {
    const banner = this.bannerEl;
    const model = this.model;
    if (banner === null || model === null) {
      return;
    }
    delete banner.dataset["ganttDepsCycle"];
    if (model.cycle !== null) {
      // A6：顶部 DEPS-CYCLE，条按原 start 画，视图继续渲染。
      banner.dataset["ganttDepsCycle"] = "1";
      banner.setText(t("features.tasks.afd73999", { v0: model.cycle.cycle.join(" → ") }));
      banner.style.color = "var(--text-error, #d33)";
      banner.setAttr("role", "alert");
      return;
    }
    const parts = [t("features.tasks.0b28b296", { v0: model.bars.length })];
    if (model.missingDeps > 0) {
      parts.push(`DEP-MISSING ${model.missingDeps}`);
    }
    if (model.badRange > 0) {
      parts.push(`BAR-BAD-RANGE ${model.badRange}`);
    }
    if (model.badDate > 0) {
      parts.push(`BAR-BAD-DATE ${model.badDate}`);
    }
    if (model.shifts.size > 0) {
      const shifted = [...model.shifts.values()].filter((item) => item.shifted).length;
      const blocked = [...model.shifts.values()].filter((item) => item.blocked).length;
      parts.push(t("features.tasks.1c37522c", { v0: shifted }), t("features.tasks.e3e8be03", { v0: blocked }));
    }
    banner.setText(parts.join(" · "));
    banner.style.color = "var(--text-muted, #888)";
    banner.removeAttribute("role");
  }

  private updateCanvas(): void {
    const model = this.model;
    if (this.canvasEl === null || this.layerEl === null || model === null) {
      return;
    }
    this.canvasEl.style.height = `${Math.max(model.totalHeight, this.measureViewport())}px`;
    this.canvasEl.style.width = `${model.canvasWidth}px`;
    this.layerEl.style.width = `${model.canvasWidth}px`;
    // 竖网格：每 DAYW 一天一条淡线；quarter 档太密不画。
    if (model.dayWidth >= 8) {
      this.canvasEl.style.backgroundImage = `repeating-linear-gradient(to right, var(--background-modifier-border, #eee) 0 1px, transparent 1px ${model.dayWidth}px)`;
    } else {
      this.canvasEl.style.backgroundImage = "";
    }
  }

  /* ------------------------------------------------------------------ *
   * 绘制
   * ------------------------------------------------------------------ */

  private onScroll(): void {
    if (this.frameHandle !== null) {
      return;
    }
    this.frameHandle = window.requestAnimationFrame(() => {
      this.frameHandle = null;
      if (this.bodyEl === null) {
        return;
      }
      this.scrollTop = Math.max(0, this.bodyEl.scrollTop);
      this.scrollLeft = Math.max(0, this.bodyEl.scrollLeft);
      // 用户滚动就是视图状态的一部分（A4 关库重开后按这两值恢复）。
      this.state.scrollTop = this.scrollTop;
      this.state.scrollLeft = this.scrollLeft;
      if (this.ticksEl !== null) {
        this.ticksEl.style.transform = `translateX(${-this.scrollLeft}px)`;
      }
      this.paint(this.scrollTop);
    });
  }

  private applyScroll(left: number, top: number): void {
    if (this.bodyEl === null) {
      return;
    }
    this.bodyEl.scrollLeft = Math.max(0, left);
    this.bodyEl.scrollTop = Math.max(0, top);
    this.scrollLeft = Math.max(0, this.bodyEl.scrollLeft);
    this.scrollTop = Math.max(0, this.bodyEl.scrollTop);
    if (this.ticksEl !== null) {
      this.ticksEl.style.transform = `translateX(${-this.scrollLeft}px)`;
    }
  }

  private paint(top: number, force = false): void {
    const model = this.model;
    const layer = this.layerEl;
    if (model === null || layer === null) {
      return;
    }
    this.viewportH = this.viewportH > 0 ? this.viewportH : this.measureViewport();
    const total = model.bars.length;
    const win = barWindow(total, top, this.viewportH, GANTT_ROW_HEIGHT, ROW_OVERSCAN);
    const windowStart = win.start;
    const windowEnd = win.end;
    this.windowStart = windowStart;
    this.windowEnd = windowEnd;
    this.offsetY = windowStart * GANTT_ROW_HEIGHT;
    layer.style.transform = `translateY(${this.offsetY}px)`;
    // 标签列自身不滚动：位置直接按 scrollTop 归一（时间轴用 translateY(offsetY)，两者等价）。
    const viewTop = Math.max(0, top);

    if (force) {
      for (const mounted of this.mounted.values()) {
        mounted.row.remove();
        mounted.label.remove();
      }
      this.mounted.clear();
    }
    for (const [index, mounted] of [...this.mounted]) {
      if (index < windowStart || index >= windowEnd) {
        mounted.row.remove();
        mounted.label.remove();
        this.mounted.delete(index);
      }
    }
    for (let index = windowStart; index < windowEnd; index += 1) {
      const bar = model.bars[index];
      if (bar === undefined) {
        continue;
      }
      const existing = this.mounted.get(index);
      if (existing !== undefined) {
        existing.row.style.top = `${index * GANTT_ROW_HEIGHT - this.offsetY}px`;
        existing.label.style.top = `${index * GANTT_ROW_HEIGHT - viewTop}px`;
        continue;
      }
      const top = index * GANTT_ROW_HEIGHT - this.offsetY;
      const row = this.createRow(bar, top);
      layer.appendChild(row);
      const label = this.createLabel(bar, index * GANTT_ROW_HEIGHT - viewTop);
      this.labelsLayerEl?.appendChild(label);
      this.mounted.set(index, { row, label });
    }
  }

  /** 左列行首标签（不进时间轴的滚动坐标，因此不会被水平滚动带走、也不遮条）。 */
  private createLabel(bar: Bar, top: number): HTMLElement {
    const label = document.createElement("div");
    label.className = "sl-gantt-label";
    label.dataset["label"] = "1";
    label.dataset["path"] = bar.path;
    label.textContent = bar.issues.length === 0 ? bar.title : `${bar.title} · ${bar.issues.join("/")}`;
    label.title = `${bar.path} · ${bar.start} → ${bar.due}${bar.shifted === null ? "" : t("features.tasks.8d51359c", { v0: bar.baseStart })}`;
    label.style.position = "absolute";
    label.style.left = "0";
    label.style.top = `${top}px`;
    label.style.width = `${LABEL_WIDTH}px`;
    label.style.height = `${GANTT_ROW_HEIGHT}px`;
    label.style.lineHeight = `${GANTT_ROW_HEIGHT}px`;
    label.style.padding = "0 6px";
    label.style.boxSizing = "border-box";
    label.style.fontSize = "12px";
    label.style.overflow = "hidden";
    label.style.textOverflow = "ellipsis";
    label.style.whiteSpace = "nowrap";
    label.style.borderBottom = "1px solid var(--background-modifier-border, #f0f0f0)";
    label.style.color = bar.blocked ? "var(--text-muted, #888)" : "var(--text-normal, #222)";
    return label;
  }

  private createRow(bar: Bar, top: number): HTMLElement {
    // 行容器（时间轴坐标系；横向由 canvas 宽度撑开）。
    const row = document.createElement("div");
    row.className = "sl-gantt-row";
    row.dataset["row"] = String(bar.index + 1);
    row.dataset["path"] = bar.path;
    row.style.position = "absolute";
    row.style.left = "0";
    row.style.top = `${top}px`;
    row.style.height = `${GANTT_ROW_HEIGHT}px`;
    row.style.width = `${this.model?.canvasWidth ?? 0}px`;
    row.style.borderBottom = "1px solid var(--background-modifier-border, #f0f0f0)";
    if (bar.issues.length > 0) {
      row.dataset["issue"] = bar.issues.join(",");
    }

    const barEl = document.createElement("div");
    barEl.className = "sl-gantt-bar";
    barEl.dataset["bar"] = "1";
    barEl.dataset["path"] = bar.path;
    barEl.dataset["start"] = bar.start;
    barEl.dataset["due"] = bar.due;
    barEl.dataset["x"] = String(bar.x);
    barEl.dataset["w"] = String(bar.w);
    if (bar.shifted !== null) {
      barEl.dataset["shifted"] = bar.shifted;
    }
    if (bar.issues.length > 0) {
      barEl.dataset["issue"] = bar.issues.join(",");
    }
    barEl.style.position = "absolute";
    barEl.style.height = `${BAR_HEIGHT}px`;
    barEl.style.top = `${BAR_TOP}px`;
    barEl.style.left = `${bar.x}px`;
    barEl.style.width = `${Math.max(bar.w, 1)}px`;
    barEl.style.borderRadius = "3px";
    barEl.style.background = statusColor(bar.status);
    barEl.style.opacity = bar.blocked ? "0.55" : "1";
    if (bar.issues.includes("DEP-MISSING")) {
      // 边界表第 4 行：条尾虚线（前置已删，按原 start 画）。
      barEl.style.borderRight = "2px dashed var(--text-error, #d33)";
    }
    if (bar.issues.includes("BAR-BAD-RANGE") || bar.issues.includes("BAR-BAD-DATE")) {
      barEl.style.outline = "1px dashed var(--text-error, #d33)";
    }

    const handle = document.createElement("div");
    handle.className = "sl-gantt-bar-handle";
    handle.dataset["barHandle"] = "1";
    handle.dataset["path"] = bar.path;
    handle.style.position = "absolute";
    handle.style.right = "0";
    handle.style.top = "0";
    handle.style.width = "8px";
    handle.style.height = "100%";
    handle.style.cursor = "ew-resize";
    handle.style.background = "rgba(0,0,0,0.18)";
    barEl.appendChild(handle);
    row.appendChild(barEl);

    if (bar.shifted !== null) {
      const mark = document.createElement("div");
      mark.className = "sl-gantt-shifted";
      mark.dataset["shifted"] = bar.shifted;
      mark.textContent = `⇢ ${bar.shifted}`;
      mark.style.position = "absolute";
      mark.style.left = `${bar.x + bar.w + 4}px`;
      mark.style.top = `${BAR_TOP}px`;
      mark.style.fontSize = "10px";
      mark.style.lineHeight = `${BAR_HEIGHT}px`;
      mark.style.color = "var(--text-muted, #888)";
      row.appendChild(mark);
    }
    return row;
  }

  /* ------------------------------------------------------------------ *
   * 拖条右端改 due（唯一写路径，C-04 §2 单键写）
   * ------------------------------------------------------------------ */

  private onPointerDown(event: PointerEvent): void {
    const target = event.target as HTMLElement | null;
    const handle = target?.closest("[data-bar-handle]") as HTMLElement | null;
    if (handle === null) {
      return;
    }
    const path = handle.dataset["path"] ?? "";
    const bar = this.model?.bars.find((item) => item.path === path);
    if (bar === undefined) {
      return;
    }
    event.preventDefault();
    this.drag = {
      path,
      startX: event.clientX,
      originalDue: bar.due,
      bar,
      preview: bar.due,
      moved: false,
    };
  }

  private onPointerMove(event: PointerEvent): void {
    const drag = this.drag;
    if (drag === null) {
      return;
    }
    const deltaPx = event.clientX - drag.startX;
    if (Math.abs(deltaPx) < 1) {
      return;
    }
    const dayWidth = this.model?.dayWidth ?? 24;
    const next = resizeDue(drag.originalDue, deltaPx, dayWidth);
    if (next === null) {
      return;
    }
    drag.moved = true;
    drag.preview = next;
    const barEl = this.layerEl?.querySelector(
      `[data-bar][data-path="${cssEscape(drag.path)}"]`,
    ) as HTMLElement | null;
    if (barEl !== null) {
      barEl.style.width = `${Math.max(drag.bar.w + deltaPx, 1)}px`;
    }
    if (this.bannerEl !== null) {
      this.bannerEl.setText(t("features.tasks.58f9636d", { v0: drag.path, v1: drag.originalDue, v2: next }));
    }
  }

  private async onPointerUp(event: PointerEvent): Promise<void> {
    const drag = this.drag;
    if (drag === null) {
      return;
    }
    this.drag = null;
    if (!drag.moved) {
      this.renderBanner();
      return;
    }
    const dayWidth = this.model?.dayWidth ?? 24;
    const next = resizeDue(drag.originalDue, event.clientX - drag.startX, dayWidth);
    if (next === null || next === drag.originalDue) {
      this.renderBanner();
      this.paint(this.scrollTop, true);
      return;
    }
    await this.commitDue(drag.path, next);
  }

  /** 写 `due`：`processFrontMatter` 单键写（整篇其它键与未知字段由平台原样保留）。 */
  private async commitDue(path: string, due: string): Promise<void> {
    this.writeIndex += 1;
    const mutationId = deriveMutationId(nextMutationId(), this.writeIndex);
    const result = await writeFrontMatter(this.host.app, path, { due }, mutationId);
    this.lastEdit = {
      path,
      field: "due",
      from: String(this.model?.bars.find((bar) => bar.path === path)?.due ?? ""),
      to: due,
      ok: result.ok,
      code: result.ok ? "" : String(result.reason ?? result.error ?? "io"),
    };
    this.reloadModel();
    this.paint(this.scrollTop, true);
    this.writeStats();
    // 平台的 metadataCache 在 processFrontMatter 之后是异步重解析：先重绘一次当前模型，
    // 再延迟一拍补一次（否则拖完条宽要等下次滚动才更新，m3 的截图会停在旧 due）。
    this.scheduleRefresh(300);
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      if (this.bodyEl === null) {
        return;
      }
      this.reloadModel();
      this.paint(this.scrollTop, true);
      this.writeStats();
    }, delayMs);
  }

  /* ------------------------------------------------------------------ *
   * 证据快照
   * ------------------------------------------------------------------ */

  private writeStats(openedAt?: string): void {
    const model = this.model;
    const stats: GanttStats = {
      viewType: GANTT_VIEW_TYPE,
      openedAt: openedAt ?? new Date().toISOString(),
      zoom: this.state.zoom,
      dayWidth: model?.dayWidth ?? dayWidthFor(this.state.zoom),
      rangeStart: this.state.rangeStart,
      rows: model?.bars.length ?? 0,
      bars: model?.bars.length ?? 0,
      domBars: this.layerEl?.querySelectorAll("[data-bar]").length ?? 0,
      windowStart: this.windowStart,
      windowEnd: this.windowEnd,
      offsetY: this.offsetY,
      totalHeight: model?.totalHeight ?? 0,
      canvasWidth: model?.canvasWidth ?? 0,
      scrollLeft: this.scrollLeft,
      scrollTop: this.scrollTop,
      viewportHeight: this.viewportH,
      rowHeight: GANTT_ROW_HEIGHT,
      cycle: model?.cycle === null || model?.cycle === undefined ? null : { error: model.cycle.error, cycle: [...model.cycle.cycle] },
      orphans: model?.orphans.length ?? 0,
      missingDeps: model?.missingDeps ?? 0,
      badRange: model?.badRange ?? 0,
      badDate: model?.badDate ?? 0,
      skeletonRows: this.skeletonRows,
      firstFrameMs: this.firstFrameMs,
      openToBarsMs: this.openToBarsMs,
      deferredAtOnOpen: this.deferredAtOnOpen,
      buildMs: this.buildMs,
      lastEdit: this.lastEdit,
    };
    const scope = globalThis as Record<string, unknown>;
    scope["__SL_GANTT_STATS__"] = stats;
    scope["__SL_GANTT_BARS__"] = {
      at: stats.openedAt,
      zoom: stats.zoom,
      dayWidth: stats.dayWidth,
      rangeStart: stats.rangeStart,
      cycle: stats.cycle,
      orphans: model?.orphans ?? [],
      bars: (model?.bars ?? []).map((bar) => ({
        path: bar.path,
        title: bar.title,
        start: bar.start,
        baseStart: bar.baseStart,
        due: bar.due,
        shifted: bar.shifted,
        blocked: bar.blocked,
        x: bar.x,
        w: bar.w,
        issues: bar.issues,
      })),
    };
  }
}

function toDependencyList(value: unknown): string[] {
  if (typeof value === "string") {
    return value.length === 0 ? [] : [value];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function statusColor(status: string): string {
  if (status === "done") {
    return "#3f9c5a";
  }
  if (status === "doing") {
    return "#3b76c4";
  }
  if (status === "blocked") {
    return "#c4663b";
  }
  if (status === "cancelled") {
    return "#9a9a9a";
  }
  return "#6b8fb5";
}

/** `querySelector` 里的路径转义（路径含 `/`、`.` 时也能命中）。 */
function cssEscape(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

/** 打开甘特（命令 `open-gantt` 与 CDP 共用）：可选 `state` 预置缩放/滚动/时间窗。 */
export async function openGantt(app: App, state?: unknown): Promise<WorkspaceLeaf> {
  const leaf = app.workspace.getLeaf(true);
  const viewState: { type: string; active: boolean; state?: Record<string, unknown> } = {
    type: GANTT_VIEW_TYPE,
    active: true,
  };
  if (state !== undefined) {
    viewState.state = { ...parseGanttState(state) };
  }
  await leaf.setViewState(viewState);
  await loadDeferredLeaf(leaf);
  return leaf;
}

/** C-02：卸载/禁用时反注册——关掉本插件的甘特 leaf。 */
export function detachGantt(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[] } }): number {
  const leaves = app.workspace.getLeavesOfType(GANTT_VIEW_TYPE);
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}
