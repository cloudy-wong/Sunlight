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
  type EventRef,
  type TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { EventBus, toIsoTimestamp } from "../../../core/event-bus/bus";
import {
  createDefaultEnumCatalog,
  EnumCatalog,
  type EnumOption,
} from "../../../core/enums";
import { applyEnumSymbol, resolveFieldEnumSymbol } from "../../../core/enums/display";
import { EnumManagerModal } from "../enums/manager-modal";
import { enumDisplayContext } from "../enums/context";
import {
  CORE_FIELD_CATALOG,
  createFieldRegistry,
  type CompareOp,
  type FieldCatalog,
  type FieldDefinition,
} from "../../../core/fields";
import { deriveMutationId } from "../../../core/mutation/mutation-id";
import { writeFrontMatter } from "../../../core/mutation/process";
import {
  PreferenceAdapter,
  PreferenceError,
  createFilePreferenceStorage,
  getViewPreferences,
  type CustomFieldPreference,
  type PreferenceLoadResult,
  type PreferenceFileAdapter,
  type SunlightPreferences,
} from "../../../core/prefs";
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
import type { SunlightSettings } from "../../../core/settings/schema";
import {
  EDITABLE_FIELDS,
  TASK_PRIORITY_VALUES,
  TASK_STATUS_VALUES,
  adjacentEditableField,
  commitCellEdit,
  commitCustomFieldEdit,
  type CellEditHost,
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
import {
  MAX_TASK_FILTER_CONDITIONS,
  conditionsToPreferences,
  enumOptionsForField,
  filterOperatorLabel,
  filterTableRows,
  filterableFields,
  formatFilterCondition,
  hasActiveFilters,
  inUseFieldValues,
  normalizeFilterPreferences,
  parseFilterInput,
  resolveFilterContext,
  searchQueryOf,
  setSearchCondition,
  tableEmptyKind,
  validateTaskFilterCondition,
  type FilterContext,
  type FilterParseResult,
  type TableEmptyKind,
  type TaskFilterCondition,
  type TaskFilterValue,
} from "../filter/model";
import {
  ACTION_COLUMN,
  buildTableColumns,
  columnCellDisplay,
  moveColumnInOrder,
  persistableColumnPrefs,
  reorderColumn,
  resetColumnLayout,
  resolveColumnLayout,
  setColumnHidden,
  type ColumnLayout,
  type ColumnLayoutPrefs,
  type TableColumnDef,
} from "../columns/model";
import {
  clampPage,
  normalizePageSize,
  pageSizeOptions,
  paginateRows,
  type PageInfo,
} from "../paging/model";
import {
  columnSortField,
  defaultSort,
  isSortableField,
  normalizeSortPreference,
  sortDirectionLabels,
  sortHintForField,
  sortPreferenceOf,
  sortSummary,
  sortTableRows,
  sortableFields,
  toggleSort,
  type SortDir,
  type TableSort,
} from "../sort/model";

export type { SortDir, TableSort } from "../sort/model";

export const TASK_TABLE_VIEW_TYPE = "sunlight-task-table";
export const TASK_TABLE_COMMAND_ID = "open-task-table";
/** 一屏渲染上限（C-03 `tasks.tablePageSize` 默认 200；P-16 换虚拟滚动）。 */
export const TASK_TABLE_PAGE_SIZE = 200 as const;
let filterComposerSeq = 0;
let sortMenuSeq = 0;

export interface TableRow {
  path: string;
  title: string;
  status: string;
  priority: string;
  /**
   * 原始 frontmatter 浅拷贝（T20 元数据筛选）。缺失时旧行仍可按显示字段回退筛选；
   * 该对象只读、不写回任务，不改变任何任务正文。
   */
  values?: Readonly<Record<string, unknown>>;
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

export type SortField = string;

export interface TableFilter {
  status?: string;
  priority?: string;
  query?: string;
}

export interface TableState {
  /** T21：`null` = 未设置排序（按路径升序）；默认仍为 `due asc`。 */
  sort: TableSort | null;
  /** T20 统一筛选条件（AND）；空数组即全部。 */
  filters: readonly TaskFilterCondition[];
  /** @deprecated A4 旧调用兼容字段；T20 表格 UI 不再使用。 */
  filter?: TableFilter;
  selection: string[];
}

export type TableColumnField = "title" | "status" | "priority" | "due" | "owner";

export const TABLE_COLUMNS: readonly {
  field: TableColumnField;
  label: string;
  /** T21：该表格列对应的字段目录 key（标题列 = `file.name`）。 */
  sortField: string;
}[] = [
  { field: "title", label: t("features.tasks.748d7dc7"), sortField: columnSortField("title") },
  { field: "status", label: t("features.tasks.62e951a6"), sortField: columnSortField("status") },
  { field: "priority", label: t("features.tasks.7cabe771"), sortField: columnSortField("priority") },
  { field: "due", label: t("features.tasks.7f090d0a"), sortField: columnSortField("due") },
  { field: "owner", label: t("features.tasks.974d383f"), sortField: columnSortField("owner") },
];

export const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export function defaultTableState(): TableState {
  return { sort: defaultSort(), filters: [], filter: {}, selection: [] };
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
  const values: Record<string, unknown> = { ...fm };
  values["status"] = text(fm["status"] ?? "todo");
  values["priority"] = text(fm["priority"] ?? "P2");
  values["start"] = text(fm["start"]);
  values["due"] = text(fm["due"]);
  values["owner"] = text(fm["owner"]);
  values["repeat"] = text(fm["repeat"]);
  return {
    path: file.path,
    title: basename,
    status: text(fm["status"] ?? "todo"),
    priority: text(fm["priority"] ?? "P2"),
    values,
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
 * 第二段：排序（委托 T13 `sortRecords`，稳定 + path 兜底，同键同序）。
 * `null` = 未设置排序，按路径升序。旧调用只传两参时仍用核心字段与默认枚举。
 */
export function sortRows(
  rows: readonly TableRow[],
  sort: TableSort | null,
  context: FilterContext = {},
): TableRow[] {
  return sortTableRows(rows, sort, context).rows;
}

/** 「先筛后排」列管道：A4 的排序/筛选组合就从这里出（10k 语料一次调用）。 */
export function buildTableRows(
  rows: readonly TableRow[],
  state: TableState,
  filterContext: FilterContext = {},
): TableRow[] {
  const filtered =
    state.filters !== undefined && state.filters.length > 0
      ? filterTableRows(rows, state.filters, filterContext).rows
      : rows.slice();
  return sortTableRows(filterRows(filtered, state.filter ?? {}), state.sort, filterContext).rows;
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
  /** T12/T20 偏好适配器；缺省时表格筛选只保留在当前视图内存中。 */
  prefs?: PreferenceAdapter;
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
  /** T20：活动筛选条件数与空态类型（无空态为 null）。 */
  filters: number;
  empty: TableEmptyKind;
  /** T23/T24：显示模式与统一分页现场。 */
  mode: ViewMode;
  page: number;
  pageCount: number;
  pageSize: number;
  pageRows: number;
  rangeStart: number;
  rangeEnd: number;
}

export type ViewMode = "default" | "cards";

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
  /** T20：字段/枚举元数据（偏好加载后替换；默认核心字段 + 默认枚举）。 */
  private fieldRegistry: FieldCatalog = CORE_FIELD_CATALOG;
  private enumCatalog: EnumCatalog = createDefaultEnumCatalog();
  private preferencesLoaded = false;
  private preferencesReadOnly = false;
  private closed = false;
  private filtersTouchedSinceOpen = false;
  private sortTouchedSinceOpen = false;
  private persistTimer: number | null = null;
  private persistErrorShown = false;
  private searchInputEl: HTMLInputElement | null = null;
  private filterChipsEl: HTMLElement | null = null;
  private addFilterButtonEl: HTMLButtonElement | null = null;
  private clearFiltersButtonEl: HTMLButtonElement | null = null;
  private composerEl: HTMLElement | null = null;
  private composerOpen = false;
  private draftFieldId = "";
  private draftOperator: CompareOp = "=";
  private draftRaw = "";
  private draftValues: string[] = [];
  private draftMissing = false;
  private draftError = "";
  private emptyEl: HTMLElement | null = null;
  private emptyKind: TableEmptyKind = null;
  private sortButtonEl: HTMLButtonElement | null = null;
  private sortGroupEl: HTMLElement | null = null;
  private sortMenuEl: HTMLElement | null = null;
  private sortFieldSelectEl: HTMLSelectElement | null = null;
  private sortDirSelectEl: HTMLSelectElement | null = null;
  private sortHintEl: HTMLElement | null = null;
  private sortHeaderButtons = new Map<string, HTMLButtonElement>();
  private sortHeaderCells = new Map<string, HTMLElement>();
  private sortMenuOpen = false;
  /** T22：列注册/布局状态（核心列 + 自定义字段列 + 操作列）。 */
  private customFields: readonly CustomFieldPreference[] = [];
  /** T34：设置页改动偏好时若正在编辑单元格，延后到编辑结束后再重载。 */
  private preferencesRefreshPending = false;
  private columnPrefs: ColumnLayoutPrefs = { columnOrder: [], hiddenColumns: [] };
  private columnsLayout: ColumnLayout = resolveColumnLayout(buildTableColumns(), {});
  private headerEl: HTMLElement | null = null;
  private columnManagerGroupEl: HTMLElement | null = null;
  private columnManagerButtonEl: HTMLButtonElement | null = null;
  private columnManagerPanelEl: HTMLElement | null = null;
  private columnManagerOpen = false;
  private columnsNoticeEl: HTMLElement | null = null;
  private columnDraggingId: string | null = null;
  /** T23/T24：表格/卡片模式、统一分页与卡片容器。 */
  private mode: ViewMode = "default";
  private modeTouchedSinceOpen = false;
  private modeTableButtonEl: HTMLButtonElement | null = null;
  private modeCardsButtonEl: HTMLButtonElement | null = null;
  private cardsEl: HTMLElement | null = null;
  private page = 1;
  private pageSize = 200;
  private pageSizeTouchedSinceOpen = false;
  private pageRows: TableRow[] = [];
  private pageInfo: PageInfo = { page: 1, pageCount: 1, pageSize: 200, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false };
  private pagerEl: HTMLElement | null = null;
  private pagerSummaryEl: HTMLElement | null = null;
  private pagerPrevEl: HTMLButtonElement | null = null;
  private pagerNextEl: HTMLButtonElement | null = null;
  private pagerPageInputEl: HTMLInputElement | null = null;
  private pagerPageCountEl: HTMLElement | null = null;
  private pagerSizeSelectEl: HTMLSelectElement | null = null;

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
    this.closed = false;
    this.preferencesLoaded = false;
    this.preferencesReadOnly = false;
    this.filtersTouchedSinceOpen = false;
    this.sortTouchedSinceOpen = false;
    this.persistErrorShown = false;
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.fieldRegistry = CORE_FIELD_CATALOG;
    this.enumCatalog = createDefaultEnumCatalog();
    this.emptyEl = null;
    this.emptyKind = null;
    this.composerOpen = false;
    this.sortMenuOpen = false;
    this.customFields = [];
    this.columnPrefs = { columnOrder: [], hiddenColumns: [] };
    this.columnsLayout = resolveColumnLayout(buildTableColumns(), {});
    this.columnManagerOpen = false;
    this.columnDraggingId = null;
    this.mode = "default";
    this.modeTouchedSinceOpen = false;
    this.page = 1;
    this.pageSize = 200;
    this.pageSizeTouchedSinceOpen = false;
    this.pageRows = [];
    this.cardsEl = null;
    this.contentEl.empty();
    this.shellEl = this.contentEl.createDiv({ cls: "sl-task-table" });
    // R2-V7：页面标题层（与工作台/看板同一「页面」字号）
    mountViewHeader(this.shellEl, t("features.tasks.1d791b47"));
    this.shellEl.style.setProperty("--sl-row-h", `${this.rowHeight}px`);
    this.bannerEl = this.shellEl.createDiv({ cls: "sl-task-table-banner" });
    this.renderToolbar();
    this.registerDomEvent(document, "pointerdown", (event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (this.sortMenuOpen) {
        if (!(target !== null && this.sortGroupEl?.contains(target) === true)) {
          this.closeSortMenu(false);
        }
      }
      if (this.columnManagerOpen) {
        if (!(target !== null && this.columnManagerGroupEl?.contains(target) === true)) {
          this.closeColumnManager(false);
        }
      }
    });
    this.bodyEl = this.shellEl.createDiv({ cls: "sl-task-table-body" });
    this.canvasEl = this.bodyEl.createDiv({ cls: "sl-task-table-canvas" });
    this.layerEl = this.canvasEl.createDiv({ cls: "sl-task-table-layer" });
    this.cardsEl = this.bodyEl.createDiv({
      cls: "sl-task-cards",
      attr: { role: "list", "aria-label": "任务卡片" },
    });
    this.cardsEl.hidden = true;
    this.mountPager();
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
    void this.loadPreferences();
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
    const workspaceEvents = this.host.app.workspace as unknown as {
      on(name: string, callback: () => void): EventRef;
    };
    this.registerEvent(
      workspaceEvents.on("sunlight:preferences-changed", () => {
        if (this.editorOpen) {
          this.preferencesRefreshPending = true;
          return;
        }
        void this.loadPreferences();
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
    this.closed = true;
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (
      this.host.prefs !== undefined &&
      (this.preferencesLoaded || this.filtersTouchedSinceOpen || this.sortTouchedSinceOpen)
    ) {
      await this.persistViewPreferencesNow();
    }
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
    this.emptyEl?.remove();
    this.emptyEl = null;
    this.emptyKind = null;
    this.contentEl.empty();
    this.shellEl = null;
    this.bodyEl = null;
    this.canvasEl = null;
    this.layerEl = null;
    this.bannerEl = null;
    this.searchInputEl = null;
    this.filterChipsEl = null;
    this.addFilterButtonEl = null;
    this.clearFiltersButtonEl = null;
    this.composerEl = null;
    this.composerOpen = false;
    this.sortButtonEl = null;
    this.sortGroupEl = null;
    this.sortMenuEl = null;
    this.sortFieldSelectEl = null;
    this.sortDirSelectEl = null;
    this.sortHintEl = null;
    this.sortHeaderButtons.clear();
    this.sortHeaderCells.clear();
    this.sortMenuOpen = false;
    this.headerEl = null;
    this.columnManagerGroupEl = null;
    this.columnManagerButtonEl = null;
    this.columnManagerPanelEl = null;
    this.columnManagerOpen = false;
    this.columnsNoticeEl = null;
    this.columnDraggingId = null;
    this.modeTableButtonEl = null;
    this.modeCardsButtonEl = null;
    this.cardsEl = null;
    this.pageRows = [];
    this.pagerEl = null;
    this.pagerSummaryEl = null;
    this.pagerPrevEl = null;
    this.pagerNextEl = null;
    this.pagerPageInputEl = null;
    this.pagerPageCountEl = null;
    this.pagerSizeSelectEl = null;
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

  private filterContext(): FilterContext {
    return { registry: this.fieldRegistry, enums: this.enumCatalog };
  }

  private async loadPreferences(): Promise<void> {
    const adapter = this.host.prefs;
    if (adapter === undefined) {
      return;
    }
    let loaded: PreferenceLoadResult;
    try {
      loaded = await adapter.load();
    } catch (error) {
      if (!this.closed) {
        this.preferencesLoaded = true;
        this.preferencesReadOnly = true;
        this.setBanner(`视图偏好读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (this.closed) {
      return;
    }
    this.preferencesLoaded = true;
    this.preferencesReadOnly = loaded.readOnly;
    try {
      this.enumCatalog = EnumCatalog.fromSnapshot(loaded.prefs.enums);
    } catch {
      this.enumCatalog = createDefaultEnumCatalog();
    }
    this.customFields = loaded.prefs.customFields;
    try {
      this.fieldRegistry = createFieldRegistry({ definitions: loaded.prefs.customFields });
    } catch {
      this.fieldRegistry = CORE_FIELD_CATALOG;
    }
    const context = this.filterContext();
    const view = getViewPreferences(loaded.prefs, "tasks");
    const hasSavedView = Object.prototype.hasOwnProperty.call(loaded.prefs.views, "tasks");
    this.columnPrefs = hasSavedView
      ? { columnOrder: [...view.columnOrder], hiddenColumns: [...view.hiddenColumns] }
      : { columnOrder: [], hiddenColumns: [] };
    this.columnsLayout = resolveColumnLayout(this.tableColumns(), this.columnPrefs);
    if (hasSavedView && !this.modeTouchedSinceOpen) {
      this.mode = view.mode === "cards" ? "cards" : "default";
    }
    if (hasSavedView && !this.pageSizeTouchedSinceOpen) {
      this.pageSize = normalizePageSize(view.pageSize);
    }
    const normalized = normalizeFilterPreferences(view.filters, context);
    const normalizedSort = hasSavedView
      ? normalizeSortPreference(view.sort, context)
      : { sort: null, dropped: 0, messages: [] as readonly string[] };
    if (!this.filtersTouchedSinceOpen) {
      this.state.filters = normalized.conditions;
    }
    if (!this.sortTouchedSinceOpen && hasSavedView) {
      this.state.sort = normalizedSort.sort;
    }
    const messages: string[] = [];
    if (this.preferencesReadOnly) {
      messages.push("视图偏好当前为只读（偏好版本或结构不受支持），本次筛选、排序与列布局不会保存。");
    }
    if (normalized.dropped > 0) {
      messages.push(...normalized.messages);
    }
    if (normalizedSort.dropped > 0) {
      messages.push(...normalizedSort.messages);
    }
    const unknownColumns = [...this.columnsLayout.unknownOrder, ...this.columnsLayout.unknownHidden];
    if (unknownColumns.length > 0) {
      messages.push(`列布局中的未知列已忽略：${Array.from(new Set(unknownColumns)).join("、")}。`);
    }
    if (messages.length > 0) {
      this.setBanner(messages.join(" "));
    }
    this.closeFilterComposer();
    if (this.sortMenuOpen) {
      this.closeSortMenu(false);
    }
    this.renderHeader();
    this.renderColumnManager();
    this.rebuildSortMenuOptions();
    this.syncSortControls();
    this.syncFilterControls();
    this.syncModeControls();
    this.renderRows(true);
    if (
      !this.preferencesReadOnly &&
      (normalized.dropped > 0 ||
        normalizedSort.dropped > 0 ||
        this.filtersTouchedSinceOpen ||
        this.sortTouchedSinceOpen ||
        this.modeTouchedSinceOpen ||
        this.pageSizeTouchedSinceOpen)
    ) {
      this.schedulePersistViewPreferences(0);
    }
  }

  /** 把当前筛选与排序写入偏好；PreferenceAdapter 内部串行队列保证不并发覆盖。 */
  private async persistViewPreferencesNow(): Promise<void> {
    const adapter = this.host.prefs;
    if (adapter === undefined || this.preferencesReadOnly) {
      return;
    }
    const filters = conditionsToPreferences(this.state.filters);
    const sort = sortPreferenceOf(this.state.sort);
    const columnPrefs = persistableColumnPrefs(this.tableColumns(), this.columnPrefs);
    try {
      await adapter.update((current) => {
        const view = getViewPreferences(current, "tasks");
        return {
          ...current,
          views: {
            ...current.views,
            tasks: {
              ...view,
              mode: this.mode,
              filters,
              sort,
              columnOrder: columnPrefs.columnOrder,
              hiddenColumns: columnPrefs.hiddenColumns,
              pageSize: this.pageSize,
            },
          },
        };
      });
      this.persistErrorShown = false;
    } catch (error) {
      if (error instanceof PreferenceError && error.code === "PREFERENCE_READ_ONLY") {
        this.preferencesReadOnly = true;
      }
      if (!this.persistErrorShown) {
        this.persistErrorShown = true;
        this.setBanner(`视图偏好保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private schedulePersistViewPreferences(delayMs = 180): void {
    if (this.host.prefs === undefined || this.preferencesReadOnly) {
      return;
    }
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
    }
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      void this.persistViewPreferencesNow();
    }, delayMs);
  }

  private applyFilters(
    conditions: readonly TaskFilterCondition[],
    options: { closeComposer?: boolean } = {},
  ): void {
    this.filtersTouchedSinceOpen = true;
    this.state.filters = conditions;
    this.page = 1;
    if (options.closeComposer === true) {
      this.closeFilterComposer();
    }
    this.lastScrollTop = 0;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.syncFilterControls();
    this.renderRows(true);
    this.schedulePersistViewPreferences();
  }

  private syncFilterControls(): void {
    const searchValue = searchQueryOf(this.state.filters);
    if (this.searchInputEl !== null && this.searchInputEl.value !== searchValue) {
      this.searchInputEl.value = searchValue;
    }
    if (this.clearFiltersButtonEl !== null) {
      this.clearFiltersButtonEl.disabled = !hasActiveFilters(this.state.filters);
    }
    const chips = this.filterChipsEl;
    if (chips !== null) {
      chips.empty();
      const context = this.filterContext();
      this.state.filters.forEach((condition, index) => {
        const label = formatFilterCondition(condition, context);
        const chip = chips.createDiv({ cls: "sl-task-filter-chip", attr: { role: "listitem" } });
        chip.createSpan({ cls: "sl-task-filter-chip-label", text: label });
        const remove = chip.createEl("button", {
          cls: "sl-task-filter-chip-remove",
          attr: { type: "button", "aria-label": `移除筛选：${label}`, title: `移除筛选：${label}` },
        });
        remove.setText("×");
        remove.addEventListener("click", () => {
          this.applyFilters(this.state.filters.filter((_, itemIndex) => itemIndex !== index));
          this.addFilterButtonEl?.focus();
        });
      });
    }
  }

  private openFilterComposer(): void {
    const el = this.composerEl;
    if (el === null) {
      return;
    }
    if (this.sortMenuOpen) {
      this.closeSortMenu(false);
    }
    if (filterableFields(this.filterContext()).length === 0) {
      this.setBanner("没有可筛选字段。");
      return;
    }
    if (this.state.filters.length >= MAX_TASK_FILTER_CONDITIONS) {
      this.setBanner(`最多添加 ${MAX_TASK_FILTER_CONDITIONS} 条筛选条件。`);
      return;
    }
    this.draftFieldId = "";
    this.draftOperator = "=";
    this.draftRaw = "";
    this.draftValues = [];
    this.draftMissing = false;
    this.draftError = "";
    this.composerOpen = true;
    el.hidden = false;
    this.addFilterButtonEl?.setAttribute("aria-expanded", "true");
    this.renderComposerControls(".sl-filter-field-select");
  }

  private closeFilterComposer(): void {
    this.composerOpen = false;
    this.draftError = "";
    if (this.composerEl !== null) {
      this.composerEl.hidden = true;
      this.composerEl.empty();
    }
    this.addFilterButtonEl?.setAttribute("aria-expanded", "false");
  }

  private rebuildSortMenuOptions(): void {
    const fieldSelect = this.sortFieldSelectEl;
    if (fieldSelect === null) {
      return;
    }
    fieldSelect.empty();
    const none = fieldSelect.createEl("option", { text: "不排序（按路径）" });
    none.value = "";
    for (const def of sortableFields(this.filterContext())) {
      const option = fieldSelect.createEl("option", { text: def.label });
      option.value = def.key;
    }
    this.updateSortMenuFromControls();
  }

  private updateSortMenuFromControls(): void {
    const context = resolveFilterContext(this.filterContext());
    const fieldId = this.sortFieldSelectEl?.value ?? "";
    const def = fieldId === "" ? undefined : context.registry.get(fieldId);
    const dirSelect = this.sortDirSelectEl;
    if (dirSelect !== null) {
      dirSelect.disabled = def === undefined;
      const labels = sortDirectionLabels(def, context.enums);
      if (dirSelect.options.length >= 2) {
        (dirSelect.options[0] as HTMLOptionElement).textContent = labels.asc;
        (dirSelect.options[1] as HTMLOptionElement).textContent = labels.desc;
      }
    }
    if (this.sortHintEl !== null) {
      this.sortHintEl.setText(sortHintForField(fieldId === "" ? null : fieldId, context));
    }
  }

  private syncSortControls(): void {
    const context = resolveFilterContext(this.filterContext());
    const sort = this.state.sort;
    const summary = sortSummary(sort, context);
    if (this.sortButtonEl !== null) {
      this.sortButtonEl.setText(`排序：${summary}`);
      const label = `排序设置，当前：${summary}`;
      this.sortButtonEl.setAttribute("aria-label", label);
      this.sortButtonEl.setAttribute("title", label);
    }
    for (const column of this.columnsLayout.all) {
      const fieldId = column.sortField;
      if (fieldId === null) {
        continue;
      }
      const button = this.sortHeaderButtons.get(fieldId);
      const cell = this.sortHeaderCells.get(fieldId);
      if (button === undefined || cell === undefined) {
        continue;
      }
      const def = context.registry.get(fieldId);
      const labels = sortDirectionLabels(def, context.enums);
      const active = sort !== null && sort.field === fieldId;
      const dir = active && sort !== null ? sort.dir : null;
      const indicator = button.querySelector<HTMLElement>(".sl-sort-column-indicator");
      if (indicator !== null) {
        indicator.setText(dir === "asc" ? "↑" : dir === "desc" ? "↓" : "↕");
      }
      button.classList.toggle("is-active", active);
      button.dataset.sortDir = dir ?? "";
      button.dataset.sortActive = active ? "true" : "false";
      const aria =
        active && dir !== null
          ? `按${column.label}排序，当前${labels[dir]}，点击切换为${dir === "asc" ? labels.desc : labels.asc}`
          : `按${column.label}排序`;
      button.setAttribute("aria-label", aria);
      button.setAttribute("title", aria);
      cell.setAttribute("aria-sort", dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none");
      cell.classList.toggle("is-sorted", active);
    }
    const fieldSelect = this.sortFieldSelectEl;
    if (fieldSelect !== null) {
      const hasOption =
        sort !== null && Array.from(fieldSelect.options).some((option) => option.value === sort.field);
      fieldSelect.value = hasOption && sort !== null ? sort.field : "";
    }
    if (this.sortDirSelectEl !== null) {
      this.sortDirSelectEl.value = sort !== null && sort.dir === "desc" ? "desc" : "asc";
    }
    this.updateSortMenuFromControls();
  }

  private setSort(sort: TableSort | null): void {
    this.sortTouchedSinceOpen = true;
    this.page = 1;
    this.state.sort =
      sort === null ? null : { field: sort.field, dir: sort.dir === "desc" ? "desc" : "asc" };
    this.lastScrollTop = 0;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.syncSortControls();
    this.renderRows(true);
    this.schedulePersistViewPreferences();
  }

  private toggleColumnSort(fieldId: string): void {
    if (!isSortableField(fieldId, this.filterContext())) {
      this.setBanner("该字段不支持排序。");
      return;
    }
    this.setSort(toggleSort(this.state.sort, fieldId));
  }

  private openSortMenu(): void {
    const menu = this.sortMenuEl;
    if (menu === null) {
      return;
    }
    this.closeFilterComposer();
    this.sortMenuOpen = true;
    menu.hidden = false;
    this.sortButtonEl?.setAttribute("aria-expanded", "true");
    this.syncSortControls();
    this.sortFieldSelectEl?.focus();
  }

  private closeSortMenu(focusButton = false): void {
    this.sortMenuOpen = false;
    if (this.sortMenuEl !== null) {
      this.sortMenuEl.hidden = true;
    }
    this.sortButtonEl?.setAttribute("aria-expanded", "false");
    if (focusButton) {
      this.sortButtonEl?.focus();
    }
  }

  private applySortMenu(): void {
    const fieldId = this.sortFieldSelectEl?.value ?? "";
    if (fieldId === "") {
      this.setSort(null);
      this.closeSortMenu(true);
      return;
    }
    if (!isSortableField(fieldId, this.filterContext())) {
      this.setBanner("该字段不支持排序。");
      return;
    }
    const dir: SortDir = this.sortDirSelectEl?.value === "desc" ? "desc" : "asc";
    this.setSort({ field: fieldId, dir });
    this.closeSortMenu(true);
  }

  private renderComposerControls(focusSelector?: string): void {
    const el = this.composerEl;
    if (el === null) {
      return;
    }
    const context = this.filterContext();
    const defs = filterableFields(context);
    let def: FieldDefinition | undefined = defs.find((item) => item.key === this.draftFieldId);
    if (def === undefined) {
      def = defs[0];
    }
    if (def === undefined) {
      this.closeFilterComposer();
      return;
    }
    this.draftFieldId = def.key;
    if (!def.operators.includes(this.draftOperator)) {
      this.draftOperator = def.operators[0] ?? "=";
    }
    el.empty();
    const idBase = el.id !== "" ? el.id : "sl-filter-composer";
    const errorEl = el.createDiv({ cls: "sl-filter-error", attr: { role: "alert" } });
    errorEl.textContent = this.draftError;
    const clearError = (): void => {
      this.draftError = "";
      errorEl.textContent = "";
    };

    const fieldRow = el.createDiv({ cls: "sl-filter-composer-row" });
    fieldRow.createEl("label", { text: "字段", attr: { for: `${idBase}-field` } });
    const fieldSelect = fieldRow.createEl("select", {
      cls: "sl-filter-field-select",
      attr: { id: `${idBase}-field` },
    });
    for (const item of defs) {
      const option = fieldSelect.createEl("option", { text: `${item.label}（${item.key}）` });
      option.value = item.key;
    }
    fieldSelect.value = def.key;
    fieldSelect.addEventListener("change", () => {
      this.draftFieldId = fieldSelect.value;
      const next = this.fieldRegistry.get(this.draftFieldId);
      this.draftOperator = next?.operators[0] ?? "=";
      this.draftRaw = "";
      this.draftValues = [];
      this.draftMissing = false;
      this.draftError = "";
      this.renderComposerControls(".sl-filter-operator-select");
    });

    const operatorRow = el.createDiv({ cls: "sl-filter-composer-row" });
    operatorRow.createEl("label", { text: "操作符", attr: { for: `${idBase}-operator` } });
    const operatorSelect = operatorRow.createEl("select", {
      cls: "sl-filter-operator-select",
      attr: { id: `${idBase}-operator` },
    });
    for (const operator of def.operators) {
      const option = operatorSelect.createEl("option", { text: filterOperatorLabel(operator) });
      option.value = operator;
    }
    operatorSelect.value = this.draftOperator;
    operatorSelect.addEventListener("change", () => {
      this.draftOperator = operatorSelect.value as CompareOp;
      this.draftRaw = "";
      this.draftValues = [];
      this.draftMissing = false;
      this.draftError = "";
      this.renderComposerControls(".sl-filter-value-control");
    });

    const valueWrap = el.createDiv({ cls: "sl-filter-value" });
    const enumDef = this.enumCatalog.byField(def.key);
    const inUseValues = inUseFieldValues(this.rowsCache, def.key);
    const enumOptions = enumOptionsForField(def.key, inUseValues, context);
    const inEnumMode = this.draftOperator === "in" && enumDef !== undefined && enumOptions.length > 0;
    const equalsEnumMode =
      (this.draftOperator === "=" || this.draftOperator === "!=") &&
      enumDef !== undefined &&
      enumOptions.length > 0;
    if (inEnumMode) {
      valueWrap.setAttribute("role", "group");
      valueWrap.setAttribute("aria-label", "筛选值");
      for (const option of enumOptions) {
        const label = valueWrap.createEl("label", { cls: "sl-filter-enum-option" });
        const checkbox = label.createEl("input", {
          cls: "sl-filter-value-checkbox sl-filter-value-control",
          attr: { type: "checkbox" },
        });
        checkbox.value = option.value;
        checkbox.checked = this.draftValues.includes(option.value);
        label.createSpan({ text: option.label });
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) {
            if (!this.draftValues.includes(option.value)) {
              this.draftValues = [...this.draftValues, option.value];
            }
          } else {
            this.draftValues = this.draftValues.filter((item) => item !== option.value);
          }
          clearError();
        });
      }
    } else if (equalsEnumMode) {
      const select = valueWrap.createEl("select", {
        cls: "sl-filter-value-select sl-filter-value-control",
        attr: { id: `${idBase}-value`, "aria-label": "筛选值" },
      });
      select.createEl("option", { text: "选择值…" });
      for (const option of enumOptions) {
        const item = select.createEl("option", { text: option.label });
        item.value = option.value;
      }
      select.value = enumOptions.some((option) => option.value === this.draftRaw) ? this.draftRaw : "";
      select.addEventListener("change", () => {
        this.draftRaw = select.value;
        clearError();
      });
    } else {
      const inputType =
        this.draftOperator !== "in" && def.type === "date"
          ? "date"
          : this.draftOperator !== "in" && (def.type === "number" || def.type === "number[]")
            ? "number"
            : "text";
      const input = valueWrap.createEl("input", {
        cls: "sl-filter-value-input sl-filter-value-control",
        attr: { id: `${idBase}-value`, type: inputType, "aria-label": "筛选值" },
      });
      if (inputType === "number") {
        input.setAttribute("step", "any");
      }
      if (this.draftOperator === "in") {
        input.placeholder = "多个值用逗号或换行分隔";
      } else if (enumDef !== undefined) {
        input.placeholder = "输入原始值";
      } else {
        input.placeholder = "输入筛选值";
      }
      input.value = this.draftRaw;
      input.addEventListener("input", () => {
        this.draftRaw = input.value;
        clearError();
      });
    }

    if (this.draftOperator === "=" || this.draftOperator === "!=") {
      const missingWrap = valueWrap.createDiv({ cls: "sl-filter-missing" });
      const checkbox = missingWrap.createEl("input", {
        cls: "sl-filter-missing-checkbox",
        attr: { type: "checkbox", id: `${idBase}-missing` },
      });
      checkbox.checked = this.draftMissing;
      missingWrap.createEl("label", { text: "匹配缺失值", attr: { for: `${idBase}-missing` } });
      const syncDisabled = (): void => {
        valueWrap.toggleClass("is-disabled", this.draftMissing);
        for (const control of Array.from(valueWrap.querySelectorAll(".sl-filter-value-control"))) {
          (control as HTMLInputElement | HTMLSelectElement).disabled = this.draftMissing;
        }
      };
      checkbox.addEventListener("change", () => {
        this.draftMissing = checkbox.checked;
        syncDisabled();
        clearError();
      });
      syncDisabled();
    }

    const actionRow = el.createDiv({ cls: "sl-filter-composer-actions" });
    const applyButton = actionRow.createEl("button", {
      cls: "sl-filter-apply",
      text: "应用筛选",
      attr: { type: "button" },
    });
    applyButton.dataset.action = "apply-filter";
    applyButton.addEventListener("click", () => this.applyComposer());
    const cancelButton = actionRow.createEl("button", {
      cls: "sl-filter-cancel",
      text: "取消",
      attr: { type: "button" },
    });
    cancelButton.addEventListener("click", () => {
      this.closeFilterComposer();
      this.addFilterButtonEl?.focus();
    });

    if (focusSelector !== undefined) {
      const target = el.querySelector(focusSelector) as HTMLElement | null;
      target?.focus();
    }
  }

  private setComposerError(message: string): void {
    this.draftError = message;
    const el = this.composerEl?.querySelector(".sl-filter-error") ?? null;
    if (el !== null) {
      el.textContent = message;
    }
  }

  private applyComposer(): void {
    if (!this.composerOpen) {
      return;
    }
    const def = this.fieldRegistry.get(this.draftFieldId);
    if (def === undefined) {
      this.setComposerError("请选择筛选字段。");
      return;
    }
    if (this.state.filters.length >= MAX_TASK_FILTER_CONDITIONS) {
      this.setComposerError(`最多添加 ${MAX_TASK_FILTER_CONDITIONS} 条筛选条件。`);
      return;
    }
    const operator = this.draftOperator;
    const context = this.filterContext();
    const enumDef = this.enumCatalog.byField(def.key);
    const enumOptions = enumOptionsForField(def.key, inUseFieldValues(this.rowsCache, def.key), context);
    let parsed: FilterParseResult;
    if (operator === "in" && enumDef !== undefined && enumOptions.length > 0) {
      const values = enumOptions
        .map((option) => option.value)
        .filter((value) => this.draftValues.includes(value));
      parsed = parseFilterInput(def, operator, { values });
    } else if ((operator === "=" || operator === "!=") && this.draftMissing) {
      parsed = parseFilterInput(def, operator, { missing: true });
    } else {
      parsed = parseFilterInput(def, operator, { raw: this.draftRaw });
    }
    if (!parsed.ok) {
      this.setComposerError(parsed.message);
      return;
    }
    const condition: TaskFilterCondition = { fieldId: def.key, operator, value: parsed.value };
    const issue = validateTaskFilterCondition(condition, context);
    if (issue !== null) {
      this.setComposerError(issue.message);
      return;
    }
    this.closeFilterComposer();
    this.applyFilters([...this.state.filters, condition]);
    this.addFilterButtonEl?.focus();
  }

  private renderToolbar(): void {
    if (this.shellEl === null) {
      return;
    }
    const bar = this.shellEl.createDiv({ cls: "sl-task-table-toolbar" });
    // T23：表格/卡片模式切换（共享同一筛选/排序/列布局/分页状态）
    const modeGroup = bar.createDiv({
      cls: "sl-view-mode",
      attr: { role: "group", "aria-label": "显示模式" },
    });
    const tableModeButton = modeGroup.createEl("button", {
      cls: "sl-mode-table",
      text: "表格",
      attr: { type: "button", "aria-pressed": "true", "aria-label": "表格模式" },
    });
    tableModeButton.dataset.action = "mode-table";
    tableModeButton.addEventListener("click", () => this.setMode("default"));
    const cardsModeButton = modeGroup.createEl("button", {
      cls: "sl-mode-cards",
      text: "卡片",
      attr: { type: "button", "aria-pressed": "false", "aria-label": "卡片模式" },
    });
    cardsModeButton.dataset.action = "mode-cards";
    cardsModeButton.addEventListener("click", () => this.setMode("cards"));
    this.modeTableButtonEl = tableModeButton;
    this.modeCardsButtonEl = cardsModeButton;

    const filterBar = bar.createDiv({
      cls: "sl-filter-bar",
      attr: { role: "group", "aria-label": "任务筛选" },
    });
    const search = filterBar.createEl("input", {
      cls: "sl-filter-search",
      attr: { type: "search", placeholder: "搜索标题 / 路径", "aria-label": "搜索任务标题或路径" },
    });
    search.dataset.filter = "search";
    search.addEventListener("input", () => {
      this.applyFilters(setSearchCondition(this.state.filters, search.value));
    });
    this.searchInputEl = search;

    const addButton = filterBar.createEl("button", {
      cls: "sl-filter-add",
      text: "添加筛选",
      attr: { type: "button", "aria-expanded": "false" },
    });
    addButton.dataset.action = "add-filter";
    const composerId = `sl-task-filter-composer-${++filterComposerSeq}`;
    addButton.setAttribute("aria-controls", composerId);
    addButton.addEventListener("click", () => {
      if (this.composerOpen) {
        this.closeFilterComposer();
      } else {
        this.openFilterComposer();
      }
    });
    this.addFilterButtonEl = addButton;

    const clearButton = filterBar.createEl("button", {
      cls: "sl-filter-clear",
      text: "清除全部",
      attr: { type: "button" },
    });
    clearButton.dataset.action = "clear-filters";
    clearButton.addEventListener("click", () => {
      this.applyFilters([], { closeComposer: true });
      this.searchInputEl?.focus();
    });
    this.clearFiltersButtonEl = clearButton;

    const chips = filterBar.createDiv({
      cls: "sl-filter-chips",
      attr: { role: "list", "aria-label": "当前筛选条件" },
    });
    this.filterChipsEl = chips;

    const composer = filterBar.createDiv({
      cls: "sl-filter-composer",
      attr: { id: composerId, role: "group", "aria-label": "添加筛选条件" },
    });
    composer.hidden = true;
    composer.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeFilterComposer();
        this.addFilterButtonEl?.focus();
        return;
      }
      if (event.key === "Enter") {
        const target = event.target as HTMLInputElement | null;
        if (
          target?.tagName !== "INPUT" ||
          target.type === "checkbox" ||
          target.type === "radio"
        ) {
          return;
        }
        event.preventDefault();
        this.applyComposer();
      }
    });
    this.composerEl = composer;
    this.syncFilterControls();

    const sortGroup = bar.createDiv({
      cls: "sl-sort-group",
      attr: { role: "group", "aria-label": "任务排序" },
    });
    const sortButton = sortGroup.createEl("button", {
      cls: "sl-sort-button",
      text: "排序：默认（截止升序）",
      attr: { type: "button", "aria-haspopup": "true", "aria-expanded": "false" },
    });
    sortButton.dataset.action = "sort-menu";
    const sortMenuId = `sl-task-sort-menu-${++sortMenuSeq}`;
    sortButton.setAttribute("aria-controls", sortMenuId);
    sortButton.addEventListener("click", () => {
      if (this.sortMenuOpen) {
        this.closeSortMenu(false);
      } else {
        this.openSortMenu();
      }
    });
    this.sortGroupEl = sortGroup;
    this.sortButtonEl = sortButton;

    const sortMenu = sortGroup.createDiv({
      cls: "sl-sort-menu",
      attr: { id: sortMenuId, role: "group", "aria-label": "排序设置" },
    });
    sortMenu.hidden = true;
    const sortFieldId = `sl-task-sort-field-${sortMenuSeq}`;
    const sortLabel = sortMenu.createEl("label", { cls: "sl-sort-label", text: "排序字段" });
    sortLabel.htmlFor = sortFieldId;
    const sortFieldSelect = sortMenu.createEl("select", {
      cls: "sl-sort-field",
      attr: { id: sortFieldId },
    });
    sortFieldSelect.addEventListener("change", () => this.updateSortMenuFromControls());
    const dirLabel = sortMenu.createEl("label", { cls: "sl-sort-label", text: "方向" });
    const sortDirSelect = sortMenu.createEl("select", { cls: "sl-sort-dir" });
    dirLabel.setAttribute("for", `${sortMenuId}-dir`);
    sortDirSelect.id = `${sortMenuId}-dir`;
    sortDirSelect.createEl("option", { text: "升序", value: "asc" });
    sortDirSelect.createEl("option", { text: "降序", value: "desc" });
    const sortHint = sortMenu.createDiv({
      cls: "sl-sort-hint",
      attr: { role: "status", "aria-live": "polite" },
    });
    const sortActions = sortMenu.createDiv({ cls: "sl-sort-actions" });
    const sortApply = sortActions.createEl("button", {
      cls: "sl-sort-apply",
      text: "应用排序",
      attr: { type: "button" },
    });
    sortApply.dataset.action = "sort-apply";
    sortApply.addEventListener("click", () => this.applySortMenu());
    const sortCancel = sortActions.createEl("button", {
      cls: "sl-sort-cancel",
      text: "取消",
      attr: { type: "button" },
    });
    sortCancel.dataset.action = "sort-cancel";
    sortCancel.addEventListener("click", () => this.closeSortMenu(true));
    const sortClear = sortActions.createEl("button", {
      cls: "sl-sort-clear",
      text: "清除排序",
      attr: { type: "button" },
    });
    sortClear.dataset.action = "sort-clear";
    sortClear.addEventListener("click", () => {
      this.setSort(null);
      this.closeSortMenu(true);
    });
    const sortReset = sortActions.createEl("button", {
      cls: "sl-sort-reset",
      text: "恢复默认",
      attr: { type: "button" },
    });
    sortReset.dataset.action = "sort-reset";
    sortReset.addEventListener("click", () => {
      this.setSort(defaultSort());
      this.closeSortMenu(true);
    });
    sortMenu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeSortMenu(true);
      }
    });
    this.sortMenuEl = sortMenu;
    this.sortFieldSelectEl = sortFieldSelect;
    this.sortDirSelectEl = sortDirSelect;
    this.sortHintEl = sortHint;

    // T22：列管理器入口与面板（字段目录/自定义列驱动，含操作列）
    const columnGroup = bar.createDiv({
      cls: "sl-column-group",
      attr: { role: "group", "aria-label": "列管理" },
    });
    const columnButton = columnGroup.createEl("button", {
      cls: "sl-column-button",
      text: "列管理",
      attr: { type: "button", "aria-haspopup": "true", "aria-expanded": "false" },
    });
    columnButton.dataset.action = "column-manager";
    const columnPanelId = `sl-task-column-panel-${++sortMenuSeq}`;
    columnButton.setAttribute("aria-controls", columnPanelId);
    columnButton.addEventListener("click", () => {
      if (this.columnManagerOpen) {
        this.closeColumnManager(false);
      } else {
        this.openColumnManager();
      }
    });
    this.columnManagerGroupEl = columnGroup;
    this.columnManagerButtonEl = columnButton;
    const columnPanel = columnGroup.createDiv({
      cls: "sl-column-panel",
      attr: { id: columnPanelId, role: "group", "aria-label": "列管理与顺序" },
    });
    columnPanel.hidden = true;
    columnPanel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeColumnManager(true);
      }
    });
    this.columnManagerPanelEl = columnPanel;

    // T25：状态/优先级管理入口（枚举增删改/顺序/符号显示方式）
    const enumGroup = bar.createDiv({
      cls: "sl-enum-group",
      attr: { role: "group", "aria-label": "状态与优先级管理" },
    });
    const enumButton = enumGroup.createEl("button", {
      cls: "sl-enum-button",
      text: "状态与优先级",
      attr: { type: "button", "aria-label": "管理状态与优先级（枚举与符号）" },
    });
    enumButton.dataset.action = "enum-manager";
    enumButton.addEventListener("click", () => this.openEnumManager());

    const batch = bar.createDiv({
      cls: "sl-batch-controls",
      attr: { role: "group", "aria-label": "批量操作" },
    });
    const batchSelect = batch.createEl("select", {
      cls: "sl-batch-status",
      attr: { "aria-label": "批量目标状态" },
    });
    batchSelect.dataset.action = "batch-status";
    for (const option of this.enumValueOptions("status")) {
      batchSelect.createEl("option", { text: t("features.tasks.152be6ac", { v0: option.label }) });
      const optionEl = batchSelect.lastElementChild as HTMLOptionElement | null;
      if (optionEl !== null) {
        optionEl.value = option.value;
      }
    }
    const batchButton = batch.createEl("button", {
      cls: "sl-batch-apply",
      text: t("features.tasks.28febba2"),
      attr: { type: "button" },
    });
    batchButton.dataset.action = "batch-apply";
    batchButton.addEventListener("click", () => {
      void this.runBatchStatus(batchSelect.value);
    });
    this.batchButtonEl = batchButton;
    this.syncSelection();

    this.rebuildSortMenuOptions();
    this.renderHeader();
    this.syncSortControls();
  }

  private tableColumns(): TableColumnDef[] {
    return buildTableColumns(this.customFields);
  }

  private refreshColumnsLayout(): void {
    this.columnsLayout = resolveColumnLayout(this.tableColumns(), this.columnPrefs);
  }

  /** 应用列布局变更（来自列管理器/表头拖拽/恢复默认）：重渲染表头与行并保存偏好。 */
  private applyColumnPrefs(next: ColumnLayoutPrefs, options: { focus?: HTMLElement | null } = {}): void {
    this.columnPrefs = { columnOrder: [...next.columnOrder], hiddenColumns: [...next.hiddenColumns] };
    this.refreshColumnsLayout();
    this.lastScrollTop = 0;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.renderHeader();
    this.renderColumnManager();
    this.renderRows(true);
    this.syncSortControls();
    if (options.focus !== undefined && options.focus !== null) {
      options.focus.focus();
    }
    this.schedulePersistViewPreferences();
  }

  private showColumnsNotice(): void {
    if (this.bodyEl === null) {
      return;
    }
    if (this.columnsNoticeEl === null) {
      const notice = this.bodyEl.createDiv({
        cls: "sl-columns-notice",
        attr: { role: "status", "aria-live": "polite" },
      });
      if (this.canvasEl !== null) {
        this.bodyEl.insertBefore(notice, this.canvasEl);
      }
      this.columnsNoticeEl = notice;
    }
    const notice = this.columnsNoticeEl;
    notice.empty();
    notice.createDiv({ cls: "sl-columns-notice-title", text: "所有列已隐藏" });
    notice.createDiv({
      cls: "sl-columns-notice-desc",
      text: "当前没有可显示的列。可恢复默认列，或在列管理中重新显示需要的列。",
    });
    const actions = notice.createDiv({ cls: "sl-columns-notice-actions" });
    const restore = actions.createEl("button", {
      cls: "sl-columns-restore",
      text: "恢复默认列",
      attr: { type: "button" },
    });
    restore.dataset.action = "columns-restore";
    restore.addEventListener("click", () => {
      this.applyColumnPrefs(resetColumnLayout(), { focus: this.columnManagerButtonEl });
    });
    const manage = actions.createEl("button", {
      cls: "sl-columns-manage",
      text: "打开列管理",
      attr: { type: "button" },
    });
    manage.dataset.action = "columns-open-manager";
    manage.addEventListener("click", () => {
      this.openColumnManager();
      this.columnManagerPanelEl?.querySelector<HTMLElement>("input,button,select")?.focus();
    });
  }

  private hideColumnsNotice(): void {
    if (this.columnsNoticeEl !== null) {
      this.columnsNoticeEl.remove();
      this.columnsNoticeEl = null;
    }
  }

  private openColumnManager(): void {
    if (this.columnManagerPanelEl === null) {
      return;
    }
    this.closeSortMenu(false);
    this.columnManagerOpen = true;
    this.renderColumnManager();
    this.columnManagerPanelEl.hidden = false;
    this.columnManagerButtonEl?.setAttribute("aria-expanded", "true");
    this.columnManagerPanelEl
      .querySelector<HTMLElement>("input[type='checkbox'],button")
      ?.focus();
  }

  private closeColumnManager(focusButton = false): void {
    this.columnManagerOpen = false;
    if (this.columnManagerPanelEl !== null) {
      this.columnManagerPanelEl.hidden = true;
    }
    this.columnManagerButtonEl?.setAttribute("aria-expanded", "false");
    if (focusButton) {
      this.columnManagerButtonEl?.focus();
    }
  }

  /** 列管理重渲染后把焦点放回同一列的对应控件（被禁用时回退到该列其它可用控件）。 */
  private focusColumnRow(colId: string, preferred: "toggle" | "up" | "down"): void {
    const row = this.columnManagerPanelEl?.querySelector<HTMLElement>(
      `[data-col-id="${CSS.escape(colId)}"]`,
    );
    if (row === null || row === undefined) {
      this.columnManagerButtonEl?.focus();
      return;
    }
    const selector =
      preferred === "toggle"
        ? "input.sl-column-toggle"
        : preferred === "up"
          ? "button.sl-column-move-up:not(:disabled)"
          : "button.sl-column-move-down:not(:disabled)";
    const target =
      row.querySelector<HTMLElement>(selector) ??
      row.querySelector<HTMLElement>("input.sl-column-toggle") ??
      row.querySelector<HTMLElement>("button:not(:disabled)");
    target?.focus();
  }

  /** 重建列管理列表：每列含显隐复选框、上移/下移按钮（键盘替代拖拽）与恢复默认。 */
  private renderColumnManager(): void {
    const panel = this.columnManagerPanelEl;
    if (panel === null) {
      return;
    }
    panel.empty();
    const layout = this.columnsLayout;
    const visibleCount = layout.visible.length;
    const summary = panel.createDiv({
      cls: "sl-column-panel-summary",
      attr: { role: "status", "aria-live": "polite" },
    });
    summary.textContent = visibleCount === 0
      ? `全部 ${layout.all.length} 列已隐藏`
      : `显示 ${visibleCount} / ${layout.all.length} 列`;
    const list = panel.createDiv({ cls: "sl-column-list", attr: { role: "list" } });
    layout.all.forEach((column, index) => {
      const visible = layout.visible.some((item) => item.id === column.id);
      const row = list.createDiv({
        cls: `sl-column-row${visible ? "" : " is-hidden"}`,
        attr: { role: "listitem", "data-col-id": column.id },
      });
      const label = row.createEl("label", { cls: "sl-column-row-label" });
      const checkbox = label.createEl("input", {
        cls: "sl-column-toggle",
        attr: { type: "checkbox", "aria-label": `显示列 ${column.label}` },
      });
      checkbox.checked = visible;
      checkbox.dataset.colId = column.id;
      checkbox.addEventListener("change", () => {
        const next = setColumnHidden(this.tableColumns(), this.columnPrefs, column.id, !checkbox.checked);
        this.applyColumnPrefs(next);
        this.focusColumnRow(column.id, "toggle");
      });
      label.createSpan({ cls: "sl-column-row-name", text: column.label });
      if (column.kind === "action") {
        label.createSpan({ cls: "sl-column-row-tag", text: "操作列" });
      } else if (column.customField !== undefined) {
        label.createSpan({ cls: "sl-column-row-tag", text: "自定义字段" });
      }
      const up = row.createEl("button", {
        cls: "sl-column-move-up",
        text: "↑",
        attr: {
          type: "button",
          "aria-label": `上移列 ${column.label}`,
          title: `上移列 ${column.label}`,
        },
      });
      up.disabled = index === 0;
      up.addEventListener("click", () => {
        const next = moveColumnInOrder(this.tableColumns(), this.columnPrefs, column.id, -1);
        this.applyColumnPrefs(next);
        this.focusColumnRow(column.id, "up");
      });
      const down = row.createEl("button", {
        cls: "sl-column-move-down",
        text: "↓",
        attr: {
          type: "button",
          "aria-label": `下移列 ${column.label}`,
          title: `下移列 ${column.label}`,
        },
      });
      down.disabled = index === layout.all.length - 1;
      down.addEventListener("click", () => {
        const next = moveColumnInOrder(this.tableColumns(), this.columnPrefs, column.id, 1);
        this.applyColumnPrefs(next);
        this.focusColumnRow(column.id, "down");
      });
    });
    const actions = panel.createDiv({ cls: "sl-column-panel-actions" });
    const reset = actions.createEl("button", {
      cls: "sl-columns-reset",
      text: "恢复默认列",
      attr: { type: "button" },
    });
    reset.dataset.action = "columns-reset";
    reset.addEventListener("click", () => {
      this.applyColumnPrefs(resetColumnLayout(), { focus: this.columnManagerButtonEl });
    });
    const done = actions.createEl("button", {
      cls: "sl-columns-done",
      text: "完成",
      attr: { type: "button" },
    });
    done.dataset.action = "columns-done";
    done.addEventListener("click", () => this.closeColumnManager(true));
  }

  /** 表头按当前布局重建：数据列可排序/可拖拽，操作列仅拖拽调序；选择列固定。 */
  private renderHeader(): void {
    if (this.shellEl === null) {
      return;
    }
    const header = this.shellEl.createDiv({ cls: "sl-task-table-head" });
    if (this.headerEl !== null) {
      this.headerEl.replaceWith(header);
    }
    this.headerEl = header;
    this.sortHeaderButtons.clear();
    this.sortHeaderCells.clear();
    const selectHead = header.createDiv({ cls: "sl-task-table-cell sl-col-select" });
    const selectAll = selectHead.createEl("input", { attr: { type: "checkbox" } });
    selectAll.setAttribute("data-select", "all");
    selectAll.setAttribute("aria-label", "全选当前列表任务");
    selectAll.checked =
      this.visibleRows.length > 0 &&
      this.visibleRows.every((row) => this.state.selection.includes(row.path));
    selectAll.addEventListener("change", () => this.toggleSelectAll(selectAll.checked));
    this.selectAllEl = selectAll;

    for (const column of this.columnsLayout.visible) {
      const cell = header.createDiv({
        cls: `sl-task-table-cell ${column.className}`,
        attr: {
          role: "columnheader",
          ...(column.kind === "data" && column.sortField !== null ? { "aria-sort": "none" } : {}),
          "aria-label": column.label,
          title: "拖动调整列顺序；也可在列管理中用上移/下移按钮调整",
        },
      });
      cell.dataset.colId = column.id;
      cell.draggable = true;
      this.attachColumnDrag(cell, column.id);
      if (column.kind === "data" && column.sortField !== null) {
        const button = cell.createEl("button", {
          cls: "sl-sort-header",
          attr: { type: "button" },
        });
        button.dataset.sort = column.sortField;
        button.dataset.colId = column.id;
        button.createSpan({ cls: "sl-sort-header-label", text: column.label });
        const indicator = button.createSpan({
          cls: "sl-sort-column-indicator",
          text: "↕",
          attr: { "aria-hidden": "true" },
        });
        indicator.dataset.sortIndicator = column.sortField;
        button.addEventListener("click", () => this.toggleColumnSort(column.sortField as string));
        this.sortHeaderButtons.set(column.sortField, button);
        this.sortHeaderCells.set(column.sortField, cell);
      } else {
        cell.createSpan({ cls: "sl-sort-header-label", text: column.label });
      }
    }
    this.syncSortControls();
  }

  private attachColumnDrag(cell: HTMLElement, columnId: string): void {
    cell.addEventListener("dragstart", (event) => {
      this.columnDraggingId = columnId;
      if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", columnId);
      }
      cell.addClass("is-dragging");
      this.columnManagerPanelEl?.addClass("is-dragging-active");
    });
    cell.addEventListener("dragover", (event) => {
      if (this.columnDraggingId === null || this.columnDraggingId === columnId) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
        event.dataTransfer.dropEffect = "move";
      }
      cell.addClass("is-drop-target");
    });
    cell.addEventListener("dragleave", () => cell.removeClass("is-drop-target"));
    cell.addEventListener("drop", (event) => {
      event.preventDefault();
      const source = event.dataTransfer?.getData("text/plain") || this.columnDraggingId;
      cell.removeClass("is-drop-target");
      if (source === null || source === "" || source === columnId) {
        this.columnDraggingId = null;
        return;
      }
      const rect = cell.getBoundingClientRect();
      const position: "before" | "after" = event.clientX < rect.left + rect.width / 2 ? "before" : "after";
      this.columnDraggingId = null;
      const next = reorderColumn(this.tableColumns(), this.columnPrefs, source, columnId, position);
      this.applyColumnPrefs(next);
    });
    cell.addEventListener("dragend", () => {
      cell.removeClass("is-dragging");
      cell.removeClass("is-drop-target");
      for (const other of Array.from(this.headerEl?.querySelectorAll(".is-drop-target") ?? [])) {
        (other as HTMLElement).removeClass("is-drop-target");
      }
      this.columnDraggingId = null;
    });
  }

  private enumDisplay(): ReturnType<typeof enumDisplayContext> {
    return enumDisplayContext(this.enumCatalog);
  }

  /** 状态/优先级的可选值：枚举管理配置优先，缺失时回退内置常量。 */
  private enumValueOptions(field: "status" | "priority"): Array<{ value: string; label: string }> {
    const fallback = field === "status" ? TASK_STATUS_VALUES : TASK_PRIORITY_VALUES;
    const def = this.enumCatalog.byField(field);
    if (def === undefined) {
      return fallback.map((value) => ({ value, label: value }));
    }
    const context = this.enumDisplay();
    return def.values.map((item) => {
      const resolution = resolveFieldEnumSymbol(field, item.value, context);
      return { value: item.value, label: resolution?.resolution.label || item.label || item.value };
    });
  }

  private collectInUse(): Record<string, Map<string, number>> {
    const rows: Record<string, unknown>[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const fm = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm === undefined || fm["type"] !== "task") {
        continue;
      }
      rows.push({ status: fm["status"], priority: fm["priority"] });
    }
    const count = (field: string): Map<string, number> => {
      const map = new Map<string, number>();
      for (const row of rows) {
        const raw = row[field];
        if (typeof raw !== "string") continue;
        const value = raw.trim();
        if (value === "") continue;
        map.set(value, (map.get(value) ?? 0) + 1);
      }
      return map;
    };
    return { status: count("status"), priority: count("priority") };
  }

  private openEnumManager(): void {
    const modal = new EnumManagerModal(this.host.app, {
      catalog: this.enumCatalog,
      inUse: this.collectInUse(),
      onSave: async (next) => {
        const adapter = this.host.prefs;
        if (adapter === undefined) {
          throw new Error("偏好存储不可用，无法保存枚举配置。");
        }
        if (this.preferencesReadOnly) {
          throw new Error("视图偏好当前为只读，无法保存枚举配置。");
        }
        await adapter.update((current) => ({ ...current, enums: next.snapshot() }));
        this.enumCatalog = EnumCatalog.fromSnapshot(next.snapshot());
        this.rebuildSortMenuOptions();
        this.renderHeader();
        this.renderColumnManager();
        this.renderRows(true);
        this.syncSortControls();
        this.syncFilterControls();
      },
    });
    modal.open();
  }

  private syncModeControls(): void {
    if (this.modeTableButtonEl !== null) {
      const active = this.mode === "default";
      this.modeTableButtonEl.setAttribute("aria-pressed", active ? "true" : "false");
      this.modeTableButtonEl.classList.toggle("is-active", active);
    }
    if (this.modeCardsButtonEl !== null) {
      const active = this.mode === "cards";
      this.modeCardsButtonEl.setAttribute("aria-pressed", active ? "true" : "false");
      this.modeCardsButtonEl.classList.toggle("is-active", active);
    }
    this.shellEl?.classList.toggle("is-card-mode", this.mode === "cards");
  }

  /** 切换表格/卡片模式；共享同一筛选/排序/列布局/分页，并持久化 views.tasks.mode。 */
  private setMode(mode: ViewMode): void {
    if (this.mode === mode) {
      return;
    }
    this.mode = mode;
    this.modeTouchedSinceOpen = true;
    this.lastScrollTop = 0;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.syncModeControls();
    this.renderRows(true);
    this.schedulePersistViewPreferences();
  }

  /** 分页条：总数/页码/总页数/当前范围/上一页/下一页/页容量/直接输入页码。 */
  private mountPager(): void {
    if (this.shellEl === null) {
      return;
    }
    const pager = this.shellEl.createDiv({
      cls: "sl-task-pager",
      attr: { role: "group", "aria-label": "分页" },
    });
    const summary = pager.createSpan({
      cls: "sl-pager-summary",
      attr: { role: "status", "aria-live": "polite" },
    });
    const prev = pager.createEl("button", {
      cls: "sl-pager-prev",
      text: "上一页",
      attr: { type: "button" },
    });
    prev.dataset.action = "page-prev";
    prev.addEventListener("click", () => this.goToPage(this.page - 1));
    const pageLabel = pager.createEl("label", { cls: "sl-pager-page-label", text: "页码" });
    const pageInput = pager.createEl("input", {
      cls: "sl-pager-page",
      attr: { type: "number", min: "1", step: "1", "aria-label": "当前页码" },
    });
    pageLabel.htmlFor = `sl-pager-page-${++sortMenuSeq}`;
    pageInput.id = pageLabel.htmlFor;
    pageInput.addEventListener("change", () => {
      const value = Number.parseInt(pageInput.value, 10);
      this.goToPage(Number.isFinite(value) ? value : this.page);
    });
    pageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        const value = Number.parseInt(pageInput.value, 10);
        this.goToPage(Number.isFinite(value) ? value : this.page);
      }
    });
    const pageCount = pager.createSpan({ cls: "sl-pager-pagecount", text: "/ 1 页" });
    const next = pager.createEl("button", {
      cls: "sl-pager-next",
      text: "下一页",
      attr: { type: "button" },
    });
    next.dataset.action = "page-next";
    next.addEventListener("click", () => this.goToPage(this.page + 1));
    const sizeLabel = pager.createEl("label", { cls: "sl-pager-size-label", text: "每页" });
    const sizeSelect = pager.createEl("select", {
      cls: "sl-pager-size",
      attr: { "aria-label": "每页条数" },
    });
    sizeLabel.htmlFor = `sl-pager-size-${sortMenuSeq}`;
    sizeSelect.id = sizeLabel.htmlFor;
    sizeSelect.addEventListener("change", () => {
      this.setPageSize(normalizePageSize(Number.parseInt(sizeSelect.value, 10)));
    });
    pager.createSpan({ cls: "sl-pager-total-label", text: "条" });
    this.pagerEl = pager;
    this.pagerSummaryEl = summary;
    this.pagerPrevEl = prev;
    this.pagerNextEl = next;
    this.pagerPageInputEl = pageInput;
    this.pagerPageCountEl = pageCount;
    this.pagerSizeSelectEl = sizeSelect;
    this.rebuildPageSizeOptions();
  }

  private rebuildPageSizeOptions(): void {
    const select = this.pagerSizeSelectEl;
    if (select === null) {
      return;
    }
    select.empty();
    for (const size of pageSizeOptions(this.pageSize)) {
      const option = select.createEl("option", { text: String(size) });
      option.value = String(size);
    }
    select.value = String(this.pageSize);
  }

  private syncPager(): void {
    const info = this.pageInfo;
    if (this.pagerSummaryEl !== null) {
      const range = info.total === 0 ? "0 条" : `第 ${info.start}–${info.end} 条`;
      this.pagerSummaryEl.setText(`第 ${info.page} / ${info.pageCount} 页 · ${range} / 共 ${info.total} 条`);
    }
    if (this.pagerPrevEl !== null) {
      this.pagerPrevEl.disabled = !info.hasPrev;
    }
    if (this.pagerNextEl !== null) {
      this.pagerNextEl.disabled = !info.hasNext;
    }
    if (this.pagerPageInputEl !== null) {
      this.pagerPageInputEl.max = String(info.pageCount);
      if (document.activeElement !== this.pagerPageInputEl) {
        this.pagerPageInputEl.value = String(info.page);
      }
    }
    if (this.pagerPageCountEl !== null) {
      this.pagerPageCountEl.setText(`/ ${info.pageCount} 页`);
    }
    if (this.pagerSizeSelectEl !== null) {
      if (this.pagerSizeSelectEl.value !== String(this.pageSize)) {
        this.rebuildPageSizeOptions();
      }
      this.pagerSizeSelectEl.value = String(this.pageSize);
    }
  }

  private goToPage(requested: number): void {
    const next = clampPage(requested, this.visibleRows.length, this.pageSize);
    if (next === this.page && this.pageRows.length > 0) {
      this.syncPager();
      return;
    }
    this.page = next;
    this.lastScrollTop = 0;
    this.currentWindow = { start: 0, end: 0, offsetY: 0, totalHeight: 0 };
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.renderRows(true);
  }

  private setPageSize(size: number): void {
    const next = normalizePageSize(size, this.pageSize);
    if (next === this.pageSize) {
      return;
    }
    this.pageSize = next;
    this.pageSizeTouchedSinceOpen = true;
    this.page = 1;
    this.lastScrollTop = 0;
    if (this.bodyEl !== null) {
      this.bodyEl.scrollTop = 0;
    }
    this.rebuildPageSizeOptions();
    this.renderRows(true);
    this.schedulePersistViewPreferences();
  }

  private cardFieldValue(column: TableColumnDef, data: TableRow): { text: string; missing: boolean } {
    if (column.customField !== undefined) {
      return columnCellDisplay(data.values?.[column.customField]);
    }
    const record = data as unknown as Record<string, unknown>;
    return columnCellDisplay(record[column.id]);
  }

  /** 卡片模式：按当前页/列布局渲染任务卡片（与表格共享筛选/排序/列字段；不冒充看板）。 */
  private renderCards(): void {
    const container = this.cardsEl;
    if (container === null) {
      return;
    }
    container.empty();
    const dataColumns = this.columnsLayout.visible.filter((column) => column.kind === "data");
    for (const data of this.pageRows) {
      const card = container.createDiv({
        cls: "sl-task-card",
        attr: {
          role: "listitem",
          tabindex: "-1",
          "data-path": data.path,
          "aria-label": `任务卡片 ${data.title}`,
        },
      });
      const missing = this.orphanMissing.get(data.path) ?? [];
      const rowError = this.rowErrors.get(data.path);
      const head = card.createDiv({ cls: "sl-task-card-head" });
      const box = head.createEl("input", {
        cls: "sl-card-select",
        attr: { type: "checkbox", "aria-label": `选择任务 ${data.title}` },
      });
      box.checked = this.state.selection.includes(data.path);
      box.addEventListener("click", (event) => event.stopPropagation());
      box.addEventListener("change", () => this.toggleSelection(data.path, box.checked));
      const titleWrap = head.createDiv({ cls: "sl-task-card-title-wrap" });
      const titleEl = titleWrap.createDiv({ cls: "sl-task-card-title", text: data.title });
      titleEl.setAttribute("title", data.title);
      if (missing.length > 0 || rowError !== undefined) {
        const badges = titleWrap.createDiv({ cls: "sl-task-card-badges" });
        if (missing.length > 0) {
          badges.createSpan({ cls: "sl-dep-missing", text: "DEP-MISSING" });
        }
        if (rowError !== undefined) {
          badges.createSpan({ cls: "sl-row-error", text: rowError });
        }
      }
      const fields = card.createDiv({ cls: "sl-task-card-fields" });
      for (const column of dataColumns) {
        if (column.id === "title") {
          continue;
        }
        const field = fields.createDiv({ cls: `sl-card-field sl-card-field-${column.id}` });
        field.dataset.col = column.id;
        field.createSpan({ cls: "sl-card-field-label", text: column.label });
        if (column.id === "status" || column.id === "priority") {
          const rawVal = String((data as unknown as Record<string, unknown>)[column.id] ?? "").trim();
          const valueEl = field.createSpan({ cls: "sl-card-field-value" });
          if (rawVal === "") {
            valueEl.setText("—");
            valueEl.addClass("is-missing");
          } else {
            const result = applyEnumSymbol(valueEl, column.id, rawVal, this.enumDisplay());
            if (result === null) {
              valueEl.setText(rawVal);
            }
            valueEl.addClass("sl-card-enum-value");
          }
          continue;
        }
        const display = this.cardFieldValue(column, data);
        const valueEl = field.createSpan({ cls: "sl-card-field-value", text: display.text });
        if (display.missing) {
          valueEl.addClass("is-missing");
        }
        valueEl.setAttribute("title", display.text);
      }
      const actions = card.createDiv({ cls: "sl-task-card-actions" });
      const openButton = actions.createEl("button", {
        cls: "sl-card-open",
        text: "打开",
        attr: { type: "button", "aria-label": `打开任务 ${data.title}` },
      });
      openButton.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.openTask(data.path);
      });
      const completeButton = actions.createEl("button", {
        cls: "sl-card-complete sl-complete",
        text: "完成",
        attr: { type: "button", "aria-label": `完成任务 ${data.title}` },
      });
      completeButton.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.completeTask(data.path);
      });
      card.addEventListener("click", (event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("input,button,textarea,select") !== null) {
          return;
        }
        if (this.state.selection.includes(data.path)) {
          this.state.selection = this.state.selection.filter((item) => item !== data.path);
        } else {
          this.state.selection = [...this.state.selection, data.path];
        }
        this.syncSelection();
        this.renderRows(true);
      });
    }
  }

  private async openTask(path: string): Promise<void> {
    const file = this.host.app.vault.getAbstractFileByPath(path);
    if (file === null || file === undefined) {
      return;
    }
    const target = this.host.app.workspace.getLeaf("tab");
    await target.openFile(file as TFile);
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
    this.state.selection = checked ? this.pageRows.map((row) => row.path) : [];
    this.renderRows();
  }

  /** R2-B5：按钮文案带已选数（只拼数字与括号，不引入新文案）。 */
  private syncSelection(): void {
    const count = this.state.selection.length;
    const total = this.pageRows.length;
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
      const result = await commitCellEdit(this.cellEditHost(), path, "status", "done");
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
    if (field.startsWith("custom:")) {
      const key = field.slice("custom:".length);
      const definition = this.customFields.find((item) => item.key === key);
      if (definition === undefined || path === "" || this.fieldRegistry.get(key)?.capabilities.edit !== true) {
        return;
      }
      this.beginCustomEdit(cell, path, definition);
      return;
    }
    if (!isEditableField(field) || path === "") {
      return;
    }
    this.beginEdit(cell, path, field);
  }

  private afterEditorClosed(): void {
    if (!this.preferencesRefreshPending || this.closed) {
      return;
    }
    this.preferencesRefreshPending = false;
    void this.loadPreferences();
  }

  /** T34：表格单元格统一写入宿主；携带视图内已加载的枚举目录与自定义字段定义。 */
  private cellEditHost(): CellEditHost {
    return {
      vault: this.host.app.vault,
      fileManager: this.host.app.fileManager,
      metadataCache: this.host.app.metadataCache,
      bus: this.host.bus,
      undoStack: this.host.undoStack,
      enumCatalog: this.enumCatalog,
      customFields: this.customFields,
      source: "feature.task-table",
    };
  }

  /** T34：自定义字段就地编辑（单行文本框；空串删除键；不支持的核心字段类型不进入这里）。 */
  private beginCustomEdit(cell: HTMLElement, path: string, definition: CustomFieldPreference): void {
    const original = cell.dataset["value"] ?? cell.getText();
    const originalHtml = cell.innerHTML;
    const restoreOriginal = (): void => {
      cell.innerHTML = originalHtml;
    };
    cell.empty();
    cell.dataset["editing"] = "1";
    this.editorOpen = true;
    const input = cell.createEl("input", {
      cls: "sl-cell-editor",
      attr: { type: "text", "aria-label": definition.label },
    });
    input.value = original;
    let finishing = false;
    const finish = async (commit: boolean): Promise<void> => {
      if (finishing) {
        return;
      }
      finishing = true;
      const value = input.value;
      cell.empty();
      delete cell.dataset["editing"];
      if (!commit) {
        this.editorOpen = false;
        restoreOriginal();
        this.writeStats();
        this.afterEditorClosed();
        return;
      }
      const result = await commitCustomFieldEdit(this.cellEditHost(), path, definition.key, value);
      this.editorOpen = false;
      if (result.ok) {
        this.lastEdit = { path, field: definition.key, ok: true, value: result.after, code: null };
        this.rowErrors.delete(path);
        this.reloadRows();
        this.renderRows();
        this.afterEditorClosed();
      } else {
        restoreOriginal();
        cell.dataset["invalid"] = "true";
        cell.dataset["error"] = result.code;
        this.lastEdit = { path, field: definition.key, ok: false, value, code: result.code };
        this.rowErrors.set(path, result.code);
        this.writeStats();
        this.afterEditorClosed();
      }
    };
    input.addEventListener("change", () => {
      void finish(true);
    });
    input.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent)) {
        return;
      }
      const action = cellEditorKeyAction(event.key, event.shiftKey);
      if (action === "cancel") {
        void finish(false);
        return;
      }
      if (action === "commit" || action === "commit-next" || action === "commit-prev") {
        if (action !== "commit") {
          event.preventDefault();
        }
        void (input.value === original ? finish(false) : finish(true));
      }
    });
    input.focus();
  }

  private beginEdit(cell: HTMLElement, path: string, field: EditableField): void {
    const original = cell.dataset["value"] ?? cell.getText();
    const originalHtml = cell.innerHTML;
    const restoreOriginal = (): void => {
      cell.innerHTML = originalHtml;
    };
    cell.empty();
    cell.dataset["editing"] = "1";
    this.editorOpen = true;
    let editor: HTMLInputElement | HTMLSelectElement;
    if (field === "status" || field === "priority") {
      const select = cell.createEl("select", { cls: "sl-cell-editor", attr: { "aria-label": field } });
      const options = this.enumValueOptions(field);
      for (const item of options) {
        select.createEl("option", { text: item.label });
        const option = select.lastElementChild as HTMLOptionElement | null;
        if (option !== null) {
          option.value = item.value;
        }
      }
      if (original !== "" && !options.some((item) => item.value === original)) {
        select.createEl("option", { text: original });
        const preserved = select.lastElementChild as HTMLOptionElement | null;
        if (preserved !== null) {
          preserved.value = original;
        }
      }
      select.value = original;
      editor = select;
    } else {
      const input = cell.createEl("input", {
        cls: "sl-cell-editor",
        attr: { type: "text", "aria-label": field },
      });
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
        restoreOriginal();
        this.writeStats();
        this.afterEditorClosed();
        return;
      }
      const result = await commitCellEdit(this.cellEditHost(), path, field, value);
      this.editorOpen = false;
      if (result.ok) {
        cell.setText(result.after);
        cell.dataset["value"] = result.after;
        delete cell.dataset["invalid"];
        this.lastEdit = { path, field, ok: true, value: result.after, code: null };
        // 写完刷新整表：同一份 metadataCache 里其他行可能也被外部改过（与看板/甘特同源）。
        this.reloadRows();
        this.renderRows();
        this.afterEditorClosed();
      } else {
        // 边界表第 1 / 6 行：拒写、保留原值、单元格标红。
        restoreOriginal();
        cell.dataset["invalid"] = "true";
        cell.dataset["error"] = result.code;
        this.lastEdit = { path, field, ok: false, value, code: result.code };
        this.writeStats();
        this.afterEditorClosed();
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
    this.visibleRows = buildTableRows(this.rowsCache, this.state, this.filterContext());
    const slice = paginateRows(this.visibleRows, this.page, this.pageSize);
    this.page = slice.info.page;
    this.pageInfo = slice.info;
    this.pageRows = slice.rows;
    this.viewportH = this.measureViewport();
    if (force) {
      this.resetMountedRows();
    }
    const cardsMode = this.mode === "cards";
    if (this.canvasEl !== null) {
      this.canvasEl.style.display = cardsMode ? "none" : "";
    }
    if (this.cardsEl !== null) {
      this.cardsEl.hidden = !cardsMode;
      if (!cardsMode) {
        this.cardsEl.empty();
      }
    }
    if (this.columnsLayout.allHidden) {
      // 全隐藏：不渲染数据行/卡片，显示可操作提示与恢复入口（表头仍保留选择列）。
      this.resetMountedRows();
      if (this.cardsEl !== null) {
        this.cardsEl.empty();
      }
      this.syncEmptyState(null);
      this.showColumnsNotice();
      this.syncPager();
      this.writeStats();
      this.syncSelection();
      return;
    }
    this.hideColumnsNotice();
    this.syncEmptyState(
      tableEmptyKind(this.rowsCache.length, this.visibleRows.length, this.state.filters),
    );
    if (cardsMode) {
      this.resetMountedRows();
      this.renderCards();
    } else {
      if (force) {
        this.resetMountedRows();
      }
      this.paintWindow(
        computeWindow(this.pageRows.length, this.lastScrollTop, this.viewportH, this.rowHeight, DEFAULT_OVERSCAN),
      );
    }
    this.syncPager();
    this.writeStats();
    this.syncSelection();
  }

  /** 区分「无任务」与「筛选无匹配」；空态可操作且不遮挡表头。 */
  private syncEmptyState(kind: TableEmptyKind): void {
    this.emptyKind = kind;
    if (this.emptyEl !== null && (kind === null || this.emptyEl.dataset.empty !== kind)) {
      this.emptyEl.remove();
      this.emptyEl = null;
    }
    if (kind === null || this.bodyEl === null) {
      return;
    }
    if (this.emptyEl === null) {
      const created = this.bodyEl.createDiv({
        cls: "sl-task-table-empty",
        attr: { role: "status", "aria-live": "polite" },
      });
      if (this.canvasEl !== null) {
        this.bodyEl.insertBefore(created, this.canvasEl);
      }
      this.emptyEl = created;
    }
    const empty = this.emptyEl;
    empty.empty();
    empty.dataset.empty = kind;
    if (kind === "no-tasks") {
      empty.createDiv({ cls: "sl-empty-title", text: "暂无任务" });
      empty.createDiv({
        cls: "sl-empty-desc",
        text: "还没有任务笔记；新建任务后会自动显示在这里。",
      });
      return;
    }
    empty.createDiv({ cls: "sl-empty-title", text: "没有符合条件的任务" });
    empty.createDiv({
      cls: "sl-empty-desc",
      text: "调整筛选条件，或清除全部筛选查看所有任务。",
    });
    const clear = empty.createEl("button", {
      cls: "sl-empty-clear",
      text: "清除全部筛选",
      attr: { type: "button" },
    });
    clear.dataset.action = "empty-clear-filters";
    clear.addEventListener("click", () => {
      this.applyFilters([], { closeComposer: true });
      this.searchInputEl?.focus();
    });
  }

  /** scroll 帧：读一次 pendingScrollTop → 重算窗口 → 按 key=path 差异 patch（单帧 O(Δ)）。 */
  private paint(scrollTop: number): void {
    if (this.bodyEl === null || this.layerEl === null) {
      return;
    }
    const started = performance.now();
    this.lastScrollTop = Math.max(0, scrollTop);
    this.paintWindow(
      computeWindow(this.pageRows.length, this.lastScrollTop, this.viewportH, this.rowHeight, DEFAULT_OVERSCAN),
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
      const row = this.pageRows[index];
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
        const data = this.pageRows[row.index];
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
        const box = selectCell.createEl("input", {
          attr: { type: "checkbox", "aria-label": `选择任务 ${data?.title ?? data?.path ?? ""}` },
        });
        box.setAttribute("data-select", "row");
        box.dataset.path = data?.path ?? "";
        box.checked = data !== undefined && this.state.selection.includes(data.path);
        box.addEventListener("click", (event) => event.stopPropagation());
        box.addEventListener("change", () => {
          if (data !== undefined) {
            this.toggleSelection(data.path, box.checked);
          }
        });
        for (const column of this.columnsLayout.visible) {
          if (column.kind === "action") {
            // P-27：完成按钮（点一次完成；坏 RRULE 只标红，不写库）。
            const actionCell = el.createDiv({ cls: `sl-task-table-cell ${column.className}` });
            actionCell.dataset.colId = column.id;
            const completeButton = actionCell.createEl("button", {
              cls: "sl-complete",
              text: t("features.tasks.33246f6a"),
            });
            completeButton.dataset["action"] = "complete";
            completeButton.dataset["path"] = data?.path ?? "";
            completeButton.addEventListener("click", (event) => {
              event.stopPropagation();
              if (data !== undefined) {
                void this.completeTask(data.path);
              }
            });
            continue;
          }
          if (column.customField !== undefined) {
            const cell = el.createDiv({ cls: `sl-task-table-cell ${column.className}` });
            cell.dataset.col = column.id;
            cell.dataset.field = column.customField;
            cell.dataset.path = data?.path ?? "";
            const display = columnCellDisplay(data?.values?.[column.customField]);
            cell.dataset["cell"] = column.id;
            cell.dataset["value"] = display.text;
            cell.setText(display.text);
            if (display.missing) {
              cell.addClass("is-missing");
            }
            continue;
          }
          const cell = el.createDiv({ cls: `sl-task-table-cell ${column.className}` });
          cell.dataset["cell"] = column.id;
          cell.dataset["path"] = data?.path ?? "";
          const rawValue = data === undefined
            ? "ROW-BAD-FM"
            : String((data as unknown as Record<string, unknown>)[column.id] ?? "");
          cell.dataset["value"] = rawValue;
          if (data !== undefined && (column.id === "status" || column.id === "priority")) {
            applyEnumSymbol(cell, column.id, rawValue, this.enumDisplay());
          } else {
            cell.setText(rawValue);
          }
          if (column.id === "title" && data !== undefined) {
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
    const cards = this.cardsEl?.querySelectorAll(".sl-task-card").length ?? 0;
    this.viewportH = this.viewportH > 0 ? this.viewportH : this.measureViewport();
    const stats: TaskTableStats = {
      view: TASK_TABLE_VIEW_TYPE,
      mode: this.mode,
      rows: this.rowsCache.length,
      filtered: this.visibleRows.length,
      rendered: this.mode === "cards" ? cards : domRows,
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
      filters: this.state.filters.length,
      empty: this.emptyKind,
      page: this.pageInfo.page,
      pageCount: this.pageInfo.pageCount,
      pageSize: this.pageInfo.pageSize,
      pageRows: this.pageRows.length,
      rangeStart: this.pageInfo.start,
      rangeEnd: this.pageInfo.end,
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
  /** 测试或组合根可注入偏好适配器；缺省时从 vault adapter 构造文件存储。 */
  prefs?: PreferenceAdapter;
}

export interface TaskTableAttachment {
  bus: EventBus;
  undoStack: UndoStack;
  detach: () => void;
}

function isPreferenceFileAdapter(value: unknown): value is PreferenceFileAdapter {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const adapter = value as Partial<PreferenceFileAdapter>;
  return (
    typeof adapter.exists === "function" &&
    typeof adapter.read === "function" &&
    typeof adapter.write === "function" &&
    typeof adapter.remove === "function"
  );
}

function createTaskTablePreferenceAdapter(app: App): PreferenceAdapter | undefined {
  const candidate = (app as unknown as { vault?: { adapter?: unknown } }).vault?.adapter;
  if (!isPreferenceFileAdapter(candidate)) {
    return undefined;
  }
  return new PreferenceAdapter(createFilePreferenceStorage(candidate));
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
  const prefs = plugin.prefs ?? createTaskTablePreferenceAdapter(plugin.app);
  plugin.registerView(
    TASK_TABLE_VIEW_TYPE,
    (leaf) =>
      new TaskTableView(leaf, {
        app: plugin.app,
        settings: plugin.settings,
        bus,
        undoStack,
        ...(prefs === undefined ? {} : { prefs }),
      }),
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
