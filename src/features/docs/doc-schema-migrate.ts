/**
 * P-47 · `lecture@1 → lecture@2` 迁移（覆盖 F6/L8 A4）。
 *
 * v1 语义：「每个 `#` 标题即一页」——渲染器按标题硬切页，没有任何分页标记。
 * v2 语义：正文独立行 `---` 分页 + frontmatter `slides: true`，版号 `template: lecture@2`，
 * `export_format: 1`（C-01 未知字段原样保留）。
 *
 * 迁移动作：
 *  - `slides: true`、`template: lecture@2`、`export_format: 1` 写进 fm（其余键不动，键序保持）；
 *  - 对首个标题之外的每个 ATX 标题，在标题行前插入一行 `---`；
 *  - 插入位置从后往前累积行位移（失败模式②：两页之间丢内容；从后往前插不会算错行号）；
 *  - 跳过 frontmatter 区与 fenced code 里的 `#` 行（那不是标题）；
 *  - 幂等：`template !== lecture@1` 直接返回 `changed=[]`，正文逐字节不变。
 */

import type { Fm } from "./doc-schema";

export interface TemplateMigrationResult {
  fm: Fm;
  body: string;
  /** 逐项变更记录；空数组 = 已是 v2（二次迁移）。 */
  changed: string[];
}

export const TEMPLATE_V1 = "lecture@1";
export const TEMPLATE_V2 = "lecture@2";
export const MIGRATED_EXPORT_FORMAT = 1 as const;

const HEADING_RE = /^(#{1,6})[ \t]+/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

function linesOf(text: string): string[] {
  return text.split(/\r?\n/);
}

function stripBom(line: string): string {
  return line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
}

/** 首行 `---` 到下一个 `---` 的行号（含结束行）；无 frontmatter 返回 -1。 */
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

/** 迁移时正文里真正参与分页的标题行号（0-based，跳过 frontmatter 与 fenced code）。 */
export function headingLinesOf(body: string): number[] {
  const lines = linesOf(body);
  const fmEnd = frontmatterEnd(lines);
  const headings: number[] = [];
  let inFence = false;
  let fenceChar = "";
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const line = index === 0 ? stripBom(raw) : raw;
    if (fmEnd >= 0 && index <= fmEnd) {
      continue;
    }
    if (FENCE_RE.test(line)) {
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
    if (HEADING_RE.test(line)) {
      headings.push(index);
    }
  }
  return headings;
}

/**
 * 迁移一条 v1 笔记。返回新的 `fm`/`body`（不改入参），`changed` 为空表示无需迁移。
 * 二次调用见 `tests/unit/doc-migrate.spec.ts` 的 A4：`changed.length === 0` 且正文逐字节相等。
 */
export function migrateTemplateV1toV2(fm: Fm, body: string): TemplateMigrationResult {
  const current = fm["template"];
  if (current !== TEMPLATE_V1) {
    return { fm, body, changed: [] };
  }

  const changed: string[] = [];
  const nextFm: Fm = { ...fm };
  if (nextFm["slides"] !== true) {
    nextFm["slides"] = true;
    changed.push("slides: true");
  }
  if (nextFm["template"] !== TEMPLATE_V2) {
    nextFm["template"] = TEMPLATE_V2;
    changed.push(`template: ${TEMPLATE_V1} → ${TEMPLATE_V2}`);
  }
  if (nextFm["export_format"] !== MIGRATED_EXPORT_FORMAT) {
    nextFm["export_format"] = MIGRATED_EXPORT_FORMAT;
    changed.push(`export_format: ${MIGRATED_EXPORT_FORMAT}`);
  }

  const inserted = insertPageBreaks(body);
  if (inserted.body !== body) {
    changed.push(`body: 插入 ${inserted.count} 个分页符`);
  }
  return { fm: nextFm, body: inserted.body, changed };
}

/**
 * 从后往前插 `---`：先算出所有标题行，倒序写进新数组，避免前面插一行后面全位移。
 * EOL 跟随原文（CRLF 文件插 `---\r\n`）。
 */
export function insertPageBreaks(body: string): { body: string; count: number } {
  const headings = headingLinesOf(body);
  if (headings.length <= 1) {
    return { body, count: 0 };
  }
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = linesOf(body);
  let count = 0;
  // 跳过第一个标题；其余每个标题前插一行 `---`。倒序处理保证行号不漂移。
  for (let index = headings.length - 1; index >= 1; index -= 1) {
    const line = headings[index];
    if (line === undefined) {
      continue;
    }
    lines.splice(line, 0, "---");
    count += 1;
  }
  return { body: lines.join(eol), count };
}

/** 幂等判据的辅助：把迁移插入的独立 `---` 行去掉后应还原原文（验收「两页之间不丢内容」）。 */
export function stripInsertedPageBreaks(body: string): string {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = linesOf(body);
  const headings = headingLinesOf(body);
  const inserted = new Set<number>();
  for (const line of headings.slice(1)) {
    if (line > 0 && (lines[line - 1] ?? "").trim() === "---") {
      inserted.add(line - 1);
    }
  }
  const kept = lines.filter((_line, index) => !inserted.has(index));
  return kept.join(eol);
}
