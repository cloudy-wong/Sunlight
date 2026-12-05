import { t } from "../../core/i18n/index";
/**
 * P-47 · 结构化文档与幻灯片 schema（覆盖 F6/L1 A1、F6/L2 A2、F6/L8 A4）。
 *
 * 不引入新文件格式：文档 = 普通 `.md` 笔记 + 结构约定
 *  - 章节层级：ATX 标题（`#`…`######`），单遍扫描 + 栈建树，O(L)（L=行数）；
 *  - 分页：独立行 `---`（`trim()` 后逐字比较，兼容 CRLF），且不在 fenced code /
 *    frontmatter 区 / 列表项里；`***`、`___` 不是分页符（失败模式①）；
 *  - 导出格式：frontmatter `export_format` 只接受 `1`；缺省在读取时补 1 并**只写一次**；
 *    其他值返回 `D004` 且不写盘（校验早于写盘，失败模式③）；
 *  - 迁移：`template: lecture@1` 的「每个标题即一页」由 `doc-schema-migrate.ts` 升到
 *    `lecture@2`（`slides: true` + 标题前插 `---`）。
 *
 * 本文件不 import `obsidian`（纯函数，Node/vitest/CDP 注入都能跑）：视图与命令的装配在
 * `doc-view.ts` 与 `core/view-kit/registry.ts`；`flags.docs` 的三处门控统一走 `docsEnabled()`。
 */

export type DocKind = "note" | "doc" | "slides";

/** frontmatter 的最小形状：本卡只读 `slides` / `export_format` / `template`，其余键原样保留（C-01）。 */
export type Fm = Record<string, unknown>;

export interface ChapterNode {
  level: number;
  text: string;
  /** 0-based 源文件行号（与 P-44 的 `OutlineNode.line` 同口径）。 */
  line: number;
  children: ChapterNode[];
}

export interface SlideBlock {
  /** 1-based 页码。 */
  index: number;
  /** 起始行（含）。 */
  fromLine: number;
  /** 结束行（含）。 */
  toLine: number;
}

export interface DocWarning {
  code: "D001";
  line: number;
  message: string;
}

export interface DocStructure {
  kind: DocKind;
  title: string;
  chapters: ChapterNode[];
  slides: SlideBlock[];
  exportFormat: number;
  warnings: DocWarning[];
}

export type DocParseResult =
  | { ok: true; doc: DocStructure }
  | { ok: false; code: "D001" | "D004"; line: number };

export const DOC_EXPORT_FORMAT = 1 as const;
export const DOC_VIEW_TYPE = "sunlight-doc";
export const DOC_COMMAND_ID = "open-doc";
export const DOC_COMMAND_NAME = t("features.docs.1dcecf98");
/** 文档结构异常（一级标题数 ≠ 1，或标题跳级）。 */
export const DOC_CODE_STRUCTURE = "D001" as const;
/** `export_format` 只接受 1。 */
export const DOC_CODE_FORMAT = "D004" as const;

/* ------------------------------------------------------------------------- */
/* 行级工具                                                                   */
/* ------------------------------------------------------------------------- */

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;
const LIST_ITEM_RE = /^([-*+]|\d{1,9}[.)])\s+/;
const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;

function stripBom(line: string): string {
  return line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
}

function linesOf(text: string): string[] {
  return text.split(/\r?\n/);
}

function isFenceLine(line: string): boolean {
  return FENCE_RE.test(line);
}

/** 首行 `---` 到下一个 `---` 的行号（0-based，含结束行）；没有 frontmatter 返回 -1。 */
function frontmatterEnd(lines: readonly string[]): number {
  if (lines.length === 0 || stripBom(lines[0] ?? "").trim() !== "---") {
    return -1;
  }
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "").trim() === "---") {
      return index;
    }
  }
  return -1;
}

function parseScalar(raw: string): unknown {
  if (raw.length === 0) {
    return "";
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    return Number(raw);
  }
  const quoted = /^"(.*)"$/.exec(raw) ?? /^'(.*)'$/.exec(raw);
  return quoted === null ? raw : (quoted[1] ?? "");
}

/**
 * 极简 frontmatter 读取：只解析顶层 `key: value` 标量（布尔/数字/引号字符串）。
 * 本卡需要的 `slides`/`export_format`/`template` 都在这层；嵌套结构交给平台 YAML。
 */
export function parseFrontmatter(text: string): Fm {
  const lines = linesOf(text);
  const end = frontmatterEnd(lines);
  const fm: Fm = {};
  if (end < 0) {
    return fm;
  }
  for (let index = 1; index < end; index += 1) {
    const match = FRONTMATTER_KEY_RE.exec(lines[index] ?? "");
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    if (key.length === 0) {
      continue;
    }
    fm[key] = parseScalar((match[2] ?? "").trim());
  }
  return fm;
}

/* ------------------------------------------------------------------------- */
/* 分页状态机                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * 分页：三标志（`inFence` / `inFrontmatter` / `inList`）皆假时的独立行 `---` 才是分页符。
 *
 * - 只有首行 `---` 进入 frontmatter 区，结束行也不计分页；
 * - fenced code 用三反引号或三波浪线，配对按首个字符；
 * - 列表项（行首缩进 + 列表符）内部的 `  ---` 不算分页（`***`/`___` 永不认）；
 * - 尾部只有一个空的「最后一页」时不产出（`# A\n---\n` = 1 页）；
 * - `slidesEnabled=false` / 缺省：不切页，整篇 1 页（`body` 为空时 0 页）。
 */
export function splitSlides(body: string, slidesEnabled: boolean): SlideBlock[] {
  if (body.length === 0) {
    return [];
  }
  const lines = linesOf(body);
  const lastIndex = lines.length - 1;
  if (!slidesEnabled) {
    return [{ index: 1, fromLine: 0, toLine: lastIndex }];
  }

  const separators: number[] = [];
  let inFence = false;
  let fenceChar = "";
  let inFrontmatter = false;
  let inList = false;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const line = index === 0 ? stripBom(raw) : raw;
    const trimmed = line.trim();

    if (index === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") {
        inFrontmatter = false;
      }
      continue;
    }

    if (isFenceLine(line)) {
      const char = line.trimStart()[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      inList = false;
      continue;
    }
    if (inFence) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (LIST_ITEM_RE.test(line.trimStart())) {
      inList = true;
    } else if (trimmed.length === 0) {
      // 空行不断开列表上下文（列表项可跨空行，`---` 仍属列表内）。
    } else if (indent > 0 && inList) {
      // 列表项续行。
    } else {
      inList = false;
    }

    if (trimmed === "---" && !inList) {
      separators.push(index);
    }
  }

  const blocks: SlideBlock[] = [];
  let from = 0;
  for (const separator of separators) {
    pushBlock(blocks, lines, from, separator - 1, false);
    from = separator + 1;
  }
  pushBlock(blocks, lines, from, lastIndex, blocks.length > 0);
  return blocks;
}

/** 只在区间内有内容时产出，避免 `---` 结尾多出一个空页。 */
function pushBlock(
  blocks: SlideBlock[],
  lines: readonly string[],
  from: number,
  to: number,
  dropEmptyTail: boolean,
): void {
  if (from > to) {
    return;
  }
  if (dropEmptyTail) {
    let hasContent = false;
    for (let index = from; index <= to; index += 1) {
      if ((lines[index] ?? "").trim().length > 0) {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) {
      return;
    }
  }
  blocks.push({ index: blocks.length + 1, fromLine: from, toLine: to });
}

/* ------------------------------------------------------------------------- */
/* export_format 校验与写入                                                   */
/* ------------------------------------------------------------------------- */

export interface ExportFormatPlan {
  ok: boolean;
  code?: "D004";
  exportFormat: number;
  /** `ok=true` 且缺省时需要补写一次；校验失败恒 false（写盘放在最后）。 */
  needsWrite: boolean;
}

/** `export_format` 只接受字面量 `1`；缺省补 1；其他值（含字符串 "1"、2、null）→ D004。 */
export function resolveExportFormat(fm: Fm | null | undefined): ExportFormatPlan {
  const raw = fm?.["export_format"];
  if (raw === undefined) {
    return { ok: true, exportFormat: DOC_EXPORT_FORMAT, needsWrite: true };
  }
  if (raw === DOC_EXPORT_FORMAT) {
    return { ok: true, exportFormat: DOC_EXPORT_FORMAT, needsWrite: false };
  }
  return { ok: false, code: DOC_CODE_FORMAT, exportFormat: DOC_EXPORT_FORMAT, needsWrite: false };
}

export interface DocFileHost {
  read(path: string): Promise<string>;
  process(path: string, fn: (data: string) => string): Promise<string>;
}

export interface ExportFormatWriteResult {
  ok: boolean;
  code?: "D004";
  exportFormat: number;
  writes: number;
}

/**
 * 读文件 → 校验 → 只有缺省时才写一次（`Vault.process`，`ANCHORS#VaultProcess`）。
 * `D004` 分支在读之后、写之前直接返回：文件 sha256 前后相等、`Vault.process` 调用数=0。
 * 第二次调用重新读文件（`export_format: 1` 已在盘上）→ 不再写（失败模式③的反例）。
 */
export async function fillExportFormat(host: DocFileHost, path: string): Promise<ExportFormatWriteResult> {
  const text = await host.read(path);
  const plan = resolveExportFormat(parseFrontmatter(text));
  if (!plan.ok) {
    return { ok: false, code: DOC_CODE_FORMAT, exportFormat: DOC_EXPORT_FORMAT, writes: 0 };
  }
  if (!plan.needsWrite) {
    return { ok: true, exportFormat: DOC_EXPORT_FORMAT, writes: 0 };
  }
  await host.process(path, (data) => insertExportFormat(data));
  return { ok: true, exportFormat: DOC_EXPORT_FORMAT, writes: 1 };
}

/** 在 frontmatter 起始 `---` 后插入 `export_format: 1`；已有 `1` 时原样返回（幂等）。 */
export function insertExportFormat(text: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (parseFrontmatter(text)["export_format"] === DOC_EXPORT_FORMAT) {
    return text;
  }
  const lines = linesOf(text);
  if (frontmatterEnd(lines) >= 0) {
    const next = [`export_format: ${DOC_EXPORT_FORMAT}`, ...lines.slice(1)];
    return [lines[0] ?? "---", ...next].join(eol);
  }
  return `---${eol}export_format: ${DOC_EXPORT_FORMAT}${eol}---${eol}${text}`;
}

/* ------------------------------------------------------------------------- */
/* 章节树 + parseDocStructure                                                 */
/* ------------------------------------------------------------------------- */

export interface ChapterBuildResult {
  chapters: ChapterNode[];
  warnings: DocWarning[];
  h1Lines: number[];
  title: string;
}

/** 单遍建树：栈里只留当前祖先链；跳级挂到最近的低一级下并记 D001 warning。O(L)。 */
export function buildChapters(body: string): ChapterBuildResult {
  const lines = linesOf(body);
  const fmEnd = frontmatterEnd(lines);
  const chapters: ChapterNode[] = [];
  const warnings: DocWarning[] = [];
  const stack: ChapterNode[] = [];
  const h1Lines: number[] = [];
  let title = "";
  let inFence = false;
  let fenceChar = "";

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const line = index === 0 ? stripBom(raw) : raw;
    if (fmEnd >= 0 && index <= fmEnd) {
      continue;
    }
    if (isFenceLine(line)) {
      const char = line.trimStart()[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = HEADING_RE.exec(line);
    if (match === null) {
      continue;
    }
    const level = (match[1] ?? "#").length;
    const text = (match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    const node: ChapterNode = { level, text, line: index, children: [] };
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent !== undefined && parent.level < level - 1) {
      warnings.push({
        code: "D001",
        line: index,
        message: `标题跳级：H${parent.level} → H${level}（挂到最近的 H${parent.level} 下）`,
      });
    }
    if (parent === undefined) {
      chapters.push(node);
    } else {
      parent.children.push(node);
    }
    stack.push(node);
    if (level === 1) {
      h1Lines.push(index);
      if (title.length === 0) {
        title = text;
      }
    }
  }

  return { chapters, warnings, h1Lines, title };
}

/**
 * 解析文档结构。失败模式：
 * - `D004`：`export_format` 存在且 ≠ 1（校验早于扫描/写盘）；
 * - `D001`：一级标题 0 个或 ≥2 个（边界表第 3 行），导出直接返回、不进渲染；
 * - 跳级只记 1 条 `D001` warning，`ok` 仍为 true，`###` 挂到最近的更低一级下。
 */
export function parseDocStructure(body: string, fm: Fm | null | undefined): DocParseResult {
  const frontmatter = fm ?? {};
  const plan = resolveExportFormat(frontmatter);
  if (!plan.ok) {
    return { ok: false, code: DOC_CODE_FORMAT, line: 0 };
  }

  const built = buildChapters(body);
  if (built.h1Lines.length !== 1) {
    return {
      ok: false,
      code: DOC_CODE_STRUCTURE,
      line: built.h1Lines.length === 0 ? 0 : (built.h1Lines[1] ?? 0),
    };
  }

  const slidesEnabled = frontmatter["slides"] === true;
  const kind: DocKind = slidesEnabled
    ? "slides"
    : frontmatter["template"] !== undefined || frontmatter["export_format"] !== undefined
      ? "doc"
      : "note";

  return {
    ok: true,
    doc: {
      kind,
      title: built.title,
      chapters: built.chapters,
      slides: splitSlides(body, slidesEnabled),
      exportFormat: plan.exportFormat,
      warnings: built.warnings,
    },
  };
}

/* ------------------------------------------------------------------------- */
/* flags.docs 三处门控（视图 / 命令 / 设置项）                                */
/* ------------------------------------------------------------------------- */

export interface FlagsHost {
  flags?: Record<string, boolean> | undefined;
}

/** 唯一判定入口：`registerView`、`addCommand`、设置页 docs 段都调它（失败模式④）。 */
export function docsEnabled(settings: FlagsHost | null | undefined): boolean {
  return settings?.flags?.["docs"] === true;
}

export interface DocsRegistrationPlan {
  enabled: boolean;
  viewType: string | null;
  commandId: string | null;
}

export function docsRegistrationPlan(settings: FlagsHost | null | undefined): DocsRegistrationPlan {
  const enabled = docsEnabled(settings);
  return {
    enabled,
    viewType: enabled ? DOC_VIEW_TYPE : null,
    commandId: enabled ? DOC_COMMAND_ID : null,
  };
}

export interface DocsCommand {
  id: string;
  name: string;
  callback: () => void;
}

export type DocsViewFactory = (leaf: unknown) => unknown;

export interface DocsHost {
  settings: FlagsHost | null | undefined;
  addCommand?: (command: DocsCommand) => void;
  registerView?: (type: string, create: DocsViewFactory) => void;
  createView?: DocsViewFactory;
  open?: () => void;
}

export interface DocsAttachment {
  enabled: boolean;
  viewRegistered: boolean;
  commandRegistered: boolean;
}

/**
 * 装配 docs 功能：`flags.docs=false` 时 registerView / addCommand 都不调（调用数=0）。
 * `host.createView` 由注册表注入（真实实现是 `doc-view.ts` 的 `DocOutlineView`），
 * 这样本文件保持对 `obsidian` 零依赖，A6 可在 Node 里数调用次数。
 */
export function attachDocs(host: DocsHost): DocsAttachment {
  const plan = docsRegistrationPlan(host.settings);
  if (!plan.enabled) {
    return { enabled: false, viewRegistered: false, commandRegistered: false };
  }
  let viewRegistered = false;
  if (host.registerView !== undefined && host.createView !== undefined) {
    host.registerView(DOC_VIEW_TYPE, host.createView);
    viewRegistered = true;
  }
  let commandRegistered = false;
  if (host.addCommand !== undefined) {
    host.addCommand({
      id: DOC_COMMAND_ID,
      name: DOC_COMMAND_NAME,
      callback: () => {
        host.open?.();
      },
    });
    commandRegistered = true;
  }
  (globalThis as Record<string, unknown>)["__SL_DOCS__"] = {
    viewType: DOC_VIEW_TYPE,
    commandId: DOC_COMMAND_ID,
    exportFormat: DOC_EXPORT_FORMAT,
    enabled: true,
  };
  return { enabled: true, viewRegistered, commandRegistered };
}

/* ------------------------------------------------------------------------- */
/* 设置页 docs 段（由 core/settings/tab.ts 调用；false 时返回 0 行）           */
/* ------------------------------------------------------------------------- */

export interface DocsSettingsRender {
  rendered: boolean;
  rows: number;
}

/** flag=false → 一段都不渲染（C-03 §4「命令/视图/设置项三处同时移除」）。 */
export function renderDocsSettings(
  container: HTMLElement,
  settings: FlagsHost | null | undefined,
): DocsSettingsRender {
  if (!docsEnabled(settings)) {
    return { rendered: false, rows: 0 };
  }
  container.createEl("div", {
    cls: "sl-docs-row",
    text: t("features.docs.a7617ccd", { v0: DOC_EXPORT_FORMAT }),
  });
  container.createEl("div", {
    cls: "sl-docs-row",
    text: t("features.docs.5c9f2b15"),
  });
  return { rendered: true, rows: 2 };
}
