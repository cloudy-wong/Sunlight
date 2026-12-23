/**
 * Sunlight Bases 视图（P-14 动作 3 / C-02、C-05 §5）。
 *
 * 平台把自定义 Bases 视图挂在“Base 文件 leaf”的 `controller.view` 上（不是 `leaf.view`）：
 * - `leaf.view` 是平台内置的 bases ItemView（`getViewType() === "bases"`）；
 * - 本类实例由 `registerBasesView(..., { factory })` 的 factory 创建，`BasesView` 的 `config/data` 由平台注入。
 * `onDataUpdated` 只做投影（列、单元格、列宽），过滤/排序/limit 全由平台完成，**不重算、不调用 evaluate**。
 */
import {
  BasesView,
  type BasesEntry,
  type BasesPropertyId,
  type BasesViewRegistration,
  type QueryController,
  type TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { rebaseBaseWrite, type BaseSort } from "./query-block";
import { vaultBaseStore } from "./query-block-live";
import { t } from "../../core/i18n/index";

export const SUNLIGHT_BASES_VIEW_TYPE = "sunlight-bases";
export const SUNLIGHT_BASES_VIEW_NAME = t("features.bases-query.2259f71e");

/** 从 controller 里取当前 `.base` 文件（平台的 QueryController 类型未公开该字段）。 */
function currentBaseFile(controller: QueryController): TFile | null {
  const holder = controller as unknown as { query?: { file?: TFile } };
  const file = holder.query?.file;
  return file === undefined ? null : file;
}

function valueText(entry: BasesEntry, propertyId: BasesPropertyId): string {
  try {
    const value = entry.getValue(propertyId);
    return value === null ? "" : value.toString();
  } catch {
    return "";
  }
}

/** 列宽：只按当前数据的最长文本算一次，不重算过滤（A2 的「只做投影与列宽」）。 */
function columnWidths(order: readonly BasesPropertyId[], rows: readonly BasesEntry[]): Map<string, number> {
  const widths = new Map<string, number>();
  for (const propertyId of order) {
    let max = propertyId.length;
    for (const entry of rows) {
      const length = valueText(entry, propertyId).length;
      if (length > max) {
        max = length;
      }
    }
    widths.set(propertyId, Math.min(320, Math.max(64, max * 8 + 24)));
  }
  return widths;
}

export class SunlightBasesView extends BasesView {
  override type = SUNLIGHT_BASES_VIEW_TYPE;
  /** BasesView 的容器由 factory 传入；DOM 重建走 containerEl，不直接改父节点（D8-02）。 */
  readonly containerEl: HTMLElement;
  readonly controllerRef: QueryController;
  updates = 0;
  lastRowCount = 0;
  private readonly widthsByProperty = new Map<string, number>();

  constructor(controller: QueryController, containerEl: HTMLElement) {
    super(controller);
    this.controllerRef = controller;
    this.containerEl = containerEl;
  }

  /** 平台不会调用；留作「视图类型自述」，与本卡接口契约逐字一致。 */
  getViewType(): string {
    return SUNLIGHT_BASES_VIEW_TYPE;
  }

  override onDataUpdated(): void {
    this.updates += 1;
    this.render();
  }

  /**
   * A6 的「改排序」入口（P-19 补的最小接线）：本视图的排序键取 `config.getSort()`，
   * 落盘走 `rebaseBaseWrite`（写前 stat 比 mtime、只合并本次视图键），不整段覆盖 `.base`。
   * 单测替身没有 `createEl`，此时不渲染按钮（生产 DOM 有）。
   */
  private renderSortControl(): void {
    const container = this.containerEl as unknown as { createEl?: unknown };
    if (typeof container.createEl !== "function") {
      return;
    }
    const bar = this.containerEl.createDiv({ cls: "sl-bases-toolbar" });
    const button = bar.createEl("button", { cls: "sl-bases-sort", text: t("features.bases-query.7438f7e0") });
    button.dataset.action = "bases-change-sort";
    button.dataset.view = this.config?.name ?? "";
    button.addEventListener("click", () => {
      const file = currentBaseFile(this.controllerRef);
      if (file !== null) {
        void this.changeSort(file);
      }
    });
  }

  /** 把本视图的排序方向翻转后写回 `.base`；结果落 `__SL_BASE_REBASE__` 供证据读取。 */
  async changeSort(file: TFile): Promise<void> {
    const name = this.config?.name ?? "";
    const current = typeof this.config?.getSort === "function" ? this.config.getSort() : [];
    const head = current[0];
    const next: BaseSort[] =
      head === undefined
        ? [{ property: "priority", direction: "DESC" }]
        : [{ property: head.property, direction: head.direction === "DESC" ? "ASC" : "DESC" }];
    const queue = ((window as unknown as Record<string, unknown>).__SL_BASE_REBASE__ ?? []) as Array<Record<string, unknown>>;
    try {
      const result = await rebaseBaseWrite(vaultBaseStore(this.app, file.path), file.path, [{ name, sort: next }]);
      queue.push({ at: Date.now(), path: file.path, name, next, ...result });
      (window as unknown as Record<string, unknown>).__SL_BASE_REBASE__ = queue;
      const bar = this.containerEl.querySelector(".sl-bases-toolbar");
      const banner = bar === null ? null : bar.createDiv({ cls: "sl-bases-sort-result" });
      banner?.setText(t("features.bases-query.aa60197f", { v0: next[0]?.property, v1: next[0]?.direction, v2: result.lost }));
    } catch (error) {
      queue.push({ at: Date.now(), path: file.path, name, next, ok: false, error: String(error) });
      (window as unknown as Record<string, unknown>).__SL_BASE_REBASE__ = queue;
    }
  }

  override onunload(): void {
    this.containerEl.empty();
  }

  private render(): void {
    if (this.containerEl === undefined) {
      return;
    }
    this.containerEl.empty();
    const order = this.config !== undefined && typeof this.config.getOrder === "function" ? this.config.getOrder() : [];
    const rows = this.data !== undefined && Array.isArray(this.data.data) ? this.data.data : [];
    this.lastRowCount = rows.length;
    for (const [propertyId, width] of columnWidths(order, rows)) {
      this.widthsByProperty.set(propertyId, width);
    }

    const table = this.containerEl.createDiv({ cls: "sl-bases-table" });
    const header = table.createDiv({ cls: "sl-bases-row sl-bases-head" });
    for (const propertyId of order) {
      const cell = header.createDiv({ cls: "sl-bases-cell" });
      cell.setText(this.config.getDisplayName(propertyId));
      cell.setCssProps({ "--sl-col-width": `${this.widthsByProperty.get(propertyId) ?? 160}px` });
    }
    for (const entry of rows) {
      const row = table.createDiv({ cls: "sl-bases-row" });
      row.dataset.row = "1";
      row.dataset.path = entry.file.path;
      for (const propertyId of order) {
        const cell = row.createDiv({ cls: "sl-bases-cell" });
        cell.setText(valueText(entry, propertyId));
        cell.setCssProps({ "--sl-col-width": `${this.widthsByProperty.get(propertyId) ?? 160}px` });
      }
    }
    const file = currentBaseFile(this.controllerRef);
    this.renderSortControl();
    (window as unknown as Record<string, unknown>).__SL_BASES_STATS__ = {
      viewId: SUNLIGHT_BASES_VIEW_TYPE,
      path: file === null ? null : file.path,
      updates: this.updates,
      rows: this.lastRowCount,
      columns: order.length,
      domRows: table.querySelectorAll("[data-row]").length,
    };
  }
}

export interface BasesViewHost {
  registerBasesView(viewId: string, registration: BasesViewRegistration): boolean;
}

/** 平台有 `registerBasesView` 才注册；返回 false 表示该版本没有该 API（走降级路径）。 */
export function registerSunlightBasesView(host: BasesViewHost): boolean {
  if (typeof host.registerBasesView !== "function") {
    return false;
  }
  try {
    return host.registerBasesView(SUNLIGHT_BASES_VIEW_TYPE, {
      name: SUNLIGHT_BASES_VIEW_NAME,
      icon: "table",
      factory: (controller, containerEl) => new SunlightBasesView(controller, containerEl),
    });
  } catch (error) {
    console.warn("[sunlight] registerBasesView 失败", error);
    return false;
  }
}

/** `.base` 打开时平台创建的 leaf 类型固定为 `bases`。 */
export const BASES_LEAF_VIEW_TYPE = "bases";

/** C-02 §2.6：卸载时关闭本插件的 .base leaf；可选按路径过滤。 */
export function detachBasesLeaves(app: { workspace: { getLeavesOfType(type: string): WorkspaceLeaf[] } }, path?: string): number {
  const leaves = app.workspace.getLeavesOfType(BASES_LEAF_VIEW_TYPE).filter((leaf) => {
    if (path === undefined) {
      return true;
    }
    const state = leaf.getViewState() as { state?: { file?: string } };
    return state.state?.file === path;
  });
  for (const leaf of leaves) {
    leaf.detach();
  }
  return leaves.length;
}
