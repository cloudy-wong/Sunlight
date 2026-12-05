// Sunlight · v1.1-completeness P1e：研究大纲接线（把 `outline-panel.ts` 的解析接到命令面板）
//
// 原先 `outline-panel.ts` 只被单测引用，用户侧没有入口。这里补：
//   `sunlight:open-outline` → 读当前笔记的 metadataCache 标题 → Modal 里列出可点击大纲。
// 标题 → 树/扁平逻辑全部复用 `outline-panel.ts`（`buildOutline` / `flattenOutline`）。

import { Modal, Notice, type App } from "obsidian";
import { buildOutline, flattenOutline, type HeadingLike, type OutlineNode } from "./outline-panel";
import { t } from "../../core/i18n/index";

export const OUTLINE_COMMAND_ID = "open-outline";

export interface ResearchCommandHost {
  app: App;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

/** 从 metadataCache 取当前文件的标题（`getFileCache(file)?.headings`）。 */
export function headingsOf(app: App, path: string): HeadingLike[] {
  const file = app.vault.getAbstractFileByPath(path);
  if (file === null) {
    return [];
  }
  const cache = app.metadataCache.getFileCache(file as never) as { headings?: HeadingLike[] } | null;
  return Array.isArray(cache?.headings) ? cache.headings : [];
}

/** 纯函数入口（单测用）：路径 → 扁平大纲。 */
export function outlineFor(app: App, path: string): OutlineNode[] {
  return flattenOutline(buildOutline(headingsOf(app, path)));
}

class OutlineModal extends Modal {
  constructor(
    app: App,
    private readonly path: string,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.research.1757a628"));
    const nodes = outlineFor(this.app, this.path);
    if (nodes.length === 0) {
      this.contentEl.createEl("p", { text: t("features.research.5e19c86c") });
      return;
    }
    const list = this.contentEl.createDiv({ cls: "sl-outline-list" });
    for (const node of nodes) {
      const item = list.createEl("button", { cls: "sl-outline-item", text: node.text });
      item.setAttr("data-level", String(node.level));
      item.style.paddingLeft = `${Math.max(0, node.level - 1) * 12 + 6}px`;
      item.addEventListener("click", () => {
        this.close();
        void this.app.workspace.openLinkText(`${this.path}#${node.text}`, this.path, true);
      });
    }
  }
}

export function registerOutlineCommand(host: ResearchCommandHost): void {
  host.addCommand({
    id: OUTLINE_COMMAND_ID,
    name: t("features.research.1dcecf98"),
    callback: () => {
      const file = host.app.workspace.getActiveFile();
      if (file === null) {
        new Notice(t("features.research.ad2664f1"));
        return;
      }
      new OutlineModal(host.app, file.path).open();
    },
  });
}
