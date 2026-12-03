/**
 * P-39 / A5 · 日记字段行渲染（真实 DOM 面，零 `obsidian` import）。
 *
 * 生产由 `commands.ts` 的 `JournalFieldsModal extends Modal` 调 `renderJournalRows(this.contentEl, rows)`；
 * 单测/证据脚本用同一函数 + 一个最小 DOM 宿主（`createDiv/createSpan/setAttr/setText/empty`），
 * 所以「行被渲染」「行带 `data-invalid="true"`」不是只在纯函数里返回对象，而是真的产生了元素。
 *
 * 只渲染七个契约字段（C-01 §2），不建工作区视图（那是 P-40/P-41）。
 */

import type { JournalFieldKey } from "./fields";

/** Obsidian 对 `HTMLElement` 的 DOM 增强子集；真实 `HTMLElement` 结构上可直接传入。 */
export interface PanelElement {
  createEl(tag: string, options?: PanelElementOptions): PanelElement;
  createDiv(options?: PanelElementOptions): PanelElement;
  createSpan(options?: PanelElementOptions): PanelElement;
  setText(text: string): void;
  setAttr(name: string, value: string): void;
  addClass(cls: string): void;
  empty(): void;
}

export interface PanelElementOptions {
  cls?: string;
  text?: string;
  attr?: Record<string, string>;
}

export interface JournalRow {
  key: JournalFieldKey;
  label: string;
  value: string;
  invalid: boolean;
}

/** `C-01` §2 七个字段的中文行名（顺序与 `JOURNAL_REQUIRED_FIELDS` 一致）。 */
export const JOURNAL_FIELD_LABELS: Record<JournalFieldKey, string> = {
  type: "类型",
  date: "日期",
  weather: "天气",
  sleep_hours: "睡眠（小时）",
  exercise_min: "运动（分钟）",
  mood: "心情（1–5）",
  schemaVersion: "字段版本",
};

/** 值的展示口径：缺失 `—`、空串 `（空）`、数组 `N 项`（与 C-01 §1.4 三种空态一致）。 */
export function formatJournalValue(value: unknown): string {
  if (value === undefined || value === null) {
    return "—";
  }
  if (value === "") {
    return "（空）";
  }
  if (Array.isArray(value)) {
    return `${value.length} 项`;
  }
  return String(value);
}

/** 把读取结果转成行模型；`dataInvalid` 里的键标红。 */
export function buildJournalRows(
  fields: Record<JournalFieldKey, unknown>,
  dataInvalid: readonly string[],
): JournalRow[] {
  const invalid = new Set(dataInvalid);
  return (Object.keys(JOURNAL_FIELD_LABELS) as JournalFieldKey[]).map((key) => ({
    key,
    label: JOURNAL_FIELD_LABELS[key],
    value: formatJournalValue(fields[key]),
    invalid: invalid.has(key),
  }));
}

/**
 * 真的把行画进容器：每行一个 `div.sunlight-journal-row`，带 `data-field` 与
 * `data-invalid="true|false"`，行内两个 span（label / value）。返回建出来的行元素，便于测试计数。
 */
export function renderJournalRows(container: PanelElement, rows: readonly JournalRow[]): PanelElement[] {
  container.empty();
  const elements: PanelElement[] = [];
  for (const row of rows) {
    const rowEl = container.createDiv({ cls: "sunlight-journal-row" });
    rowEl.setAttr("data-field", row.key);
    rowEl.setAttr("data-invalid", row.invalid ? "true" : "false");
    if (row.invalid) {
      rowEl.addClass("is-invalid");
    }
    const labelEl = rowEl.createSpan({ cls: "sunlight-journal-label" });
    labelEl.setText(row.label);
    const valueEl = rowEl.createSpan({ cls: "sunlight-journal-value" });
    valueEl.setText(row.value);
    elements.push(rowEl);
  }
  return elements;
}

/** 越界行数（A5 断言「该行标 data-invalid」的计数来源）。 */
export function invalidRowCount(rows: readonly JournalRow[]): number {
  return rows.filter((row) => row.invalid).length;
}
