/**
 * P-47 · 文档大纲视图（`sunlight-doc`）。
 *
 * 视图只做三件事：读活动 `.md` 笔记 → `parseDocStructure()` → 按章节树渲染缩进列表。
 * 不引入新文件格式、不写盘；`flags.docs=false` 时本视图不会被注册（注册在
 * `core/view-kit/registry.ts` 里统一走 `attachDocs()`）。
 */

import { ItemView, type App, type WorkspaceLeaf } from "obsidian";
import { DOC_VIEW_TYPE, parseDocStructure, type ChapterNode } from "./doc-schema";
import { t } from "../../core/i18n/index";

export const DOC_EMPTY_TEXT = t("features.docs.d5d6c3d2");
export const DOC_ITEM_CLASS = "sunlight-doc-item";

export class DocOutlineView extends ItemView {
  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  override getViewType(): string {
    return DOC_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "文档大纲";
  }

  override getIcon(): string {
    return "file-text";
  }

  override async onOpen(): Promise<void> {
    await this.renderStructure();
  }

  /** 重新解析当前活动文件；结构失败时只显示错误码，不进渲染（D001/D004 口径）。 */
  async renderStructure(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    const file = this.app.workspace.getActiveFile();
    if (file === null) {
      contentEl.createEl("p", { cls: "sunlight-doc-empty", text: DOC_EMPTY_TEXT });
      return;
    }
    const body = await this.app.vault.read(file);
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const parsed = parseDocStructure(body, frontmatter);
    if (!parsed.ok) {
      contentEl.createEl("p", {
        cls: "sunlight-doc-error",
        text: t("features.docs.b7b73b56", { v0: parsed.code, v1: parsed.line + 1 }),
      });
      return;
    }
    renderChapterList(contentEl, parsed.doc.chapters);
  }
}

/** 先序渲染：一层 `ul`，li 的缩进由 level 决定（与 P-44 大纲面板同口径）。 */
export function renderChapterList(container: HTMLElement, chapters: readonly ChapterNode[]): number {
  const list = container.createEl("ul", { cls: "sunlight-doc-outline" });
  const stack: Array<{ node: ChapterNode; parent: HTMLElement }> = [];
  for (let index = chapters.length - 1; index >= 0; index -= 1) {
    const node = chapters[index];
    if (node !== undefined) {
      stack.push({ node, parent: list });
    }
  }
  let count = 0;
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) {
      continue;
    }
    const item = entry.parent.createEl("li", {
      cls: DOC_ITEM_CLASS,
      text: entry.node.text,
      attr: { "data-doc-level": String(entry.node.level), "data-doc-line": String(entry.node.line) },
    });
    count += 1;
    for (let index = entry.node.children.length - 1; index >= 0; index -= 1) {
      const child = entry.node.children[index];
      if (child !== undefined) {
        stack.push({ node: child, parent: item });
      }
    }
  }
  return count;
}

/** 命令回调：打开（或复用）文档大纲视图。 */
export async function openDocOutline(app: App): Promise<void> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({ type: DOC_VIEW_TYPE, active: true });
}
