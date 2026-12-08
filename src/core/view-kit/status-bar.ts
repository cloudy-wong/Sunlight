// Sunlight · 状态栏项（A6：禁用插件后 .sl-status 必须为 0）
import type { Plugin } from "obsidian";
import { t } from "../i18n/index";

export interface StatusBarHost {
  settings: { flags: Record<string, boolean> };
}

/** 1 个状态栏项：注册在 plugin 上，onunload 由 main.ts 调 remove()。 */
export function createStatusBar(plugin: Plugin, host: StatusBarHost): HTMLElement {
  const el = plugin.addStatusBarItem();
  el.addClass("sl-status");
  el.setAttr("aria-label", t("core.view-kit.bf7a6a33"));
  updateStatusBar(el, host);
  return el;
}

export function updateStatusBar(el: HTMLElement, host: StatusBarHost): void {
  const enabled = Object.values(host.settings.flags).filter(Boolean).length;
  el.setText(t("core.view-kit.9e06ce4d", { v0: enabled }));
}

/**
 * P-39：把一条**单行**提示写进同一个状态栏项（复用 `.sl-status`，不新建第二项）。
 * 换行一律压成空格，保证「状态栏恰好 1 行」；下一次 `updateStatusBar` 会覆盖回域计数。
 */
export function setStatusBarMessage(el: HTMLElement, message: string): void {
  el.setText(message.replace(/\s*[\r\n]+\s*/g, " "));
}
