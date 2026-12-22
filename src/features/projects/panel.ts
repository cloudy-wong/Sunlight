/**
 * P-33 · F5 项目面板（`sunlight-project-panel`）：待办聚合 p95、空态、状态条、三视图同源出口。
 *
 * 数据边界沿用 P-32 的裁定：F5 不新增任务状态值、不建第二套任务模型、项目笔记不存任务数组；
 * 本视图是 F9 写通道（`core/mutation/process.ts#writeFrontMatter`）的**只读聚合视图 + 同一写入入口**。
 *
 * 聚合口径（C-01 §2 / C-07 §1）：
 * - 候选 `S = {n | n.type = task ∧ status ∉ {done, cancelled}}`，且 `basename(n.project) = 当前项目`；
 * - 排序 `(invalid, rank(priority), valid(due) ? due : +∞, path)`；`P9` 等枚举外值标 `PRIORITY_INVALID`，
 *   不参与 P0–P3 分桶、统一沉底；`due` 缺失/空串保留（不丢行），非法日期标 `DUE_INVALID`；
 * - 记忆化键 `(index.epoch, groupBy)`，`index.epoch` 由 `rebuildCount:events.length:size` 组成，
 *   `sunlight:index-updated`（索引事件数组变长）会自然让缓存失效；
 * - 项目下 0 任务 → 0 行 + 空态「这个项目还没有任务」，单次聚合远低于 120ms。
 *
 * 视图注册在 `core/view-kit/registry.ts`（main.ts 保持 120 行）；`onunload` 反注册并清 DOM 由
 * `detachViews()` 与本视图的 `onClose()` 共同保证（C-02 §2.6）。
 */
import { ItemView, Platform, type App, type TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { EventBus } from "../../core/event-bus/bus";
import { createMetadataCacheSource, VaultIndex } from "../../core/index/vault-index";
import type { MutationHost } from "../../core/mutation/process";
import { toSameSourceRow, type SameSourceRow } from "../../core/view-kit/row-snapshot";
import { loadDeferredLeaf } from "../../core/view-kit/workbench";
import { t } from "../../core/i18n/index";
import {
  PROJECT_PRIORITY_VALUES,
  isStrictLocalDate,
  parseProjectLink,
  type ProjectRowCode,
} from "./schema";
import { ProjectWriteCoordinator, type ProjectWriteOutcome, type ProjectWriteStats } from "./write-coordinator";
import { buildPanelDom, bodyOverflowPx, isMobilePanel, measurePanelLayout, measureTouchTargets } from "./mobile-panel";
import { createDefaultEnumCatalog, type EnumCatalog } from "../../core/enums";
import { enumDisplayContext, loadEnumCatalogForApp } from "../tasks/enums/context";
import { resolveFieldEnumSymbol } from "../../core/enums/display";

export const PROJECT_PANEL_VIEW_TYPE = "sunlight-project-panel";
export const PROJECT_PANEL_COMMAND_ID = "open-project-panel";
/** A6 空态文案（逐字；CDP 证据按它比对）。 */
export const PROJECT_PANEL_EMPTY_TEXT = t("features.projects.4dd92c49");
/** A1 阈值（1k 语料、groupBy=priority、20 次采样取 p95）。 */
export const PROJECT_PANEL_P95_BUDGET_MS = 500;
/** A6 阈值（0 任务项目单次聚合）。 */
export const PROJECT_PANEL_EMPTY_BUDGET_MS = 120;
export const PROJECT_PANEL_GROUP_BY = "priority" as const;
export type ProjectPanelGroupBy = typeof PROJECT_PANEL_GROUP_BY;
export const PROJECT_PANEL_LIMIT = 1000;

const CLOSED_STATUS: ReadonlySet<string> = new Set(["done", "cancelled"]);
const INVALID_PRIORITY_RANK = PROJECT_PRIORITY_VALUES.length + 1;
const DUE_SENTINEL = "9999-12-31";

export interface ProjectPanelRow {
  path: string;
  status: string;
  priority: string;
  priorityRank: number;
  due: string;
  dueValid: boolean;
  start: string;
  /** R2-B4：任务简介（frontmatter `description` → `summary`，截 80 字；无则不显示）。 */
  description: string;
  /** 分组 key：P0–P3 或 `INVALID`（带码行沉底）。 */
  group: string;
  codes: ProjectRowCode[];
  invalid: boolean;
}

export interface ProjectPanelGroup {
  key: string;
  label: string;
  count: number;
}

export interface ProjectPanelCode {
  path: string;
  code: ProjectRowCode;
  field: string;
  raw: unknown;
}

/** P2：项目进度/健康度（纯函数，不读时钟；`today` 缺省则不算逾期）。 */
export interface ProjectHealth {
  total: number;
  open: number;
  done: number;
  overdue: number;
  /** 0…100（四舍五入）；0 任务 = 0。 */
  progress: number;
  status: "empty" | "done" | "at-risk" | "on-track";
}

export function projectHealth(rows: readonly ProjectPanelRow[], today = ""): ProjectHealth {
  const total = rows.length;
  const done = rows.filter((row) => CLOSED_STATUS.has(row.status)).length;
  const open = total - done;
  const overdue = today.length === 0
    ? 0
    : rows.filter((row) => !CLOSED_STATUS.has(row.status) && row.dueValid && row.due.length > 0 && row.due < today).length;
  const progress = total === 0 ? 0 : Math.round((done / total) * 100);
  const status: ProjectHealth["status"] =
    total === 0 ? "empty" : done === total ? "done" : overdue > 0 ? "at-risk" : "on-track";
  return { total, open, done, overdue, progress, status };
}

export interface ProjectPanelModel {
  project: string;
  projectPath: string | null;
  projectStatus: string | null;
  projectFound: boolean;
  groupBy: ProjectPanelGroupBy;
  total: number;
  returned: number;
  limit: number;
  groups: ProjectPanelGroup[];
  bucketSum: number;
  rows: ProjectPanelRow[];
  codes: ProjectPanelCode[];
  invalidCount: number;
  /** P2：项目进度/健康度（含已关闭任务）。 */
  health: ProjectHealth;
  /** 0 行（0 任务或全部已关闭）。 */
  empty: boolean;
  emptyText: string;
  /** 本次聚合耗时（ms）；命中缓存时是真实的重取耗时。 */
  ms: number;
  fromCache: boolean;
  epoch: string;
}

/** `renderPanel(state): HTMLElement` 的入参（卡面接口契约）。 */
export interface PanelState {
  project: string;
  model: ProjectPanelModel;
  width: number;
  mobile: boolean;
  onStatusChange?: (path: string, next: string) => void;
  /** R2-C1：视图内可切换的项目名（已排序，含当前项）；空数组不出选择器。 */
  projects?: readonly string[];
  onProjectChange?: (name: string) => void;
  /** 状态选项来自枚举定义（I-002/I-005）；缺省时回退到内置 status 五值。 */
  statusOptions?: ReadonlyArray<{ value: string; label: string }>;
}

export interface ProjectPanelOptions {
  project: string;
  groupBy?: ProjectPanelGroupBy;
  limit?: number;
  /** P2：`YYYY-MM-DD`，用于逾期计数；缺省不算逾期（聚合可缓存）。 */
  today?: string;
}

/** 索引 epoch：重建/增量事件/文件数任一变化即失效（`sunlight:index-updated` 的等价纯函数）。 */
export function indexEpoch(index: VaultIndex): string {
  return `${index.rebuildCount}:${index.events.length}:${index.size}`;
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const name = segments[segments.length - 1] ?? normalized;
  return name.replace(/\.md$/i, "");
}

function projectKey(name: string): string {
  return basenameOf(name).trim().toLowerCase();
}

function dueSortKey(row: ProjectPanelRow): string {
  return row.dueValid && row.due !== "" ? row.due : DUE_SENTINEL;
}

function priorityRankOf(value: string): number {
  const index = PROJECT_PRIORITY_VALUES.indexOf(value as (typeof PROJECT_PRIORITY_VALUES)[number]);
  return index === -1 ? INVALID_PRIORITY_RANK : index;
}

function compareRows(left: ProjectPanelRow, right: ProjectPanelRow): number {
  if (left.invalid !== right.invalid) {
    return left.invalid ? 1 : -1;
  }
  if (left.priorityRank !== right.priorityRank) {
    return left.priorityRank - right.priorityRank;
  }
  const leftDue = dueSortKey(left);
  const rightDue = dueSortKey(right);
  if (leftDue !== rightDue) {
    return leftDue < rightDue ? -1 : 1;
  }
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

interface ProjectRecord {
  path: string;
  name: string;
  status: string | null;
  /** 文件 mtime（无显式目标时按它选「最近修改的项目」）。 */
  mtime: number;
}

/** 项目反查：`basename(路径)` 唯一解析（与 P-32 聚合的 resolver 同口径）。 */
function projectRecords(index: VaultIndex): Map<string, ProjectRecord> {
  const byKey = new Map<string, ProjectRecord>();
  for (const path of index.paths()) {
    const entry = index.get(path);
    const frontmatter = entry?.frontmatter;
    if (entry === undefined || entry.bad || frontmatter === null || frontmatter === undefined || frontmatter.type !== "project") {
      continue;
    }
    const key = projectKey(path);
    if (!byKey.has(key)) {
      const status = typeof frontmatter.status === "string" ? frontmatter.status : null;
      byKey.set(key, { path, name: basenameOf(path), status, mtime: 0 });
    }
  }
  return byKey;
}

function rowCodesOf(frontmatter: Record<string, unknown>): { codes: ProjectRowCode[]; priority: string; due: string; dueValid: boolean } {
  const codes: ProjectRowCode[] = [];
  const rawPriority = frontmatter.priority;
  let priority = "P2";
  if (rawPriority !== undefined && rawPriority !== null) {
    priority = typeof rawPriority === "string" ? rawPriority : String(rawPriority);
    if (typeof rawPriority !== "string" || priorityRankOf(priority) === INVALID_PRIORITY_RANK) {
      codes.push("PRIORITY_INVALID");
    }
  }
  const rawDue = frontmatter.due;
  let due = "";
  let dueValid = true;
  if (rawDue !== undefined && rawDue !== null && rawDue !== "") {
    if (typeof rawDue === "string" && isStrictLocalDate(rawDue)) {
      due = rawDue;
    } else {
      due = typeof rawDue === "string" ? rawDue : "";
      dueValid = false;
      codes.push("DUE_INVALID");
    }
  }
  return { codes, priority, due, dueValid };
}

/**
 * 项目任务行（`includeClosed=false` 是面板可见行；`true` 是三视图同源快照需要的全集）。
 * 只读索引，不写库、不读时钟。
 */
export function projectTaskRows(index: VaultIndex, project: string, includeClosed = false): ProjectPanelRow[] {
  const key = projectKey(project);
  if (key === "") {
    return [];
  }
  const rows: ProjectPanelRow[] = [];
  for (const path of index.paths()) {
    const entry = index.get(path);
    const frontmatter = entry?.frontmatter;
    if (entry === undefined || entry.bad || frontmatter === null || frontmatter === undefined || frontmatter.type !== "task") {
      continue;
    }
    const link = parseProjectLink(frontmatter.project);
    if (link === null || !link.valid || projectKey(link.basename) !== key) {
      continue;
    }
    const rawStatus = frontmatter.status;
    const status = typeof rawStatus === "string" ? rawStatus : "todo";
    if (!includeClosed && CLOSED_STATUS.has(status)) {
      continue;
    }
    const { codes, priority, due, dueValid } = rowCodesOf(frontmatter);
    const priorityRank = priorityRankOf(priority);
    const invalid = codes.length > 0;
    rows.push({
      path,
      status,
      priority,
      priorityRank,
      due,
      dueValid,
      start: typeof frontmatter.start === "string" ? frontmatter.start : "",
      description: descriptionOf(frontmatter),
      group: invalid ? "INVALID" : priority,
      codes,
      invalid,
    });
  }
  rows.sort(compareRows);
  return rows;
}

/** R2-B4：简介只读 frontmatter（不读正文，避免面板聚合退化为 42k 次读盘）。 */
function descriptionOf(frontmatter: Record<string, unknown>): string {
  const raw = frontmatter.description ?? frontmatter.summary;
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim().slice(0, 80);
}

function emptyTextFor(project: string, projectFound: boolean): string {
  return projectFound ? PROJECT_PANEL_EMPTY_TEXT : `未找到项目笔记：${project}`;
}

function groupCounts(rows: readonly ProjectPanelRow[]): ProjectPanelGroup[] {
  return PROJECT_PRIORITY_VALUES.map((priority) => ({
    key: priority,
    label: priority,
    count: rows.filter((row) => !row.invalid && row.priority === priority).length,
  }));
}

/** 单次聚合（不做缓存；`ProjectPanelAggregator` 在其外面加 `(epoch, groupBy)` 记忆化）。 */
export function aggregateProjectPanel(index: VaultIndex, options: ProjectPanelOptions): ProjectPanelModel {
  const startedAt = Date.now();
  const project = (options.project ?? "").trim();
  const groupBy: ProjectPanelGroupBy = PROJECT_PANEL_GROUP_BY;
  const limit = Number.isInteger(options.limit) && (options.limit as number) > 0 ? (options.limit as number) : PROJECT_PANEL_LIMIT;
  const records = projectRecords(index);
  const record = records.get(projectKey(project));
  const allRows = record === undefined ? [] : projectTaskRows(index, record.name, false);
  const everything = record === undefined ? [] : projectTaskRows(index, record.name, true);
  const health = projectHealth(everything, options.today ?? "");
  const returnedRows = allRows.slice(0, limit);
  const groups = groupCounts(returnedRows);
  const codes: ProjectPanelCode[] = [];
  for (const row of allRows) {
    for (const code of row.codes) {
      codes.push({ path: row.path, code, field: code === "DUE_INVALID" ? "due" : "priority", raw: undefined });
    }
  }
  return {
    project: record?.name ?? project,
    projectPath: record?.path ?? null,
    projectStatus: record?.status ?? null,
    projectFound: record !== undefined,
    groupBy,
    total: allRows.length,
    returned: returnedRows.length,
    limit,
    groups,
    bucketSum: groups.reduce((sum, group) => sum + group.count, 0),
    rows: returnedRows,
    codes,
    invalidCount: allRows.filter((row) => row.invalid).length,
    health,
    empty: returnedRows.length === 0,
    emptyText: emptyTextFor(record?.name ?? project, record !== undefined),
    ms: Date.now() - startedAt,
    fromCache: false,
    epoch: indexEpoch(index),
  };
}

/**
 * 记忆化聚合器：键 `(index.epoch, groupBy)` → 项目名 → 模型（同一 epoch 内十个视图共用一个缓存）。
 * 命中时 `fromCache=true`，但仍返回一份拷贝（调用方改行不会污染缓存）。
 */
export class ProjectPanelAggregator {
  private readonly cache = new Map<string, Map<string, ProjectPanelModel>>();
  private hits = 0;
  private misses = 0;

  aggregate(index: VaultIndex, options: ProjectPanelOptions): ProjectPanelModel {
    const startedAt = Date.now();
    const groupBy = options.groupBy ?? PROJECT_PANEL_GROUP_BY;
    // 审计 p2 low：健康度含 `today`（逾期计数），缓存键必须带上它，跨天不能命中昨天的结果。
    const key = `${indexEpoch(index)}|${groupBy}|${options.today ?? ""}`;
    let byProject = this.cache.get(key);
    if (byProject === undefined) {
      byProject = new Map<string, ProjectPanelModel>();
      this.cache.set(key, byProject);
    }
    const projectName = projectKey(options.project ?? "");
    const cached = byProject.get(projectName);
    if (cached !== undefined) {
      this.hits += 1;
      return { ...this.cloneModel(cached), ms: Date.now() - startedAt, fromCache: true };
    }
    this.misses += 1;
    const model = aggregateProjectPanel(index, { ...options, groupBy });
    byProject.set(projectName, this.cloneModel(model));
    return model;
  }

  /** 缓存与调用方隔离：返回的行/分组/错误码都是新对象（改返回值不会污染下一次命中）。 */
  private cloneModel(model: ProjectPanelModel): ProjectPanelModel {
    return {
      ...model,
      rows: model.rows.map((row) => ({ ...row, codes: [...row.codes] })),
      groups: model.groups.map((group) => ({ ...group })),
      codes: model.codes.map((code) => ({ ...code })),
    };
  }

  /** 证据/单测用：清空缓存（模拟 index-updated 之外的强制失效）。 */
  invalidate(): void {
    this.cache.clear();
  }

  stats(): { hits: number; misses: number; epochs: number } {
    return { hits: this.hits, misses: this.misses, epochs: this.cache.size };
  }
}

/** P-26 口径的三视图同源快照（面板侧）：当前项目的全部任务，含已关闭行。 */
export function projectSnapshotRows(index: VaultIndex, project: string): SameSourceRow[] {
  return projectTaskRows(index, project, true).map((row) =>
    toSameSourceRow({ path: row.path, status: row.status, start: row.start, due: row.due }),
  );
}

/** 卡面接口契约：`renderPanel(state): HTMLElement`（宽/窄布局都在 `mobile-panel.ts`）。 */
export function renderPanel(state: PanelState): HTMLElement {
  return buildPanelDom(state, document);
}

export interface ProjectPanelHost {
  app: App;
  bus: EventBus;
  now?: () => number;
}

export interface ProjectPanelStats {
  viewType: string;
  viewId: string;
  project: string;
  projectPath: string | null;
  projectStatus: string | null;
  projectFound: boolean;
  groupBy: ProjectPanelGroupBy;
  total: number;
  returned: number;
  groups: Record<string, number>;
  bucketSum: number;
  invalidCount: number;
  empty: boolean;
  emptyText: string;
  aggregateMs: number;
  fromCache: boolean;
  epoch: string;
  mode: "mobile" | "desktop";
  viewport: { width: number; height: number };
  domRows: number;
  panelOverflowPx: number;
  bodyOverflowPx: number;
  touch: ReturnType<typeof measureTouchTargets>;
  layout: ReturnType<typeof measurePanelLayout>;
  writes: number;
  events: number;
  ignoredEchoes: number;
  lastWriteMutationId: string | null;
  at: string;
}

let viewCounter = 0;

/** 从 vault + metadataCache 建一次只读索引（与 CLI 证据同一份 `VaultIndex` 实现）。 */
export function buildVaultIndex(app: App): VaultIndex {
  const index = new VaultIndex({ source: createMetadataCacheSource(app.vault, app.metadataCache) });
  index.rebuild();
  return index;
}

function viewportOf(): { width: number; height: number } {
  if (typeof window === "object" && window !== null) {
    return { width: window.innerWidth, height: window.innerHeight };
  }
  return { width: 0, height: 0 };
}

/** 本地日期 `YYYY-MM-DD`（健康度的逾期计数口径；只在视图聚合时读一次）。 */
function todayIso(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export class ProjectPanelView extends ItemView {
  private readonly host: ProjectPanelHost;
  private readonly viewId: string;
  private readonly aggregator = new ProjectPanelAggregator();
  private readonly coordinator: ProjectWriteCoordinator;
  private state: { schemaVersion: 1; viewType: string; project: string; groupBy: ProjectPanelGroupBy } = {
    schemaVersion: 1,
    viewType: PROJECT_PANEL_VIEW_TYPE,
    project: "",
    groupBy: PROJECT_PANEL_GROUP_BY,
  };
  private model: ProjectPanelModel | null = null;
  private index: VaultIndex | null = null;
  private rootEl: HTMLElement | null = null;
  private unsubscribe: (() => void) | null = null;
  private resizeTimer: number | null = null;
  private lastStats: ProjectPanelStats;
  private statusCatalog: EnumCatalog = createDefaultEnumCatalog();

  constructor(leaf: WorkspaceLeaf, host: ProjectPanelHost) {
    super(leaf);
    this.host = host;
    viewCounter += 1;
    this.viewId = `project-panel-${viewCounter}`;
    this.coordinator = new ProjectWriteCoordinator({
      host: this.host.app as unknown as MutationHost,
      bus: this.host.bus,
      now: this.host.now,
    });
    this.lastStats = this.blankStats();
  }

  override getViewType(): string {
    return PROJECT_PANEL_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "项目面板";
  }

  override getIcon(): string {
    return "folder-kanban";
  }

  override async onOpen(): Promise<void> {
    await loadDeferredLeaf(this.leaf);
    this.statusCatalog = await loadEnumCatalogForApp(this.host.app);
    this.contentEl.empty();
    this.unsubscribe = this.host.bus.subscribe("sunlight:write", (event) => {
      // C-04：先过 5 秒同 mutationId 窗口；自身回放直接丢弃（不刷新、不反写）。
      if (this.coordinator.shouldIgnoreEcho(event.mutationId)) {
        this.writeStats();
        return;
      }
      this.refresh();
    });
    this.registerDomEvent(window, "resize", () => {
      if (this.resizeTimer !== null) {
        window.clearTimeout(this.resizeTimer);
      }
      this.resizeTimer = window.setTimeout(() => {
        this.resizeTimer = null;
        this.renderCurrent();
      }, 60);
    });
    this.registerEvent(
      this.host.app.metadataCache.on("resolved", () => {
        this.refresh();
      }),
    );
    this.refresh();
  }

  override async onClose(): Promise<void> {
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.contentEl.empty();
    this.rootEl = null;
    this.model = null;
    this.index = null;
    const scope = globalThis as Record<string, unknown>;
    const stats = scope["__SL_PROJECT_PANEL_STATS__"] as { viewId?: string } | undefined;
    if (stats !== undefined && stats.viewId === this.viewId) {
      delete scope["__SL_PROJECT_PANEL_STATS__"];
    }
  }

  override getState(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.getViewState())) as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    this.setViewState(state);
  }

  /** C-02：纯函数式读取（不读时钟/随机数，同输入两次逐字节相等）。 */
  getViewState(): { schemaVersion: 1; viewType: string; project: string; groupBy: ProjectPanelGroupBy } {
    return { ...this.state };
  }

  setViewState(next: unknown): void {
    const defaults = { schemaVersion: 1 as const, viewType: PROJECT_PANEL_VIEW_TYPE, project: "", groupBy: PROJECT_PANEL_GROUP_BY };
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      this.state = defaults;
    } else {
      const source = next as Record<string, unknown>;
      if (source.schemaVersion !== undefined && source.schemaVersion !== 1) {
        // C-02 §6 VW02：不识别版本 → 整体丢弃用默认，视图照常打开。
        console.warn("[sunlight] VW02 不识别的项目面板 schemaVersion，回默认");
        this.state = defaults;
      } else {
        this.state = {
          schemaVersion: 1,
          viewType: PROJECT_PANEL_VIEW_TYPE,
          project: typeof source.project === "string" ? source.project : "",
          groupBy: PROJECT_PANEL_GROUP_BY,
        };
      }
    }
    if (this.rootEl !== null) {
      this.refresh();
    }
  }

  /** 命令行/证据入口：切到指定项目并刷新。 */
  setProject(project: string): void {
    this.state = { ...this.state, project };
    this.refresh();
  }

  /** 面板改状态：只调写协调器（内部只调 F9 写通道），成功后刷新自身、不反写。 */
  async setTaskStatus(path: string, next: string): Promise<ProjectWriteOutcome> {
    const outcome = await this.coordinator.setTaskStatus(path, next, "panel");
    if (outcome.ok) {
      this.refresh();
    } else {
      this.writeStats();
    }
    return outcome;
  }

  /** 重读索引 → 聚合（带 epoch 记忆化）→ 重建 DOM。 */
  refresh(): void {
    const project = this.resolveProject();
    if (this.index === null) {
      this.index = new VaultIndex({ source: createMetadataCacheSource(this.host.app.vault, this.host.app.metadataCache) });
    }
    // 复用同一个索引实例：每次 rebuild() 都会让 rebuildCount/events 变化 → epoch 递增，
    // 既有记忆化不会把「写后的旧快照」留在面板上。
    this.index.rebuild();
    this.model = this.aggregator.aggregate(this.index, { project: project.name, today: todayIso() });
    this.renderCurrent();
  }

  /** 只重绘（窗口 resize / 断点切换用），不重新聚合。 */
  renderCurrent(): void {
    if (this.model === null) {
      return;
    }
    const viewport = viewportOf();
    const mobile = isMobilePanel(viewport.width, Platform.isMobile);
    this.rootEl = buildPanelDom(
      {
        project: this.model.project,
        model: this.model,
        width: viewport.width,
        mobile,
        projects: this.projectNames(),
        onProjectChange: (name) => {
          this.setProject(name);
        },
        onStatusChange: (path, next) => {
          void this.setTaskStatus(path, next);
        },
        statusOptions: this.statusOptions(),
      },
      this.contentEl.ownerDocument,
    );
    this.contentEl.empty();
    this.contentEl.appendChild(this.rootEl);
    this.writeStats();
  }

  /** 状态选项来自枚举定义（顺序/标签/符号与全任务视图一致）；无定义时由渲染层回退内置值。 */
  private statusOptions(): Array<{ value: string; label: string }> {
    const def = this.statusCatalog.byField("status");
    if (def === undefined) {
      return [];
    }
    const context = enumDisplayContext(this.statusCatalog);
    return def.values.map((item) => {
      const resolved = resolveFieldEnumSymbol("status", item.value, context);
      const label = resolved !== null && resolved.resolution.label !== "" ? resolved.resolution.label : item.label;
      return { value: item.value, label: label === "" ? item.value : label };
    });
  }

  /** P-26 三视图同源：面板侧只读快照（当前项目全部任务，含已关闭行）。 */
  exportSnapshot(): SameSourceRow[] {
    if (this.index === null || this.model === null || this.model.project === "") {
      return [];
    }
    return projectSnapshotRows(this.index, this.model.project);
  }

  getStats(): ProjectPanelStats {
    return this.lastStats;
  }

  private blankStats(): ProjectPanelStats {
    const viewport = viewportOf();
    return {
      viewType: PROJECT_PANEL_VIEW_TYPE,
      viewId: this.viewId,
      project: this.state.project,
      projectPath: null,
      projectStatus: null,
      projectFound: false,
      groupBy: PROJECT_PANEL_GROUP_BY,
      total: 0,
      returned: 0,
      groups: {},
      bucketSum: 0,
      invalidCount: 0,
      empty: true,
      emptyText: PROJECT_PANEL_EMPTY_TEXT,
      aggregateMs: 0,
      fromCache: false,
      epoch: "",
      mode: "desktop",
      viewport,
      domRows: 0,
      panelOverflowPx: 0,
      bodyOverflowPx: 0,
      touch: { total: 0, undersized: 0, minWidth: 0, minHeight: 0, failures: [] },
      layout: {
        rows: 0,
        minRowHeight: 0,
        maxRowHeight: 0,
        columnLefts: [],
        singleColumn: true,
        rowOverflow: 0,
        rootScrollWidth: 0,
        rootClientWidth: 0,
        rootOverflowPx: 0,
      },
      writes: 0,
      events: 0,
      ignoredEchoes: 0,
      lastWriteMutationId: null,
      at: new Date().toISOString(),
    };
  }

  private writeStats(): void {
    const model = this.model;
    const viewport = viewportOf();
    const writeStats: ProjectWriteStats = this.coordinator.snapshot();
    const root = this.rootEl;
    const touch = root === null ? { total: 0, undersized: 0, minWidth: 0, minHeight: 0, failures: [] } : measureTouchTargets(root);
    const layout =
      root === null
        ? {
            rows: 0,
            minRowHeight: 0,
            maxRowHeight: 0,
            columnLefts: [],
            singleColumn: true,
            rowOverflow: 0,
            rootScrollWidth: 0,
            rootClientWidth: 0,
            rootOverflowPx: 0,
          }
        : measurePanelLayout(root);
    const body = bodyOverflowPx(this.contentEl.ownerDocument);
    const stats: ProjectPanelStats = {
      viewType: PROJECT_PANEL_VIEW_TYPE,
      viewId: this.viewId,
      project: model?.project ?? this.state.project,
      projectPath: model?.projectPath ?? null,
      projectStatus: model?.projectStatus ?? null,
      projectFound: model?.projectFound ?? false,
      groupBy: PROJECT_PANEL_GROUP_BY,
      total: model?.total ?? 0,
      returned: model?.returned ?? 0,
      groups: Object.fromEntries((model?.groups ?? []).map((group) => [group.key, group.count])),
      bucketSum: model?.bucketSum ?? 0,
      invalidCount: model?.invalidCount ?? 0,
      empty: model?.empty ?? true,
      emptyText: model?.emptyText ?? PROJECT_PANEL_EMPTY_TEXT,
      aggregateMs: model?.ms ?? 0,
      fromCache: model?.fromCache ?? false,
      epoch: model?.epoch ?? "",
      mode: isMobilePanel(viewport.width, Platform.isMobile) ? "mobile" : "desktop",
      viewport,
      domRows: root?.querySelectorAll(".project-panel-row").length ?? 0,
      panelOverflowPx: layout.rootOverflowPx,
      bodyOverflowPx: body.overflowPx,
      touch,
      layout,
      writes: writeStats.writes,
      events: writeStats.events,
      ignoredEchoes: writeStats.ignoredEchoes,
      lastWriteMutationId: writeStats.lastWrite?.mutationId ?? null,
      at: new Date().toISOString(),
    };
    this.lastStats = stats;
    (globalThis as Record<string, unknown>)["__SL_PROJECT_PANEL_STATS__"] = stats;
  }

  private resolveProject(): { name: string } {
    const explicit = this.state.project.trim();
    const records = this.projectRecords();
    if (explicit !== "") {
      const record = records.get(projectKey(explicit));
      return { name: record?.name ?? basenameOf(explicit) };
    }
    const active = this.host.app.workspace.getActiveFile?.() as TFile | null | undefined;
    if (active !== null && active !== undefined) {
      const frontmatter = this.host.app.metadataCache.getFileCache(active)?.frontmatter;
      if (frontmatter?.type === "project") {
        return { name: basenameOf(active.path) };
      }
    }
    // 没有显式目标、活动笔记也不是项目：取「最近修改的项目」，比按路径取第一个更接近用户意图。
    const recent = [...records.values()].sort((left, right) => {
      if (right.mtime !== left.mtime) {
        return right.mtime - left.mtime;
      }
      return left.path < right.path ? -1 : 1;
    })[0];
    return { name: recent?.name ?? "" };
  }

  /** R2-C1：项目选择器的候选（按名字排序；当前项目即使无记录也保留，避免下拉回跳）。 */
  private projectNames(): string[] {
    const names = new Set<string>();
    for (const record of this.projectRecords().values()) {
      names.add(record.name);
    }
    const current = this.model?.project ?? this.state.project;
    if (current !== "") {
      names.add(basenameOf(current));
    }
    return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  private projectRecords(): Map<string, ProjectRecord> {
    const records = new Map<string, ProjectRecord>();
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter === undefined || frontmatter === null || frontmatter.type !== "project") {
        continue;
      }
      const key = projectKey(file.path);
      if (!records.has(key)) {
        records.set(key, {
          path: file.path,
          name: basenameOf(file.path),
          status: typeof frontmatter.status === "string" ? frontmatter.status : null,
          mtime: file.stat.mtime,
        });
      }
    }
    return records;
  }
}

/** 打开项目面板（命令 `open-project-panel` 与 CDP 证据共用）。 */
export async function openProjectPanel(
  app: App,
  options: { project?: string; leaf?: WorkspaceLeaf } = {},
): Promise<WorkspaceLeaf> {
  const leaf = options.leaf ?? app.workspace.getLeaf(true);
  await leaf.setViewState({
    type: PROJECT_PANEL_VIEW_TYPE,
    active: true,
    state: {
      schemaVersion: 1,
      viewType: PROJECT_PANEL_VIEW_TYPE,
      project: options.project ?? "",
      groupBy: PROJECT_PANEL_GROUP_BY,
    },
  });
  await loadDeferredLeaf(leaf);
  return leaf;
}

/** C-02：卸载时反注册——detach 全部项目面板 leaf（`detachViews` 调用）。 */
export function detachProjectPanel(app: App): number {
  const leaves = app.workspace.getLeavesOfType(PROJECT_PANEL_VIEW_TYPE);
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}
