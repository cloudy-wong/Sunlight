/**
 * v1.1 · 「添加 PDF 批注」Modal（复用 `sunlight:open-pdf-annotations` 命令）。
 *
 * - 只读选区快照（`PdfSelection`）：打开后不再碰 PDF.js / 文字层，避免 Modal 抢焦点后选区丢失；
 * - 4 个颜色按钮（黄/绿/蓝/粉，默认黄）、`data-color` / `data-selected` 供证据脚本定位；
 * - 保存走 `annotation-create.ts` 的生产写路径；成功/失败都 Notice，取消 0 写入；
 * - Enter 保存、Escape 由 Obsidian Modal 默认关闭；`scope` 在单测 mock 里可能不存在，做能力探测。
 */
import { Modal, Notice, type App } from "obsidian";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";
import {
  createAnnotation,
  type AnnotationCreateHost,
  type CreateAnnotationResult,
  type CreateAnnotationInput,
} from "./annotation-create";
import type { PdfSelection } from "./selection";

export const PDF_ANNOTATION_MODAL_TITLE = t("features.pdf-annot.bde03128");

export interface PdfAnnotationColorOption {
  value: string;
  labelKey: string;
}

/** 默认黄；其余三色与 P-52 页边注色板一致。 */
export const PDF_ANNOTATION_COLORS: readonly PdfAnnotationColorOption[] = [
  { value: "ffff00", labelKey: "features.pdf-annot.7720f8ea" },
  { value: "a8e6cf", labelKey: "features.pdf-annot.579625d5" },
  { value: "a8c7fa", labelKey: "features.pdf-annot.a44c5936" },
  { value: "ffb3ba", labelKey: "features.pdf-annot.febcf887" },
];

export const DEFAULT_PDF_ANNOTATION_COLOR = "ffff00";

export type CreateAnnotationFn = (
  host: AnnotationCreateHost,
  input: CreateAnnotationInput,
) => Promise<CreateAnnotationResult>;

export interface PdfAnnotationModalOptions {
  /** 单测注入内存 vault；缺省 `app.vault`。 */
  host?: AnnotationCreateHost;
  /** 单测注入假 create；缺省真实写路径。 */
  create?: CreateAnnotationFn;
  /** 单测注入；缺省 `new Notice()`。 */
  notice?: (message: string) => void;
}

function hasScopeRegister(modal: Modal): ((key: string, fn: (event: KeyboardEvent) => boolean) => void) | null {
  const scope = (modal as unknown as { scope?: { register?: (modifiers: null, key: string, fn: (event: KeyboardEvent) => boolean) => unknown } }).scope;
  if (scope === undefined || scope.register === undefined) {
    return null;
  }
  return (key, fn) => {
    scope.register?.(null, key, fn);
  };
}

export class PdfAnnotationModal extends Modal {
  private readonly host: AnnotationCreateHost;
  private readonly createFn: CreateAnnotationFn;
  private readonly notify: (message: string) => void;
  private readonly colorButtons = new Map<string, HTMLElement>();
  private color: string = DEFAULT_PDF_ANNOTATION_COLOR;
  private saving = false;

  constructor(
    app: App,
    private readonly pdfSelection: PdfSelection,
    options: PdfAnnotationModalOptions = {},
  ) {
    super(app);
    this.host = options.host ?? { vault: app.vault };
    this.createFn = options.create ?? createAnnotation;
    this.notify = options.notice ?? ((message: string) => new Notice(message));
  }

  override onOpen(): void {
    this.titleEl.setText(PDF_ANNOTATION_MODAL_TITLE);
    applyModalA11y(this);
    this.contentEl.empty();
    this.contentEl.addClass("sl-pdf-annotation-modal");
    this.colorButtons.clear();
    this.color = DEFAULT_PDF_ANNOTATION_COLOR;

    const quoteBlock = this.contentEl.createDiv({ cls: "sl-pdf-annotation-quote" });
    quoteBlock.createDiv({ cls: "sl-pdf-annotation-quote-label", text: t("features.pdf-annot.b73c2b46") });
    quoteBlock.createDiv({ cls: "sl-pdf-annotation-quote-text", text: this.pdfSelection.quote });
    this.contentEl.createDiv({
      cls: "sl-pdf-annotation-page",
      text: t("features.pdf-annot.873fc26d", { v0: this.pdfSelection.page }),
    });

    const colorRow = this.contentEl.createDiv({ cls: "sl-pdf-annotation-colors" });
    colorRow.createSpan({ cls: "sl-pdf-annotation-colors-label", text: t("features.pdf-annot.8ef48860") });
    for (const option of PDF_ANNOTATION_COLORS) {
      const button = colorRow.createEl("button", {
        cls: "sl-pdf-annotation-color",
        text: t(option.labelKey),
        attr: {
          type: "button",
          "data-color": option.value,
          "data-selected": option.value === this.color ? "true" : "false",
        },
      });
      button.onclick = () => this.selectColor(option.value);
      this.colorButtons.set(option.value, button);
    }

    const actions = this.contentEl.createDiv({ cls: "sl-pdf-annotation-actions" });
    const save = actions.createEl("button", {
      cls: "mod-cta sl-pdf-annotation-save",
      text: t("features.pdf-annot.fadf24db"),
      attr: { type: "button", "data-action": "save" },
    });
    save.onclick = () => void this.save();
    const cancel = actions.createEl("button", {
      cls: "sl-pdf-annotation-cancel",
      text: t("features.pdf-annot.4d0b4688"),
      attr: { type: "button", "data-action": "cancel" },
    });
    cancel.onclick = () => this.close();

    const register = hasScopeRegister(this);
    register?.("Enter", (event) => {
      event.preventDefault();
      void this.save();
      return false;
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    this.colorButtons.clear();
  }

  /** 当前选中的颜色（证据脚本/单测读数）。 */
  selectedColor(): string {
    return this.color;
  }

  /** 颜色按钮的当前 `data-selected`（单测读数；DOM 侧同值）。 */
  colorSelected(value: string): boolean {
    return this.color === value;
  }

  selectColor(value: string): void {
    if (!PDF_ANNOTATION_COLORS.some((option) => option.value === value)) {
      return;
    }
    this.color = value;
    for (const [key, button] of this.colorButtons) {
      button.setAttr("data-selected", key === value ? "true" : "false");
    }
  }

  /**
   * 保存（可被 Enter / 保存按钮 / 单测直接调用）。
   * 成功后 close；失败/重复保持打开，让用户改颜色或取消。
   */
  async save(): Promise<void> {
    if (this.saving) {
      return;
    }
    this.saving = true;
    try {
      const result = await this.createFn(this.host, {
        pdfPath: this.pdfSelection.pdfPath,
        page: this.pdfSelection.page,
        rect: this.pdfSelection.rect,
        quote: this.pdfSelection.quote,
        color: this.color,
      });
      this.notify(result.message);
      if (result.wrote) {
        this.close();
      }
    } finally {
      this.saving = false;
    }
  }
}
