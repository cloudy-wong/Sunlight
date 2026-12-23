import { asTFile } from "../../core/util/tfile";
/**
 * P-48 · Publish 发布清单（覆盖 F6/L6 A5、A3 的清单点击）。
 *
 * 硬边界（卡面动作 4/5 + `ANCHORS#publish` 现场核验）：
 *  - Obsidian `publish.d.ts` 只有 `Publish` 类（`currentFilepath` / `registerMarkdownPostProcessor` /
 *    `registerMarkdownCodeBlockProcessor` / `on`）与全局 `publish` 变量，**没有任何部署/发布函数**；
 *    本文件因此**零 import `publish`、零 `requestUrl`、零网络**，第 9 项只做 `blocked-paid` 展示。
 *  - 12 项数据结构 `{id,label,status,evidencePath,target}`，`target` 只有三类：
 *    `file`（库内路径）/ `setting`（设置页 tab）/ `url`（外部链接）；点击走 `switch(target.type)`
 *    三分支，每项**恰好触发 1 次**通道调用（A3：12 次点击 = 12 次调用）。
 *  - 第 9 项文案含价格与手动发布三步，状态恒 `blocked-paid`（未订阅时）。
 */
import { Modal, type App } from "obsidian";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";

export type CheckStatus = "pass" | "fail" | "blocked-paid";
export type CheckTarget =
  | { type: "file"; path: string }
  | { type: "setting"; tab: string }
  | { type: "url"; href: string };

export interface ChecklistItem {
  id: string;
  label: string;
  status: CheckStatus;
  evidencePath: string;
  target: CheckTarget;
}

export interface ChecklistInput {
  /** 已存在/已核验的路径清单（库内路径与 QA 证据路径混排，status 按 evidencePath 判定）。 */
  files: string[];
  version: string;
  subscribed: boolean;
  /**
   * 第 4/5/6/7/8/10 项证据链接的基址（可选，默认 `QA_EVIDENCE_DIR` 相对路径）。
   * 桌面端由 `resolveQaBase(app)` 传入 `file:///<绝对路径>/QA/P-48/`；既有调用不传即向后兼容。
   */
  qaBase?: string;
}

export const CHECKLIST_ITEM_COUNT = 12 as const;
export const PUBLISH_ITEM_ID = "publish-subscription";
/** 第 9 项价格（官网公开价目；本卡不联网核价，以 https://obsidian.md/publish 为准）。 */
export const PUBLISH_PRICE_TEXT = t("features.docs.d97a20c0");
export const PUBLISH_PRICE_SOURCE = "https://obsidian.md/publish";
/** 手动发布三步（Publish 无公开部署 API，`DEFERRED-06`）。 */
export const PUBLISH_MANUAL_STEPS = [
  "在 obsidian.md/publish 订阅一个站点（付费项，本卡不代付、不联网）",
  "在 Obsidian 桌面端把 `Docs/` 加入已发布文件夹并检查 100 页索引",
  "点「发布」等待站点构建完成，再复制站点链接人工核对首页与第 100 页",
] as const;
/**
 * QA 证据目录：**vault 相对路径**，不带盘符。
 *
 * 发布物 `main.js` 里只留相对路径（换机/换 vault 后仍有效，也不把本机路径写进产物）；
 * 桌面端由 `resolveQaBase()` 在运行时拼成 `file://` 绝对基址，移动端直接用它。
 */
export const QA_EVIDENCE_DIR = "QA/P-48/";

/**
 * 发布清单里 6 个证据链接（第 4/5/6/7/8/10 项）的基址。
 *
 * - **桌面端**：`app.vault.adapter.getBasePath()`（Electron 绝对路径）→
 *   `file:///<绝对路径>/QA/P-48/`，点开就是本机 QA 证据文件；
 * - **移动端**（adapter 无 `getBasePath`）/ 单测 / 取不到路径：退回 vault 相对路径
 *   `QA_EVIDENCE_DIR`，由 Obsidian 在库内打开。
 *
 * 只读 `adapter.getBasePath`：不新增设置项、不联网、不 import publish、不调 requestUrl/fetch。
 */
export function resolveQaBase(app?: App | null): string {
  const adapter = (app?.vault as unknown as { adapter?: { getBasePath?: () => string } } | null | undefined)?.adapter;
  const getBasePath = adapter?.getBasePath?.bind(adapter);
  if (typeof getBasePath !== "function") {
    return QA_EVIDENCE_DIR;
  }
  let basePath: unknown;
  try {
    basePath = getBasePath();
  } catch {
    // 移动端/受限宿主上取路径可能抛错：按「拿不到」处理，退回相对路径。
    return QA_EVIDENCE_DIR;
  }
  if (typeof basePath !== "string" || basePath.trim().length === 0) {
    return QA_EVIDENCE_DIR;
  }
  // 盘符 `\` → `/`、去尾斜杠、去前导斜杠后拼 `file:///<绝对路径>/QA/P-48/`。
  const normalized = basePath.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\/+/, "");
  if (normalized.length === 0) {
    return QA_EVIDENCE_DIR;
  }
  return `file:///${normalized}/${QA_EVIDENCE_DIR}`;
}
/** 本卡证据文件（清单 status 判据；由 GUI 打开清单时与库内文件路径合并）。 */
export const QA_EVIDENCE_FILES = [
  "QA/P-48/perf.json",
  "QA/P-48/dom.json",
  "QA/P-48/checklist.json",
  "QA/P-48/viewstate.json",
  "QA/P-48/m1.txt",
  "QA/P-48/export/manifest.json",
  "manifest.json",
] as const;

/** 打开清单时传给 `buildChecklist` 的路径清单：当前 deck + 本卡证据。 */
export function checklistFilesForDeck(file: string): string[] {
  return [file, ...QA_EVIDENCE_FILES];
}

/**
 * 12 项模板：id / 文案 / evidencePath / target；status 由 `buildChecklist` 计算。
 * `qaBase` 只影响第 4/5/6/7/8/10 项的 url 前缀（默认 vault 相对路径）。
 */
function itemTemplates(version: string, qaBase: string = QA_EVIDENCE_DIR): Array<Omit<ChecklistItem, "status">> {
  const base = qaBase.endsWith("/") ? qaBase : `${qaBase}/`;
  return [
    {
      id: "docs-frontmatter",
      label: "frontmatter：slides: true / export_format: 1",
      evidencePath: "Docs/lecture-100.md",
      target: { type: "file", path: "Docs/lecture-100.md" },
    },
    {
      id: "docs-pagination",
      label: t("features.docs.aedefcfe"),
      evidencePath: "QA/P-48/dom.json",
      target: { type: "file", path: "Docs/lecture-100.md" },
    },
    {
      id: "slides-window",
      label: t("features.docs.a6959a21"),
      evidencePath: "QA/P-48/dom.json",
      target: { type: "file", path: "Docs/lecture-100.md" },
    },
    {
      id: "first-paint",
      label: t("features.docs.7f9e8866"),
      evidencePath: "QA/P-48/perf.json",
      target: { type: "url", href: `${base}perf.json` },
    },
    {
      id: "dom-budget",
      label: t("features.docs.b48393ab"),
      evidencePath: "QA/P-48/dom.json",
      target: { type: "url", href: `${base}dom.json` },
    },
    {
      id: "mobile-375",
      label: t("features.docs.163991a3"),
      evidencePath: "QA/P-48/m1.txt",
      target: { type: "url", href: `${base}m1.txt` },
    },
    {
      id: "static-export",
      label: t("features.docs.ae8f7d18"),
      evidencePath: "QA/P-48/export/manifest.json",
      target: { type: "url", href: `${base}export/index.html` },
    },
    {
      id: "export-manifest",
      label: t("features.docs.da0032a4"),
      evidencePath: "QA/P-48/export/manifest.json",
      target: { type: "url", href: `${base}export/manifest.json` },
    },
    {
      id: PUBLISH_ITEM_ID,
      label: t("features.docs.9c70640f"),
      evidencePath: "QA/P-48/checklist.json",
      target: { type: "setting", tab: "publish" },
    },
    {
      id: "viewstate",
      label: t("features.docs.7ca3ce5c"),
      evidencePath: "QA/P-48/viewstate.json",
      target: { type: "url", href: `${base}viewstate.json` },
    },
    {
      id: "plugin-version",
      label: t("features.docs.402f6c71", { v0: version }),
      evidencePath: "manifest.json",
      target: { type: "setting", tab: "community-plugins" },
    },
    {
      id: "publish-guide",
      label: t("features.docs.cc5d4098"),
      evidencePath: "https://help.obsidian.md/publish",
      target: { type: "url", href: "https://help.obsidian.md/publish" },
    },
  ];
}

/**
 * 恒返回 12 项：未订阅 → 第 9 项 `blocked-paid`（不建外链、只渲染文案）；
 * 其余项按 `files` 里是否含 evidencePath 判 pass/fail。
 */
export function buildChecklist(input: ChecklistInput): ChecklistItem[] {
  const files = new Set(input.files);
  return itemTemplates(input.version, input.qaBase ?? QA_EVIDENCE_DIR).map((template) => {
    if (template.id === PUBLISH_ITEM_ID) {
      return { ...template, status: input.subscribed ? "pass" : "blocked-paid" };
    }
    // 外部文档链接是常量 URL（不在 `files` 里，也不联网校验）；其余按证据路径存在与否判定。
    const isStaticUrl = template.evidencePath.startsWith("https://");
    return { ...template, status: isStaticUrl || files.has(template.evidencePath) ? "pass" : "fail" };
  });
}

export interface ChecklistChannels {
  openFile(path: string): void;
  openSetting(tab: string): void;
  openUrl(href: string): void;
}

export type ChecklistChannelKind = "file" | "setting" | "url" | "none";

/**
 * 点击一项：`switch(target.type)` 三分支，恰好调用一次对应通道；返回通道名（证据用）。
 * `blocked-paid` 不短路通道（否则 12 次点击只会有 11 次调用），只保证不 import publish/不联网。
 */
export function clickChecklistItem(item: ChecklistItem, channels: ChecklistChannels): ChecklistChannelKind {
  switch (item.target.type) {
    case "file":
      channels.openFile(item.target.path);
      return "file";
    case "setting":
      channels.openSetting(item.target.tab);
      return "setting";
    case "url":
      channels.openUrl(item.target.href);
      return "url";
    default:
      return "none";
  }
}

/** 真实通道：文件 → leaf.openFile；设置 → 设置页 tab；外链 → window.open（不 fetch）。 */
export function appChecklistChannels(app: App): ChecklistChannels {
  return {
    openFile: (path: string): void => {
      const file = asTFile(app.vault.getAbstractFileByPath(path));
      if (file !== null) {
        void app.workspace.getLeaf(true).openFile(file);
      }
    },
    openSetting: (tab: string): void => {
      const setting = (app as unknown as {
        setting?: { open: () => void; openTabById?: (id: string) => void };
      }).setting;
      setting?.open();
      setting?.openTabById?.(tab);
    },
    openUrl: (href: string): void => {
      window.open(href, "_blank");
    },
  };
}

const STATUS_TEXT: Record<CheckStatus, string> = {
  pass: "features.docs.dcc42332",
  fail: "features.docs.349c9e63",
  "blocked-paid": "features.docs.e3fe2ff0",
};

/**
 * 渲染 12 行清单：每行 `[data-checklist-item]`、状态点 `[data-checklist-dot]`；
 * 第 9 项附「需 Publish 订阅」、价格与手动三步（人机交接 ②）。
 */
export function renderChecklist(container: HTMLElement, items: readonly ChecklistItem[]): number {
  const list = container.createDiv({ cls: "sl-checklist" });
  let rows = 0;
  for (const item of items) {
    const row = list.createDiv({ cls: `sl-checklist-row sl-status-${item.status}` });
    row.setAttr("data-checklist-item", item.id);
    row.setAttr("data-status", item.status);
    const dot = row.createSpan({ cls: "sl-checklist-dot" });
    dot.setAttr("data-checklist-dot", item.status);
    row.createSpan({ cls: "sl-checklist-label", text: item.label });
    row.createSpan({ cls: "sl-checklist-status-text", text: t(STATUS_TEXT[item.status]) });
    row.createSpan({ cls: "sl-checklist-evidence", text: item.evidencePath });
    if (item.id === PUBLISH_ITEM_ID) {
      const note = row.createDiv({ cls: "sl-checklist-note" });
      note.createEl("strong", { text: t("features.docs.19d209fd") });
      note.createDiv({ cls: "sl-checklist-price", text: t("features.docs.1e5b1ae3", { v0: PUBLISH_PRICE_TEXT, v1: PUBLISH_PRICE_SOURCE }) });
      const steps = note.createEl("ol", { cls: "sl-checklist-steps" });
      for (const step of PUBLISH_MANUAL_STEPS) {
        steps.createEl("li", { text: step });
      }
    }
    rows += 1;
  }
  return rows;
}

export interface PublishChecklistOptions {
  files: string[];
  version: string;
  subscribed: boolean;
  channels?: ChecklistChannels;
}

/** 发布清单弹窗：12 行可点；点击只走三类通道。 */
export class PublishChecklistModal extends Modal {
  private readonly options: PublishChecklistOptions;

  constructor(app: App, options: PublishChecklistOptions) {
    super(app);
    this.options = options;
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.docs.7892317e"));
    applyModalA11y(this);
    const items = buildChecklist({
      files: this.options.files,
      version: this.options.version,
      subscribed: this.options.subscribed,
      // 桌面端拼本机 file:// 基址；移动端（无 getBasePath）退回 vault 相对路径。
      qaBase: resolveQaBase(this.app),
    });
    const channels = this.options.channels ?? appChecklistChannels(this.app);
    const linkFor = (item: ChecklistItem): void => {
      void clickChecklistItem(item, channels);
    };
    this.contentEl.empty();
    renderChecklist(this.contentEl, items);
    const rows = this.contentEl.querySelectorAll("[data-checklist-item]");
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as HTMLElement | undefined;
      if (row === undefined) {
        continue;
      }
      const id = row.getAttr("data-checklist-item") ?? "";
      const item = items.find((candidate) => candidate.id === id);
      if (item === undefined) {
        continue;
      }
      row.addEventListener("click", () => {
        linkFor(item);
      });
    }
  }
}

/** 打开发布清单（`flags.docs=true` 时由幻灯片视图的「发布清单」按钮调用）。 */
export function openPublishChecklist(app: App, options: PublishChecklistOptions): void {
  new PublishChecklistModal(app, options).open();
}
