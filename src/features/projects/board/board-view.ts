/**
 * P-25 / 动作 4–5 · 任务看板视图（`sunlight-task-board`）。
 *
 * 分层（A1/A3 的拖拽与撤销可在 Node 里用磁盘宿主复算，不经 Obsidian）：
 * - 纯模型：`BoardSession` 只依赖 `BoardWritePort`（读/写 status）；
 * - 视图壳 `BoardView extends ItemView`：原生 dragstart/dragover/drop + `Platform.isMobile`
 *   的两步点选通道，写库仍只经 `core/mutation/process.ts`；
 * - 写路径唯一：`drop → writeFrontMatter 只改 status → mutationId 自增一次 → sunlight:write`；
 * - 撤销：drop 成功后才压 1 条 `{path, before:{status}, after:{status}}`，`undo()` 写回 `from`，
 *   同 mutationId 的回声事件按 C-04 丢弃（并把 base id 交给 loop-guard 判）。
 *
 * 性能：每列复用 `core/view-kit/virtual-list.ts` 的 `computeWindow`（ROW=44、overscan=8），
 * 拖拽只重绘源/目标两列的窗口，不整板重建（失败模式②：撤销一次跳两步 / 整板 >300ms）。
 */
import { ItemView, Platform, type App, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { EventBus, toIsoTimestamp } from "../../../core/event-bus/bus";
import { LOOP_GUARD_WINDOW_MS } from "../../../core/event-bus/loop-guard";
import { deriveMutationId, nextMutationId } from "../../../core/mutation/mutation-id";
import { writeFrontMatter } from "../../../core/mutation/process";
import type { SunlightSettings } from "../../../core/settings/schema";
import { UndoStack, type UndoEntry, type UndoItem } from "../../../core/view-kit/undo-stack";
import {
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  ScrollFrameCoalescer,
  computeWindow,
  mountVirtualRows,
  type MountedRow,
  type RowMount,
  type VirtualRow,
} from "../../../core/view-kit/virtual-list";
import { loadDeferredLeaf } from "../../../core/view-kit/workbench";
import { applyEnumSymbol } from "../../../core/enums/display";
import { createDefaultEnumCatalog, type EnumCatalog } from "../../../core/enums";
import { enumDisplayContext, loadEnumCatalogForApp } from "../../tasks/enums/context";
import { summarize } from "./card-summary";
import {
  BOARD_GROUP_BY_VALUES,
  BOARD_PRIORITY_ORDER,
  BOARD_STATUS_ORDER,
  DEFAULT_BOARD_HIDDEN_COLUMNS,
  UNGROUPED_COLUMN_KEY,
  buildBoardLayout,
  cardFlag,
  isBoardGroupBy,
  noteToBoardRow,
  type BoardColumn,
  type BoardGroupBy,
  type BoardLayout,
  type BoardRow,
} from "./columns";
import type { SameSourceRow } from "../../../core/view-kit/row-snapshot";
import { exportSnapshot } from "./export-snapshot";
import { t } from "../../../core/i18n/index";

export const BOARD_VIEW_TYPE = "sunlight-task-board";
export const BOARD_COMMAND_ID = "open-task-board";
/** 与 virtual-list 的默认行高一致；卡片摘要 3 行刚好放进 44px。 */
export const BOARD_ROW_HEIGHT = DEFAULT_ROW_HEIGHT;
/** 卡片与下一张卡之间留 4px（行高仍按 44 虚拟化，只缩卡片本体高度）。 */
export const BOARD_CARD_GAP = 4;
export const BOARD_OVERSCAN = DEFAULT_OVERSCAN;

/* ------------------------------------------------------------------ *
 * 视图状态（C-02 §3）：getViewState 纯函数，滚动位置按列保存。
 * ------------------------------------------------------------------ */

export interface BoardViewState {
  schemaVersion: 1;
  viewType: string;
  groupBy: BoardGroupBy;
  /** 列 key → scrollTop；恢复时按该列行号对齐。 */
  scrollTop: Record<string, number>;
}

export function defaultBoardViewState(groupBy: BoardGroupBy = "status"): BoardViewState {
  return { schemaVersion: 1, viewType: BOARD_VIEW_TYPE, groupBy, scrollTop: {} };
}

export function normalizeBoardViewState(
  raw: unknown,
  groupByFallback: BoardGroupBy = "status",
): BoardViewState {
  const next = defaultBoardViewState(groupByFallback);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return next;
  }
  const source = raw as Record<string, unknown>;
  if (source.schemaVersion !== undefined && source.schemaVersion !== 1) {
    console.warn("[sunlight] VW02 不识别的看板 schemaVersion，整体回默认");
    return next;
  }
  if (isBoardGroupBy(source.groupBy)) {
    next.groupBy = source.groupBy;
  }
  if (typeof source.scrollTop === "object" && source.scrollTop !== null && !Array.isArray(source.scrollTop)) {
    for (const [key, value] of Object.entries(source.scrollTop as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        next.scrollTop[key] = value;
      }
    }
  }
  return next;
}

/* ------------------------------------------------------------------ *
 * 拖拽/点选模式（失败模式④：移动端缺 Platform.isMobile 分支）。
 * ------------------------------------------------------------------ */

export type BoardDragMode = "drag" | "tap-select";

export function boardDragMode(isMobile: boolean): BoardDragMode {
  return isMobile ? "tap-select" : "drag";
}

/** 两步点选通道：先选卡，再点目标列；返回要写的目标列 key（null = 无效）。 */
export function mobileDropTarget(selectedPath: string | null, columnKey: string | null): string | null {
  if (selectedPath === null || selectedPath === "" || columnKey === null || columnKey === "") {
    return null;
  }
  return columnKey;
}

/** 同列 drop：不写库、mutationId 不递增、撤销栈不新增（边界表第 1 行）。 */
export function isSameColumnDrop(from: string, to: string): boolean {
  return from === to;
}

/** 状态值 → 实际渲染列 key：未知/缺省/被隐藏的 cancelled 都落在未分组列。 */
export function boardColumnKeyForStatus(
  status: string,
  statusOrder: readonly string[] = BOARD_STATUS_ORDER,
): string {
  if (status === "" || !statusOrder.includes(status)) {
    return UNGROUPED_COLUMN_KEY;
  }
  return DEFAULT_BOARD_HIDDEN_COLUMNS.includes(status) ? UNGROUPED_COLUMN_KEY : status;
}

/* ------------------------------------------------------------------ *
 * Ctrl+Z（与表格同口径：一次按键弹一条；空栈返回 false 且不写库）。
 * ------------------------------------------------------------------ */

export interface BoardUndoKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface BoardUndoContext {
  undo: () => Promise<boolean>;
  onUndone?: () => void;
}

export function isBoardUndoKey(event: BoardUndoKeyEvent): boolean {
  return (event.ctrlKey === true || event.metaKey === true) && event.key.toLowerCase() === "z";
}

export async function handleBoardUndoShortcut(
  event: BoardUndoKeyEvent,
  context: BoardUndoContext,
): Promise<boolean> {
  if (!isBoardUndoKey(event)) {
    return false;
  }
  event.preventDefault?.();
  const undone = await context.undo();
  if (undone) {
    context.onUndone?.();
  }
  return undone;
}

/* ------------------------------------------------------------------ *
 * 可复算的看板会话：drop / undo / 冲突检测 / 回声丢弃。
 * ------------------------------------------------------------------ */

export interface BoardWritePort {
  /** 读库内当前 status（空串 = 缺 status）。 */
  readStatus(path: string): string;
  /** 只改 status 单键；成功/失败返回。 */
  writeStatus(path: string, status: string, mutationId: string): Promise<{ ok: boolean; error?: string }>;
  /** 写成功后发 `sunlight:write`；`undo()` 用 drop 的 base mutationId 发，供 C-04 丢弃回声。 */
  emitWrite?(mutationId: string, path: string): void;
}

export interface BoardSessionOptions {
  rows: readonly BoardRow[];
  groupBy?: BoardGroupBy;
  hiddenColumns?: readonly string[];
  /** 状态列顺序（默认内置五值）；由视图层按枚举偏好传入。 */
  statusOrder?: readonly string[];
  /** 优先级列顺序（默认内置四值）。 */
  priorityOrder?: readonly string[];
  port: BoardWritePort;
  capacity?: number;
  now?: () => number;
}

export type BoardDropCode =
  | "ok"
  | "same-column"
  | "not-a-status-column"
  | "conflict"
  | "write-failed"
  | "missing-row";

export interface BoardDropResult {
  ok: boolean;
  code: BoardDropCode;
  path: string;
  from: string;
  to: string;
  mutationId?: string;
  /** 冲突时库内现行值（已刷新到行上）。 */
  live?: string;
  error?: string;
}

export class BoardSession {
  readonly groupBy: BoardGroupBy;
  readonly hiddenColumns: readonly string[];
  readonly statusOrder: readonly string[];
  readonly priorityOrder: readonly string[];
  readonly undoStack: UndoStack;
  private layout: BoardLayout;
  private readonly rowIndex = new Map<string, BoardRow>();
  private readonly port: BoardWritePort;
  private readonly now: () => number;
  private readonly recentMutations = new Map<string, number>();
  /** 本会话写过的 path → 最后写入值；用于避免平台 metadataCache 滞后造成的假冲突。 */
  private readonly lastWritten = new Map<string, string>();

  constructor(options: BoardSessionOptions) {
    this.groupBy = options.groupBy ?? "status";
    this.hiddenColumns = options.hiddenColumns ?? DEFAULT_BOARD_HIDDEN_COLUMNS;
    this.statusOrder = options.statusOrder ?? BOARD_STATUS_ORDER;
    this.priorityOrder = options.priorityOrder ?? BOARD_PRIORITY_ORDER;
    this.port = options.port;
    this.now = options.now ?? (() => Date.now());
    const rows = options.rows.map((row) => ({ ...row }));
    for (const row of rows) {
      this.rowIndex.set(row.path, row);
    }
    this.layout = buildBoardLayout(rows, this.groupBy, {
      hiddenColumns: this.hiddenColumns,
      statusOrder: this.statusOrder,
      priorityOrder: this.priorityOrder,
    });
    this.undoStack = new UndoStack({
      capacity: options.capacity ?? 50,
      apply: (item, entry) => this.applyUndo(item, entry),
    });
  }

  get model(): BoardLayout {
    return this.layout;
  }

  get undoDepth(): number {
    return this.undoStack.depth;
  }

  row(path: string): BoardRow | undefined {
    return this.rowIndex.get(path);
  }

  /** drop：先写库成功，再改内存列/计数，最后压撤销栈；同列 drop 全不动作。 */
  async drop(path: string, targetKey: string): Promise<BoardDropResult> {
    const row = this.rowIndex.get(path);
    if (row === undefined) {
      return { ok: false, code: "missing-row", path, from: "", to: targetKey };
    }
    const from = row.status;
    if (this.groupBy !== "status") {
      return { ok: false, code: "not-a-status-column", path, from, to: targetKey };
    }
    if (!this.statusOrder.includes(targetKey)) {
      return { ok: false, code: "not-a-status-column", path, from, to: targetKey };
    }
    const to = targetKey;
    if (isSameColumnDrop(from, to)) {
      return { ok: false, code: "same-column", path, from, to };
    }
    // 两窗口同拖：本会话此前没写过这张卡，而库内 status 已不是加载时的值 → 冲突，提示并刷新。
    const live = this.port.readStatus(path);
    if (this.lastWritten.get(path) === undefined && live !== from && live !== "") {
      this.applyStatus(row, live);
      return { ok: false, code: "conflict", path, from, to, live };
    }
    const mutationId = nextMutationId();
    const written = await this.port.writeStatus(path, to, mutationId);
    if (!written.ok) {
      return { ok: false, code: "write-failed", path, from, to, error: written.error };
    }
    this.lastWritten.set(path, to);
    this.applyStatus(row, to);
    this.undoStack.push({
      id: mutationId,
      at: this.now(),
      source: "batch",
      // 每次 drop 一手，禁止 800ms 合并把两次拖拽合成一步（失败模式②）。
      merge: false,
      items: [{ path, before: { status: from }, after: { status: to } }],
    });
    this.markMutation(mutationId);
    this.port.emitWrite?.(mutationId, path);
    return { ok: true, code: "ok", path, from, to, mutationId };
  }

  /** Ctrl+Z：一次弹一条；空栈返回 false（A3 第二次按）。 */
  async undo(): Promise<boolean> {
    const entry = await this.undoStack.undoEntry();
    return entry !== undefined;
  }

  /** C-04：5 秒内同 mutationId 的回声事件应丢弃（视图层不再刷新行）。 */
  shouldIgnoreEcho(mutationId: string): boolean {
    const at = this.recentMutations.get(mutationId);
    return at !== undefined && this.now() - at <= LOOP_GUARD_WINDOW_MS;
  }

  private markMutation(mutationId: string): void {
    this.recentMutations.set(mutationId, this.now());
  }

  private async applyUndo(item: UndoItem, entry: UndoEntry): Promise<void> {
    const before = typeof item.before["status"] === "string" ? item.before["status"] : "";
    // 物理写用派生 id，事件信封复用 drop 的 base id → loop-guard 判定为回声并丢弃。
    const derived = deriveMutationId(entry.id, 1);
    const written = await this.port.writeStatus(item.path, before, derived);
    if (!written.ok) {
      throw new Error(written.error ?? "undo write failed");
    }
    this.lastWritten.set(item.path, before);
    const row = this.rowIndex.get(item.path);
    if (row !== undefined) {
      this.applyStatus(row, before);
    }
    this.markMutation(entry.id);
    this.port.emitWrite?.(entry.id, item.path);
  }

  /** 把行从当前列搬到新状态列，并 O(1) 改两个计数。 */
  private applyStatus(row: BoardRow, status: string): void {
    const source = this.columnOf(row);
    row.status = status;
    const target = this.columnOf(row);
    if (source === target) {
      return;
    }
    const index = source.rows.indexOf(row);
    if (index >= 0) {
      source.rows.splice(index, 1);
    }
    target.rows.push(row);
    this.layout.counts[source.key] = Math.max(0, (this.layout.counts[source.key] ?? 0) - 1);
    this.layout.counts[target.key] = (this.layout.counts[target.key] ?? 0) + 1;
  }

  private columnOf(row: BoardRow): BoardColumn {
    if (this.groupBy === "status") {
      const key = row.status;
      const hidden = this.hiddenColumns.includes(key);
      if (key !== "" && !hidden && this.statusOrder.includes(key)) {
        const column = this.layout.columns.find((item) => item.key === key);
        if (column !== undefined) {
          return column;
        }
      }
      return this.layout.ungrouped;
    }
    if (this.groupBy === "priority") {
      const column = this.layout.columns.find((item) => item.key === row.priority);
      return column ?? this.layout.ungrouped;
    }
    const column = this.layout.columns.find((item) => item.key === row.area);
    return column ?? this.layout.ungrouped;
  }
}

/* ------------------------------------------------------------------ *
 * 视图壳
 * ------------------------------------------------------------------ */

export interface BoardViewHost {
  app: App;
  settings: SunlightSettings;
}

interface ColumnView {
  column: BoardColumn;
  rootEl: HTMLElement;
  bodyEl: HTMLElement;
  canvasEl: HTMLElement;
  layerEl: HTMLElement;
  countEl: HTMLElement;
  mounted: Map<string, MountedRow>;
  scroller: ScrollFrameCoalescer;
  scrollTop: number;
  viewportH: number;
}

export interface BoardStats {
  view: string;
  groupBy: BoardGroupBy;
  columns: string[];
  counts: Record<string, number>;
  total: number;
  rendered: number;
  undoDepth: number;
  lastDrop: BoardDropResult | null;
  mode: BoardDragMode;
  mobileSelected: string | null;
}

export class BoardView extends ItemView {
  /** T25：状态/优先级符号显示目录（打开时从偏好读取）。 */
  private enumCatalog: EnumCatalog = createDefaultEnumCatalog();
  private readonly host: BoardViewHost;
  private readonly bus: EventBus;
  private readonly ownsBus: boolean;
  private session: BoardSession | null = null;
  private state: BoardViewState = defaultBoardViewState();
  private shellEl: HTMLElement | null = null;
  private boardEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private views = new Map<string, ColumnView>();
  private unsubscribe: (() => void) | null = null;
  private draggingPath: string | null = null;
  private mobileSelected: string | null = null;
  private lastDrop: BoardDropResult | null = null;

  constructor(leaf: WorkspaceLeaf, host: BoardViewHost, bus?: EventBus) {
    super(leaf);
    this.host = host;
    this.bus = bus ?? new EventBus();
    this.ownsBus = bus === undefined;
  }

  override getViewType(): string {
    return BOARD_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "任务看板";
  }

  override getIcon(): string {
    return "kanban";
  }

  override async onOpen(): Promise<void> {
    await loadDeferredLeaf(this.leaf);
    this.state = normalizeBoardViewState(this.state, this.currentGroupBy());
    this.unsubscribe = this.bus.subscribe("sunlight:write", (event) => {
      // 自己写的回声按 C-04 丢弃；外部写才重载。
      if (this.session?.shouldIgnoreEcho(event.mutationId) === true) {
        return;
      }
      this.reload();
    });
    this.registerDomEvent(document, "keydown", (event) => {
      if (this.host.app.workspace.activeLeaf?.view !== this) {
        return;
      }
      void handleBoardUndoShortcut(event as KeyboardEvent, {
        undo: async () => this.session?.undo() ?? false,
        onUndone: () => this.repaintAll(),
      });
    });
    this.enumCatalog = await loadEnumCatalogForApp(this.host.app);
    this.reload();
  }

  override async onClose(): Promise<void> {
    for (const view of this.views.values()) {
      view.scroller.dispose();
    }
    this.views.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.ownsBus) {
      this.bus.dispose();
    }
    this.contentEl.empty();
    this.shellEl = null;
    this.boardEl = null;
    this.bannerEl = null;
    this.session = null;
    this.mobileSelected = null;
    this.draggingPath = null;
  }

  override getState(): Record<string, unknown> {
    const snapshot: BoardViewState = { ...this.state, groupBy: this.currentGroupBy() };
    return JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    this.setViewStateFrom(state);
  }

  /** C-02：纯函数式读取（只读内存，不读时钟/随机数）。 */
  getViewState(): BoardViewState {
    const snapshot: BoardViewState = { ...this.state, groupBy: this.currentGroupBy() };
    return JSON.parse(JSON.stringify(snapshot)) as BoardViewState;
  }

  /**
   * P-26：同源门禁的看板侧出口 —— 只读会话内存模型 `BoardSession.model`，不重读 vault、不改状态。
   * 会话还没建（`onOpen` 未完成 / 已关闭）时返回空数组，由门禁按「缺行」处理。
   */
  exportSnapshot(): SameSourceRow[] {
    const model = this.session?.model;
    return model === undefined ? [] : exportSnapshot(model);
  }

  async setViewState(next: unknown): Promise<void> {
    this.setViewStateFrom(next);
  }

  private setViewStateFrom(next: unknown): void {
    this.state = normalizeBoardViewState(next, this.currentGroupBy());
    if (this.boardEl !== null) {
      this.renderBoard();
    }
  }

  private currentGroupBy(): BoardGroupBy {
    const raw = this.host.settings.tasks.boardGroupBy;
    return isBoardGroupBy(raw) ? raw : "status";
  }

  private hostPort(): BoardWritePort {
    return {
      readStatus: (path) => {
        const file = this.host.app.vault.getAbstractFileByPath(path);
        const frontmatter =
          file === null ? undefined : this.host.app.metadataCache.getFileCache(file as TFile)?.frontmatter;
        const status = frontmatter?.["status"];
        return typeof status === "string" ? status : "";
      },
      writeStatus: async (path, status, mutationId) => {
        const written = await writeFrontMatter(this.host.app, path, { status }, mutationId);
        return written.ok ? { ok: true } : { ok: false, error: written.error ?? written.reason };
      },
      emitWrite: (mutationId, path) => {
        // 不加 authorized：让 loop-guard 看到这次写，undo 复用 base id 时按 C-04 丢弃回声。
        this.bus.emit(
          "sunlight:write",
          { mutationId, source: "feature.task-board", paths: [path], ts: toIsoTimestamp() },
          { authorized: false },
        );
      },
    };
  }

  private reload(): void {
    const rows: BoardRow[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined || frontmatter["type"] !== "task") {
        continue;
      }
      rows.push(noteToBoardRow(file as TFile, frontmatter));
    }
    this.session = new BoardSession({
      rows,
      groupBy: this.currentGroupBy(),
      hiddenColumns: DEFAULT_BOARD_HIDDEN_COLUMNS,
      statusOrder: this.enumOrder("status", BOARD_STATUS_ORDER),
      priorityOrder: this.enumOrder("priority", BOARD_PRIORITY_ORDER),
      port: this.hostPort(),
      capacity: this.host.settings.tasks.undoDepth,
    });
    this.renderBoard();
  }

  /** 枚举偏好里的值顺序；偏好里找不到定义或定义被清空时回退内置顺序。 */
  private enumOrder(field: "status" | "priority", fallback: readonly string[]): readonly string[] {
    const definition = this.enumCatalog.get(field);
    const values = definition?.values.map((item) => item.value) ?? [];
    return values.length > 0 ? values : fallback;
  }

  private renderBoard(): void {
    if (this.session === null) {
      return;
    }
    for (const view of this.views.values()) {
      view.scroller.dispose();
    }
    this.views.clear();
    this.contentEl.empty();
    this.shellEl = this.contentEl.createDiv({ cls: "sl-task-board" });
    const header = this.shellEl.createDiv({ cls: "sl-task-board-header" });
    header.createEl("h2", { text: t("features.projects.7d2aacfb") });
    header.createEl("span", { cls: "sl-board-groupby", text: t("features.projects.52186b6e", { v0: this.session.groupBy }) });
    this.bannerEl = header.createDiv({ cls: "sl-board-banner" });
    this.bannerEl.setAttr("role", "status");
    this.bannerEl.setAttr("aria-live", "polite");
    this.boardEl = this.shellEl.createDiv({ cls: "sl-task-board-columns" });
    for (const column of this.session.model.columns) {
      if (column.isUngrouped && column.rows.length === 0) {
        continue;
      }
      this.createColumnView(column);
    }
    this.writeStats();
  }

  private createColumnView(column: BoardColumn): void {
    if (this.boardEl === null) {
      return;
    }
    const rootEl = this.boardEl.createDiv({ cls: "sl-board-column" });
    rootEl.dataset.column = column.key;
    rootEl.dataset.groupby = column.groupBy;
    const head = rootEl.createDiv({ cls: "sl-board-column-head" });
    const titleEl = head.createSpan({ cls: "sl-board-column-title" });
    if (
      !column.isUngrouped &&
      (column.groupBy === "status" || column.groupBy === "priority")
    ) {
      const resolved = applyEnumSymbol(titleEl, column.groupBy, column.key, enumDisplayContext(this.enumCatalog));
      if (resolved === null) {
        titleEl.setText(column.label);
      }
    } else {
      titleEl.setText(column.label);
    }
    const countEl = head.createSpan({ cls: "sl-board-count" });
    countEl.dataset.count = column.key;
    countEl.setText(String(column.rows.length));
    const bodyEl = rootEl.createDiv({ cls: "sl-board-column-body" });
    // R2 整改：列体高度由 flex 分配（整板 100% 高），不再用 calc(100vh - 150px)
    // —— 那个魔法数会让整板高于视口、页面级滚动，滚动时列头与卡片错位。
    bodyEl.style.setProperty("overflow-y", "auto");
    const canvasEl = bodyEl.createDiv({ cls: "sl-board-canvas" });
    canvasEl.style.setProperty("position", "relative");
    const layerEl = canvasEl.createDiv({ cls: "sl-board-layer" });
    layerEl.style.setProperty("position", "absolute");
    layerEl.style.setProperty("left", "0");
    layerEl.style.setProperty("right", "0");
    layerEl.style.setProperty("top", "0");
    const view: ColumnView = {
      column,
      rootEl,
      bodyEl,
      canvasEl,
      layerEl,
      countEl,
      mounted: new Map(),
      scroller: new ScrollFrameCoalescer((top) => this.paintColumn(view, top), {
        request: (handler) => window.requestAnimationFrame(handler),
        cancel: (handle) => window.cancelAnimationFrame(handle),
      }),
      scrollTop: this.state.scrollTop[column.key] ?? 0,
      viewportH: 0,
    };
    this.views.set(column.key, view);
    bodyEl.scrollTop = view.scrollTop;
    bodyEl.addEventListener("scroll", () => view.scroller.push(bodyEl.scrollTop));
    bodyEl.addEventListener("dragover", (event) => this.onDragOver(event, rootEl));
    bodyEl.addEventListener("dragleave", () => rootEl.removeClass("is-dragover"));
    bodyEl.addEventListener("drop", (event) => this.onDrop(event));
    bodyEl.addEventListener("click", (event) => this.onColumnClick(event, column.key));
    this.paintColumn(view);
  }

  /** 列内虚拟滚动：只挂窗口内的卡片（10k 卡不整板建 DOM）。 */
  private paintColumn(view: ColumnView, scrollTop?: number): void {
    if (scrollTop !== undefined) {
      view.scrollTop = Math.max(0, scrollTop);
      this.state.scrollTop[view.column.key] = view.scrollTop;
    }
    if (view.viewportH <= 0) {
      view.viewportH = view.bodyEl.clientHeight > 0 ? view.bodyEl.clientHeight : 800;
    }
    const win = computeWindow(
      view.column.rows.length,
      view.scrollTop,
      view.viewportH,
      BOARD_ROW_HEIGHT,
      BOARD_OVERSCAN,
    );
    const rows: VirtualRow[] = [];
    for (let index = win.start; index < win.end; index += 1) {
      const row = view.column.rows[index];
      if (row !== undefined) {
        rows.push({ key: row.path, index, top: index * BOARD_ROW_HEIGHT - win.offsetY });
      }
    }
    mountVirtualRows(this.mountFor(view), rows, win);
    view.countEl.setText(String(view.column.rows.length));
    view.canvasEl.style.setProperty("height", `${win.totalHeight}px`);
  }

  private mountFor(view: ColumnView): RowMount {
    return {
      mounted: view.mounted,
      create: (row) => this.createCard(view, row),
      remove: (handle) => (handle as MountedRow & { el?: HTMLElement }).el?.remove(),
      update: (row, handle) => handle.setTop(row.top),
      setOffset: (offsetY) => view.layerEl.style.setProperty("transform", `translateY(${offsetY}px)`),
      setTotalHeight: () => undefined,
    };
  }

  private createCard(view: ColumnView, virtualRow: VirtualRow): MountedRow {
    const row = view.column.rows[virtualRow.index];
    const el = view.layerEl.createDiv({ cls: "sl-board-card" });
    const handle: MountedRow & { el?: HTMLElement } = {
      key: virtualRow.key,
      el,
      setTop: (top: number) => el.style.setProperty("top", `${top}px`),
    };
    if (row === undefined) {
      el.setText("ROW-BAD-FM");
      return handle;
    }
    el.dataset.card = "1";
    el.dataset.path = row.path;
    el.style.setProperty("position", "absolute");
    el.style.setProperty("left", "0");
    el.style.setProperty("right", "0");
    el.style.setProperty("height", `${BOARD_ROW_HEIGHT - BOARD_CARD_GAP}px`);
    el.style.setProperty("top", `${virtualRow.top}px`);
    el.draggable = boardDragMode(Platform.isMobile) === "drag" && this.session?.groupBy === "status";
    // T32/I-010：键盘可达。Enter/Space 打开任务笔记；左右方向键在状态列间移动卡片。
    el.tabIndex = 0;
    el.setAttr("role", "button");
    const summary = summarize(row);
    const flag = cardFlag(row);
    const accessibleName = [summary.title, summary.meta].filter((part) => part !== "").join("，");
    el.setAttr("aria-label", accessibleName === "" ? row.path : accessibleName);
    el.setAttr("title", `${row.path} · Enter 打开 · ←/→ 移动状态`);
    if (flag !== null) {
      el.createDiv({ cls: "sl-board-card-flag", text: flag });
    }
    el.createDiv({ cls: "sl-board-card-title", text: summary.title });
    if (summary.meta !== "") {
      el.createDiv({ cls: "sl-board-card-meta", text: summary.meta });
    }
    el.addEventListener("dragstart", (event) => this.onDragStart(event, row.path));
    el.addEventListener("dragend", () => this.clearDragState());
    el.addEventListener("click", (event) => this.onCardClick(event, row.path));
    el.addEventListener("keydown", (event) => this.onCardKeyDown(event, row.path));
    return handle;
  }

  private onCardKeyDown(event: KeyboardEvent, path: string): void {
    if (event.target !== event.currentTarget) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      void this.host.app.workspace.openLinkText(path, "", true);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const target = this.keyboardStatusTarget(path, event.key === "ArrowRight" ? 1 : -1);
      if (target === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void this.performDrop(path, target, { focusPath: path });
    }
  }

  /** 键盘移动目标：当前可见状态列的相邻列；未分组/未知值落到首列（右）或末列（左）。 */
  private keyboardStatusTarget(path: string, direction: -1 | 1): string | null {
    const session = this.session;
    if (session === null || session.groupBy !== "status") {
      return null;
    }
    const row = session.row(path);
    if (row === undefined) {
      return null;
    }
    const keys = session.model.columns
      .filter((column) => !column.isUngrouped && column.groupBy === "status")
      .map((column) => column.key);
    if (keys.length === 0) {
      return null;
    }
    const index = keys.indexOf(row.status);
    const nextIndex =
      index < 0
        ? direction > 0
          ? 0
          : keys.length - 1
        : Math.max(0, Math.min(keys.length - 1, index + direction));
    const next = keys[nextIndex];
    return next === undefined || next === row.status ? null : next;
  }

  private onDragStart(event: DragEvent, path: string): void {
    this.draggingPath = path;
    if (event.dataTransfer !== null) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", path);
    }
  }

  private onDragOver(event: DragEvent, rootEl: HTMLElement): void {
    event.preventDefault();
    if (event.dataTransfer !== null) {
      event.dataTransfer.dropEffect = "move";
    }
    rootEl.addClass("is-dragover");
  }

  private onDrop(event: DragEvent): void {
    event.preventDefault();
    const key = this.resolveColumnKey(event);
    const path = this.draggingPath ?? event.dataTransfer?.getData("text/plain") ?? "";
    this.clearDragState();
    if (key === null || path === "") {
      return;
    }
    void this.performDrop(path, key);
  }

  private resolveColumnKey(event: DragEvent): string | null {
    const point =
      typeof document.elementFromPoint === "function"
        ? (document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null)
        : null;
    const hit =
      point?.closest("[data-column]") ??
      (event.target as HTMLElement | null)?.closest("[data-column]") ??
      null;
    const key = (hit as HTMLElement | null)?.dataset["column"];
    return key ?? null;
  }

  private clearDragState(): void {
    this.draggingPath = null;
    for (const view of this.views.values()) {
      view.rootEl.removeClass("is-dragover");
    }
  }

  private onCardClick(event: MouseEvent, path: string): void {
    if (boardDragMode(Platform.isMobile) !== "tap-select") {
      return;
    }
    // 两步点选：点卡只选卡，不能冒泡到列触发 drop。
    event.stopPropagation();
    this.mobileSelected = this.mobileSelected === path ? null : path;
    for (const element of Array.from(this.contentEl.querySelectorAll("[data-card]"))) {
      (element as HTMLElement).toggleClass("is-selected", (element as HTMLElement).dataset["path"] === this.mobileSelected);
    }
    this.writeStats();
  }

  private onColumnClick(event: MouseEvent, columnKey: string): void {
    if (boardDragMode(Platform.isMobile) !== "tap-select") {
      return;
    }
    const target = mobileDropTarget(this.mobileSelected, columnKey);
    if (target === null) {
      return;
    }
    event.stopPropagation();
    const path = this.mobileSelected;
    this.mobileSelected = null;
    if (path !== null) {
      void this.performDrop(path, target);
    }
    this.writeStats();
  }

  private async performDrop(
    path: string,
    columnKey: string,
    options: { focusPath?: string } = {},
  ): Promise<void> {
    if (this.session === null) {
      return;
    }
    const result = await this.session.drop(path, columnKey);
    this.lastDrop = result;
    if (result.code === "conflict") {
      this.setBanner(t("features.projects.a0e1ccd3", { v0: result.live ?? t("features.projects.82ca4a6b") }));
      this.reload();
      return;
    }
    if (result.code === "same-column") {
      this.setBanner(t("features.projects.17f1dcc8"));
      return;
    }
    if (!result.ok) {
      this.setBanner(`${result.code}${result.error === undefined ? "" : `：${result.error}`}`);
      return;
    }
    this.setBanner(t("features.projects.1e6a64e8", { v0: result.from || t("features.projects.9e1138c9"), v1: result.to }));
    // 只重绘源/目标两列窗口，不整板重渲染。from 为空/未知/隐藏时源列是未分组。
    const source = this.views.get(boardColumnKeyForStatus(result.from, this.session.statusOrder));
    const target = this.views.get(result.to);
    if (source !== undefined) {
      this.paintColumn(source);
    }
    if (target !== undefined) {
      this.paintColumn(target);
    }
    const ungrouped = this.views.get(UNGROUPED_COLUMN_KEY);
    if (ungrouped !== undefined && ungrouped.column.rows.length === 0) {
      ungrouped.scroller.dispose();
      ungrouped.rootEl.remove();
      this.views.delete(UNGROUPED_COLUMN_KEY);
    }
    this.writeStats();
    if (options.focusPath !== undefined) {
      this.focusCard(options.focusPath);
    }
  }

  /** 重绘后把焦点还给被键盘移动的卡片（虚拟化后需要等一帧）。 */
  private focusCard(path: string): void {
    window.requestAnimationFrame(() => {
      const cards = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-card]"));
      const target = cards.find((card) => card.dataset["path"] === path);
      target?.focus();
    });
  }

  private setBanner(message: string): void {
    this.bannerEl?.setText(message);
    this.writeStats();
  }

  /** Ctrl+Z 后所有列窗口重绘（撤销只改一行，但源/目标列都可能变化）。 */
  private repaintAll(): void {
    for (const view of this.views.values()) {
      this.paintColumn(view);
    }
    this.writeStats();
  }

  private writeStats(): void {
    const model = this.session?.model;
    if (model === undefined) {
      return;
    }
    let rendered = 0;
    for (const view of this.views.values()) {
      rendered += view.mounted.size;
    }
    const stats: BoardStats = {
      view: BOARD_VIEW_TYPE,
      groupBy: model.groupBy,
      columns: model.columns.map((column) => column.key),
      counts: { ...model.counts },
      total: model.total,
      rendered,
      undoDepth: this.session?.undoDepth ?? 0,
      lastDrop: this.lastDrop,
      mode: boardDragMode(Platform.isMobile),
      mobileSelected: this.mobileSelected,
    };
    (globalThis as Record<string, unknown>).__SL_TASK_BOARD_STATS__ = stats;
  }
}

/** 打开任务看板（命令 `open-task-board` 与后续 GUI 证据共用）。 */
export async function openTaskBoard(app: App): Promise<WorkspaceLeaf> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: BOARD_VIEW_TYPE, active: true });
  await loadDeferredLeaf(leaf);
  return leaf;
}

/** 列 key 是否属于固定状态列（视图层与单测共用）。 */
export function isStatusColumnKey(key: string): boolean {
  return (BOARD_STATUS_ORDER as readonly string[]).includes(key);
}

export { BOARD_GROUP_BY_VALUES };
