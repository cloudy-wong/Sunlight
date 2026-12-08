/**
 * P-60 · `sunlight-webclip` 视图 + 装配
 *
 * 契约（C-02）：
 *  - `registerView` 只在装配层调用一次（`attachWebclip`），视图类型名 `sunlight-webclip`；
 *  - `getViewState()` 纯函数，返回 `{windowDays, templateId, sort}` 深拷贝，同输入两次逐字节相等；
 *  - `setViewState()` 容忍缺字段/未知字段/坏值（补默认、丢弃未知），从不抛异常给平台；
 *  - deferred leaf 先 `await leaf.loadIfDeferred()` 再读 `contentEl`；
 *  - `onClose` 清 DOM；`onunload` 走 `detachWebclip`。
 *
 * 渲染（D8-06）：本文件不写库；「剪藏此页」只是复用移动导入命令的入口。
 * 移动端（A4）：375px 下无横向溢出；模板下拉与「剪藏此页」两个触控目标高度 ≥44px。
 */

import { ItemView, Platform, type App, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { SunlightSettings } from "../../core/settings/schema";
import {
  clipBlockTexts,
  parseClip,
  renderClipMarkdown,
  renderClipView,
  type ClipParseResult,
  type ClipRenderHost,
  type ClipTemplate,
} from "./render";
import {
  CLIP_TEMPLATE_IDS,
  CLIP_TEMPLATES,
  DEFAULT_CLIP_TEMPLATE_ID,
  templateDisplayName,
} from "./templates";
import {
  attachMobileImport,
  CLIP_COMMAND_ID,
  CLIP_COMMAND_NAME,
  CLIP_FLAG_OFF,
  CLIP_PROTOCOL_ACTION,
  createClipRuntime,
  importFromClipboard,
  importFromUri,
  matchClipSiteTemplate,
  type ClipImportResult,
  type ClipPluginLike,
  type ClipRuntime,
} from "./mobile-import";
import { compareClipsByClippedAt, renderClipFrontmatter } from "./schema";
import { t } from "../../core/i18n/index";

export const WEB_CLIP_VIEW_TYPE = "sunlight-webclip";
export const WEB_CLIP_OPEN_COMMAND_ID = "open-webclip";
export const WEB_CLIP_OPEN_COMMAND_NAME = t("features.webclip.da22ccb6");
export const WEB_CLIP_ICON = "scissors";
export const CLIP_TOUCH_TARGET_PX = 44;

export type ClipSortField = "clipped_at" | "title";
export type ClipSortDir = "asc" | "desc";

export interface WebclipViewState {
  windowDays: number;
  templateId: string;
  sort: { field: ClipSortField; dir: ClipSortDir };
}

const DEFAULT_STATE: WebclipViewState = {
  windowDays: 30,
  templateId: DEFAULT_CLIP_TEMPLATE_ID,
  sort: { field: "clipped_at", dir: "desc" },
};

function isSortField(value: unknown): value is ClipSortField {
  return value === "clipped_at" || value === "title";
}

/** C-02 §2 第 4 条：纯函数、深拷贝，未知字段丢弃，坏值回默认。 */
export function serializeWebclipState(state: WebclipViewState): WebclipViewState {
  const windowDays = Number.isFinite(state.windowDays) ? Math.max(0, Math.floor(state.windowDays)) : DEFAULT_STATE.windowDays;
  const templateId = typeof state.templateId === "string" && state.templateId.length > 0 ? state.templateId : DEFAULT_STATE.templateId;
  const field = isSortField(state.sort.field) ? state.sort.field : DEFAULT_STATE.sort.field;
  const dir = state.sort.dir === "asc" || state.sort.dir === "desc" ? state.sort.dir : DEFAULT_STATE.sort.dir;
  return { windowDays, templateId, sort: { field, dir } };
}

/** C-02 §2 第 5 条：缺字段补默认、未知字段丢弃。 */
export function parseWebclipState(raw: unknown): WebclipViewState {
  if (raw === null || typeof raw !== "object") {
    return serializeWebclipState(DEFAULT_STATE);
  }
  const record = raw as Record<string, unknown>;
  const sortRaw = record["sort"];
  const sort = sortRaw !== null && typeof sortRaw === "object" ? (sortRaw as Record<string, unknown>) : {};
  const windowDays =
    typeof record["windowDays"] === "number" && Number.isFinite(record["windowDays"])
      ? (record["windowDays"] as number)
      : DEFAULT_STATE.windowDays;
  const templateId = typeof record["templateId"] === "string" ? (record["templateId"] as string) : DEFAULT_STATE.templateId;
  const field = isSortField(sort["field"]) ? sort["field"] : DEFAULT_STATE.sort.field;
  const dir = sort["dir"] === "asc" || sort["dir"] === "desc" ? sort["dir"] : DEFAULT_STATE.sort.dir;
  return serializeWebclipState({ windowDays, templateId, sort: { field, dir } });
}

interface ClipListRow {
  path: string;
  title: string;
  siteTemplate: string;
  clippedAt: string;
}

export interface WebclipPluginLike extends ClipPluginLike {
  settings: SunlightSettings;
  registerView?(type: string, factory: (leaf: WorkspaceLeaf) => ItemView): void;
}

export class WebclipView extends ItemView {
  private readonly plugin: WebclipPluginLike;
  private state: WebclipViewState;
  private rows: ClipListRow[] = [];
  private renderError: string | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: WebclipPluginLike) {
    super(leaf);
    this.plugin = plugin;
    this.state = serializeWebclipState({
      ...DEFAULT_STATE,
      windowDays: plugin.settings.capture.dedupeWindowDays,
    });
  }

  override getViewType(): string {
    return WEB_CLIP_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "剪藏";
  }

  override getIcon(): string {
    return WEB_CLIP_ICON;
  }

  override async onOpen(): Promise<void> {
    if (this.leaf.isDeferred) {
      await this.leaf.loadIfDeferred();
    }
    this.renderView();
  }

  override async onClose(): Promise<void> {
    this.contentEl.empty();
    this.rows = [];
  }

  /** C-02 §2 第 4 条：纯函数、两次调用逐字节相等。 */
  getViewState(): WebclipViewState {
    return serializeWebclipState(this.state);
  }

  async setViewState(next: unknown): Promise<void> {
    const parsed = parseWebclipState(next);
    const templateChanged = parsed.templateId !== this.state.templateId;
    this.state = parsed;
    if (templateChanged && this.rows.length >= 0) {
      this.renderView();
    }
  }

  override getState(): Record<string, unknown> {
    return { ...this.getViewState() };
  }

  override async setState(state: unknown, _result: ViewStateResult): Promise<void> {
    await this.setViewState(state);
  }

  /** 视图状态（CDP 证据用；不另存一份）。 */
  inspect(): { state: WebclipViewState; rows: number; template: string; renderError: string | null } {
    return { state: this.getViewState(), rows: this.rows.length, template: this.state.templateId, renderError: this.renderError };
  }

  private loadRows(): ClipListRow[] {
    const rows: ClipListRow[] = [];
    for (const file of this.plugin.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith("Clips/")) {
        continue;
      }
      const frontmatter = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      if (frontmatter["type"] !== "clip") {
        continue;
      }
      rows.push({
        path: file.path,
        title: typeof frontmatter["title"] === "string" ? frontmatter["title"] : file.basename,
        siteTemplate: typeof frontmatter["site_template"] === "string" ? frontmatter["site_template"] : DEFAULT_CLIP_TEMPLATE_ID,
        clippedAt: typeof frontmatter["clipped_at"] === "string" ? frontmatter["clipped_at"] : "",
      });
    }
    const filtered = rows.filter(
      (row) => this.state.templateId === DEFAULT_CLIP_TEMPLATE_ID || row.siteTemplate === this.state.templateId,
    );
    filtered.sort((left, right) => {
      const order = compareClipsByClippedAt({ clipped_at: left.clippedAt }, { clipped_at: right.clippedAt });
      return this.state.sort.dir === "asc" ? order : -order;
    });
    return filtered;
  }

  private renderView(): void {
    this.renderError = null;
    try {
      this.contentEl.empty();
      this.rows = this.loadRows();
      const root = this.contentEl.createEl("div", {
        cls: "sl-clip-root",
        attr: { "data-webclip-root": "1", "data-webclip-template": this.state.templateId },
      });
      root.style.width = "100%";
      root.style.maxWidth = "100%";
      root.style.boxSizing = "border-box";
      root.style.overflowX = "hidden";
      this.renderHeader(root);
      this.renderList(root);
    } catch (error) {
      // C-02 §2 第 7 条：错误面卡号化，不白屏。
      this.renderError = `VW-E60: ${error instanceof Error ? error.message : String(error)}`;
      this.contentEl.empty();
      this.contentEl.createEl("div", { cls: "sl-clip-error", text: this.renderError });
    }
  }

  private renderHeader(root: HTMLElement): void {
    const header = root.createEl("div", { cls: "sl-clip-header" });
    header.style.display = "flex";
    header.style.flexWrap = "wrap";
    header.style.gap = "8px";
    header.style.alignItems = "center";
    header.style.width = "100%";
    header.style.boxSizing = "border-box";
    header.style.padding = "8px 0";

    const label = header.createEl("label", { cls: "sl-clip-template-label", text: t("features.webclip.256724a9") });
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "6px";
    label.style.minWidth = "0";

    const select = header.createEl("select", {
      cls: "sl-clip-template",
      attr: {
        "data-clip-template-select": "1",
        "aria-label": t("features.webclip.256724a9"),
        title: t("features.webclip.830aa8c3"),
      },
    });
    for (const id of CLIP_TEMPLATE_IDS) {
      const option = select.createEl("option", {
        text: templateDisplayName(id),
        attr: { value: id, "data-template-id": id },
      });
      if (id === this.state.templateId) {
        option.selected = true;
      }
    }
    select.style.height = `${CLIP_TOUCH_TARGET_PX}px`;
    select.style.minHeight = `${CLIP_TOUCH_TARGET_PX}px`;
    select.style.fontSize = "16px";
    select.style.boxSizing = "border-box";
    select.style.maxWidth = "100%";
    select.addEventListener("change", () => {
      this.state = { ...this.state, templateId: select.value };
      this.renderView();
    });

    const capture = header.createEl("button", {
      cls: "sl-clip-capture",
      text: t("features.webclip.669d0d26"),
      attr: { "data-clip-capture": "1", "aria-label": t("features.webclip.669d0d26") },
    });
    capture.style.height = `${CLIP_TOUCH_TARGET_PX}px`;
    capture.style.minHeight = `${CLIP_TOUCH_TARGET_PX}px`;
    capture.style.minWidth = `${CLIP_TOUCH_TARGET_PX}px`;
    capture.style.fontSize = "16px";
    capture.style.boxSizing = "border-box";
    capture.style.touchAction = "manipulation";
    capture.addEventListener("click", () => {
      void importFromClipboard(this.plugin);
    });
  }

  private renderList(root: HTMLElement): void {
    const list = root.createEl("div", { cls: "sl-clip-list", attr: { "data-clip-list": "1" } });
    list.style.width = "100%";
    list.style.maxWidth = "100%";
    list.style.boxSizing = "border-box";
    list.style.overflowWrap = "anywhere";

    const headerRow = list.createEl("div", { cls: "sl-clip-list-head", attr: { "data-clip-row": "head" } });
    headerRow.style.display = "grid";
    headerRow.style.gridTemplateColumns = "minmax(0,2fr) minmax(0,1fr)";
    headerRow.style.gap = "8px";
    headerRow.style.width = "100%";
    for (const text of ["标题", "站点模板"]) {
      headerRow.createEl("div", { cls: "sl-clip-list-head-cell", text });
    }

    if (this.rows.length === 0) {
      list.createEl("p", { cls: "sl-clip-empty", text: t("features.webclip.f89d7f0e") });
      return;
    }
    for (const row of this.rows) {
      const rowEl = list.createEl("div", { cls: "sl-clip-row", attr: { "data-clip-row": row.path } });
      rowEl.style.display = "grid";
      rowEl.style.gridTemplateColumns = "minmax(0,2fr) minmax(0,1fr)";
      rowEl.style.gap = "8px";
      rowEl.style.width = "100%";
      rowEl.style.padding = "6px 0";
      rowEl.createEl("div", { cls: "sl-clip-row-title", text: row.title });
      rowEl.createEl("div", { cls: "sl-clip-row-template", text: row.siteTemplate });
    }
  }
}

/** 打开/聚焦剪藏视图（命令入口）。 */
export async function openWebclip(plugin: WebclipPluginLike): Promise<void> {
  const existing = plugin.app.workspace.getLeavesOfType(WEB_CLIP_VIEW_TYPE);
  const leaf = existing[0] ?? createClipLeaf(plugin);
  await leaf.setViewState({
    type: WEB_CLIP_VIEW_TYPE,
    active: true,
    state: { ...serializeWebclipState({ ...DEFAULT_STATE, windowDays: plugin.settings.capture.dedupeWindowDays }) },
  });
  try {
    plugin.app.workspace.setActiveLeaf(leaf, { focus: true });
  } catch {
    // 平台偶发抛错不影响视图已挂载
  }
}

/**
 * 移动端（尤其 `app.emulateMobile(true)` 之后）工作区可能还没有 tab group，
 * `getLeaf(true)` 会抛 `No tab group found`；按「新标签 → 当前 leaf → 右栏」逐级回退。
 */
function createClipLeaf(plugin: WebclipPluginLike): WorkspaceLeaf {
  const attempts: Array<() => WorkspaceLeaf | null> = [
    () => plugin.app.workspace.getLeaf("tab"),
    () => plugin.app.workspace.getLeaf(false),
    () => plugin.app.workspace.getRightLeaf(false),
    () => plugin.app.workspace.getLeaf(true),
  ];
  for (const attempt of attempts) {
    try {
      const leaf = attempt();
      if (leaf !== null) {
        return leaf;
      }
    } catch {
      // 继续下一级回退
    }
  }
  throw new Error("VW-E60: 无法创建剪藏视图 leaf（工作区没有可用 tab group）");
}

export function detachWebclip(app: App): void {
  app.workspace.detachLeavesOfType(WEB_CLIP_VIEW_TYPE);
}

export interface WebclipAttachment {
  runtime: ClipRuntime;
  detach: () => void;
}

export interface WebclipDebugApi {
  viewType: string;
  commandId: string;
  commandName: string;
  clipboardCommandId: string;
  platform: { isMobile: boolean; isPhone: boolean; isTablet: boolean; isDesktop: boolean };
  templates: readonly ClipTemplate[];
  templateIds: readonly string[];
  parse: (html: string, templateId: string, url?: string, nowIso?: string) => ClipParseResult;
  render: (model: ClipParseResult, host: HTMLElement) => HTMLElement;
  blocks: (model: ClipParseResult) => ReturnType<typeof clipBlockTexts>;
  markdown: (model: ClipParseResult) => string;
  frontmatterText: (frontmatter: Record<string, unknown>) => string;
  match: (url: string) => string;
  handleUri: (uri: string) => Promise<ClipImportResult>;
  importClipboard: () => Promise<ClipImportResult>;
  open: () => Promise<void>;
  close: () => void;
  viewState: () => WebclipViewState | null;
  runtime: () => ClipRuntime;
}

export interface ClipFlagOffRecord {
  ok: false;
  deduped: false;
  path: "";
  site_template: string;
  code: "CLIP-FLAG-OFF";
  params: Record<string, string>;
  at: string;
  count_before: number;
}

function clipCount(app: App): number {
  return app.vault.getMarkdownFiles().filter((file) => file.path.startsWith("Clips/")).length;
}

/**
 * P-61 A6：`flags.webclip=false` 时**只**注册一个拒绝深链的协议 handler。
 * 命令、视图、设置段均不注册（三处同时隐藏），handler 返回 `CLIP-FLAG-OFF` 且不写库；
 * 结果挂 `globalThis.__SL_CLIP_FLAG__` 供 CDP 证据读取（不暴露 `__SL_CLIP__` 调试面）。
 */
function attachFlagOff(plugin: WebclipPluginLike): WebclipAttachment {
  const runtime = createClipRuntime();
  // 关闭 flag 后残留的旧视图注册/leaf 要清掉：`app:reload` 是软重载，上一实例的 registerView
  // 清理不保证先于本实例执行（A6 实测仍能 setViewState 打开）；unregisterView 幂等，重复调用无害。
  try {
    (plugin.app as unknown as { viewRegistry?: { unregisterView?: (type: string) => void } }).viewRegistry?.unregisterView?.(
      WEB_CLIP_VIEW_TYPE,
    );
  } catch {
    // 老版本 Obsidian 没有 viewRegistry 入口时忽略；命令/设置段仍由 flag 门控
  }
  try {
    plugin.app.workspace.detachLeavesOfType(WEB_CLIP_VIEW_TYPE);
  } catch {
    // 没有该类型 leaf 时平台可能抛错，不影响后续
  }
  // onload 时工作区可能还没恢复 leaf（reload 先跑插件后还原布局）；layout ready 后再清一次。
  try {
    plugin.app.workspace.onLayoutReady(() => {
      try {
        plugin.app.workspace.detachLeavesOfType(WEB_CLIP_VIEW_TYPE);
      } catch {
        // layout 已销毁时忽略
      }
    });
  } catch {
    // 平台没有 onLayoutReady 时忽略
  }
  const store: { calls: number; last: ClipFlagOffRecord | null; runtime: ClipRuntime } = {
    calls: 0,
    last: null,
    runtime,
  };
  plugin.registerObsidianProtocolHandler?.(CLIP_PROTOCOL_ACTION, (params) => {
    store.calls += 1;
    store.last = {
      ok: false,
      deduped: false,
      path: "",
      site_template: DEFAULT_CLIP_TEMPLATE_ID,
      code: CLIP_FLAG_OFF,
      params: { ...params },
      at: new Date().toISOString(),
      count_before: clipCount(plugin.app),
    };
    runtime.lastError = CLIP_FLAG_OFF;
  });
  (globalThis as Record<string, unknown>)["__SL_CLIP_FLAG__"] = store;
  return {
    runtime,
    detach: () => {
      delete (globalThis as Record<string, unknown>)["__SL_CLIP_FLAG__"];
    },
  };
}

/**
 * 装配：`flags.webclip=true` 时注册视图/命令/协议入口各一次，并暴露 CDP 证据入口。
 * 关闭时只挂 flag-off 协议 handler（深链返回 `CLIP-FLAG-OFF`），命令/视图/设置段不存在。
 */
export function attachWebclip(plugin: WebclipPluginLike): WebclipAttachment | null {
  if (!plugin.settings.flags.webclip) {
    return attachFlagOff(plugin);
  }
  plugin.registerView?.(WEB_CLIP_VIEW_TYPE, (leaf) => new WebclipView(leaf, plugin));
  plugin.addCommand?.({
    id: WEB_CLIP_OPEN_COMMAND_ID,
    name: WEB_CLIP_OPEN_COMMAND_NAME,
    callback: () => {
      void openWebclip(plugin);
    },
  });
  const runtime = attachMobileImport(plugin);

  const debug: WebclipDebugApi = {
    viewType: WEB_CLIP_VIEW_TYPE,
    commandId: CLIP_COMMAND_ID,
    commandName: `Sunlight: ${CLIP_COMMAND_NAME}`,
    clipboardCommandId: CLIP_COMMAND_ID,
    platform: {
      isMobile: Platform.isMobile,
      isPhone: Platform.isPhone,
      isTablet: Platform.isTablet,
      isDesktop: Platform.isDesktop,
    },
    templates: CLIP_TEMPLATES,
    templateIds: CLIP_TEMPLATE_IDS,
    parse: (html, templateId, url, nowIso) => {
      const template = CLIP_TEMPLATES.find((item) => item.id === templateId);
      if (template === undefined) {
        throw new Error(`未知模板：${templateId}`);
      }
      return parseClip(html, template, {
        ...(url === undefined ? {} : { url }),
        ...(nowIso === undefined ? {} : { now: () => new Date(nowIso) }),
      });
    },
    render: (model, host) => renderClipView(model, host as unknown as ClipRenderHost) as unknown as HTMLElement,
    blocks: (model) => clipBlockTexts(model),
    markdown: (model) => renderClipMarkdown(model),
    frontmatterText: (frontmatter) => renderClipFrontmatter(frontmatter),
    match: (url) => matchClipSiteTemplate(url),
    handleUri: (uri) => importFromUri(plugin, uri),
    importClipboard: () => importFromClipboard(plugin),
    open: () => openWebclip(plugin),
    close: () => detachWebclip(plugin.app),
    viewState: () => {
      const leaves = plugin.app.workspace.getLeavesOfType(WEB_CLIP_VIEW_TYPE);
      const view = leaves[0]?.view;
      if (view instanceof WebclipView) {
        return view.getViewState();
      }
      return null;
    },
    runtime: () => runtime,
  };
  (globalThis as Record<string, unknown>)["__SL_CLIP__"] = debug;

  return {
    runtime,
    detach: () => {
      detachWebclip(plugin.app);
      delete (globalThis as Record<string, unknown>)["__SL_CLIP__"];
    },
  };
}
