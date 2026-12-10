/**
 * R2-C4（2026-12-10）· 共用「选一个 Markdown 文件」选择器。
 *
 * 起因：项目/文档大纲/幻灯片/PDF 页边注此前都依赖「先打开对应笔记」；R2-C2 起视图自己持有目标，
 * 需要一个统一的文件选择入口。这里只做一件事：`SuggestModal` 按路径过滤 `.md`，回调选中的 `TFile`。
 * 复用键 `features.life-os.21a6f5a8`（选择文件），不为按钮新增语言包条目。
 */
import { SuggestModal, TFile, type App } from "obsidian";

const MAX_SUGGESTIONS = 50;

class MarkdownPicker extends SuggestModal<TFile> {
  constructor(
    app: App,
    placeholder: string,
    private readonly onPick: (file: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getSuggestions(query: string): TFile[] {
    const needle = query.trim().toLowerCase();
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => needle.length === 0 || file.path.toLowerCase().includes(needle))
      .slice(0, MAX_SUGGESTIONS);
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.setText(file.path);
  }

  onChooseSuggestion(file: TFile): void {
    this.onPick(file);
  }
}

/** 打开选择器；回调在用户选中后触发。 */
export function pickMarkdownFile(app: App, placeholder: string, onPick: (file: TFile) => void): void {
  new MarkdownPicker(app, placeholder, onPick).open();
}

class PdfPicker extends SuggestModal<TFile> {
  constructor(
    app: App,
    placeholder: string,
    private readonly onPick: (file: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getSuggestions(query: string): TFile[] {
    const needle = query.trim().toLowerCase();
    return this.app.vault
      .getFiles()
      .filter((file) => file.extension === "pdf")
      .filter((file) => needle.length === 0 || file.path.toLowerCase().includes(needle))
      .slice(0, MAX_SUGGESTIONS);
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.setText(file.path);
  }

  onChooseSuggestion(file: TFile): void {
    this.onPick(file);
  }
}

/** R2-C3：选一个库内 PDF（页边注视图自持目标）。 */
export function pickPdfFile(app: App, placeholder: string, onPick: (file: TFile) => void): void {
  new PdfPicker(app, placeholder, onPick).open();
}
