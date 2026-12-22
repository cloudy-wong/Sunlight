// Sunlight · v1.1-completeness P1e：研究大纲接线（把 `outline-panel.ts` 的解析接到命令面板）
//
// 原先 `outline-panel.ts` 只被单测引用，用户侧没有入口。这里补：
//   `sunlight:open-outline` → 读当前笔记的 metadataCache 标题 → Modal 里列出可点击大纲。
// 标题 → 树/扁平逻辑全部复用 `outline-panel.ts`（`buildOutline` / `flattenOutline`）。

import { Modal, Notice, type App } from "obsidian";
import { flattenOutline, outlineFromCache, type HeadingLike, type OutlineNode } from "./outline-panel";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";

export const OUTLINE_COMMAND_ID = "open-outline";

export interface ResearchCommandHost {
  app: App;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

type OutlineCache = Parameters<typeof outlineFromCache>[0];

function outlineCacheOf(app: App, path: string): OutlineCache {
  const file = app.vault.getAbstractFileByPath(path);
  if (file === null) {
    return null;
  }
  return app.metadataCache.getFileCache(file as never) as OutlineCache;
}

/**
 * 从 metadataCache 取当前文件的标题。
 *
 * Obsidian 的 `CachedMetadata.headings` 原始形状是 `{ heading, level, position }`，
 * 不是大纲面板内部使用的 `{ text, level, line }`。必须统一走 `outlineFromCache`
 * 适配层，否则所有条目都会得到空文本（I-014）。
 */
export function headingsOf(app: App, path: string): HeadingLike[] {
  return flattenOutline(outlineFromCache(outlineCacheOf(app, path))).map((node) => ({
    level: node.level,
    text: node.text,
    line: node.line,
  }));
}

/** 纯函数入口（单测用）：路径 → 扁平大纲。 */
export function outlineFor(app: App, path: string): OutlineNode[] {
  return flattenOutline(outlineFromCache(outlineCacheOf(app, path)));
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
    applyModalA11y(this);
    const nodes = outlineFor(this.app, this.path);
    if (nodes.length === 0) {
      this.contentEl.createEl("p", { text: t("features.research.5e19c86c") });
      return;
    }
    const list = this.contentEl.createDiv({ cls: "sl-outline-list" });
    for (const node of nodes) {
      const label = node.text.trim() === "" ? t("features.research.5ad97023") : node.text;
      const item = list.createEl("button", { cls: "sl-outline-item", text: label });
      item.setAttr("data-level", String(node.level));
      item.style.paddingLeft = `${Math.max(0, node.level - 1) * 12 + 6}px`;
      item.addEventListener("click", () => {
        this.close();
        void this.app.workspace.openLinkText(`${this.path}#${label}`, this.path, true);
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
