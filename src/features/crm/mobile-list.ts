/**
 * P-68 · 「该联系谁」列表 DOM（窄屏单列 + 桌面同源），按钮触控区 ≥44px、不换行不溢出。
 *
 * 卡面 A3：375×812 下列表项行高 ≥44px、两个操作按钮不换行不溢出、`body.scrollWidth ≤ clientWidth`。
 * 实现要点（对应失败模式③「375px 按钮溢出 → 按钮固定宽」）：
 *  - 行 = `display:flex; flex-wrap:nowrap; min-width:0`，信息块 `flex:1 1 0; min-width:0`；
 *  - 按钮组 `flex:0 0 132px`（两枚按钮各 `flex:1 1 0` + `min-width/min-height:44px`），
 *    文字 `white-space:nowrap`、`box-sizing:border-box`，横向永不换行；
 *  - 行高下限 44px，超长标题单行省略（`overflow:hidden; text-overflow:ellipsis`）。
 *
 * 只读列表模型 + 回调，不写库（写库在 `actions.ts`）；DOM 一律 `createDiv/createEl`（禁 innerHTML）。
 */
import { FOLLOWUP_EMPTY_TEXT, FOLLOWUP_NEVER_LABEL, followupRowFields, type FollowupList, type FollowupRow } from "./followup";
import { DANGLING_LABEL, DANGLING_LIST_LIMIT } from "./dangling";
import { t } from "../../core/i18n/index";

/** A3 的行高下限（px）。 */
export const FOLLOWUP_ROW_MIN_HEIGHT = 44;
/** 触控目标边长（px）：两个按钮都不小于它。 */
export const FOLLOWUP_TOUCH_TARGET = 44;
/** 窄屏断点（与 P-29 收藏库同口径，但本域自己定义，不跨域 import）。 */
export const FOLLOWUP_MOBILE_BREAKPOINT = 600;
/** 按钮组占位宽度：两枚 `flex:1` 按钮 + 6px gap（375px 下信息区仍有 ≥200px）。 */
export const FOLLOWUP_BUTTON_GROUP_WIDTH = 132;
/** 两个按钮的文案（卡面逐字）。 */
export const FOLLOWUP_BUTTON_CONTACT = t("features.crm.6f0de14f");
export const FOLLOWUP_BUTTON_NOT_CONTACT = t("features.crm.0ec8de36");
/** 空态码（证据用）。 */
export const FOLLOWUP_EMPTY_CODE = "ALL_CONTACTED";
export const FOLLOWUP_EMPTY_NEVER_CODE = "NO_CLIENTS";

export interface FollowupListState {
  readonly list: FollowupList;
  readonly mode?: "desktop" | "mobile";
  readonly onContacted?: (row: FollowupRow) => void;
  readonly onNotContact?: (row: FollowupRow) => void;
}

export interface FollowupListStats {
  readonly rows: number;
  readonly neverRows: number;
  readonly buttons: number;
  readonly rowHeight: number;
  readonly empty: boolean;
}

/** 窄屏判定：真机 `isMobile` 一律窄屏；桌面按容器宽 ≤600px（CDP 375 走这条）。 */
export function isNarrowFollowupViewport(width: number, isMobile = false): boolean {
  return isMobile || (Number.isFinite(width) && width > 0 && width <= FOLLOWUP_MOBILE_BREAKPOINT);
}

function applyRowChrome(el: HTMLElement, mobile: boolean): void {
  el.addClass("sl-followup-row");
  el.style.display = "flex";
  // 窄屏：标题/三字段/按钮分三行铺满宽度（按钮不换行、不出界）；桌面：单行 + 右侧按钮组。
  el.style.flexDirection = mobile ? "column" : "row";
  el.style.flexWrap = "nowrap";
  el.style.alignItems = mobile ? "stretch" : "center";
  el.style.gap = "8px";
  el.style.width = "100%";
  el.style.maxWidth = "100%";
  el.style.minWidth = "0";
  // 列方向 flex 容器里默认 flex-shrink:1 会把三行内容压回 44px（实测），行必须不缩。
  el.style.flex = "0 0 auto";
  el.style.boxSizing = "border-box";
  el.style.padding = mobile ? "6px 0" : "6px 0";
  el.style.minHeight = `${FOLLOWUP_ROW_MIN_HEIGHT}px`;
  el.style.overflow = "hidden";
}

function applyButtonChrome(button: HTMLElement): void {
  button.style.flex = "1 1 0";
  button.style.minWidth = `${FOLLOWUP_TOUCH_TARGET}px`;
  button.style.minHeight = `${FOLLOWUP_TOUCH_TARGET}px`;
  button.style.padding = "0 6px";
  button.style.boxSizing = "border-box";
  button.style.whiteSpace = "nowrap";
  button.style.overflow = "hidden";
  button.style.textOverflow = "clip";
  button.style.fontSize = "12px";
}

/**
 * 渲染一整份「该联系谁」列表到 `container`。
 * 返回的 `stats` 是**模型侧**计数；真实像素（行高/按钮矩形/scrollWidth）由 CDP 侧量。
 */
export function mountFollowupList(container: HTMLElement, state: FollowupListState): FollowupListStats {
  const mobile = state.mode === "mobile";
  container.addClass("sl-followup-list");
  container.setAttribute("data-mode", mobile ? "mobile" : "desktop");
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.width = "100%";
  container.style.maxWidth = "100%";
  container.style.minWidth = "0";
  container.style.boxSizing = "border-box";

  const { list } = state;
  let buttons = 0;

  if (list.empty && list.never.length === 0) {
    const empty = container.createDiv({ cls: "sl-followup-empty", text: FOLLOWUP_EMPTY_TEXT });
    empty.setAttribute("data-empty", FOLLOWUP_EMPTY_CODE);
    empty.style.padding = "16px 8px";
    empty.style.textAlign = "center";
    return { rows: 0, neverRows: 0, buttons: 0, rowHeight: FOLLOWUP_ROW_MIN_HEIGHT, empty: true };
  }

  if (list.empty) {
    const empty = container.createDiv({ cls: "sl-followup-empty", text: FOLLOWUP_EMPTY_TEXT });
    empty.setAttribute("data-empty", FOLLOWUP_EMPTY_CODE);
    empty.style.padding = "8px";
    empty.style.textAlign = "center";
    buttons = 0;
  }

  for (let index = 0; index < list.rows.length; index += 1) {
    const row = list.rows[index] as FollowupRow;
    const rowEl = container.createDiv({ cls: "sl-followup-item" });
    applyRowChrome(rowEl, mobile);
    rowEl.setAttribute("data-row", String(index + 1));
    rowEl.setAttribute("data-path", row.path);
    rowEl.setAttribute("data-last-contact", row.last_contact);
    rowEl.setAttribute("data-cadence", String(row.cadence_days));
    rowEl.setAttribute("data-overdue", String(row.overdue));
    rowEl.setAttribute("data-due-date", row.due_date);
    rowEl.setAttribute("data-source", row.source ?? "");
    rowEl.setAttribute("data-last-contact-source", row.last_contact_source);
    rowEl.setAttribute("data-evidence-days", String(row.evidence_days));
    // P-69：身份主键（路径）+ 悬空标记（只标记，不删行）。
    rowEl.setAttribute("data-identity-id", row.identity_id ?? row.path);
    rowEl.setAttribute("data-dangling", row.dangling === true ? "true" : "false");
    rowEl.setAttribute("data-dangling-refs", (row.dangling_refs ?? []).join(","));
    rowEl.setAttribute("data-dangling-total", String(row.dangling_total ?? 0));

    const info = rowEl.createDiv({ cls: "sl-followup-info" });
    info.style.flex = mobile ? "1 1 auto" : "1 1 0";
    info.style.width = mobile ? "100%" : "";
    info.style.minWidth = "0";
    info.style.overflow = "hidden";
    info.style.display = "flex";
    info.style.flexDirection = "column";
    info.style.gap = "2px";

    const title = info.createDiv({ cls: "sl-followup-title" });
    // 同名不同人（A1）：身份冲突时展示名带路径，列表出现两次也分得清。
    title.setText(row.identity_display ?? row.title);
    title.style.overflow = "hidden";
    title.style.textOverflow = "ellipsis";
    title.style.whiteSpace = "nowrap";

    const fields = followupRowFields(row);
    const meta = info.createDiv({ cls: "sl-followup-meta" });
    meta.style.display = "flex";
    meta.style.flexWrap = "nowrap";
    meta.style.gap = "8px";
    meta.style.minWidth = "0";
    meta.style.fontSize = "12px";
    meta.style.overflow = "hidden";

    const lastContact = meta.createEl("span", { cls: "sl-followup-field" });
    lastContact.setAttribute("data-field", "last-contact");
    lastContact.setText(t("features.crm.8f26f1be", { v0: fields.last_contact }));
    lastContact.style.whiteSpace = "nowrap";

    const cadence = meta.createEl("span", { cls: "sl-followup-field" });
    cadence.setAttribute("data-field", "cadence");
    cadence.setText(fields.cadence_label);
    cadence.style.whiteSpace = "nowrap";

    const overdue = meta.createEl("span", { cls: "sl-followup-field sl-followup-overdue" });
    overdue.setAttribute("data-field", "overdue");
    overdue.setText(fields.overdue_label);
    overdue.style.whiteSpace = "nowrap";
    overdue.style.color = "var(--sl-color-danger, #d33)";

    // P-69（A2/A5）：悬空引用只标记，不删行、不清字段；列表只列前 5 条 + 计数（边界表第 5 行）。
    if (row.dangling === true) {
      const dangling = meta.createEl("span", { cls: "sl-followup-field sl-followup-dangling" });
      dangling.setAttribute("data-field", "dangling");
      dangling.setText(row.dangling_label !== undefined && row.dangling_label !== "" ? row.dangling_label : DANGLING_LABEL);
      dangling.style.whiteSpace = "nowrap";
      dangling.style.color = "var(--sl-color-warn, #b45309)";
      const refs = (row.dangling_refs ?? []).slice(0, DANGLING_LIST_LIMIT);
      const total = row.dangling_total ?? (row.dangling_refs ?? []).length;
      const refLine = info.createDiv({ cls: "sl-followup-dangling-refs" });
      refLine.setAttribute("data-dangling-shown", String(refs.length));
      refLine.setAttribute("data-dangling-total", String(total));
      refLine.setText(`${refs.join("、")}${total > refs.length ? t("features.crm.612e5e59", { v0: total }) : ""}`);
      refLine.style.fontSize = "12px";
      refLine.style.color = "var(--sl-color-warn, #b45309)";
      refLine.style.overflow = "hidden";
      refLine.style.textOverflow = "ellipsis";
      refLine.style.whiteSpace = "nowrap";
    }

    const actions = rowEl.createDiv({ cls: "sl-followup-actions" });
    actions.style.display = "flex";
    actions.style.flexWrap = "nowrap";
    actions.style.flex = mobile ? "0 0 auto" : `0 0 ${FOLLOWUP_BUTTON_GROUP_WIDTH}px`;
    actions.style.width = mobile ? "100%" : "";
    actions.style.gap = "6px";
    actions.style.minWidth = "0";

    const contacted = actions.createEl("button", { cls: "sl-followup-action", text: FOLLOWUP_BUTTON_CONTACT });
    contacted.setAttribute("data-action", "contacted");
    contacted.setAttribute("data-path", row.path);
    contacted.setAttribute("aria-label", t("features.crm.786ead0a", { v0: row.title }));
    applyButtonChrome(contacted);
    contacted.addEventListener("click", () => state.onContacted?.(row));
    buttons += 1;

    const notContact = actions.createEl("button", { cls: "sl-followup-action", text: FOLLOWUP_BUTTON_NOT_CONTACT });
    notContact.setAttribute("data-action", "not-contact");
    notContact.setAttribute("data-path", row.path);
    notContact.setAttribute("data-source", row.source ?? "");
    notContact.setAttribute("aria-label", t("features.crm.fefd3e38", { v0: row.source ?? t("features.crm.3276d622") }));
    applyButtonChrome(notContact);
    notContact.addEventListener("click", () => state.onNotContact?.(row));
    buttons += 1;
  }

  if (list.never.length > 0) {
    const header = container.createDiv({ cls: "sl-followup-never-header" });
    header.setText(`${FOLLOWUP_NEVER_LABEL} · ${list.never.length}`);
    header.setAttribute("data-group", "never");
    header.style.padding = "8px 0 4px";
    header.style.fontWeight = "600";
    for (const row of list.never) {
      const neverEl = container.createDiv({ cls: "sl-followup-never-item" });
      applyRowChrome(neverEl, mobile);
      neverEl.setAttribute("data-never-path", row.path);
      neverEl.setAttribute("data-cadence", String(row.cadence_days));
      neverEl.setAttribute("data-identity-id", row.identity_id ?? row.path);
      neverEl.setAttribute("data-dangling", row.dangling === true ? "true" : "false");
      neverEl.setAttribute("data-dangling-refs", (row.dangling_refs ?? []).join(","));
      neverEl.setAttribute("data-missing-link", row.missing_link === true ? "true" : "false");
      const label = neverEl.createDiv({ cls: "sl-followup-title" });
      label.setText(`${row.identity_display ?? row.title} · ${FOLLOWUP_NEVER_LABEL}`);
      label.style.overflow = "hidden";
      label.style.textOverflow = "ellipsis";
      label.style.whiteSpace = "nowrap";
      const cadence = neverEl.createDiv({ cls: "sl-followup-meta" });
      cadence.setText(row.dangling === true && row.dangling_label !== undefined && row.dangling_label !== "" ? t("features.crm.00492465", { v0: row.cadence_days, v1: row.dangling_label }) : t("features.crm.eaa756dd", { v0: row.cadence_days }));
      cadence.style.whiteSpace = "nowrap";
      cadence.style.fontSize = "12px";
    }
  }

  return {
    rows: list.rows.length,
    neverRows: list.never.length,
    buttons,
    rowHeight: FOLLOWUP_ROW_MIN_HEIGHT,
    empty: list.empty,
  };
}
