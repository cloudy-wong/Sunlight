// Sunlight · 工作台视图（C-02：viewType / 序列化 / isDeferred）
// T30：工作台功能直达与入口覆盖 —— 入口来自 core/view-kit/capabilities.ts 的能力注册表，
// 每项复用已注册命令（executeCommandById）或既有 runDomainAction；未启用域只显示说明与设置路径。
import { ItemView, getIconIds, setIcon, type App, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "../settings/schema";
import { renderSafe } from "../../error-boundary";
import { renderAutomationPanel } from "./automation-panel";
import {
  capabilityById,
  capabilityEnabled,
  capabilityLabelKey,
  disabledDomains,
  enabledCapabilityDomains,
  evaluateCapability,
  probeCapabilityContext,
  probeClipboardTextAsync,
  summarizeCapabilityStates,
  type CapabilityContextProbe,
  type CapabilityDef,
  type CapabilityState,
} from "./capabilities";
import { platformCommandId, runDomainAction } from "./domain-actions";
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
  /** 插件 manifest（打开设置页时定位 Sunlight 设置 tab；缺省用插件 id `sunlight`）。 */
  manifest?: { id?: string };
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

interface CapabilityRowEls {
  readonly item: HTMLElement;
  readonly button: HTMLButtonElement;
  readonly condition: HTMLElement;
  readonly prepare: HTMLButtonElement;
}

interface RenderedGroup {
  readonly flag: DomainFlag;
  readonly defs: readonly CapabilityDef[];
  readonly sectionEl: HTMLElement;
  readonly metaEl: HTMLElement;
}

const isDomainFlag = (value: unknown): value is DomainFlag =>
  typeof value === "string" && (DOMAIN_FLAGS as readonly string[]).includes(value);

/** 多工作台 leaf 同时存在时，ARIA id（标题/条件）必须逐视图唯一。 */
let workbenchInstanceSeq = 0;

/**
 * T31：域图标（优先 lucide 短名，按真实 `getIconIds()` 解析 `lucide-` 前缀）。
 * 缺图标时回退 `circle`；仍不可用则保持空图标位（标题文字与计数仍可读）。
 */
const DOMAIN_ICON_CANDIDATES: Record<DomainFlag, readonly string[]> = {
  tasks: ["square-check", "check-square", "list-checks", "check"],
  basesQuery: ["database", "table-2", "search"],
  capture: ["inbox", "download", "clipboard"],
  journal: ["book-open", "calendar-days", "calendar"],
  projects: ["folder-kanban", "kanban", "folder"],
  automation: ["folder-cog", "settings-2", "settings", "folder"],
  library: ["library", "book-marked", "book"],
  research: ["microscope", "flask-conical", "search"],
  docs: ["file-text", "files", "file"],
  lifeOs: ["heart-pulse", "activity", "heart"],
  crm: ["users", "user-round", "user"],
  webclip: ["scissors", "clipboard"],
  pdfAnnot: ["highlighter", "file-text", "file"],
  canvasRoom: ["layout-dashboard", "layout-grid", "layout"],
};
const domainIconCache = new Map<DomainFlag, string>();
let iconRegistry: Set<string> | null = null;

function resolvedDomainIcon(flag: DomainFlag): string {
  const cached = domainIconCache.get(flag);
  if (cached !== undefined) {
    return cached;
  }
  if (iconRegistry === null) {
    try {
      iconRegistry = new Set(getIconIds());
    } catch {
      iconRegistry = new Set();
    }
  }
  const candidates = [...DOMAIN_ICON_CANDIDATES[flag], "circle"];
  let resolved = "";
  for (const name of candidates) {
    if (iconRegistry.has(name)) {
      resolved = name;
      break;
    }
    if (iconRegistry.has(`lucide-${name}`)) {
      resolved = `lucide-${name}`;
      break;
    }
  }
  domainIconCache.set(flag, resolved);
  return resolved;
}

function applyDomainIcon(el: HTMLElement, flag: DomainFlag): void {
  const name = resolvedDomainIcon(flag);
  if (name.length === 0) {
    el.addClass("is-empty");
    return;
  }
  el.dataset.icon = name;
  try {
    setIcon(el, name);
  } catch {
    el.addClass("is-empty");
  }
}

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkbenchView extends ItemView {
  private readonly host: WorkbenchHost;
  private readonly instanceId = ++workbenchInstanceSeq;
  private state: WorkbenchViewState = defaultWorkbenchState();
  private shellEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private summaryEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private capSeq = 0;
  private refreshTimer: number | null = null;
  private clipboardText: boolean | null = null;
  private rows = new Map<string, CapabilityRowEls>();
  private groups: RenderedGroup[] = [];
  private disabledSectionEl: HTMLElement | null = null;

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
    // T30：活动笔记/甘特 leaf/剪贴板变化时刷新条件态（只改状态，不重建 DOM，焦点不丢）。
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.scheduleCapabilityRefresh()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.scheduleCapabilityRefresh()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleCapabilityRefresh()));
    this.registerDomEvent(window, "focus", () => {
      void this.refreshClipboardAndStates();
    });
    this.render();
    void this.refreshClipboardAndStates();
  }

  override async onClose(): Promise<void> {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.contentEl.empty();
    this.shellEl = null;
    this.bodyEl = null;
    this.summaryEl = null;
    this.statusEl = null;
    this.rows.clear();
    this.groups = [];
    this.disabledSectionEl = null;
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
    this.rows.clear();
    this.groups = [];
    this.summaryEl = null;
    this.statusEl = null;
    this.disabledSectionEl = null;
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

    this.summaryEl = body.createEl("p", {
      cls: "sl-workbench-summary",
      attr: { role: "status", "aria-live": "polite", "data-wb-summary": "" },
    });

    const scopedFlag = this.state.flag;
    const enabledDomains = enabledCapabilityDomains(this.host.settings);
    const domains =
      scopedFlag === null
        ? enabledDomains
        : enabledDomains.filter((group) => group.flag === scopedFlag);

    const sections = body.createDiv({
      cls: "sl-workbench-sections",
      attr: {
        role: "group",
        "aria-label": t("core.capability.sectionLabel"),
        ...(scopedFlag === null ? {} : { "data-scoped-domain": scopedFlag }),
      },
    });

    for (const group of domains) {
      this.renderDomainSection(sections, group.flag, group.capabilities);
    }

    if (scopedFlag === null) {
      const off = disabledDomains(this.host.settings);
      if (off.length > 0) {
        this.renderDisabledSection(body, off);
      }
    }

    this.statusEl = body.createDiv({
      cls: "sl-workbench-status",
      attr: { role: "status", "aria-live": "polite", "data-wb-status": "" },
    });
    body.createEl("p", { cls: "sl-workbench-hint", text: t("core.capability.hint") });

    this.updateCapabilityStates();
  }

  private renderDomainSection(
    parent: HTMLElement,
    flag: DomainFlag,
    defs: readonly CapabilityDef[],
  ): void {
    const titleId = `sl-wb-${this.instanceId}-domain-${flag}`;
    const section = parent.createEl("section", {
      cls: "sl-workbench-section",
      attr: { "aria-labelledby": titleId, "data-domain": flag },
    });
    const head = section.createDiv({ cls: "sl-workbench-section-head" });
    const titleRow = head.createDiv({ cls: "sl-workbench-section-title-row" });
    const titleWrap = titleRow.createDiv({ cls: "sl-workbench-section-title-wrap" });
    const iconEl = titleWrap.createSpan({
      cls: "sl-workbench-section-icon",
      attr: { "aria-hidden": "true", "data-domain-icon": flag },
    });
    applyDomainIcon(iconEl, flag);
    titleWrap.createEl("h3", {
      cls: "sl-workbench-section-title",
      text: t(DOMAIN_TITLE_KEYS[flag]),
      attr: { id: titleId },
    });
    const meta = titleRow.createSpan({
      cls: "sl-workbench-section-meta",
      attr: { "data-domain-meta": flag },
    });
    const desc = head.createEl("p", { cls: "sl-workbench-section-desc", text: t(DOMAIN_DESC_KEYS[flag]) });
    void desc;

    const list = section.createEl("ul", {
      cls: "sl-wb-capabilities",
      attr: { role: "list" },
    });
    for (const def of defs) {
      const item = list.createEl("li", {
        cls: "sl-wb-capability-item",
        attr: { "data-capability-item": def.id },
      });
      const button = item.createEl("button", {
        cls: "sl-wb-capability",
        attr: {
          type: "button",
          "data-capability-id": def.id,
          "data-kind": def.kind,
          ...(def.commandId === null ? {} : { "data-command-id": platformCommandId(def.commandId) }),
        },
      });
      button.createSpan({ cls: "sl-wb-capability-label", text: t(capabilityLabelKey(def)) });
      button.createSpan({
        cls: "sl-wb-capability-kind",
        text: t(`core.capability.kind.${def.kind}`),
      });
      button.addEventListener("click", () => this.executeCapability(def.id));
      const condId = `sl-wb-${this.instanceId}-cond-${++this.capSeq}`;
      const condition = item.createSpan({
        cls: "sl-wb-capability-condition",
        attr: { id: condId, "data-condition-for": def.id },
      });
      condition.hidden = true;
      const prepare = item.createEl("button", {
        cls: "sl-wb-capability-prepare",
        attr: { type: "button", "data-prepare-for": def.id },
      });
      prepare.hidden = true;
      prepare.addEventListener("click", () => {
        const state = this.stateFor(def);
        if (state.prepare !== null) {
          this.executeCapability(state.prepare);
        }
      });
      this.rows.set(def.id, { item, button, condition, prepare });
    }
    this.groups.push({ flag, defs, sectionEl: section, metaEl: meta });
  }

  private renderDisabledSection(parent: HTMLElement, off: readonly DomainFlag[]): void {
    const titleId = `sl-wb-${this.instanceId}-disabled-title`;
    const section = parent.createEl("section", {
      cls: "sl-workbench-disabled",
      attr: { "aria-labelledby": titleId, "data-disabled-section": "" },
    });
    section.createEl("h3", {
      cls: "sl-workbench-disabled-title",
      text: t("core.capability.disabled.title", { v0: off.length }),
      attr: { id: titleId },
    });
    section.createEl("p", {
      cls: "sl-workbench-disabled-desc",
      text: t("core.capability.disabled.desc"),
    });
    const list = section.createEl("ul", {
      cls: "sl-wb-disabled-list",
      attr: { role: "list" },
    });
    for (const flag of off) {
      const row = list.createEl("li", {
        cls: "sl-wb-disabled-row",
        attr: { "data-disabled-domain": flag },
      });
      row.createSpan({ cls: "sl-wb-disabled-name", text: t(DOMAIN_TITLE_KEYS[flag]) });
      row.createSpan({ cls: "sl-wb-disabled-badge", text: t("core.capability.disabled.badge") });
      row.createSpan({ cls: "sl-wb-disabled-state", text: `flags.${flag} = false` });
      const button = row.createEl("button", {
        cls: "sl-wb-disabled-settings",
        text: t("core.capability.openSettings"),
        attr: {
          type: "button",
          "data-open-settings-for": flag,
          "aria-label": t("core.capability.openSettingsFor", { v0: t(DOMAIN_TITLE_KEYS[flag]) }),
        },
      });
      button.addEventListener("click", () => this.openSettings(flag));
    }
    this.disabledSectionEl = section;
  }

  private stateFor(def: CapabilityDef): CapabilityState {
    return evaluateCapability(def, probeCapabilityContext(this.app, this.clipboardText));
  }

  /** 异步刷新剪贴板条件态；只改状态 DOM，不重建按钮，保留焦点。 */
  private async refreshClipboardAndStates(): Promise<void> {
    try {
      this.clipboardText = await probeClipboardTextAsync();
    } catch {
      this.clipboardText = null;
    }
    if (this.bodyEl !== null) {
      this.updateCapabilityStates();
    }
  }

  /** 只更新按钮/条件/摘要状态，不重建 DOM：保留键盘焦点与滚动位置。 */
  private updateCapabilityStates(): void {
    if (!this.bodyEl) {
      return;
    }
    const probe: CapabilityContextProbe = probeCapabilityContext(this.app, this.clipboardText);
    const settings = this.host.settings;
    const states: CapabilityState[] = [];
    for (const [id, row] of this.rows) {
      const def = capabilityById(id);
      if (def === undefined) {
        continue;
      }
      const enabled = capabilityEnabled(settings, def);
      const state = evaluateCapability(def, probe);
      const available = enabled && state.available;
      row.item.dataset.state = !enabled ? "off" : available ? "available" : "condition";
      row.item.classList.toggle("is-conditional", enabled && !available);
      row.button.setAttribute("aria-disabled", available ? "false" : "true");
      row.button.classList.toggle("is-disabled", !available);
      if (available) {
        row.condition.hidden = true;
        row.condition.textContent = "";
        row.button.removeAttribute("aria-describedby");
        row.prepare.hidden = true;
        row.prepare.dataset.prepareTarget = "";
      } else {
        const key = state.conditionKey ?? "core.capability.condition.activeMarkdown";
        row.condition.hidden = false;
        row.condition.textContent = t(key);
        row.button.setAttribute("aria-describedby", row.condition.id);
        const target = state.prepare === null ? undefined : capabilityById(state.prepare);
        if (target !== undefined && capabilityEnabled(settings, target)) {
          row.prepare.hidden = false;
          row.prepare.dataset.prepareTarget = target.id;
          row.prepare.textContent = t("core.capability.prepare", {
            v0: t(capabilityLabelKey(target)),
          });
        } else {
          row.prepare.hidden = true;
          row.prepare.dataset.prepareTarget = "";
        }
      }
      states.push({ ...state, available });
    }

    for (const group of this.groups) {
      const groupStates = states.filter((state) => state.def.flag === group.flag);
      const summary = summarizeCapabilityStates(groupStates);
      group.sectionEl.dataset.available = String(summary.available);
      group.sectionEl.dataset.conditional = String(summary.conditional);
      group.metaEl.textContent = t("core.capability.sectionMeta", {
        v0: summary.total,
        v1: summary.available,
      });
    }

    const summary = summarizeCapabilityStates(states);
    if (this.summaryEl !== null) {
      this.summaryEl.textContent = t("core.capability.summary", {
        v0: this.groups.length,
        v1: summary.total,
        v2: summary.available,
        v3: summary.conditional,
      });
      this.summaryEl.dataset.total = String(summary.total);
      this.summaryEl.dataset.available = String(summary.available);
      this.summaryEl.dataset.conditional = String(summary.conditional);
    }
    if (this.bodyEl !== null) {
      this.bodyEl.dataset.capabilityTotal = String(summary.total);
      this.bodyEl.dataset.capabilityAvailable = String(summary.available);
      this.bodyEl.dataset.capabilityConditional = String(summary.conditional);
      this.bodyEl.dataset.enabledDomains = String(this.groups.length);
      this.bodyEl.dataset.disabledDomains = String(
        this.disabledSectionEl?.querySelectorAll("[data-disabled-domain]").length ?? 0,
      );
    }
  }

  private scheduleCapabilityRefresh(): void {
    if (this.bodyEl === null || this.refreshTimer !== null) {
      return;
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshClipboardAndStates();
    }, 60);
  }

  private setStatus(message: string, isError = false): void {
    if (this.statusEl === null) {
      return;
    }
    this.statusEl.textContent = message;
    this.statusEl.dataset.tone = isError ? "error" : "ok";
  }

  /**
   * 执行一个能力：先按最新上下文复核（条件不满足时只给出条件提示，不执行），
   * 再复用已注册命令或既有作用域工作台动作；命令未注册/抛错都落到状态区。
   */
  private executeCapability(id: string): void {
    const def = capabilityById(id);
    if (def === undefined) {
      return;
    }
    const label = t(capabilityLabelKey(def));
    if (!capabilityEnabled(this.host.settings, def)) {
      this.setStatus(t("core.capability.domainOff", { v0: label }), true);
      return;
    }
    const state = evaluateCapability(def, probeCapabilityContext(this.app, this.clipboardText));
    if (!state.available) {
      const condition = state.conditionKey === null ? "" : t(state.conditionKey);
      this.setStatus(condition, true);
      this.updateCapabilityStates();
      return;
    }
    if (def.commandId === null && def.scope !== undefined) {
      void runDomainAction(this.app, def.scope)
        .then(() => {
          this.setStatus(t("core.capability.executed", { v0: label }));
          this.scheduleCapabilityRefresh();
        })
        .catch((error: unknown) => {
          this.setStatus(t("core.capability.failed", { v0: errorMessage(error) }), true);
        });
      return;
    }
    if (def.commandId === null) {
      this.setStatus(t("core.capability.unavailable", { v0: label }), true);
      return;
    }
    const commandId = platformCommandId(def.commandId);
    try {
      const executed = (
        this.app as unknown as { commands?: { executeCommandById?(id: string): boolean } }
      ).commands?.executeCommandById?.(commandId);
      if (executed === false) {
        this.setStatus(t("core.capability.unavailable", { v0: commandId }), true);
        return;
      }
      this.setStatus(t("core.capability.executed", { v0: label }));
      this.scheduleCapabilityRefresh();
    } catch (error) {
      this.setStatus(t("core.capability.failed", { v0: errorMessage(error) }), true);
    }
  }

  private openSettings(domain?: DomainFlag): void {
    const setting = (this.app as unknown as {
      setting?: { open?: () => void; openTabById?: (id: string) => void };
    }).setting;
    const pluginId = this.host.manifest?.id ?? "sunlight";
    try {
      if (typeof setting?.open === "function" && typeof setting?.openTabById === "function") {
        setting.open();
        setting.openTabById(pluginId);
        this.setStatus(
          t("core.capability.settingsOpened", {
            v0: domain === undefined ? t("core.view-kit.bf7a6a33") : t(DOMAIN_TITLE_KEYS[domain]),
          }),
        );
        return;
      }
    } catch {
      // fall through to readable status
    }
    this.setStatus(t("core.capability.settingsUnavailable"), true);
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
