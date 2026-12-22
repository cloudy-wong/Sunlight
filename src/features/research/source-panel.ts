/**
 * N2-sources（completeness 2026-12-05，用户拍板 G6-01 A）· 来源面板。
 *
 * P-44/A1 要求「把来源面板的 `doe2024` 拖到正文」，但 P-43/P-44 的产出物里没有面板。
 * 本文件提供最小可用面板：
 *  - 列出库内合法 `type: source` 笔记（`parseSourceNote`），显示 citekey / 标题 / 作者年份；
 *  - 列表项带 `data-cite-source`，复用 `cite-drag.ts` 的拖拽（`@citekey`）；
 *  - 拖入活动 Markdown 编辑器后，触发已注册的 `update-reference-block` 命令重建 `## 参考文献`；
 *  - 点击列表项打开来源笔记。
 *
 * 门控：只在 `flags.research=true` 时由 registry 注册视图与命令（C-03 §4.4）。
 */
import { ItemView, MarkdownView, Notice, type App, type WorkspaceLeaf } from "obsidian";
import { t } from "../../core/i18n/index";
import { attachCitationDrag, insertCitation, type EditorLike } from "./cite-drag";
import { parseSourceNote, type SourceNote } from "./source-schema";
import { mountViewHeader } from "../../ui/view-header";

export const SOURCES_VIEW_TYPE = "sunlight-sources";
export const SOURCES_COMMAND_ID = "open-sources";
export const SOURCES_COMMAND_NAME = t("features.research.3eab4eba");

type DropTargetLike = ReturnType<
  Parameters<typeof attachCitationDrag>[1]["getDropTarget"]
>;

export interface SourceRow {
  path: string;
  note: SourceNote;
}

export interface SourceAppLike {
  vault: { getMarkdownFiles(): Array<{ path: string }> };
  metadataCache: {
    getFileCache(file: { path: string }): { frontmatter?: Record<string, unknown> } | null;
  };
}

/** 收集库内合法 source 笔记，按 citekey 排序；坏 frontmatter 跳过。 */
export function collectSourceRows(app: SourceAppLike): SourceRow[] {
  const rows: SourceRow[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
    if (frontmatter === undefined || frontmatter["type"] !== "source") {
      continue;
    }
    const parsed = parseSourceNote(frontmatter);
    if (parsed.ok) {
      rows.push({ path: file.path, note: parsed.note });
    }
  }
  rows.sort((left, right) => left.note.citekey.localeCompare(right.note.citekey));
  return rows;
}

export class SourcesView extends ItemView {
  private detachDrag: (() => void) | null = null;
  private listEl: HTMLElement | null = null;
  private dropHost: HTMLElement | null = null;
  private dropEditor: EditorLike | null = null;
  private dropLeaf: WorkspaceLeaf | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  override getViewType(): string {
    return SOURCES_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return t("features.research.1ac84f5e");
  }

  override async onOpen(): Promise<void> {
    this.render();
    // 审计 F1：面板可能先于笔记打开（onOpen 时没有活动编辑器），drop 监听不能只绑一次。
    // 记住「最近一个 Markdown 视图」的 cm-content 与 editor：面板自己变成活动 leaf 时仍可落点。
    this.trackEditor();
    this.bindDrag();
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.trackEditor();
        this.bindDrag();
      }),
    );
    this.registerEvent(this.app.workspace.on("layout-change", () => this.bindDrag()));
  }

  override async onClose(): Promise<void> {
    this.detachDrag?.();
    this.detachDrag = null;
  }

  /** 重建列表（metadataCache resolved 后也可由外部调用）。 */
  render(): void {
    this.detachDrag?.();
    this.detachDrag = null;
    const root = this.contentEl;
    root.empty();
    root.addClass("sl-sources");
    mountViewHeader(root, t("features.research.1ac84f5e"));
    this.listEl = root;
    const rows = collectSourceRows(this.app as unknown as SourceAppLike);
    if (rows.length === 0) {
      root.createEl("p", { text: t("features.research.a38099aa") });
      return;
    }
    for (const row of rows) {
      const item = root.createDiv({ cls: "sl-source-item" });
      item.setAttribute("data-cite-source", row.note.citekey);
      item.setAttribute("draggable", "true");
      // T32/I-011：键盘可达。Enter/Space 打开来源笔记；插入引用同时提供按钮（触控 44px）。
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      const displayTitle =
        row.note.title !== undefined && row.note.title.length > 0 ? row.note.title : row.note.citekey;
      item.setAttribute("aria-label", `${displayTitle}，@${row.note.citekey}`);
      item.title = `${row.path} · @${row.note.citekey} · Enter 打开`;
      // R2-V：视觉一律在 styles.css（卡片面/线/字级），此处只给语义类名，不再写内联样式。
      item.createDiv({
        cls: "sl-source-title",
        text: displayTitle,
      });
      item.createDiv({
        cls: "sl-source-meta",
        text: `@${row.note.citekey} · ${row.note.authors.join(", ")} · ${row.note.year}`,
      });
      const insertButton = item.createEl("button", {
        cls: "sl-source-insert",
        text: t("features.research.source.insert"),
      });
      insertButton.setAttribute("type", "button");
      insertButton.setAttribute("aria-label", t("features.research.source.insert-aria", { v0: row.note.citekey }));
      insertButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.insertFromButton(row.note.citekey);
      });
      insertButton.addEventListener("keydown", (event) => event.stopPropagation());
      item.addEventListener("click", () => {
        void this.app.workspace.openLinkText(row.path, "", false);
      });
      item.addEventListener("keydown", (event) => {
        if (event.target !== item) {
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          void this.app.workspace.openLinkText(row.path, "", false);
        }
      });
    }
    this.bindDrag();
  }

  /** 键盘/触控插入入口：用最近 Markdown 编辑器的光标行插入 `@citekey`，随后重建参考文献。 */
  private async insertFromButton(citekey: string): Promise<void> {
    const editor = this.dropEditor;
    if (editor === null) {
      new Notice(t("features.research.ad2664f1"));
      return;
    }
    const line = editor.getCursor?.().line ?? 0;
    const result = insertCitation(editor, citekey, line);
    if (!result.ok) {
      new Notice(
        result.reason === "duplicate"
          ? t("features.research.source.duplicate", { v0: citekey })
          : t("features.research.source.insert-failed"),
      );
      return;
    }
    new Notice(t("features.research.source.inserted", { v0: citekey }));
    await this.afterInsert(citekey);
  }

  /** 插入成功后激活目标笔记、等待落盘、重建参考文献块；拖拽与按钮共用。 */
  private async afterInsert(citekey: string): Promise<void> {
    const leaf = this.dropLeaf;
    const path =
      (leaf?.view as unknown as { file?: { path?: string } } | undefined)?.file?.path ??
      this.app.workspace.getActiveFile()?.path ??
      null;
    if (leaf !== null) {
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
    }
    const adapter = this.app.vault.adapter as unknown as { read(path: string): Promise<string> };
    for (let attempt = 0; attempt < 25 && path !== null; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
      try {
        if ((await adapter.read(path)).includes(`@${citekey}`)) {
          break;
        }
      } catch {
        // 文件尚未落盘：继续轮询。
      }
    }
    const commands = (
      this.app as unknown as { commands: { executeCommandById(id: string): boolean } }
    ).commands;
    commands.executeCommandById(`sunlight:update-reference-block`);
  }

  /** 记住最近一个 Markdown 视图的落点与 editor；活动 leaf 是面板时不清空。 */
  private trackEditor(): void {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active !== null) {
      const host = active.containerEl.querySelector(".cm-content");
      if (host instanceof HTMLElement) {
        this.dropHost = host;
      }
      this.dropEditor = active.editor as unknown as EditorLike;
      this.dropLeaf = active.leaf;
      return;
    }
    if (this.dropHost !== null) {
      return;
    }
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as unknown as {
        containerEl?: HTMLElement;
        editor?: EditorLike;
      };
      const host = view.containerEl?.querySelector?.(".cm-content");
      if (host instanceof HTMLElement && view.editor !== undefined) {
        this.dropHost = host;
        this.dropEditor = view.editor;
        this.dropLeaf = leaf;
        return;
      }
    }
  }

  /** 重绑拖拽：drop 目标随活动编辑器变化（审计 F1）。 */
  private bindDrag(): void {
    this.detachDrag?.();
    this.detachDrag = null;
    const root = this.listEl;
    if (root === null) {
      return;
    }
    this.detachDrag = attachCitationDrag(root as unknown as Parameters<typeof attachCitationDrag>[0], {
      getDropTarget: () => this.dropHost as unknown as DropTargetLike,
      drop: {
        getEditor: () => this.dropEditor,
        isActive: () => this.dropEditor !== null,
        isMarkdown: () => this.dropEditor !== null,
        afterInsert: async ({ citekey }) => {
          await this.afterInsert(citekey);
        },
      },
    });
  }
}

/** 打开/激活来源面板（右侧 leaf；无则新建）。 */
export async function openSourcePanel(app: App): Promise<void> {
  const existing = app.workspace.getLeavesOfType(SOURCES_VIEW_TYPE);
  const leaf = existing[0] ?? app.workspace.getRightLeaf(false) ?? app.workspace.getLeaf(true);
  await leaf.setViewState({ type: SOURCES_VIEW_TYPE, active: true });
  app.workspace.revealLeaf(leaf);
}
