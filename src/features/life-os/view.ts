/**
 * P-64 / F7-L3(A1) / F7-L5(A3) / F7-L6(A4) · `sunlight-lifeos` 看板视图。
 *
 * 三层口径：
 *  - 视图状态只有三个标量 `{windowDays, metric, sort}`：`getViewState()` 是纯函数（同输入两次逐字节相等），
 *    `setViewState()` 容忍缺字段/未知字段/非法值（`C-02` §2 第 4–5 条）；平台 side 用 `getState()/setState()`
 *    落到 `workspace.json` 的 leaf.state，重开由平台回灌（A2 的「重开读回」）。
 *  - deferred leaf：先判 `leaf.isDeferred`，先出骨架再 `await leaf.loadIfDeferred()`；渲染异常走
 *    `src/error-boundary.ts`（`SL-VIEW-001` 卡号化错误码），不白屏（边界表第 3 行）。
 *  - 数据只消费 P-63 的 `trend()` 输出，不重算趋势、不改 P-63 的产物（卡片「契约、锚点与必读」段）。
 *    三个 metric 各算一次 `trend(metric, windowDays, today, records)`，再交给 `buildChart()` 画三条折线。
 *
 * 无跨域 import：`today` 用本地日口径（与 P-39 `journal/date.localDate` 同算法，见 `todayLocal()`），
 * 不引 `src/features/journal/**`（`scripts/check-imports.mjs` 的跨域守卫）。
 */
import { ItemView, Platform, type App, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import { EventBus } from "../../core/event-bus/bus";
import { loadDeferredLeaf } from "../../core/view-kit/workbench";
import type { SunlightSettings } from "../../core/settings/schema";
import { renderSafe } from "../../error-boundary";
import { buildChart, type ChartModel, type TrendSeries } from "./chart";
import { renderEntryForm, saveJournalEntry, type LifeOsEntryPatch, type LifeOsSaveResult } from "./entry";
import { attachOuraRuntime, OURA_IMPORT_COMMAND_ID, type OuraImportRuntime } from "./product";
import { BUDGET_FOLDER } from "./budget";
import { monthlyReport, type ReportBudget } from "./report";
import { trend, type TrendMetric, type TrendRecord } from "./trend";
import { t } from "../../core/i18n/index";

export const LIFEOS_VIEW_TYPE = "sunlight-lifeos";
/** 命令面板里显示为「Sunlight: 打开 Life OS」。 */
export const LIFEOS_COMMAND_ID = "open-lifeos";
export const LIFEOS_COMMAND_NAME = t("features.life-os.5f42ef98");
/** 命令面板里显示为「Sunlight: 记录睡眠」。 */
export const LIFEOS_SLEEP_COMMAND_ID = "log-sleep";
export const LIFEOS_SLEEP_COMMAND_NAME = t("features.life-os.8ceb92fd");

export type LifeOsWindowDays = 30 | 60 | 90;
export type LifeOsMetric = TrendMetric;
export type LifeOsSort = "asc" | "desc";

export interface LifeOsViewState {
  windowDays: LifeOsWindowDays;
  metric: LifeOsMetric;
  sort: LifeOsSort;
}

/** A2 的初始读数：筛选 90 天、按 `sleep_hours` 降序。 */
export const DEFAULT_LIFEOS_VIEW_STATE: LifeOsViewState = {
  windowDays: 90,
  metric: "sleep_hours",
  sort: "desc",
};

const WINDOW_VALUES: readonly LifeOsWindowDays[] = [30, 60, 90];
const METRIC_VALUES: readonly LifeOsMetric[] = ["sleep_hours", "exercise_min", "spend"];
const SORT_VALUES: readonly LifeOsSort[] = ["asc", "desc"];

/** 纯函数：缺字段补默认、未知字段丢弃、非法值回默认（`C-02` §2 第 5 条）。 */
export function normalizeLifeOsViewState(raw: unknown): LifeOsViewState {
  const source = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const windowDays = WINDOW_VALUES.includes(source.windowDays as LifeOsWindowDays)
    ? (source.windowDays as LifeOsWindowDays)
    : DEFAULT_LIFEOS_VIEW_STATE.windowDays;
  const metric = METRIC_VALUES.includes(source.metric as LifeOsMetric)
    ? (source.metric as LifeOsMetric)
    : DEFAULT_LIFEOS_VIEW_STATE.metric;
  const sort = SORT_VALUES.includes(source.sort as LifeOsSort)
    ? (source.sort as LifeOsSort)
    : DEFAULT_LIFEOS_VIEW_STATE.sort;
  return { windowDays, metric, sort };
}

/** `getViewState()` 的返回形状：只有三个键，顺序固定（逐字节相等靠它）。 */
export function serializeLifeOsViewState(state: LifeOsViewState): LifeOsViewState {
  return { windowDays: state.windowDays, metric: state.metric, sort: state.sort };
}

const METRIC_LABELS: Record<LifeOsMetric, string> = {
  sleep_hours: "features.life-os.e6e01d20",
  exercise_min: "features.life-os.36382bbf",
  spend: "features.life-os.165e724c",
};

const METRIC_COLORS: Record<LifeOsMetric, string> = {
  sleep_hours: "#3b76c4",
  exercise_min: "#3f9c5a",
  spend: "#c4663b",
};

/** 本地日历日（与 `C-07` §1 同口径：只读本地年月日，不用 `toISOString()`）。 */
export function todayLocal(now: Date): string {
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function dateFromFileName(path: string): string | null {
  const base = path.split("/").pop() ?? "";
  const stem = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
  return /^\d{4}-\d{2}-\d{2}$/.test(stem) ? stem : null;
}

/** 证据注入位（A3 的 360 天语料由 `scripts/lifeos-perf.mjs` 通过它喂给真实视图）。 */
const RECORDS_HOOK = "__SL_LIFEOS_RECORDS__";

export interface LifeOsChartProbe {
  windowDays: number;
  metric: string;
  sort: string;
  series: Array<{ metric: string; points: number; segments: number; domain: readonly [number, number] }>;
  ticks: number;
  labels: number;
  first_tick: string;
  last_tick: string;
  first_series_date: string;
  last_series_date: string;
  polyline_count: number;
  data_cell_count: number;
  render_ms: number;
}

export interface LifeOsViewHost {
  app: App;
  settings?: SunlightSettings;
}

export class LifeOsView extends ItemView {
  private readonly host: LifeOsViewHost;
  private state: LifeOsViewState = { ...DEFAULT_LIFEOS_VIEW_STATE };
  private rootEl: HTMLElement | null = null;
  private chartEl: HTMLElement | null = null;
  private tableEl: HTMLElement | null = null;
  private hoverEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private monthlyEl: HTMLElement | null = null;
  private chart: ChartModel | null = null;
  private series: TrendSeries[] = [];
  private windowSelect: HTMLSelectElement | null = null;
  private metricSelect: HTMLSelectElement | null = null;
  private sortSelect: HTMLSelectElement | null = null;
  private renderMs = 0;
  private readonly onMove = (event: MouseEvent): void => this.handleMove(event);
  private readonly onLeave = (): void => {
    if (this.hoverEl !== null) {
      this.hoverEl.setText("");
      this.hoverEl.style.display = "none";
    }
  };

  constructor(leaf: WorkspaceLeaf, host: LifeOsViewHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return LIFEOS_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "Life OS";
  }

  override getIcon(): string {
    return "heart-pulse";
  }

  /** C-02 §2 第 2 条：`onload` 只登记事件，不读索引、不建 DOM。 */
  override onload(): void {
    // 无提前注册项；保留覆写以对齐生命周期口径。
  }

  override async onOpen(): Promise<void> {
    const started = performance.now();
    this.contentEl.empty();
    this.rootEl = this.contentEl.createDiv({ cls: "sl-lifeos" });
    // 平台先把持久化状态交给 setState；这里再兜一次（新 leaf 时为空 → 默认值）。
    this.state = this.readPersistedState();
    this.renderChrome();
    try {
      // 边界表第 3 行：deferred leaf 先骨架、再 loadIfDeferred，失败落 error-boundary。
      if (this.leaf?.isDeferred === true) {
        this.showSkeleton("正在加载看板…");
        await this.leaf.loadIfDeferred();
      }
      this.renderAll();
      this.renderMs = Math.round((performance.now() - started) * 100) / 100;
    } catch (error) {
      renderSafe(this, () => {
        throw error;
      });
    }
  }

  override async onClose(): Promise<void> {
    this.chartEl?.removeEventListener("mousemove", this.onMove);
    this.chartEl?.removeEventListener("mouseleave", this.onLeave);
    this.contentEl.empty();
    this.rootEl = null;
    this.chartEl = null;
    this.tableEl = null;
    this.hoverEl = null;
    this.statusEl = null;
    this.monthlyEl = null;
    this.chart = null;
    this.series = [];
    this.windowSelect = null;
    this.metricSelect = null;
    this.sortSelect = null;
  }

  /** C-02 §2 第 4 条：纯函数、只返回三个标量。 */
  getViewState(): LifeOsViewState {
    return serializeLifeOsViewState(this.state);
  }

  /** C-02 §2 第 5 条 + 卡片 A2：读回后重算图，不重建视图。 */
  async setViewState(next: unknown): Promise<void> {
    this.applyState(normalizeLifeOsViewState(next));
  }

  /** 平台持久化（`workspace.json` 的 leaf.state）→ 与 `getViewState()` 同源。 */
  override getState(): Record<string, unknown> {
    return { ...serializeLifeOsViewState(this.state) } as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    this.applyState(normalizeLifeOsViewState(state));
  }

  private applyState(next: LifeOsViewState): void {
    this.state = next;
    this.syncControls();
    if (this.rootEl !== null) {
      this.renderAll();
    }
  }

  private readPersistedState(): LifeOsViewState {
    try {
      const platform = this.leaf?.getViewState?.() as { state?: unknown } | undefined;
      return normalizeLifeOsViewState(platform?.state);
    } catch {
      return { ...DEFAULT_LIFEOS_VIEW_STATE };
    }
  }

  /* ---------------------------------------------------------------- *
   * DOM：头部控件 / 图例 / 图表 / 汇总 / 明细表 / 移动端录入表单
   * ---------------------------------------------------------------- */

  private renderChrome(): void {
    const root = this.rootEl;
    if (root === null) {
      return;
    }
    const header = root.createDiv({ cls: "sl-lifeos-header" });
    header.createEl("h2", { cls: "sl-lifeos-title", text: t("features.life-os.f86cb168") });

    const controls = header.createDiv({ cls: "sl-lifeos-controls" });
    const windowWrap = controls.createDiv({ cls: "sl-lifeos-control" });
    windowWrap.createEl("label", { cls: "sl-lifeos-label", text: t("features.life-os.a70a1513"), attr: { for: "sl-lifeos-window" } });
    this.windowSelect = windowWrap.createEl("select", {
      cls: "sl-lifeos-select",
      attr: { id: "sl-lifeos-window", "data-control": "windowDays" },
    });
    for (const value of WINDOW_VALUES) {
      this.windowSelect.createEl("option", { text: t("features.life-os.1f3dd1d9", { v0: value }), attr: { value: String(value) } });
    }
    this.windowSelect.value = String(this.state.windowDays);
    this.windowSelect.addEventListener("change", () => {
      void this.changeState({ windowDays: Number(this.windowSelect?.value) as LifeOsWindowDays });
    });

    const metricWrap = controls.createDiv({ cls: "sl-lifeos-control" });
    metricWrap.createEl("label", { cls: "sl-lifeos-label", text: t("features.life-os.52aff3c1"), attr: { for: "sl-lifeos-metric" } });
    this.metricSelect = metricWrap.createEl("select", {
      cls: "sl-lifeos-select",
      attr: { id: "sl-lifeos-metric", "data-control": "metric" },
    });
    for (const value of METRIC_VALUES) {
      this.metricSelect.createEl("option", { text: t(METRIC_LABELS[value]), attr: { value } });
    }
    this.metricSelect.value = this.state.metric;
    this.metricSelect.addEventListener("change", () => {
      void this.changeState({ metric: this.metricSelect?.value as LifeOsMetric });
    });

    const sortWrap = controls.createDiv({ cls: "sl-lifeos-control" });
    sortWrap.createEl("label", { cls: "sl-lifeos-label", text: t("features.life-os.dc35af8d"), attr: { for: "sl-lifeos-sort" } });
    this.sortSelect = sortWrap.createEl("select", {
      cls: "sl-lifeos-select",
      attr: { id: "sl-lifeos-sort", "data-control": "sort" },
    });
    for (const value of SORT_VALUES) {
      this.sortSelect.createEl("option", { text: value === "desc" ? t("features.life-os.a4c38f3c") : t("features.life-os.c0276ec9"), attr: { value } });
    }
    this.sortSelect.value = this.state.sort;
    this.sortSelect.addEventListener("change", () => {
      void this.changeState({ sort: this.sortSelect?.value as LifeOsSort });
    });

    this.statusEl = root.createDiv({ cls: "sl-lifeos-summary", attr: { role: "status", "data-role": "summary" } });
    this.monthlyEl = root.createDiv({ cls: "sl-lifeos-monthly", attr: { "data-role": "monthly" } });
    this.chartEl = root.createDiv({ cls: "sl-lifeos-chart-wrap" });
    this.hoverEl = root.createDiv({ cls: "sl-lifeos-hover", attr: { "data-role": "hover", "aria-live": "polite" } });
    this.hoverEl.style.display = "none";
    this.chartEl.addEventListener("mousemove", this.onMove);
    this.chartEl.addEventListener("mouseleave", this.onLeave);
    this.tableEl = root.createDiv({ cls: "sl-lifeos-table-wrap" });
    const formHost = root.createDiv({ cls: "sl-lifeos-form-wrap" });
    formHost.createEl("h3", { cls: "sl-lifeos-subtitle", text: t("features.life-os.642d8ef6") });
    renderEntryForm(formHost, {
      today: todayLocal(new Date()),
      save: (date: string, patch: LifeOsEntryPatch) => this.saveEntry(date, patch),
    });
  }

  /** `Ledger/budgets/**` 的预算 frontmatter（B3 月报输入；不参与趋势）。 */
  private collectBudgets(): ReportBudget[] {
    const budgets: ReportBudget[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(`${BUDGET_FOLDER}/`)) {
        continue;
      }
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      if (frontmatter.type !== "budget") {
        continue;
      }
      budgets.push({
        period: frontmatter.period,
        category: frontmatter.category,
        limit: frontmatter.limit,
        currency: frontmatter.currency,
      });
    }
    return budgets;
  }

  private syncControls(): void {
    if (this.windowSelect !== null) {
      this.windowSelect.value = String(this.state.windowDays);
    }
    if (this.metricSelect !== null) {
      this.metricSelect.value = this.state.metric;
    }
    if (this.sortSelect !== null) {
      this.sortSelect.value = this.state.sort;
    }
  }

  /** 控件变更：写状态 + 落平台 leaf.state（`requestSaveLayout` 由调用方/用户关闭时触发）。 */
  private async changeState(patch: Partial<LifeOsViewState>): Promise<void> {
    this.applyState(normalizeLifeOsViewState({ ...this.state, ...patch }));
    try {
      await this.leaf?.setViewState?.({
        type: LIFEOS_VIEW_TYPE,
        state: { ...serializeLifeOsViewState(this.state) } as Record<string, unknown>,
      });
    } catch (error) {
      console.warn("[sunlight] lifeos setViewState 失败（视图状态仍在内存）", error);
    }
  }

  private showSkeleton(text: string): void {
    if (this.chartEl === null) {
      return;
    }
    this.chartEl.empty();
    this.chartEl.createDiv({ cls: "sl-lifeos-skeleton", text });
  }

  /** 关库/重开时平台回灌的 leaf.state → 视图状态（A2 的读回路径）。 */
  private readInjectedRecords(): TrendRecord[] | null {
    const hook = (globalThis as Record<string, unknown>)[RECORDS_HOOK];
    return Array.isArray(hook) ? (hook as TrendRecord[]) : null;
  }

  /**
   * 从 vault 读 journal/ledger 记录；只看 frontmatter，不解析正文（P-63 的 `trend()` 消费）。
   *
   * 必须分域传：同一天既有 `Journal/2026-11-29.md` 又有 `Ledger/2026-11-29.md` 时，
   * 如果把两类记录混在一个数组里，`trend()` 的同日去重会把 ledger 当成 journal 的胜出者
   * （mtime 更大），于是那天的 `sleep_hours` 被丢成 null —— 这是本节为什么返回两个数组。
   */
  private collectRecords(): { journal: TrendRecord[]; ledger: TrendRecord[] } {
    const injected = this.readInjectedRecords();
    if (injected !== null) {
      return { journal: injected, ledger: injected };
    }
    const journal: TrendRecord[] = [];
    const ledger: TrendRecord[] = [];
    for (const file of this.host.app.vault.getMarkdownFiles()) {
      const path = file.path;
      if (path.startsWith(`${BUDGET_FOLDER}/`)) {
        // B3：`Ledger/budgets/**` 是预算笔记，不是账目；不进收支/趋势。
        continue;
      }
      const isJournal = path.startsWith("Journal/");
      const isLedger = path.startsWith("Ledger/");
      if (!isJournal && !isLedger) {
        continue;
      }
      const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      const rawDate = typeof frontmatter.date === "string" ? frontmatter.date : dateFromFileName(path);
      const record: TrendRecord & { category?: unknown } = {
        path,
        date: rawDate,
        mtime: file.stat?.mtime ?? 0,
        sleep_hours: frontmatter.sleep_hours,
        exercise_min: frontmatter.exercise_min,
        amount: frontmatter.amount,
        currency: frontmatter.currency,
        direction: frontmatter.direction,
        category: frontmatter.category,
      };
      (isJournal ? journal : ledger).push(record);
    }
    return { journal, ledger };
  }

  private renderAll(): void {
    if (this.rootEl === null || this.chartEl === null) {
      return;
    }
    const started = performance.now();
    const today = todayLocal(new Date());
    const records = this.collectRecords();
    const budgets = this.collectBudgets();
    const recordsFor = (metric: LifeOsMetric): TrendRecord[] =>
      metric === "spend" ? records.ledger : records.journal;
    this.series = METRIC_VALUES.map((metric) => {
      const result = trend(metric, this.state.windowDays, today, recordsFor(metric));
      return { metric, points: result.series } satisfies TrendSeries;
    });
    const chart = buildChart(this.series, { width: 720, height: 160, metric: this.state.metric });
    this.chart = chart;
    this.chartEl.empty();
    this.chartEl.appendChild(chart.svg);
    chart.svg.addEventListener("mousemove", this.onMove);
    chart.svg.addEventListener("mouseleave", this.onLeave);

    if (this.statusEl !== null) {
      const summary = trend(this.state.metric, this.state.windowDays, today, recordsFor(this.state.metric)).summary;
      this.statusEl.setText(
        t("features.life-os.d721ccc5", {
          v0: t(METRIC_LABELS[this.state.metric]),
          v1: this.state.windowDays,
          v2: summary.avg === null ? "—" : summary.avg,
          v3: summary.count,
          v4: summary.missing,
        }),
      );
    }

    // 图例：三条趋势各一项（颜色取 design token）。
    const legend = this.chartEl.createDiv({ cls: "sl-lifeos-legend" });
    for (const item of this.series) {
      const entry = legend.createDiv({ cls: "sl-lifeos-legend-item", attr: { "data-legend": item.metric } });
      const swatch = entry.createSpan({ cls: "sl-lifeos-swatch" });
      swatch.style.background = METRIC_COLORS[item.metric as LifeOsMetric] ?? "#6b7280";
      const metricLabelKey = METRIC_LABELS[item.metric as LifeOsMetric] as string | undefined;
      entry.createSpan({ text: metricLabelKey === undefined ? item.metric : t(metricLabelKey) });
    }

    this.renderTable(today, records.journal, records.ledger);
    this.renderMonthly(today, records.ledger, budgets);
    this.renderMs = Math.round((performance.now() - started) * 100) / 100;
  }

  /** B3「本月」段：收入/支出/结余 + 超支分类 + 未设预算分类（文本行，不重写看板）。 */
  private renderMonthly(today: string, ledgerRecords: TrendRecord[], budgets: ReportBudget[]): void {
    const target = this.monthlyEl;
    if (target === null) {
      return;
    }
    target.empty();
    const month = today.slice(0, 7);
    const report = monthlyReport({ records: ledgerRecords, budgets, month });
    const amount = (cents: number): string => (cents / 100).toFixed(2);

    target.createEl("h3", {
      cls: "sl-lifeos-subtitle",
      text: t("features.life-os.554a142e", { v0: month }),
    });
    target.createDiv({
      cls: "sl-lifeos-monthly-line",
      attr: { "data-role": "monthly-totals" },
      text: t("features.life-os.53060952", {
        v0: amount(report.incomeCents),
        v1: amount(report.expenseCents),
        v2: amount(report.netCents),
      }),
    });
    if (report.totalBudgetCents !== null) {
      target.createDiv({
        cls: "sl-lifeos-monthly-line",
        attr: { "data-role": "monthly-budget" },
        text: t("features.life-os.674d954d", { v0: amount(report.totalBudgetCents) }) + (report.overTotal ? " · " + t("features.life-os.42575419") : ""),
      });
    }
    const over = report.byCategory.filter((item) => item.over).map((item) => item.category);
    target.createDiv({
      cls: "sl-lifeos-monthly-line",
      attr: { "data-role": "monthly-over" },
      text: t("features.life-os.af576229", { v0: over.length === 0 ? "—" : over.join("、") }),
    });
    target.createDiv({
      cls: "sl-lifeos-monthly-line",
      attr: { "data-role": "monthly-missing" },
      text: t("features.life-os.44b4c418", {
        v0: report.missingBudgets.length === 0 ? "—" : report.missingBudgets.join("、"),
      }),
    });
  }

  /** 明细表：最近 30 天，6 列（日期/睡眠/运动/支出/情绪/天气）；窄屏表头折两行。 */
  private renderTable(today: string, journalRecords: TrendRecord[], ledgerRecords: TrendRecord[]): void {
    const table = this.tableEl;
    if (table === null) {
      return;
    }
    table.empty();
    const journalByDate = new Map<string, TrendRecord>();
    for (const record of journalRecords) {
      if (typeof record.date === "string") {
        journalByDate.set(record.date, record);
      }
    }
    const ledgerCents = new Map<string, number>();
    for (const record of ledgerRecords) {
      if (
        typeof record.date === "string" &&
        record.direction === "out" &&
        record.currency === "CNY" &&
        typeof record.amount === "number"
      ) {
        ledgerCents.set(record.date, (ledgerCents.get(record.date) ?? 0) + Math.round(record.amount * 100));
      }
    }
    const days: string[] = [];
    const [year, month, day] = today.split("-").map(Number);
    for (let offset = 29; offset >= 0; offset -= 1) {
      const date = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) - offset));
      const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
      days.push(`${pad(date.getUTCFullYear())}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`);
    }
    const metric = this.state.metric;
    const rows = days.map((date) => {
      const record = journalByDate.get(date);
      const fields = (record ?? {}) as Record<string, unknown>;
      const cents = ledgerCents.get(date);
      const spend = cents === undefined ? null : Math.round(cents) / 100;
      const raw = metric === "spend" ? spend : fields[metric];
      return { date, fields, spend, value: typeof raw === "number" ? raw : null };
    });
    const direction = this.state.sort === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      if (a.value === null && b.value === null) {
        return a.date < b.date ? -direction : direction;
      }
      if (a.value === null) {
        return 1;
      }
      if (b.value === null) {
        return -1;
      }
      return (a.value - b.value) * direction;
    });

    const tableEl = table.createEl("table", { cls: "sl-lifeos-table" });
    const head = tableEl.createEl("thead");
    const headRow = head.createEl("tr", { cls: "sl-lifeos-table-head" });
    for (const label of [t("features.life-os.b6fed9af"), t("features.life-os.ca5f735b"), t("features.life-os.9d99dac5"), t("features.life-os.eb515982"), t("features.life-os.6e8e0c3e"), t("features.life-os.6055fe4b")]) {
      headRow.createEl("th", { text: label });
    }
    const body = tableEl.createEl("tbody");
    for (const row of rows) {
      const tr = body.createEl("tr", { attr: { "data-date": row.date } });
      const fields = row.fields;
      const cell = (text: string): void => {
        tr.createEl("td", { text });
      };
      cell(row.date);
      cell(formatCell(fields.sleep_hours));
      cell(formatCell(fields.exercise_min));
      cell(formatCell(row.spend));
      cell(formatCell(fields.mood));
      cell(typeof fields.weather === "string" ? fields.weather : "—");
    }
  }

  private handleMove(event: MouseEvent): void {
    const chart = this.chart;
    const wrap = this.chartEl;
    if (chart === null || wrap === null || this.hoverEl === null) {
      return;
    }
    const target = event.currentTarget as HTMLElement | null;
    const rect = (target ?? wrap).getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const index = chart.ticks.length <= 1 ? 0 : Math.round(ratio * (chart.ticks.length - 1));
    const text = chart.hoverAt(index);
    this.hoverEl.setText(text);
    this.hoverEl.style.display = "block";
  }

  private async saveEntry(date: string, patch: LifeOsEntryPatch): Promise<LifeOsSaveResult> {
    return saveJournalEntry(
      {
        vault: this.host.app.vault as unknown as {
          getAbstractFileByPath(path: string): unknown | null;
          process(file: never, fn: (data: string) => string): Promise<string>;
          create(path: string, data: string): Promise<unknown>;
        },
      },
      date,
      patch,
    );
  }

  /* ---------------------------------------------------------------- *
   * 证据探针（CDP 用；不是产品 API）
   * ---------------------------------------------------------------- */

  inspect(): LifeOsChartProbe {
    const chart = this.chart;
    const ticks = chart?.ticks ?? [];
    const labels = ticks.filter((tick) => tick.label).length;
    const firstSeries = this.series[0]?.points ?? [];
    return {
      windowDays: this.state.windowDays,
      metric: this.state.metric,
      sort: this.state.sort,
      series: (chart?.series ?? []).map((item) => ({
        metric: item.metric,
        points: item.points,
        segments: item.segments,
        domain: item.domain,
      })),
      ticks: ticks.length,
      labels,
      first_tick: ticks[0]?.date ?? "",
      last_tick: ticks[ticks.length - 1]?.date ?? "",
      first_series_date: firstSeries[0]?.date ?? "",
      last_series_date: firstSeries[firstSeries.length - 1]?.date ?? "",
      polyline_count:
        this.chartEl === null ? 0 : this.chartEl.querySelectorAll("polyline").length,
      data_cell_count: this.chartEl === null ? 0 : this.chartEl.querySelectorAll("[data-cell]").length,
      render_ms: this.renderMs,
    };
  }

  /** 真实 DOM：改 select.value 后派发 change（A2 的「读→改→读回」不走内部 setter）。 */
  setControl(control: "windowDays" | "metric" | "sort", value: string): boolean {
    const select =
      control === "windowDays" ? this.windowSelect : control === "metric" ? this.metricSelect : this.sortSelect;
    if (select === null) {
      return false;
    }
    select.value = value;
    select.dispatchEvent(new Event("change"));
    return true;
  }

  /** A6：同一天折线顶点值（直接取 `buildChart` 的逐日值，不读 y 反推）。 */
  pointValues(metric?: string): Array<{ date: string; value: number | null; y: number | null }> {
    const chart = this.chart;
    if (chart === null) {
      return [];
    }
    const target = chart.series.find((item) => item.metric === (metric ?? this.state.metric)) ?? chart.series[0];
    if (target === undefined) {
      return [];
    }
    const points =
      this.series.find((item) => item.metric === target.metric)?.points ?? [];
    return points.map((point, index) => ({
      date: point.date,
      value: target.values[index] ?? null,
      y: target.coords[index]?.y ?? null,
    }));
  }

  hoverAt(index: number): string {
    return this.chart?.hoverAt(index) ?? "—";
  }
}

function formatCell(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (typeof value === "string" && value !== "") {
    return value;
  }
  return "—";
}

/** 打开看板（命令与 CDP 探针共用）：可预置 `{windowDays, metric, sort}`。 */
export async function openLifeOs(app: App, state?: unknown): Promise<WorkspaceLeaf> {
  // Obsidian 1.15.1：`getLeaf(true)` 在无 tab group 的空布局上会抛 "No tab group found"，
  // 用 `getLeaf("tab")`（ANCHORS#Workspace.getLeaf 的显式新标签页档）等价且不依赖布尔旧参。
  const leaf = app.workspace.getLeaf("tab");
  const viewState: { type: string; active: boolean; state?: Record<string, unknown> } = {
    type: LIFEOS_VIEW_TYPE,
    active: true,
  };
  if (state !== undefined) {
    viewState.state = { ...normalizeLifeOsViewState(state) };
  }
  await leaf.setViewState(viewState);
  await loadDeferredLeaf(leaf);
  return leaf;
}

/** C-02 §2 第 6 条：卸载/禁用时关掉本插件的 leaf。 */
export function detachLifeOs(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[]; detachLeavesOfType(type: string): void } }): number {
  const leaves = app.workspace.getLeavesOfType(LIFEOS_VIEW_TYPE);
  if (leaves.length > 0) {
    app.workspace.detachLeavesOfType(LIFEOS_VIEW_TYPE);
  }
  return leaves.length;
}

export interface LifeOsPluginHost {
  app: App;
  settings: SunlightSettings;
  registerView(type: string, create: (leaf: WorkspaceLeaf) => ItemView): void;
  addCommand(command: { id: string; name: string; callback: () => void }): void;
  /** 工作区事件总线（`main.ts` 传 P-15 的 `taskTable.bus`；缺省为独立总线，仅测试用）。 */
  bus?: EventBus;
}

export interface LifeOsAttachment {
  readonly enabled: boolean;
  /** 生产 Oura 导入入口（命令 + Modal）；`enabled=false` 时不存在。 */
  readonly oura?: OuraImportRuntime;
  detach(): void;
}

/** C-03 §4.4：`flags.lifeOs=true` 才注册视图 + 命令（含 Oura 导入命令）；关闭时四处同时不存在。 */
export function attachLifeOs(plugin: LifeOsPluginHost, bus?: EventBus): LifeOsAttachment {
  const enabled = plugin.settings.flags.lifeOs === true;
  if (!enabled) {
    return { enabled: false, detach: () => {} };
  }
  plugin.registerView(LIFEOS_VIEW_TYPE, (leaf) => new LifeOsView(leaf, { app: plugin.app, settings: plugin.settings }));
  plugin.addCommand({
    id: LIFEOS_COMMAND_ID,
    name: LIFEOS_COMMAND_NAME,
    callback: () => void openLifeOs(plugin.app),
  });
  plugin.addCommand({
    id: LIFEOS_SLEEP_COMMAND_ID,
    name: LIFEOS_SLEEP_COMMAND_NAME,
    callback: () => void openLifeOs(plugin.app, { windowDays: 30, metric: "sleep_hours", sort: "desc" }),
  });
  // P-65 第 2 轮：生产导入入口（审计 F3）——命令面板可执行，走文件选择 + importOuraFile。
  const oura = attachOuraRuntime({
    app: plugin.app,
    settings: plugin.settings,
    bus: bus ?? plugin.bus ?? new EventBus(),
    addCommand: (command) => plugin.addCommand(command),
  });
  (globalThis as Record<string, unknown>).__SL_LIFEOS__ = {
    viewType: LIFEOS_VIEW_TYPE,
    commandId: `sunlight:${LIFEOS_COMMAND_ID}`,
    sleepCommandId: `sunlight:${LIFEOS_SLEEP_COMMAND_ID}`,
    importCommandId: `sunlight:${OURA_IMPORT_COMMAND_ID}`,
    open: (state?: unknown) => openLifeOs(plugin.app, state),
    close: () => detachLifeOs(plugin.app),
    view: (): LifeOsView | null => {
      const leaf = plugin.app.workspace.getLeavesOfType(LIFEOS_VIEW_TYPE)[0];
      return (leaf?.view as unknown as LifeOsView) ?? null;
    },
    inspect: () => {
      const leaf = plugin.app.workspace.getLeavesOfType(LIFEOS_VIEW_TYPE)[0];
      return (leaf?.view as unknown as LifeOsView)?.inspect() ?? null;
    },
    setControl: (control: "windowDays" | "metric" | "sort", value: string) => {
      const leaf = plugin.app.workspace.getLeavesOfType(LIFEOS_VIEW_TYPE)[0];
      return (leaf?.view as unknown as LifeOsView)?.setControl(control, value) ?? false;
    },
    platform: () => ({ isMobile: Platform.isMobile, isPhone: Platform.isPhone }),
  };
  return {
    enabled: true,
    oura,
    detach: () => {
      detachLifeOs(plugin.app);
      delete (globalThis as Record<string, unknown>).__SL_LIFEOS__;
      delete (globalThis as Record<string, unknown>).__SL_OURA_PRO__;
    },
  };
}
