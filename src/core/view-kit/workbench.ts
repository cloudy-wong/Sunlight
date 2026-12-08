// Sunlight · 工作台视图（C-02：viewType / 序列化 / isDeferred）
import { ItemView, type App, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "../settings/schema";
import { renderSafe } from "../../error-boundary";
import { renderAutomationPanel } from "./automation-panel";
import { runDomainAction } from "./domain-actions";
import { DOMAIN_DESC_KEYS, DOMAIN_TITLE_KEYS } from "./domain-copy";
import { t } from "../i18n/index";

export const WORKBENCH_VIEW_TYPE = "sunlight-workbench";

/** C-02 / A5：deferred leaf 在访问 DOM 前先让平台加载完成（VW03）。 */
export async function loadDeferredLeaf(leaf: WorkspaceLeaf): Promise<void> {
  if (leaf.isDeferred) {
    await leaf.loadIfDeferred();
  }
}

export interface WorkbenchHost {
  settings: SunlightSettings;
  /** 落盘入口（生产 = 插件 saveSettings）；缺省时编辑器只改内存。 */
  saveSettings?(): Promise<void>;
  /** 只读模式（settings schemaVersion 过高）：编辑器禁用。 */
  readOnly?: boolean;
}

export interface WorkbenchViewState {
  schemaVersion: 1;
  viewType: string;
  /** 该 leaf 对应的工作台分区；null = 总览。setViewState({flag:'tasks'}) 的入口。 */
  flag: DomainFlag | null;
  query: string;
  sort: { field: string; dir: "asc" | "desc" };
  filters: Record<string, string | string[]>;
  scrollTop: number;
  selection: string[];
  pageSize: number;
}

export interface OpenMetrics {
  card: "P-09";
  ms: number;
  at: string;
  leaf_count: number;
}

const isDomainFlag = (value: unknown): value is DomainFlag =>
  typeof value === "string" && (DOMAIN_FLAGS as readonly string[]).includes(value);

export function defaultWorkbenchState(): WorkbenchViewState {
  return {
    schemaVersion: 1,
    viewType: WORKBENCH_VIEW_TYPE,
    flag: null,
    query: "",
    sort: { field: "due", dir: "asc" },
    filters: {},
    scrollTop: 0,
    selection: [],
    pageSize: 200,
  };
}

/**
 * 容忍缺字段 / 未知字段 / 不识别 schemaVersion（VW02）：
 * 缺 → 补默认；未知 → 丢弃；schemaVersion 不认识 → 整体回默认。
 */
export function normalizeWorkbenchState(raw: unknown): WorkbenchViewState {
  const next = defaultWorkbenchState();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return next;
  }
  const source = raw as Record<string, unknown>;
  if (source.schemaVersion !== undefined && source.schemaVersion !== 1) {
    console.warn("[sunlight] VW02 不识别的工作台 schemaVersion，整体回默认");
    return next;
  }
  if (isDomainFlag(source.flag)) {
    next.flag = source.flag;
  } else if (source.flag !== undefined && source.flag !== null) {
    console.warn("[sunlight] VW02 丢弃未知工作台 flag");
  }
  if (typeof source.query === "string") {
    next.query = source.query;
  }
  if (typeof source.sort === "object" && source.sort !== null) {
    const sort = source.sort as Record<string, unknown>;
    if (typeof sort.field === "string") {
      next.sort.field = sort.field;
    }
    if (sort.dir === "asc" || sort.dir === "desc") {
      next.sort.dir = sort.dir;
    }
  }
  if (typeof source.filters === "object" && source.filters !== null && !Array.isArray(source.filters)) {
    const filters: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(source.filters as Record<string, unknown>)) {
      if (typeof value === "string") {
        filters[key] = value;
      } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        filters[key] = [...(value as string[])];
      }
    }
    next.filters = filters;
  }
  if (typeof source.scrollTop === "number" && Number.isFinite(source.scrollTop) && source.scrollTop >= 0) {
    next.scrollTop = source.scrollTop;
  }
  if (Array.isArray(source.selection) && source.selection.every((item) => typeof item === "string")) {
    next.selection = [...(source.selection as string[])].slice(0, 500);
  }
  if (typeof source.pageSize === "number" && Number.isInteger(source.pageSize) && source.pageSize >= 50 && source.pageSize <= 1000) {
    next.pageSize = source.pageSize;
  }
  return next;
}

export class WorkbenchView extends ItemView {
  private readonly host: WorkbenchHost;
  private state: WorkbenchViewState = defaultWorkbenchState();
  private shellEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, host: WorkbenchHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return WORKBENCH_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return t("core.view-kit.eb514657");
  }

  override getIcon(): string {
    return "sun";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    // 外壳在 renderSafe 之外创建：渲染抛错时 .sl-workbench 仍在（A4）。
    this.shellEl = this.contentEl.createDiv({ cls: "sl-workbench" });
    this.bodyEl = this.shellEl.createDiv({ cls: "sl-workbench-body" });
    this.render();
  }

  override async onClose(): Promise<void> {
    this.contentEl.empty();
    this.shellEl = null;
    this.bodyEl = null;
  }

  /** 平台序列化入口（WorkspaceLeaf.getViewState().state）。纯函数：不读时钟/随机数。 */
  override getState(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.state)) as Record<string, unknown>;
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    const next = normalizeWorkbenchState(state);
    const changed = JSON.stringify(next) !== JSON.stringify(this.state);
    this.state = next;
    // 新建 leaf 时 Obsidian 会在 onOpen 之后/之前再调一次 setState(undefined)；
    // 只有状态真的变化才重渲染，避免渲染两次（A4 的 console error 行数会翻倍）。
    if (changed && this.bodyEl) {
      this.render();
    }
  }

  /** 契约 C-02 的 getViewState：返回深拷贝，逐字可比较。 */
  getViewState(): WorkbenchViewState {
    return JSON.parse(JSON.stringify(this.state)) as WorkbenchViewState;
  }

  /** 契约 C-02 的 setViewState：容忍缺字段，写入后立即重渲染。 */
  async setViewState(next: unknown): Promise<void> {
    this.state = normalizeWorkbenchState(next);
    if (this.bodyEl) {
      this.render();
    }
  }

  private render(): void {
    if (!this.bodyEl) {
      return;
    }
    renderSafe({ contentEl: this.bodyEl }, () => this.renderBody());
  }

  private renderBody(): void {
    if (!this.bodyEl) {
      return;
    }
    // 幂等渲染：setState/重渲染前清空，避免同一 body 叠加两份面板（ui-domains/E 实测）。
    this.bodyEl.empty();
    // 临时探针（A4）：只由 CDP 置 globalThis.__SL_PROBE_RENDER_ERROR__=true 触发，生产路径永不命中。
    if ((globalThis as Record<string, unknown>).__SL_PROBE_RENDER_ERROR__ === true) {
      throw new Error("probe");
    }
    const body = this.bodyEl;
    const header = body.createDiv({ cls: "sl-workbench-header" });
    header.createEl("h2", { text: t("core.view-kit.eb514657") });
    header.createEl("span", {
      cls: "sl-workbench-flag",
      text:
        this.state.flag === null
          ? t("core.view-kit.overview")
          : t("core.view-kit.domainScope", { v0: t(DOMAIN_TITLE_KEYS[this.state.flag]) }),
    });

    if (this.state.flag !== null && !this.host.settings.flags[this.state.flag]) {
      body.createEl("p", {
        cls: "sl-workbench-empty",
        text: t("core.view-kit.153e8423", { v0: this.state.flag, v1: this.state.flag }),
      });
      return;
    }

    // U2 + ui-domains/E：automation 域进入文件夹模板编辑器（添加/删除规则、AU01 校验、
    // 保存走插件 saveSettings；AU05/保存钩子页脚说明）。
    if (this.state.flag === "automation") {
      renderAutomationPanel(body, {
        // 审计 E-F1：getter 每次现取最新 settings（saveSettings 会整体替换对象，禁捕获引用）。
        getFolderTemplates: () => this.host.settings.automation.folderTemplates,
        saveSettings: () => this.host.saveSettings?.(),
        exists: (path) => this.app.vault.getAbstractFileByPath(path) !== null,
        readOnly: this.host.readOnly,
      });
      return;
    }

    const grid = body.createDiv({ cls: "sl-workbench-grid" });
    for (const flag of DOMAIN_FLAGS) {
      if (!this.host.settings.flags[flag]) {
        continue;
      }
      const card = grid.createDiv({ cls: "sl-workbench-card" });
      card.dataset.flag = flag;
      // P0c：卡片可点击（键盘 Enter/Space 同触发）；动作映射见 core/view-kit/domain-actions。
      card.setAttr("role", "button");
      card.setAttr("tabindex", "0");
      card.setAttr("aria-label", t("core.view-kit.46c19989", { v0: flag }));
      const open = (): void => {
        void runDomainAction(this.app, flag);
      };
      card.addEventListener("click", open);
      card.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
      card.createDiv({ cls: "sl-workbench-card-title", text: t(DOMAIN_TITLE_KEYS[flag]) });
      card.createDiv({ cls: "sl-workbench-card-desc", text: t(DOMAIN_DESC_KEYS[flag]) });
    }
    body.createEl("p", { cls: "sl-workbench-hint", text: t("core.view-kit.d95f31d6") });
  }
}

/** A1：壳内 performance.now() 差值写入 open.json（先写 vault，再由代理拷进 QA/P-09/）。 */
export async function writeOpenMetrics(app: App, metrics: OpenMetrics): Promise<void> {
  (globalThis as Record<string, unknown>).__SL_OPEN_METRICS__ = metrics;
  try {
    const dir = "QA/P-09";
    if (!(await app.vault.adapter.exists(dir))) {
      await app.vault.adapter.mkdir(dir);
    }
    await app.vault.adapter.write(`${dir}/open.json`, JSON.stringify(metrics, null, 2));
  } catch (error) {
    console.warn("[sunlight] open.json 写入失败", error);
  }
}
