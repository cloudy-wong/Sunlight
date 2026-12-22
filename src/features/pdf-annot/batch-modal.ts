/**
 * P1-pdf-batch（completeness 2026-12-05）· 批量文献笔记的确认面板。
 * 只负责「dry-run 预览 → 执行/取消」；业务在 `batch-command.ts`。
 */
import { Modal, type App } from "obsidian";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";
import type { ApplyResult } from "./batch-notes";
import { previewText } from "./batch-command";

export class BatchNotesConfirmModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly preview: ApplyResult,
    private readonly onChoice: (confirmed: boolean) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.pdf-annot.229862f5"));
    applyModalA11y(this);
    this.contentEl.createEl("p", { text: previewText(this.preview) });
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { cls: "mod-cta", text: t("features.pdf-annot.28febba2") }).addEventListener("click", () => {
      this.finish(true);
    });
    row.createEl("button", { text: t("features.pdf-annot.4d0b4688") }).addEventListener("click", () => {
      this.finish(false);
    });
  }

  override onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.onChoice(false);
    }
    this.contentEl.empty();
  }

  private finish(confirmed: boolean): void {
    if (!this.settled) {
      this.settled = true;
      this.onChoice(confirmed);
    }
    this.close();
  }
}

/** 打开确认面板，返回用户选择。 */
export function confirmBatchNotes(app: App, preview: ApplyResult): Promise<boolean> {
  return new Promise((resolve) => {
    new BatchNotesConfirmModal(app, preview, resolve).open();
  });
}
