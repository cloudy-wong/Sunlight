/**
 * P-33 · F5 项目面板的窄屏单列 / 触控 / 行高实现（375×667，`min-width: 640px` 才双列）。
 *
 * 分工：`panel.ts` 负责聚合与 ItemView 生命周期；本文件只负责把一次聚合结果渲染成 DOM，
 * 并给出 A2 需要的三种可复算度量（行高 ≥56、触控 ≥44、单列/无横向溢出）。
 *
 * 为什么不用 `overflow-x: hidden` 掩盖：A2 的判据是 `scrollWidth <= clientWidth`，
 * 用裁剪把溢出藏掉等于伪造。这里用 `min-width: 0` + 省略号让内容真正收进 375px。
 */
import { Platform } from "obsidian";
import { TASK_STATUS_VALUES, isTaskStatus } from "./write-coordinator";
import type { PanelState, ProjectPanelRow } from "./panel";
import { t } from "../../core/i18n/index";

export const MOBILE_BREAKPOINT = 640;
export const MOBILE_ROW_HEIGHT = 56;
export const TOUCH_TARGET_SIZE = 44;
export const PROJECT_PANEL_CLASS = "project-panel";
export const PROJECT_PANEL_EMPTY_TEXT = t("features.projects.4dd92c49");

/** 列数：窄屏（<640）单列，宽屏双列；`Platform.isMobile` 恒单列（卡面「375px 单列」）。 */
export function panelColumnsForWidth(width: number, isMobile = false): 1 | 2 {
  if (isMobile) {
    return 1;
  }
  return Number.isFinite(width) && width > 0 && width < MOBILE_BREAKPOINT ? 1 : 2;
}

export function isMobilePanel(width: number, isMobile = Platform.isMobile): boolean {
  return panelColumnsForWidth(width, isMobile) === 1;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function shortTitle(path: string): string {
  const segments = path.replace(/\\/g, "/").split("/");
  const name = segments[segments.length - 1] ?? path;
  return name.replace(/\.md$/i, "");
}

function rowMeta(row: ProjectPanelRow): string {
  const parts = [row.priority];
  parts.push(row.due === "" ? "（无截止）" : row.due);
  if (row.codes.length > 0) {
    parts.push(row.codes.join("、"));
  }
  return parts.join(" · ");
}

/**
 * 把一次聚合渲染成面板 DOM（`doc` 由视图传入 `contentEl.ownerDocument`，弹出的第二窗口也能正确建节点）。
 * 返回的根节点带 `data-project/data-empty/data-panel-ms` 等证据属性。
 */
export function buildPanelDom(state: PanelState, doc: Document): HTMLElement {
  const model = state.model;
  const columns = panelColumnsForWidth(state.width, state.mobile);
  const root = doc.createElement("div");
  root.className = PROJECT_PANEL_CLASS;
  root.dataset["project"] = model.project;
  root.dataset["viewport"] = columns === 1 ? "mobile" : "desktop";
  root.dataset["empty"] = model.empty ? "1" : "0";
  root.dataset["panelMs"] = String(model.ms);
  root.dataset["panelTotal"] = String(model.total);
  root.dataset["projectFound"] = model.projectFound ? "1" : "0";

  // R2-V7：页面标题层（项目面板是托盘点，标题与状态条分开）
  const header = doc.createElement("div");
  header.className = "sl-view-header";
  const viewTitle = doc.createElement("h2");
  viewTitle.className = "sl-view-title";
  viewTitle.textContent = t("features.projects.1761c390");
  header.appendChild(viewTitle);
  root.appendChild(header);

  // R2-C1：视图自己持有目标——头部项目选择器，不必先打开项目笔记。
  if (state.projects !== undefined && state.projects.length > 0) {
    const picker = doc.createElement("div");
    picker.className = "project-panel-picker";
    const select = doc.createElement("select");
    select.className = "project-panel-select";
    // 用字面量写属性名：契约扫描器只认源码里的 `data-*` 字符串（dataset 驼峰不漏扫，见 issues）。
    select.setAttribute("data-project-select", "1");
    select.setAttribute("aria-label", t("core.settings.22336e6b"));
    for (const name of state.projects) {
      const option = doc.createElement("option");
      option.value = name;
      option.textContent = name;
      if (name === model.project) {
        option.selected = true;
      }
      select.appendChild(option);
    }
    select.addEventListener("change", () => {
      state.onProjectChange?.(select.value);
    });
    picker.appendChild(select);
    root.appendChild(picker);
  }

  const status = doc.createElement("div");
  status.className = "project-panel-status";
  status.dataset["panelMs"] = String(model.ms);
  status.dataset["panelTotal"] = String(model.total);
  const title = doc.createElement("span");
  title.className = "project-panel-title";
  title.textContent = model.project === "" ? t("features.projects.6a6993fb") : model.project;
  const aggregate = doc.createElement("span");
  aggregate.className = "project-panel-aggregate";
  // 人机交接 ①：顶部状态条必须能直接读到「聚合 x ms」。
  aggregate.textContent = t("features.projects.52f0f1ce", { v0: model.ms });
  const count = doc.createElement("span");
  count.className = "project-panel-count";
  count.textContent = t("features.projects.8ec2b91a", { v0: model.total });
  status.appendChild(title);
  status.appendChild(aggregate);
  status.appendChild(count);
  // P2：进度/健康度（进度%、逾期条数；status 写 data 属性供证据复算）。
  const health = doc.createElement("span");
  health.className = "project-panel-health";
  health.dataset["health"] = model.health.status;
  health.dataset["progress"] = String(model.health.progress);
  health.dataset["overdue"] = String(model.health.overdue);
  health.textContent = t("features.projects.c977e887", { v0: model.health.progress, v1: model.health.overdue });
  status.appendChild(health);
  root.appendChild(status);

  if (model.empty) {
    const empty = doc.createElement("div");
    empty.className = "project-panel-empty";
    empty.dataset["empty"] = "1";
    empty.textContent = model.emptyText;
    root.appendChild(empty);
    return root;
  }

  const groups = doc.createElement("div");
  groups.className = "project-panel-groups";
  groups.dataset["columns"] = String(columns);
  if (columns === 2) {
    groups.style.display = "grid";
    groups.style.gridTemplateColumns = "1fr 1fr";
    groups.style.gap = "var(--sl-gap-inline)";
  } else {
    groups.style.display = "block";
  }
  for (const group of model.groups) {
    const section = doc.createElement("section");
    section.className = "project-panel-group";
    section.dataset["group"] = group.key;
    const head = doc.createElement("h3");
    head.className = "project-panel-group-title";
    head.textContent = `${group.key} · ${group.count}`;
    section.appendChild(head);
    const rows = model.rows.filter((row) => row.group === group.key);
    for (const row of rows) {
      section.appendChild(buildRow(row, doc, state.onStatusChange, state.statusOptions));
    }
    groups.appendChild(section);
  }
  // 非法/带码行集中在最后一组（PRIORITY_INVALID 等不参与 P0–P3 分桶）。
  const invalidRows = model.rows.filter((row) => row.group === "INVALID");
  if (invalidRows.length > 0) {
    const section = doc.createElement("section");
    section.className = "project-panel-group project-panel-group-invalid";
    section.dataset["group"] = "INVALID";
    const head = doc.createElement("h3");
    head.className = "project-panel-group-title";
    head.textContent = `INVALID · ${invalidRows.length}`;
    section.appendChild(head);
    for (const row of invalidRows) {
      section.appendChild(buildRow(row, doc, state.onStatusChange, state.statusOptions));
    }
    groups.appendChild(section);
  }
  root.appendChild(groups);
  return root;
}

function buildRow(
  row: ProjectPanelRow,
  doc: Document,
  onStatusChange: PanelState["onStatusChange"],
  statusOptions?: PanelState["statusOptions"],
): HTMLElement {
  const el = doc.createElement("div");
  el.className = "project-panel-row";
  if (row.invalid) {
    el.classList.add("is-invalid");
  }
  el.dataset["path"] = row.path;
  el.dataset["status"] = row.status;
  el.dataset["priority"] = row.priority;
  el.style.minHeight = `${MOBILE_ROW_HEIGHT}px`;

  const main = doc.createElement("div");
  main.className = "project-panel-row-main";
  const title = doc.createElement("span");
  title.className = "project-panel-row-title";
  title.textContent = shortTitle(row.path);
  title.title = row.path;
  const meta = doc.createElement("span");
  meta.className = "project-panel-row-meta";
  meta.textContent = rowMeta(row);
  main.appendChild(title);
  if (row.description !== "") {
    const desc = doc.createElement("span");
    desc.className = "project-panel-row-desc";
    desc.textContent = row.description;
    main.appendChild(desc);
  }
  main.appendChild(meta);

  const select = doc.createElement("select");
  select.className = "touch-target project-panel-status-select";
  select.dataset["path"] = row.path;
  select.setAttribute("aria-label", t("features.projects.row-status-aria", { v0: shortTitle(row.path) }));
  select.style.minWidth = `${TOUCH_TARGET_SIZE}px`;
  select.style.minHeight = `${TOUCH_TARGET_SIZE}px`;
  const options =
    statusOptions !== undefined && statusOptions.length > 0
      ? [...statusOptions]
      : TASK_STATUS_VALUES.map((status) => ({ value: status, label: status }));
  if (row.status !== "" && !options.some((item) => item.value === row.status)) {
    options.push({ value: row.status, label: row.status });
  }
  for (const entry of options) {
    const option = doc.createElement("option");
    option.value = entry.value;
    option.textContent = entry.label;
    select.appendChild(option);
  }
  select.value = isTaskStatus(row.status) ? row.status : row.status !== "" ? row.status : (options[0]?.value ?? "");
  select.addEventListener("change", () => {
    onStatusChange?.(row.path, select.value);
  });

  el.appendChild(main);
  el.appendChild(select);
  return el;
}

export interface PanelTouchAudit {
  total: number;
  undersized: number;
  minWidth: number;
  minHeight: number;
  failures: Array<{ className: string; width: number; height: number }>;
}

/** A2：面板内所有 `.touch-target` 的可见尺寸（不含平台 view-header 的按钮）。 */
export function measureTouchTargets(root: HTMLElement): PanelTouchAudit {
  const elements = Array.from(root.querySelectorAll<HTMLElement>(".touch-target"));
  const failures: PanelTouchAudit["failures"] = [];
  let minWidth = Number.POSITIVE_INFINITY;
  let minHeight = Number.POSITIVE_INFINITY;
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    minWidth = Math.min(minWidth, rect.width);
    minHeight = Math.min(minHeight, rect.height);
    if (rect.width + 0.5 < TOUCH_TARGET_SIZE || rect.height + 0.5 < TOUCH_TARGET_SIZE) {
      failures.push({
        className: element.className,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      });
    }
  }
  return {
    total: elements.length,
    undersized: failures.length,
    minWidth: elements.length === 0 ? 0 : Math.round(minWidth * 100) / 100,
    minHeight: elements.length === 0 ? 0 : Math.round(minHeight * 100) / 100,
    failures: failures.slice(0, 20),
  };
}

export interface PanelLayoutAudit {
  rows: number;
  minRowHeight: number;
  maxRowHeight: number;
  columnLefts: number[];
  singleColumn: boolean;
  rowOverflow: number;
  rootScrollWidth: number;
  rootClientWidth: number;
  rootOverflowPx: number;
}

/** A2：行高 ≥56、列数（行左坐标去重）、面板自身横向溢出。 */
export function measurePanelLayout(root: HTMLElement): PanelLayoutAudit {
  const rows = Array.from(root.querySelectorAll<HTMLElement>(".project-panel-row"));
  let minRowHeight = Number.POSITIVE_INFINITY;
  let maxRowHeight = 0;
  const columnLefts = new Set<number>();
  let rowOverflow = 0;
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    minRowHeight = Math.min(minRowHeight, rect.height);
    maxRowHeight = Math.max(maxRowHeight, rect.height);
    columnLefts.add(Math.round(rect.left));
    rowOverflow = Math.max(rowOverflow, row.scrollWidth - row.clientWidth);
  }
  return {
    rows: rows.length,
    minRowHeight: rows.length === 0 ? 0 : Math.round(minRowHeight * 100) / 100,
    maxRowHeight: Math.round(maxRowHeight * 100) / 100,
    columnLefts: [...columnLefts].sort((left, right) => left - right),
    singleColumn: columnLefts.size <= 1,
    rowOverflow,
    rootScrollWidth: root.scrollWidth,
    rootClientWidth: root.clientWidth,
    rootOverflowPx: root.scrollWidth - root.clientWidth,
  };
}

/** A2 的 body 判据：`document.body.scrollWidth <= document.body.clientWidth`。 */
export function bodyOverflowPx(doc: Document): {
  bodyScrollWidth: number;
  bodyClientWidth: number;
  overflowPx: number;
  htmlOverflowPx: number;
} {
  const body = doc.body;
  const html = doc.documentElement;
  return {
    bodyScrollWidth: body.scrollWidth,
    bodyClientWidth: body.clientWidth,
    overflowPx: Math.max(0, body.scrollWidth - body.clientWidth),
    htmlOverflowPx: Math.max(0, html.scrollWidth - html.clientWidth),
  };
}

/** 稳定文案：空态必须逐字等于「这个项目还没有任务」。 */
export function emptyPanelText(): string {
  return PROJECT_PANEL_EMPTY_TEXT;
}

/** 证据/单测用：行高常量与卡面阈值一致。 */
export function rowHeightOf(): number {
  return MOBILE_ROW_HEIGHT;
}

/** 证据/单测用：触控常量与卡面阈值一致。 */
export function touchTargetOf(): number {
  return TOUCH_TARGET_SIZE;
}

/** 证据/单测用：不可达路径的防护（`textOf` 只服务内部）。 */
export function panelTextOf(value: unknown): string {
  return textOf(value);
}
