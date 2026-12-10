/**
 * P-47 → R2-B1 · 文档大纲视图（`sunlight-doc`）。
 *
 * 三件事：**自己持有目标文档**（view state，支持多篇）→ 读笔记 → `parseDocStructure()`
 * → 每篇一列渲染章节树。不引入新文件格式、不写盘；`flags.docs=false` 时不注册
 * （注册在 `core/view-kit/registry.ts` 统一走 `attachDocs()`）。
 *
 * R2-C2（2026-12-10）：此前只读活动笔记，「先打开文档再开视图」才看得到内容。
 * R2-B1（2026-12-10）：目标从 1 篇扩到最多 4 篇，按列排布；每列可单独移除，顶部可加文档。
 * 兼容旧状态：`{file: "a.md"}` 归一成 `{files: ["a.md"]}`；未知版本整体回默认。
 */

import { ItemView, TFile, type App, type WorkspaceLeaf } from "obsidian";
import { DOC_VIEW_TYPE, parseDocStructure, type ChapterNode } from "./doc-schema";
import { t } from "../../core/i18n/index";
import { pickMarkdownFile } from "../../ui/file-picker";
import { mountViewHeader } from "../../ui/view-header";

export const DOC_EMPTY_TEXT = t("features.docs.d5d6c3d2");
export const DOC_ITEM_CLASS = "sunlight-doc-item";
/** 与 Life OS 的「选择文件」同键复用，避免为一个按钮新增两份语言包。 */
export const DOC_PICK_LABEL = t("features.life-os.21a6f5a8");
/** 一屏最多并排 4 篇；超出时保留最新加入的 4 篇。 */
export const MAX_DOC_FILES = 4;

export interface DocOutlineState {
  schemaVersion: 2;
  viewType: string;
  /** 目标笔记路径（去重、≤4）；空数组 = 未选。 */
  files: string[];
}

export function defaultDocViewState(): DocOutlineState {
  return { schemaVersion: 2, viewType: DOC_VIEW_TYPE, files: [] };
}

/** 去重 + 去空 + 截断（不改顺序，最后加入的优先保留）。 */
function normalizeFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const files: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item === "" || seen.has(item)) {
      continue;
    }
    seen.add(item);
    files.push(item);
  }
  return files.slice(-MAX_DOC_FILES);
}

/** C-02 §2 第 4 条口径：未知版本整体回默认，非法字段丢弃，不抛错；兼容 v1 单文件状态。 */
export function normalizeDocViewState(raw: unknown): DocOutlineState {
  const next = defaultDocViewState();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return next;
  }
  const source = raw as Record<string, unknown>;
  const version = source["schemaVersion"];
  if (version !== undefined && version !== 1 && version !== 2) {
    console.warn("[sunlight] VW02 不认识的文档大纲 schemaVersion，回默认");
    return next;
  }
  const legacy = typeof source["file"] === "string" && source["file"] !== "" ? source["file"] : null;
  const files = normalizeFiles(source["files"]);
  next.files = files.length > 0 ? files : legacy === null ? [] : [legacy];
  return next;
}

/** 会话内「上次看的大纲文档」：状态为空时用它兜底，避免打开即空白。 */
let lastDocFile = "";

export class DocOutlineView extends ItemView {
  private state: DocOutlineState = defaultDocViewState();
  /** 只自动带出一次活动 md，避免用户手动清空后又被塞回。 */
  private seeded = false;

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

  override getState(): Record<string, unknown> {
    return { ...this.state, files: [...this.state.files] };
  }

  override async setState(state: unknown): Promise<void> {
    this.state = normalizeDocViewState(state);
    await this.renderStructure();
  }

  getViewState(): DocOutlineState {
    return { ...this.state, files: [...this.state.files] };
  }

  async setViewState(next: unknown): Promise<void> {
    this.state = normalizeDocViewState(next);
    await this.renderStructure();
  }

  override async onOpen(): Promise<void> {
    await this.renderStructure();
  }

  private async renderStructure(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    // R2-V7：页面边距与其他视图同口径（24；窄屏 16）
    contentEl.addClass("sl-doc-view");
    mountViewHeader(contentEl, t("features.research.1757a628"));
    const files = this.resolveFiles();
    this.renderToolbar(contentEl, files.length);
    if (files.length === 0) {
      contentEl.createEl("p", { cls: "sunlight-doc-empty", text: DOC_EMPTY_TEXT });
      return;
    }
    const board = contentEl.createDiv({ cls: "sunlight-doc-board" });
    const bodies = await Promise.all(files.map((file) => this.app.vault.read(file)));
    files.forEach((file, index) => {
      this.renderCard(board, file, bodies[index] ?? "");
    });
  }

  /** 顶部：文档数 + 加文档（视图自持目标，不再要求先打开文档）。 */
  private renderToolbar(contentEl: HTMLElement, count: number): void {
    const bar = contentEl.createDiv({ cls: "sunlight-doc-toolbar" });
    const add = bar.createEl("button", { cls: "sunlight-doc-add", text: DOC_PICK_LABEL });
    add.setAttribute("data-doc-pick", "1");
    add.disabled = count >= MAX_DOC_FILES;
    add.addEventListener("click", () => this.pickFile());
  }

  private renderCard(board: HTMLElement, file: TFile, body: string): void {
    const card = board.createDiv({ cls: "sunlight-doc-card" });
    const head = card.createDiv({ cls: "sunlight-doc-card-head" });
    const title = head.createSpan({ cls: "sunlight-doc-card-title", text: file.basename });
    title.title = file.path;
    const remove = head.createEl("button", { cls: "sunlight-doc-remove", text: "×" });
    remove.setAttribute("data-doc-remove", file.path);
    remove.setAttribute("aria-label", t("features.automation.3755f56f"));
    remove.addEventListener("click", () => this.removeFile(file.path));
    const content = card.createDiv({ cls: "sunlight-doc-card-body" });
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const parsed = parseDocStructure(body, frontmatter);
    if (!parsed.ok) {
      content.createEl("p", {
        cls: "sunlight-doc-error",
        text: t("features.docs.b7b73b56", { v0: parsed.code, v1: parsed.line + 1 }),
      });
      return;
    }
    renderChapterList(content, parsed.doc.chapters);
  }

  private pickFile(): void {
    pickMarkdownFile(this.app, DOC_PICK_LABEL, (file) => {
      const files = [...this.state.files.filter((item) => item !== file.path), file.path].slice(-MAX_DOC_FILES);
      this.state = { ...this.state, files };
      void this.renderStructure();
    });
  }

  private removeFile(path: string): void {
    this.state = { ...this.state, files: this.state.files.filter((item) => item !== path) };
    void this.renderStructure();
  }

  /** 目标解析：状态里的文件 → 首次打开时的活动 `.md` → 会话上次文档 → 空。 */
  private resolveFiles(): TFile[] {
    const resolved: TFile[] = [];
    for (const path of this.state.files) {
      const target = this.app.vault.getAbstractFileByPath(path);
      if (target instanceof TFile) {
        resolved.push(target);
      }
    }
    if (resolved.length > 0) {
      lastDocFile = resolved[resolved.length - 1]?.path ?? lastDocFile;
      return resolved;
    }
    if (!this.seeded) {
      this.seeded = true;
      const active = this.app.workspace.getActiveFile();
      const candidate =
        active !== null && active !== undefined && active.extension === "md"
          ? active
          : lastDocFile === ""
            ? null
            : this.app.vault.getAbstractFileByPath(lastDocFile);
      if (candidate instanceof TFile) {
        this.state = { ...this.state, files: [candidate.path] };
        lastDocFile = candidate.path;
        return [candidate];
      }
    }
    return [];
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

/** 命令回调：打开（或复用）文档大纲视图；`file` 缺省由视图自己回落。 */
export async function openDocOutline(app: App, file?: string): Promise<void> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({
    type: DOC_VIEW_TYPE,
    active: true,
    state: file === undefined ? { files: [] } : { files: [file] },
  });
}
