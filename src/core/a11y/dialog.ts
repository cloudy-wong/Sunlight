// T33 · 对话框语义：Obsidian 的 Modal 外壳默认不带 role/aria-modal，
// 由各弹窗在标题就绪后统一补齐，屏幕阅读器才能把它当作有名称的模态对话框。
let dialogSeq = 0;

export interface DialogCarrier {
  modalEl?: HTMLElement | null;
  titleEl?: HTMLElement | null;
}

export function applyModalA11y(modal: DialogCarrier, fallbackLabel?: string): void {
  const el = modal.modalEl;
  if (!el) return;
  el.addClass("sl-lilac-modal");
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  const title = modal.titleEl;
  const text = (title?.textContent ?? "").trim();
  if (title && text) {
    if (!title.id) {
      dialogSeq += 1;
      title.id = `sunlight-dialog-title-${dialogSeq}`;
    }
    el.setAttribute("aria-labelledby", title.id);
    return;
  }
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    el.setAttribute("aria-label", fallbackLabel.trim());
  }
}
