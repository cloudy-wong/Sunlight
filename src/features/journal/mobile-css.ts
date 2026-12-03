/**
 * P-41 / F4/L7 · 窄屏（≤480px）日记正文的触控行高与横向溢出守卫（A2）。
 *
 * 口径（卡面 A2 / 失败模式④ / 人机交接③）：
 *  - 375px 视口下 `document.body.scrollWidth − clientWidth ≤ 0`；
 *  - 日记正文的行高 ≥ 44px（可点）；
 *  - 只在「活动文件位于日记目录」时给 `body` 加 `sl-journal-note`，样式规则全部锁在
 *    `@media (max-width: 480px)` 内（`src/styles.css`），桌面端与其它笔记零影响；
 *  - 失效安全：拿不到活动文件时移除类，不抛异常。
 *
 * 本文件只做 DOM 类切换（不写库、不读文件）；样式在 `src/styles.css`。
 */

import type { App, EventRef } from "obsidian";
import type { SunlightSettings } from "../../core/settings/schema";
import { normalizedJournalFolder } from "./journal-ops";

/** 窄屏日记正文的宿主：主插件（app + register/registerEvent）与单测假宿主都可实现。 */
export interface JournalMobileHost {
  app: App;
  settings: Pick<SunlightSettings, "journal">;
  register(callback: () => void): void;
  registerEvent(event: EventRef): void;
}

/** 挂在 `document.body` 上的类名（`src/styles.css` 的 `body.sl-journal-note` 规则读它）。 */
export const JOURNAL_NOTE_BODY_CLASS = "sl-journal-note";

function isJournalNote(path: string, folder: string): boolean {
  const normalizedFolder = normalizedJournalFolder({ journal: { folder, dateFormat: "YYYY-MM-DD" } });
  if (normalizedFolder === "") {
    return false;
  }
  const prefix = `${normalizedFolder}/`;
  return path.startsWith(prefix) && path.endsWith(".md");
}

/**
 * `attachJournalMobileCss(plugin)`：订阅活动叶变化，按「是否日记」切 `body` 类。
 *
 * 返回当前是否加类（证据/单测可直接断言）；`detach` 时由 `plugin.register` 注册的回调清类。
 */
export function attachJournalMobileCss(host: JournalMobileHost): () => boolean {
  const doc = host.app.workspace.containerEl.ownerDocument;
  const folder = normalizedJournalFolder(host.settings);
  const update = (): boolean => {
    const path = host.app.workspace.getActiveFile()?.path ?? "";
    const active = path !== "" && isJournalNote(path, folder);
    doc.body.classList.toggle(JOURNAL_NOTE_BODY_CLASS, active);
    return active;
  };
  host.registerEvent(host.app.workspace.on("active-leaf-change", () => update()));
  host.registerEvent(host.app.workspace.on("file-open", () => update()));
  host.register(() => doc.body.classList.remove(JOURNAL_NOTE_BODY_CLASS));
  update();
  return update;
}
