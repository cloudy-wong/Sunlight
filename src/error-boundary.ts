import { t } from "./core/i18n/index";
// Sunlight · 视图渲染错误边界（卡 P-09 动作 4；错误码表 SL-VIEW-001）
// 约定：宿主函数抛错（Error 或字符串）→ 视图区显示错误码 +「重试」按钮，不白屏、不吞错；
// `.sl-workbench` 外壳在 contentEl 之外创建，故错误面板不会把外壳清掉。
export const VIEW_ERROR_CODE = "SL-VIEW-001";

export interface ErrorBoundaryView {
  contentEl: HTMLElement;
}

/**
 * 在 view.contentEl 内执行 fn；捕获任何抛出物并渲染错误面板。
 * 捕获到字符串抛出时，detail 记 String(e)，错误码仍为 SL-VIEW-001。
 */
export function renderSafe(view: ErrorBoundaryView, fn: () => void): void {
  try {
    view.contentEl.empty();
    fn();
  } catch (error) {
    // 只记 1 条 console.error：A4 的「控制台 error 行数=1」按此计数。
    console.error(`[sunlight] ${VIEW_ERROR_CODE} 视图渲染失败`, error);
    view.contentEl.empty();
    const panel = view.contentEl.createDiv({ cls: "sl-error-boundary" });
    panel.setAttr("role", "alert");
    panel.createDiv({ cls: "sl-error-code", text: VIEW_ERROR_CODE });
    panel.createEl("p", { cls: "sl-error-message", text: t("error-boundary.a40bb8dd") });
    panel.createEl("pre", { cls: "sl-error-detail", text: String(error) });
    const retry = panel.createEl("button", { cls: "sl-retry", text: t("error-boundary.e2d53a6d") });
    retry.addEventListener("click", () => {
      if (!view.contentEl.isConnected) {
        return;
      }
      renderSafe(view, fn);
    });
  }
}
