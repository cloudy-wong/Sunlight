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
import { ItemView, MarkdownView, type App, type WorkspaceLeaf } from "obsidian";
import { t } from "../../core/i18n/index";
import { attachCitationDrag, type EditorLike } from "./cite-drag";
import { parseSourceNote, type SourceNote } from "./source-schema";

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
      item.style.padding = "6px 8px";
      item.style.borderBottom = "1px solid var(--background-modifier-border, #eee)";
      item.style.cursor = "grab";
      item.title = `${row.path} · @${row.note.citekey}`;
      const title = item.createDiv({
        text: row.note.title !== undefined && row.note.title.length > 0 ? row.note.title : row.note.citekey,
      });
      title.style.fontSize = "13px";
      title.style.fontWeight = "600";
      const meta = item.createDiv({
        text: `@${row.note.citekey} · ${row.note.authors.join(", ")} · ${row.note.year}`,
      });
      meta.style.fontSize = "11px";
      meta.style.color = "var(--text-muted, #888)";
      item.addEventListener("click", () => {
        void this.app.workspace.openLinkText(row.path, "", false);
      });
    }
    this.bindDrag();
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
          // 拖入成功后把该笔记设为活动 leaf；等编辑器内容落盘（含 @citekey）后再重建参考文献。
          // 直接立即执行命令会读到旧磁盘内容（无引用）而 no-op。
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
