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
import { t } from "../../core/i18n/index";

/** A3 的行高下限（px）。 */
export const FOLLOWUP_ROW_MIN_HEIGHT = 44;
/** 触控目标边长（px）：两个按钮都不小于它。 */
export const FOLLOWUP_TOUCH_TARGET = 44;
/** 窄屏断点（与 P-29 收藏库同口径，但本域自己定义，不跨域 import）。 */
export const FOLLOWUP_MOBILE_BREAKPOINT = 600;
/** 按钮组占位宽度：桌面两枚按钮 72 + 8 gap + 16 左侧间距（R2-F1 收窄，见 `FOLLOWUP_ACTION_WIDTH`）。 */
export const FOLLOWUP_BUTTON_GROUP_WIDTH = 168;
/** 桌面按钮宽度（px）：比 88 小一圈，三字文案仍不折行；窄屏不用（整行 `flex:1`）。 */
export const FOLLOWUP_ACTION_WIDTH = 72;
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

/**
 * 渲染一整份「该联系谁」列表到 `container`。
 * 返回的 `stats` 是**模型侧**计数；真实像素（行高/按钮矩形/scrollWidth）由 CDP 侧量。
 */
export function mountFollowupList(container: HTMLElement, state: FollowupListState): FollowupListStats {
  const mobile = state.mode === "mobile";
  container.addClass("sl-followup-list");
  container.setAttribute("data-mode", mobile ? "mobile" : "desktop");

  const { list } = state;
  let buttons = 0;

  if (list.empty && list.never.length === 0) {
    const empty = container.createDiv({ cls: "sl-followup-empty sl-followup-empty-panel", text: FOLLOWUP_EMPTY_TEXT });
    empty.setAttribute("data-empty", FOLLOWUP_EMPTY_CODE);
    return { rows: 0, neverRows: 0, buttons: 0, rowHeight: FOLLOWUP_ROW_MIN_HEIGHT, empty: true };
  }

  if (list.empty) {
    const empty = container.createDiv({ cls: "sl-followup-empty", text: FOLLOWUP_EMPTY_TEXT });
    empty.setAttribute("data-empty", FOLLOWUP_EMPTY_CODE);
    buttons = 0;
  }

  for (let index = 0; index < list.rows.length; index += 1) {
    const row = list.rows[index];
    const rowEl = container.createDiv({ cls: "sl-followup-item sl-followup-row" });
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

    const title = info.createDiv({ cls: "sl-followup-title" });
    // 同名不同人（A1）：身份冲突时展示名带路径，列表出现两次也分得清。
    title.setText(row.identity_display ?? row.title);

    const fields = followupRowFields(row);
    const meta = info.createDiv({ cls: "sl-followup-meta" });

    const lastContact = meta.createSpan({ cls: "sl-followup-field" });
    lastContact.setAttribute("data-field", "last-contact");
    lastContact.setText(t("features.crm.8f26f1be", { v0: fields.last_contact }));

    const cadence = meta.createSpan({ cls: "sl-followup-field" });
    cadence.setAttribute("data-field", "cadence");
    cadence.setText(fields.cadence_label);

    const overdue = meta.createSpan({ cls: "sl-followup-field sl-followup-overdue" });
    overdue.setAttribute("data-field", "overdue");
    overdue.setText(fields.overdue_label);

    // R2-F1：悬空/失效引用**不在列表显示**（2026-12-10 用户反馈：这是错误信息，不许出现在 CRM 视图）。
    // 判定仍保留在行上的 `data-dangling*`（证据可读），只是不再渲染标签与缺失引用路径。

    // 行/按钮/按钮组的布局样式在 src/ui/audit/crm-library.css（按 [data-mode] 区分窄屏与桌面）。
    const actions = rowEl.createDiv({ cls: "sl-followup-actions" });

    const contacted = actions.createEl("button", { cls: "sl-followup-action", text: FOLLOWUP_BUTTON_CONTACT });
    contacted.setAttribute("data-action", "contacted");
    contacted.setAttribute("data-path", row.path);
    contacted.setAttribute("aria-label", t("features.crm.786ead0a", { v0: row.title }));
    contacted.addEventListener("click", () => state.onContacted?.(row));
    buttons += 1;

    const notContact = actions.createEl("button", { cls: "sl-followup-action", text: FOLLOWUP_BUTTON_NOT_CONTACT });
    notContact.setAttribute("data-action", "not-contact");
    notContact.setAttribute("data-path", row.path);
    notContact.setAttribute("data-source", row.source ?? "");
    notContact.setAttribute("aria-label", t("features.crm.fefd3e38", { v0: row.source ?? t("features.crm.3276d622") }));
    notContact.addEventListener("click", () => state.onNotContact?.(row));
    buttons += 1;
  }

  if (list.never.length > 0) {
    const header = container.createDiv({ cls: "sl-followup-never-header" });
    header.setText(`${FOLLOWUP_NEVER_LABEL} · ${list.never.length}`);
    header.setAttribute("data-group", "never");
    for (const row of list.never) {
      const neverEl = container.createDiv({ cls: "sl-followup-never-item sl-followup-row" });
      neverEl.setAttribute("data-never-path", row.path);
      neverEl.setAttribute("data-cadence", String(row.cadence_days));
      neverEl.setAttribute("data-identity-id", row.identity_id ?? row.path);
      neverEl.setAttribute("data-dangling", row.dangling === true ? "true" : "false");
      neverEl.setAttribute("data-dangling-refs", (row.dangling_refs ?? []).join(","));
      neverEl.setAttribute("data-missing-link", row.missing_link === true ? "true" : "false");
      const label = neverEl.createDiv({ cls: "sl-followup-title" });
      label.setText(`${row.identity_display ?? row.title} · ${FOLLOWUP_NEVER_LABEL}`);
      const cadence = neverEl.createDiv({ cls: "sl-followup-meta" });
      // R2-F1：同样不显示悬空/失效引用（错误信息不进 CRM 视图），只留 `data-dangling*`。
      cadence.setText(t("features.crm.eaa756dd", { v0: row.cadence_days }));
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
