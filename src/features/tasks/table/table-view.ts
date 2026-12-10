/**
 * P-15 / 动作 5 · 任务表格视图（`sunlight-task-table`）：「先筛后排」列管道 + 撤销快捷键绑定。
 *
 * 分层（为了 A4 能在 Node 里用 10k 语料复算，不经 Obsidian）：
 * - 纯函数 `filterRows` / `sortRows` / `buildTableRows`（先筛后排，C-05 的查询顺序）；
 * - 纯函数 `handleUndoShortcut`（Ctrl+Z / Cmd+Z → `undoStack` 弹一条 → 重渲染）；
 * - `TaskTableView extends ItemView`：只做 DOM 与事件绑定，写库全部下沉到 `edit-cell.ts` / `batch-status.ts`。
 *
 * 稳定性：`sortRows` 在同键时按 path 兜底，保证同一份语料两次排序结果逐行一致（A4 可复算）。
 */
import {
  ItemView,
  type App,
  type TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { EventBus, toIsoTimestamp } from "../../../core/event-bus/bus";
import { deriveMutationId } from "../../../core/mutation/mutation-id";
import { writeFrontMatter } from "../../../core/mutation/process";
import { UndoStack, type UndoApply, type UndoEntry } from "../../../core/view-kit/undo-stack";
import { loadDeferredLeaf } from "../../../core/view-kit/workbench";
import {
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  ScrollFrameCoalescer,
  computeWindow,
  mountVirtualRows,
  remapScrollTop,
  type MountedRow,
  type RowMount,
  type VirtualRow,
  type VirtualWindow,
} from "../../../core/view-kit/virtual-list";
import { isValidLocalDate } from "../../../core/query/evaluate";
import type { SunlightSettings } from "../../../core/settings/schema";
import {
  EDITABLE_FIELDS,
  TASK_PRIORITY_VALUES,
  TASK_STATUS_VALUES,
  adjacentEditableField,
  commitCellEdit,
  type EditableField,
} from "./edit-cell";
import { applyStatus, dryRunStatus, makeSelection } from "./batch-status";
import type { SameSourceRow } from "../../../core/view-kit/row-snapshot";
import { exportSnapshot } from "./export-snapshot";
import { completeRecurring, isRecurringFrontmatter } from "../recur/complete-recurring";
import { orphanIndex } from "../recur/orphan-deps";
import type { TaskRow } from "../deps/graph";
import { t } from "../../../core/i18n/index";
import { mountViewHeader } from "../../../ui/view-header";

export const TASK_TABLE_VIEW_TYPE = "sunlight-task-table";
export const TASK_TABLE_COMMAND_ID = "open-task-table";
/** 一屏渲染上限（C-03 `tasks.tablePageSize` 默认 200；P-16 换虚拟滚动）。 */
export const TASK_TABLE_PAGE_SIZE = 200 as const;

export interface TableRow {
  path: string;
  title: string;
  status: string;
  priority: string;
  /**
   * C-01 §2 `start`（P-26 加进内存行：三视图快照要按 `path+status+start+due` 比）。
   * 可选是为了不改旧夹具：缺字段时同源门禁按空串归一。
   */
  start?: string;
  due: string;
  owner: string;
  /** C-01 §2 `repeat`：缺失/空串都归一成 `""`（P-27：完成即滚动入口用）。 */
  repeat?: string;
  /** C-01 §2 `depends_on` 原值（P-27：孤儿行标 `DEP-MISSING`）。 */
  depends_on?: string[];
}

export type SortField = "title" | "status" | "priority" | "due" | "owner";
export type SortDir = "asc" | "desc";

export interface TableSort {
  field: SortField;
  dir: SortDir;
}

export interface TableFilter {
  status?: string;
  priority?: string;
  query?: string;
}

export interface TableState {
  sort: TableSort;
  filter: TableFilter;
  selection: string[];
}

export const TABLE_COLUMNS: readonly { field: SortField; label: string }[] = [
  { field: "title", label: t("features.tasks.748d7dc7") },
  { field: "status", label: t("features.tasks.62e951a6") },
  { field: "priority", label: t("features.tasks.7cabe771") },
  { field: "due", label: t("features.tasks.7f090d0a") },
  { field: "owner", label: t("features.tasks.974d383f") },
];

export const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export function defaultTableState(): TableState {
  return { sort: { field: "due", dir: "asc" }, filter: {}, selection: [] };
}

/** `P0` 最高：rank 越小优先级越高。未知值排最后（`P9` 等价 rank 99）。 */
export function priorityRank(value: string): number {
  return PRIORITY_RANK[value] ?? 99;
}

function text(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

/** 一条任务笔记 → 一行（frontmatter 缺失/坏 YAML 时按 C-01 默认值显示，不抛异常）。 */
export function noteToRow(
  file: { path: string; basename?: string },
  frontmatter: Record<string, unknown> | null | undefined,
): TableRow {
  const fm = frontmatter ?? {};
  const basename = file.basename ?? file.path.split("/").pop()?.replace(/\.md$/, "") ?? file.path;
  return {
    path: file.path,
    title: basename,
    status: text(fm["status"] ?? "todo"),
    priority: text(fm["priority"] ?? "P2"),
    // P-26：同源门禁要 start；缺键按 C-01 §2 默认 `""`（不落盘、只补内存行）。
    start: text(fm["start"]),
    due: text(fm["due"]),
    owner: text(fm["owner"]),
    // P-27：repeat/depends_on 只进内存行，不参与 P-26 四字段快照。
    repeat: text(fm["repeat"]),
    depends_on: Array.isArray(fm["depends_on"])
      ? fm["depends_on"].filter((item): item is string => typeof item === "string")
      : [],
  };
}

/** 第一段：筛选（空串 / undefined = 不过滤）。 */
export function filterRows(rows: readonly TableRow[], filter: TableFilter = {}): TableRow[] {
  const status = filter.status === undefined || filter.status === "" ? null : filter.status;
  const priority = filter.priority === undefined || filter.priority === "" ? null : filter.priority;
  const query = filter.query === undefined || filter.query === "" ? null : filter.query.toLowerCase();
  return rows.filter((row) => {
    if (status !== null && row.status !== status) {
      return false;
    }
    if (priority !== null && row.priority !== priority) {
      return false;
    }
    if (query !== null) {
      const haystack = `${row.path}\u0000${row.title}`.toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * `due` 排序键：缺失/空/非法日期 → `null`（与 C-07 / P-10 边界表「非法日期 sortKey=null」同口径）。
 * 合法日期是定宽 `YYYY-MM-DD`，字符串比较即日期比较。
 */
function dueSortKey(value: string): string | null {
  return isValidLocalDate(value) ? value : null;
}

/** due 升序；`null` 恒排最后（不随 dir 翻转，与 `core/query/evaluate.ts::compareRows` 一致）。 */
function compareDue(left: TableRow, right: TableRow, dir: SortDir): number {
  const a = dueSortKey(left.due);
  const b = dueSortKey(right.due);
  if (a === null && b === null) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  if (a === b) {
    return 0;
  }
  const diff = a < b ? -1 : 1;
  return dir === "asc" ? diff : -diff;
}

function compareRows(left: TableRow, right: TableRow, sort: TableSort): number {
  if (sort.field === "priority") {
    // 「priority 降序」= P0 在最前（rank 越小越优先）。
    const diff = priorityRank(left.priority) - priorityRank(right.priority);
    return sort.dir === "desc" ? diff : -diff;
  }
  if (sort.field === "due") {
    return compareDue(left, right, sort.dir);
  }
  const a = left[sort.field];
  const b = right[sort.field];
  const diff = a.localeCompare(b, "zh-Hans-CN");
  if (diff !== 0) {
    return sort.dir === "asc" ? diff : -diff;
  }
  return 0;
}

/** 第二段：排序（稳定 + path 兜底，同键同序）。同 due 按 path 升序（waiver A5 排序键）。 */
export function sortRows(rows: readonly TableRow[], sort: TableSort): TableRow[] {
  return [...rows].sort((left, right) => {
    const diff = compareRows(left, right, sort);
    return diff !== 0 ? diff : left.path.localeCompare(right.path);
  });
}

/** 「先筛后排」列管道：A4 的排序/筛选组合就从这里出（10k 语料一次调用）。 */
export function buildTableRows(rows: readonly TableRow[], state: TableState): TableRow[] {
  return sortRows(filterRows(rows, state.filter), state.sort);
}

export interface UndoKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface UndoShortcutContext {
  undoStack: UndoStack;
  /** 撤销成功后回调（视图重渲染）。 */
  onUndone?: (entry: UndoEntry) => void;
}

export function isUndoKey(event: UndoKeyEvent): boolean {
  return (event.ctrlKey === true || event.metaKey === true) && event.key.toLowerCase() === "z";
}

/**
 * Ctrl+Z 绑定：一次按键只弹一条撤销记录（「按 Ctrl+Z 一次回到本批改动之前的上一状态」）。
 * 返回 true = 本次按键被撤销动作消费。
 */
export async function handleUndoShortcut(
  event: UndoKeyEvent,
  context: UndoShortcutContext,
): Promise<boolean> {
  if (!isUndoKey(event)) {
    return false;
  }
  event.preventDefault?.();
  const entry = await context.undoStack.undoEntry();
  if (entry === undefined) {
    return false;
  }
  context.onUndone?.(entry);
  return true;
}

export interface TaskTableViewHost {
  app: App;
  settings: SunlightSettings;
  bus: EventBus;
  undoStack: UndoStack;
}

export interface TaskTableStats {
  view: string;
  rows: number;
  filtered: number;
  rendered: number;
  domRows: number;
  selection: number;
  banner: string;
  lastEdit: { path: string; field: string; ok: boolean; value: string; code: string | null } | null;
  undoDepth: number;
  /** P-16 虚拟窗口现场（CDP 证据直接读这份快照）。 */
  totalRows: number;
  windowStart: number;
  windowEnd: number;
  offsetY: number;
  totalHeight: number;
  rowHeight: number;
  viewportHeight: number;
  lastFrameMs: number;
  /** P-27：有孤儿依赖的行数 / 标红行数（CDP 证据直接读）。 */
  orphans: number;
  rowErrors: number;
}

/** 渲染壳句柄 + 真实 DOM 元素（`mountVirtualRows` 只承诺 `setTop`）。 */
interface MountedRowHandle extends MountedRow {
  el?: HTMLElement;
}

/** 撤销写回：逐字段写 `before`（O(k)），并把信封复用原 mutationId（卡片「复用原 mutationId」）。 */
export function createUndoApply(app: App, bus: EventBus): UndoApply {
  let index = 0;
  return async (item, entry) => {
    index += 1;
    const written = await writeFrontMatter(app, item.path, item.before, deriveMutationId(entry.id, index));
    if (!written.ok) {
      throw new Error(written.error ?? String(written.reason));
    }
    bus.emit(
      "sunlight:write",
      { mutationId: entry.id, source: "feature.task-table", paths: [item.path], ts: toIsoTimestamp() },
      { authorized: true },
    );
  };
}

function isEditableField(field: string): field is EditableField {
  return (EDITABLE_FIELDS as readonly string[]).includes(field);
}

/**
 * U3 · 编辑器键盘行为决策（纯函数，单测覆盖）：
 * Enter=提交；Escape=取消；Tab/Shift+Tab=提交后移动到相邻可编辑列；其余键不拦截。
 */
export type CellEditorKeyAction = "commit" | "cancel" | "commit-next" | "commit-prev" | null;

export function cellEditorKeyAction(key: string, shiftKey: boolean): CellEditorKeyAction {
  if (key === "Enter") {
    return "commit";
  }
  if (key === "Escape") {
    return "cancel";
  }
  if (key === "Tab") {
    return shiftKey ? "commit-prev" : "commit-next";
  }
  return null;
}

export class TaskTableView extends ItemView {
  private readonly host: TaskTableViewHost;
  private state: TableState = defaultTableState();
  private rowsCache: TableRow[] = [];
  private shellEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private canvasEl: HTMLElement | null = null;
  private layerEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private lastEdit: TaskTableStats["lastEdit"] = null;
  /** P-27：path → 解析不到的 `depends_on`（行标 `DEP-MISSING`；只读内存，不回写）。 */
  private orphanMissing = new Map<string, string[]>();
  /** P-27：path → 最近一次完成失败的错误码（行标红；重渲染后仍保留）。 */
  private rowErrors = new Map<string, string>();
  /** 正在编辑单元格时不接受总线刷新（否则编辑器会被整行重建掉）。 */
  private editorOpen = false;
  private unsubscribe: (() => void) | null = null;
  /** P-16：窗口渲染 —— 行高/视口高缓存（只在 resize 时重算，见失败模式②）。 */
  private rowHeight: number = DEFAULT_ROW_HEIGHT;
  private viewportH = 0;
  private visibleRows: TableRow[] = [];
  private mountedRows: Map<string, MountedRow> = new Map();
  /** R2-B5：全选复选框与批量按钮（同步「已选 N」与 indeterminate）。 */
  private selectAllEl: HTMLInputElement | null = null;
  private batchButtonEl: HTMLButtonElement | null = null;
  private currentWindow: VirtualWindow = { start: 0, end: 0, offsetY: 0, totalHeight: 0 };
  private lastScrollTop = 0;
  private lastFrameMs = 0;
  private scroller: ScrollFrameCoalescer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private settleTimer: number | null = null;

  constructor(leaf: WorkspaceLeaf, host: TaskTableViewHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return TASK_TABLE_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "任务表格";
  }

  override getIcon(): string {
    return "table";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.shellEl = this.contentEl.createDiv({ cls: "sl-task-table" });
    // R2-V7：页面标题层（与工作台/看板同一「页面」字号）
    mountViewHeader(this.shellEl, t("features.tasks.1d791b47"));
    this.shellEl.style.setProperty("--sl-row-h", `${this.rowHeight}px`);
    this.bannerEl = this.shellEl.createDiv({ cls: "sl-task-table-banner" });
    this.renderToolbar();
    this.bodyEl = this.shellEl.createDiv({ cls: "sl-task-table-body" });
    this.canvasEl = this.bodyEl.createDiv({ cls: "sl-task-table-canvas" });
    this.layerEl = this.canvasEl.createDiv({ cls: "sl-task-table-layer" });
    // scroll 只写 pendingScrollTop，单 rAF 内读一次（深附录；边界表第 6 行）。
    this.scroller = new ScrollFrameCoalescer((top) => this.paint(top), {
      request: (handler) => window.requestAnimationFrame(handler),
      cancel: (handle) => window.cancelAnimationFrame(handle),
    });
    this.registerDomEvent(this.bodyEl, "scroll", () => {
      this.scroller?.push(this.bodyEl?.scrollTop ?? 0);
    });
    this.registerDomEvent(this.bodyEl, "dblclick", (event) => this.onDoubleClick(event));
    this.registerDomEvent(this.bodyEl, "click", (event) => this.onRowClick(event));
    // 视口高只在 resize 时读一次；scroll 回调里不读 offsetHeight（失败模式②：强制 reflow）。
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => {
        this.viewportH = this.measureViewport();
        this.renderRows(false);
      });
      this.resizeObserver.observe(this.bodyEl);
    }
    // 撤销快捷键：全局 keydown，只在本 leaf 是活动视图时消费（避免抢编辑器里的 Ctrl+Z）。
    this.registerDomEvent(document, "keydown", (event) => {
      if (this.host.app.workspace.activeLeaf?.view !== this) {
        return;
      }
      void handleUndoShortcut(event as KeyboardEvent, {
        undoStack: this.host.undoStack,
        onUndone: () => {
          this.reloadRows();
          this.renderRows(true);
        },
      });
    });
    this.reloadRows();
    this.renderRows(true);
    // 与看板/甘特同源：订阅同一个 `sunlight:write` 信封刷新（C-04 §2「视图层刷新行」）。
    this.unsubscribe = this.host.bus.subscribe("sunlight:write", () => {
      if (this.editorOpen) {
        return;
      }
      this.reloadRows();
      this.renderRows(true);
    });
    // A6 冷启动：`onOpen` 可能早于 metadataCache/vault 建完（实测真冷启动打开时缓存 0 条 → 0 行；
    // 平台 `resolved` 也可能早于 vault 文件枚举完成 → 先渲染出部分行）。这里 resolved 后先补一次，
    // 再延迟 1.5s 补一次「稳定帧」，保证跑完的表格是完整的 6611 行（定时器在 onClose 清掉，C-02 §2.6）。
    this.registerEvent(
      this.host.app.metadataCache.on("resolved", () => {
        if (this.editorOpen) {
          return;
        }
        this.reloadRows();
        this.renderRows(true);
        this.scheduleSettleRefresh();
      }),
    );
  }

  /** 冷启动的「稳定帧」：vault 文件枚举可能晚于 metadataCache.resolved，延迟重排一次。 */
  private scheduleSettleRefresh(delayMs = 1500): void {
    if (this.settleTimer !== null) {
      window.clearTimeout(this.settleTimer);
    }
    this.settleTimer = window.setTimeout(() => {
      this.settleTimer = null;
      if (this.bodyEl === null || this.editorOpen) {
        return;
      }
      this.reloadRows();
      this.renderRows(true);
    }, delayMs);
  }

  override async onClose(): Promise<void> {
    // C-02 §2.6：移除 scroll 监听与 rAF 句柄，再清 DOM。
    if (this.settleTimer !== null) {
      window.clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    this.scroller?.dispose();
    this.scroller = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mountedRows.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.contentEl.empty();
    this.shellEl = null;
    this.bodyEl = null;
    this.canvasEl = null;
    this.layerEl = null;
    this.bannerEl = null;
  }

  private reloadRows(): void {
    const rows: TableRow[] = [];
    const taskRows: TaskRow[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined || frontmatter["type"] !== "task") {
        continue;
      }
      const row = noteToRow(file as TFile, frontmatter);
      rows.push(row);
      taskRows.push({
        path: row.path,
        title: row.title,
        status: row.status,
        start: row.start,
        due: row.due,
        depends_on: row.depends_on,
      });
    }
    this.rowsCache = rows;
    // P-27：复用 P-24 的孤儿判定（buildDag），表格只做「标记」不做改写。
    this.orphanMissing = orphanIndex(taskRows);
  }

  private renderToolbar(): void {
    if (this.shellEl === null) {
      return;
    }
    const bar = this.shellEl.createDiv({ cls: "sl-task-table-toolbar" });
    const statusSelect = bar.createEl("select", { cls: "sl-filter-status" });
    statusSelect.dataset.filter = "status";
    for (const value of ["", ...TASK_STATUS_VALUES]) {
      statusSelect.createEl("option", { text: value === "" ? t("features.tasks.1a4c26d9") : value });
      const option = statusSelect.lastElementChild as HTMLOptionElement | null;
      if (option !== null) {
        option.value = value;
      }
    }
    statusSelect.addEventListener("change", () => {
      this.state.filter = { ...this.state.filter, status: statusSelect.value };
      this.renderRows();
    });

    const prioritySelect = bar.createEl("select", { cls: "sl-filter-priority" });
    prioritySelect.dataset.filter = "priority";
    for (const value of ["", ...TASK_PRIORITY_VALUES]) {
      prioritySelect.createEl("option", { text: value === "" ? t("features.tasks.0c91968e") : value });
      const option = prioritySelect.lastElementChild as HTMLOptionElement | null;
      if (option !== null) {
        option.value = value;
      }
    }
    prioritySelect.addEventListener("change", () => {
      this.state.filter = { ...this.state.filter, priority: prioritySelect.value };
      this.renderRows();
    });

    const query = bar.createEl("input", { cls: "sl-filter-query", attr: { type: "text" } });
    query.dataset.filter = "query";
    query.placeholder = "筛选标题 / 路径";
    query.addEventListener("input", () => {
      this.state.filter = { ...this.state.filter, query: query.value };
      this.renderRows();
    });

    const batchSelect = bar.createEl("select", { cls: "sl-batch-status" });
    batchSelect.dataset.action = "batch-status";
    for (const value of TASK_STATUS_VALUES) {
      batchSelect.createEl("option", { text: t("features.tasks.152be6ac", { v0: value }) });
      const option = batchSelect.lastElementChild as HTMLOptionElement | null;
      if (option !== null) {
        option.value = value;
      }
    }
    const batchButton = bar.createEl("button", { cls: "sl-batch-apply", text: t("features.tasks.28febba2") });
    batchButton.dataset.action = "batch-apply";
    batchButton.addEventListener("click", () => {
      void this.runBatchStatus(batchSelect.value);
    });
    this.batchButtonEl = batchButton;
    this.syncSelection();

    const header = this.shellEl.createDiv({ cls: "sl-task-table-head" });
    const selectHead = header.createDiv({ cls: "sl-task-table-cell sl-col-select" });
    const selectAll = selectHead.createEl("input", { attr: { type: "checkbox" } });
    selectAll.setAttribute("data-select", "all");
    selectAll.setAttribute("aria-label", t("features.library.778fc8f9"));
    selectAll.addEventListener("change", () => this.toggleSelectAll(selectAll.checked));
    this.selectAllEl = selectAll;
    for (const column of TABLE_COLUMNS) {
      const cell = header.createDiv({ cls: `sl-task-table-cell sl-col-${column.field}` });
      cell.dataset.sort = column.field;
      cell.setText(column.label);
      cell.addEventListener("click", () => {
        const dir: SortDir =
          this.state.sort.field === column.field && this.state.sort.dir === "desc" ? "asc" : "desc";
        this.state.sort = { field: column.field, dir };
        this.renderRows();
      });
    }
    // P-27：操作列（完成即滚动入口），不参与排序。
    header.createDiv({ cls: "sl-task-table-cell sl-col-action", text: t("features.tasks.f3ea6d34") });
  }

  /** R2-B5：单行勾选；与点击行选中同源，都写 `state.selection`。 */
  private toggleSelection(path: string, checked: boolean): void {
    const has = this.state.selection.includes(path);
    if (checked && !has) {
      this.state.selection = [...this.state.selection, path];
    } else if (!checked && has) {
      this.state.selection = this.state.selection.filter((item) => item !== path);
    }
    this.renderRows();
  }

  /** R2-B5：全选/清空（只作用于当前筛选后可见的行）。 */
  private toggleSelectAll(checked: boolean): void {
    this.state.selection = checked ? this.visibleRows.map((row) => row.path) : [];
    this.renderRows();
  }

  /** R2-B5：按钮文案带已选数（只拼数字与括号，不引入新文案）。 */
  private syncSelection(): void {
    const count = this.state.selection.length;
    const total = this.visibleRows.length;
    const button = this.batchButtonEl;
    if (button !== null) {
      button.disabled = count === 0;
      button.setText(`${t("features.tasks.28febba2")} (${count})`);
    }
    const all = this.selectAllEl;
    if (all !== null) {
      all.checked = total > 0 && count >= total;
      all.indeterminate = count > 0 && count < total;
    }
  }

  private async runBatchStatus(status: string): Promise<void> {
    const selection = this.state.selection;
    if (selection.length === 0) {
      this.setBanner(t("features.tasks.36b34650"));
      return;
    }
    const indexes = new Map(this.rowsCache.map((row) => [row.path, row]));
    const files = selection.flatMap((path) => {
      const row = indexes.get(path);
      if (row === undefined) {
        return [];
      }
      const file = this.host.app.vault.getAbstractFileByPath(path);
      const frontmatter =
        file === null || file === undefined
          ? undefined
          : this.host.app.metadataCache.getFileCache(file as TFile)?.frontmatter;
      return [{ path, frontmatter }];
    });
    const rows = makeSelection(files);
    const dryRun = await dryRunStatus(this.host.app, rows, status, {
      bus: this.host.bus,
      undoStack: this.host.undoStack,
    });
    this.setBanner(dryRun.banner);
    // 先让提示条渲染出来，再落盘（人机交接②：「先看到 planned=5 skipped=0 的提示条再落盘」）。
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    const applied = await applyStatus(this.host.app, rows, status, {
      bus: this.host.bus,
      undoStack: this.host.undoStack,
    });
    this.setBanner(`${dryRun.banner} → written=${applied.written}`);
    this.state.selection = [];
    this.reloadRows();
    this.renderRows();
  }

  private setBanner(message: string): void {
    this.bannerEl?.setText(message);
    this.writeStats();
  }

  /** 设备本地日历日（C-07 §1：不用 UTC 日期）。 */
  private localToday(): string {
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /**
   * P-27「点完成」：
   * - 无 `repeat` 键 → 普通任务完成（status=done，走 P-15 的 `commitCellEdit`）；
   * - 有 `repeat` 键（含空串）→ 完成即滚动入口：坏规则只标红并显示 `RR001`–`RR006`，不写库。
   */
  private async completeTask(path: string): Promise<void> {
    const row = this.rowsCache.find((item) => item.path === path);
    if (row === undefined) {
      return;
    }
    const file = this.host.app.vault.getAbstractFileByPath(path);
    const frontmatter =
      file === null || file === undefined
        ? undefined
        : this.host.app.metadataCache.getFileCache(file as TFile)?.frontmatter;
    const hasRepeatKey =
      frontmatter !== undefined
        ? isRecurringFrontmatter(frontmatter as Record<string, unknown>)
        : row.repeat !== undefined && row.repeat !== "";
    if (!hasRepeatKey) {
      const result = await commitCellEdit(this.host.app, path, "status", "done");
      if (result.ok) {
        this.rowErrors.delete(path);
        this.lastEdit = { path, field: "status", ok: true, value: "done", code: null };
        this.reloadRows();
        this.renderRows();
      } else {
        this.rowErrors.set(path, result.code);
        this.lastEdit = { path, field: "status", ok: false, value: "done", code: result.code };
        this.setBanner(result.code);
        this.renderRows();
      }
      return;
    }
    const result = await completeRecurring(this.host.app, path, { today: this.localToday() });
    (globalThis as Record<string, unknown>).__SL_P27__ = { last: result, at: Date.now() };
    if (!result.ok) {
      const code = result.code ?? "RECUR-FAILED";
      this.rowErrors.set(path, code);
      this.lastEdit = { path, field: "repeat", ok: false, value: row.repeat ?? "", code };
      this.setBanner(`${code}${result.message === undefined ? "" : `: ${result.message}`}`);
      this.renderRows();
      return;
    }
    this.rowErrors.delete(path);
    this.lastEdit = { path, field: "repeat", ok: true, value: result.nextDue ?? "", code: null };
    this.setBanner(t("features.tasks.343754db", { v0: result.copyPath ?? "", v1: result.nextDue ?? "" }));
    this.reloadRows();
    this.renderRows();
  }

  private onRowClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const rowEl = target?.closest("[data-row]") as HTMLElement | null;
    const path = rowEl?.dataset["path"];
    if (path === undefined) {
      return;
    }
    // R2-B5：行点击与复选列同语义（切换该行，不清空其它已选）；表单控件不进入这里。
    if (target?.closest("input,select,button,textarea") !== null) {
      return;
    }
    if (this.state.selection.includes(path)) {
      this.state.selection = this.state.selection.filter((item) => item !== path);
    } else {
      this.state.selection = [...this.state.selection, path];
    }
    for (const element of Array.from(this.bodyEl?.querySelectorAll("[data-row]") ?? [])) {
      const el = element as HTMLElement;
      const selected = this.state.selection.includes(el.dataset["path"] ?? "");
      el.toggleClass("is-selected", selected);
      const box = el.querySelector("[data-select='row']") as HTMLInputElement | null;
      if (box !== null) {
        box.checked = selected;
      }
    }
    this.syncSelection();
    this.writeStats();
  }

  private onDoubleClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const cell = target?.closest("[data-cell]") as HTMLElement | null;
    if (cell === null) {
      return;
    }
    const field = cell.dataset["cell"] ?? "";
    const path = cell.dataset["path"] ?? "";
    if (!isEditableField(field) || path === "") {
      return;
    }
    this.beginEdit(cell, path, field);
  }

  private beginEdit(cell: HTMLElement, path: string, field: EditableField): void {
    const original = cell.getText();
    cell.empty();
    cell.dataset["editing"] = "1";
    this.editorOpen = true;
    let editor: HTMLInputElement | HTMLSelectElement;
    if (field === "status" || field === "priority") {
      const select = cell.createEl("select", { cls: "sl-cell-editor" });
      const values = field === "status" ? TASK_STATUS_VALUES : TASK_PRIORITY_VALUES;
      for (const value of values) {
        select.createEl("option", { text: value });
        const option = select.lastElementChild as HTMLOptionElement | null;
        if (option !== null) {
          option.value = value;
        }
      }
      select.value = original;
      editor = select;
    } else {
      const input = cell.createEl("input", { cls: "sl-cell-editor", attr: { type: "text" } });
      input.value = original;
      editor = input;
    }
    let finishing = false;
    const finish = async (commit: boolean): Promise<void> => {
      // U3：cell.empty() 移除聚焦中的编辑器会触发 blur→change → 第二个 finish。
      // 用 finishing 标志去重，保证一次编辑只提交/取消一次（否则会双写并打乱 Tab 推进）。
      if (finishing) {
        return;
      }
      finishing = true;
      const value = editor.value;
      cell.empty();
      delete cell.dataset["editing"];
      if (!commit) {
        this.editorOpen = false;
        cell.setText(original);
        this.writeStats();
        return;
      }
      const result = await commitCellEdit(this.host.app, path, field, value);
      this.editorOpen = false;
      if (result.ok) {
        cell.setText(result.after);
        cell.dataset["value"] = result.after;
        delete cell.dataset["invalid"];
        this.lastEdit = { path, field, ok: true, value: result.after, code: null };
        // 写完刷新整表：同一份 metadataCache 里其他行可能也被外部改过（与看板/甘特同源）。
        this.reloadRows();
        this.renderRows();
      } else {
        // 边界表第 1 / 6 行：拒写、保留原值、单元格标红。
        cell.setText(original);
        cell.dataset["invalid"] = "true";
        cell.dataset["error"] = result.code;
        this.lastEdit = { path, field, ok: false, value, code: result.code };
        this.writeStats();
      }
    };
    editor.addEventListener("change", () => {
      void finish(true);
    });
    editor.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent)) {
        return;
      }
      const action = cellEditorKeyAction(event.key, event.shiftKey);
      if (action === "cancel") {
        void finish(false);
        return;
      }
      if (action === "commit") {
        // 值没变时按取消语义关闭（不写库），避免无谓的重复写。
        void (editor.value === original ? finish(false) : finish(true));
        return;
      }
      if (action === "commit-next" || action === "commit-prev") {
        // U3：Tab/Shift+Tab 提交当前编辑后移动到相邻可编辑单元格（不把焦点丢出表格）。
        event.preventDefault();
        void (async () => {
          if (editor.value === original) {
            await finish(false);
          } else {
            await finish(true);
          }
          const dir: 1 | -1 = action === "commit-next" ? 1 : -1;
          const nextField = adjacentEditableField(field, dir);
          if (nextField === null) {
            return;
          }
          // finish(true) 成功路径会 renderRows 重建 DOM：这里重新查询行/单元格。
          const row = this.bodyEl?.querySelector(`[data-row][data-path="${path}"]`) as HTMLElement | null;
          const nextCell = row?.querySelector(`[data-cell="${nextField}"]`) as HTMLElement | null;
          if (nextCell !== null) {
            this.beginEdit(nextCell, path, nextField);
          }
        })();
      }
    });
    editor.focus();
  }

  /** 视口高：只在 resize/渲染入口读一次（scroll 回调里不读，失败模式②）。 */
  private measureViewport(): number {
    const height = this.bodyEl?.clientHeight ?? 0;
    return height > 0 ? height : 800;
  }

  /** 整表重排（筛选/排序/写回后）：先清挂载，再按当前 scrollTop 挂一窗。 */
  private renderRows(force = true): void {
    if (this.bodyEl === null || this.layerEl === null) {
      return;
    }
    this.visibleRows = buildTableRows(this.rowsCache, this.state);
    this.viewportH = this.measureViewport();
    if (force) {
      this.resetMountedRows();
    }
    this.paintWindow(
      computeWindow(this.visibleRows.length, this.lastScrollTop, this.viewportH, this.rowHeight, DEFAULT_OVERSCAN),
    );
    this.writeStats();
    this.syncSelection();
  }

  /** scroll 帧：读一次 pendingScrollTop → 重算窗口 → 按 key=path 差异 patch（单帧 O(Δ)）。 */
  private paint(scrollTop: number): void {
    if (this.bodyEl === null || this.layerEl === null) {
      return;
    }
    const started = performance.now();
    this.lastScrollTop = Math.max(0, scrollTop);
    this.paintWindow(
      computeWindow(this.visibleRows.length, this.lastScrollTop, this.viewportH, this.rowHeight, DEFAULT_OVERSCAN),
    );
    this.recordFrame(started);
    this.writeStats();
  }

  private paintWindow(win: VirtualWindow): void {
    if (this.layerEl === null || this.bodyEl === null) {
      return;
    }
    this.currentWindow = win;
    const rows: VirtualRow[] = [];
    for (let index = win.start; index < win.end; index += 1) {
      const row = this.visibleRows[index];
      if (row === undefined) {
        continue;
      }
      rows.push({ key: row.path, index, top: index * this.rowHeight - win.offsetY });
    }
    mountVirtualRows(this.mountAdapter(), rows, win);
  }

  private resetMountedRows(): void {
    for (const handle of this.mountedRows.values()) {
      (handle as MountedRowHandle).el?.remove();
    }
    this.mountedRows.clear();
  }

  private mountAdapter(): RowMount {
    return {
      mounted: this.mountedRows,
      create: (row) => {
        const data = this.visibleRows[row.index];
        const el = this.layerEl?.createDiv({ cls: "sl-task-table-row" });
        if (el === undefined) {
          return { key: row.key, setTop: () => undefined };
        }
        // data-row 是 1-based 行号（「第 5000 行」→ data-row=5000；A5）。
        el.dataset["row"] = String(row.index + 1);
        el.dataset["path"] = data?.path ?? "";
        el.toggleClass("is-selected", data !== undefined && this.state.selection.includes(data.path));
        const missing = data === undefined ? [] : this.orphanMissing.get(data.path) ?? [];
        const rowError = data === undefined ? undefined : this.rowErrors.get(data.path);
        if (missing.length > 0) {
          el.dataset["dep"] = "DEP-MISSING";
          el.toggleClass("is-dep-missing", true);
        }
        if (rowError !== undefined) {
          el.dataset["error"] = rowError;
          el.toggleClass("is-invalid", true);
        }
        const selectCell = el.createDiv({ cls: "sl-task-table-cell sl-col-select" });
        const box = selectCell.createEl("input", { attr: { type: "checkbox" } });
        box.setAttribute("data-select", "row");
        box.dataset.path = data?.path ?? "";
        box.checked = data !== undefined && this.state.selection.includes(data.path);
        box.addEventListener("click", (event) => event.stopPropagation());
        box.addEventListener("change", () => {
          if (data !== undefined) {
            this.toggleSelection(data.path, box.checked);
          }
        });
        for (const column of TABLE_COLUMNS) {
          const cell = el.createDiv({ cls: `sl-task-table-cell sl-col-${column.field}` });
          cell.dataset["cell"] = column.field;
          cell.dataset["path"] = data?.path ?? "";
          cell.setText(data === undefined ? "ROW-BAD-FM" : data[column.field]);
          if (column.field === "title" && data !== undefined) {
            if (missing.length > 0) {
              const badge = document.createElement("span");
              badge.className = "sl-dep-missing";
              badge.setText("DEP-MISSING ");
              cell.prepend(badge);
            }
            if (rowError !== undefined) {
              const badge = document.createElement("span");
              badge.className = "sl-row-error";
              badge.setText(`${rowError} `);
              cell.prepend(badge);
            }
          }
        }
        // P-27：完成按钮（点一次完成；坏 RRULE 只标红，不写库）。
        const actionCell = el.createDiv({ cls: "sl-task-table-cell sl-col-action" });
        const completeButton = actionCell.createEl("button", { cls: "sl-complete", text: t("features.tasks.33246f6a") });
        completeButton.dataset["action"] = "complete";
        completeButton.dataset["path"] = data?.path ?? "";
        completeButton.addEventListener("click", (event) => {
          event.stopPropagation();
          if (data !== undefined) {
            void this.completeTask(data.path);
          }
        });
        el.style.top = `${row.top}px`;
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

  /** 行高变更（44→46）：按行锚点重建偏移表并保持滚动位置，误差 ≤1 行（边界表第 3 行）。 */
  setRowHeight(height: number): void {
    const next = Number.isFinite(height) && height >= 24 ? Math.round(height) : this.rowHeight;
    const top = this.bodyEl?.scrollTop ?? this.lastScrollTop;
    const remapped = remapScrollTop(top, this.rowHeight, next);
    this.rowHeight = next;
    this.shellEl?.style.setProperty("--sl-row-h", `${next}px`);
    this.lastScrollTop = remapped;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = remapped;
    }
    this.resetMountedRows();
    this.renderRows(false);
  }

  /**
   * P-26：同源门禁的表格侧出口 —— 只读内存模型 `rowsCache`（全量行），不重读 vault、不重排、不筛选。
   * 归一/排序/哈希统一在 `core/view-kit/row-snapshot.ts`（三视图同一条路径）。
   */
  exportSnapshot(): SameSourceRow[] {
    return exportSnapshot(this.rowsCache);
  }

  /** A2 证据：单帧渲染耗时（rAF 回调内 wheel→scroll→flush→patch 的耗时），由 perf spec 读取。 */
  private recordFrame(started: number): void {
    this.lastFrameMs = performance.now() - started;
    const scope = globalThis as Record<string, unknown>;
    const log = (scope["__SL_TASK_TABLE_FRAME__"] as { frames: { at: number; ms: number }[] } | undefined) ?? {
      frames: [],
    };
    log.frames.push({ at: started, ms: this.lastFrameMs });
    if (log.frames.length > 20000) {
      log.frames.splice(0, 10000);
    }
    scope["__SL_TASK_TABLE_FRAME__"] = log;
  }

  private writeStats(): void {
    const domRows = this.layerEl?.querySelectorAll("[data-row]").length ?? 0;
    this.viewportH = this.viewportH > 0 ? this.viewportH : this.measureViewport();
    const stats: TaskTableStats = {
      view: TASK_TABLE_VIEW_TYPE,
      rows: this.rowsCache.length,
      filtered: this.visibleRows.length,
      rendered: domRows,
      domRows,
      selection: this.state.selection.length,
      banner: this.bannerEl?.getText() ?? "",
      lastEdit: this.lastEdit,
      undoDepth: this.host.undoStack.depth,
      totalRows: this.visibleRows.length,
      windowStart: this.currentWindow.start,
      windowEnd: this.currentWindow.end,
      offsetY: this.currentWindow.offsetY,
      totalHeight: this.currentWindow.totalHeight,
      rowHeight: this.rowHeight,
      viewportHeight: this.viewportH,
      lastFrameMs: this.lastFrameMs,
      orphans: this.orphanMissing.size,
      rowErrors: this.rowErrors.size,
    };
    (globalThis as Record<string, unknown>).__SL_TASK_TABLE_STATS__ = stats;
  }
}

/** 打开任务表格（命令 `open-task-table` 与 CDP 共用）。 */
export async function openTaskTable(app: App): Promise<WorkspaceLeaf> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: TASK_TABLE_VIEW_TYPE, active: true });
  await loadDeferredLeaf(leaf);
  return leaf;
}

export interface TaskTablePluginHost {
  app: App;
  settings: SunlightSettings;
  registerView(type: string, factory: (leaf: WorkspaceLeaf) => TaskTableView): void;
  addCommand(command: { id: string; name: string; callback: () => void }): void;
}

export interface TaskTableAttachment {
  bus: EventBus;
  undoStack: UndoStack;
  detach: () => void;
}

/**
 * 装配入口（main.ts 只加一行）：建事件总线与撤销栈、注册视图、注册命令。
 * 撤销栈容量取 `settings.tasks.undoDepth`（默认 50，C-03 §1 / 卡面「撤销栈容量 50」）。
 */
export function attachTaskTable(plugin: TaskTablePluginHost): TaskTableAttachment {
  const bus = new EventBus();
  const undoStack = new UndoStack({
    capacity: plugin.settings.tasks.undoDepth,
    apply: createUndoApply(plugin.app, bus),
  });
  plugin.registerView(
    TASK_TABLE_VIEW_TYPE,
    (leaf) => new TaskTableView(leaf, { app: plugin.app, settings: plugin.settings, bus, undoStack }),
  );
  plugin.addCommand({
    id: TASK_TABLE_COMMAND_ID,
    name: "打开任务表格",
    callback: () => void openTaskTable(plugin.app),
  });
  (globalThis as Record<string, unknown>).__SL_TASK_TABLE__ = {
    viewType: TASK_TABLE_VIEW_TYPE,
    bus,
    undoStack,
    capacity: undoStack.capacity,
  };
  return {
    bus,
    undoStack,
    detach: () => detachTaskTable(plugin.app),
  };
}

/** C-02：卸载时反注册——关掉本插件的表格 leaf。 */
export function detachTaskTable(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[] } }): number {
  const leaves = app.workspace.getLeavesOfType(TASK_TABLE_VIEW_TYPE);
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}
