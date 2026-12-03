/**
 * Sunlight · P-36 · 保存时格式化规则（C-08 §4.2–4.3 + 本卡标题层级规则）
 *
 * 单遍状态机：逐行分派 `frontmatter | fence | heading | list | text`，复杂度 O(L)（L=行数）。
 * 规则（只做契约列出的项，不做表格对齐/标点替换/中英文加空格）：
 * 1. 行尾统一 LF；文件末尾恰好一个换行；
 * 2. 删行尾空白；连续空行压成一个（frontmatter 与围栏内不参与）；
 * 3. 列表符号统一 `- `，checkbox 统一 `- [ ]` / `- [x]`，只动行首标记、不动缩进；
 * 4. 标题层级 `level = min(n, 4)`：`#####` 及更深降到 `####`，文档首行 `#` 一级标题不降级；
 * 5. frontmatter 内逐字不动（行号 ≤ frontmatter 末行一律跳过）；
 * 6. 围栏代码块内逐字不动；同长度 fence 才闭合，未闭合到文末则其后全部跳过（计 `skipped_fence`）。
 *
 * 预算：`estimateFormatMs()` 按每行 0.04ms 做保守预估，10k 行 > 200ms → 保存钩子走
 * `skipped_budget` 分支（卡片边界表第 6 行），此处只提供判定，不在这里放弃。
 */

/** C-08 §4.5：`last-updated` 的键名（写入走 save-hook，本文件不碰 frontmatter）。 */
export const LAST_UPDATED_KEY = "last-updated";

/** C-08 §4.5 / AU06：`last-updated` 变化 < 60 秒不写。 */
export const LAST_UPDATED_WINDOW_MS = 60_000;

/** 保存钩子单次耗时预算（A2/A3 阈值）。 */
export const SAVE_LATENCY_BUDGET_MS = 200;

/**
 * 预估系数：0.04ms/行（保守值）。10k 行 → 400ms > 200ms，走 `skipped_budget`；
 * 1k 语料 → 40ms，正常格式化。真实单遍格式化在 1k 行上约 0.2–0.5ms，
 * 这里故意取保守值，避免慢设备/超长行在保存路径上顶到 200ms。
 */
export const ESTIMATE_MS_PER_LINE = 0.04;

/** 行数预算：超过即放弃格式化（5000 × 0.04 = 200ms）。 */
export const FORMAT_LINE_BUDGET = Math.floor(SAVE_LATENCY_BUDGET_MS / ESTIMATE_MS_PER_LINE);

export type BodyLineKind = "frontmatter" | "fence" | "heading" | "list" | "text";

export interface FormatResult {
  text: string;
  /** 实际被修改/删除的行数（逐字相同则为 0，A5 的「改动行数=0」口径）。 */
  changed: number;
  /** 未闭合围栏：1 = 其后内容全部跳过。 */
  skipped_fence: number;
  lines_in: number;
  lines_out: number;
}

export interface FormatEstimate {
  lines: number;
  estimate_ms: number;
  over_budget: boolean;
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return text.endsWith("\n") ? lines - 1 : lines;
}

export function estimateFormatMs(text: string): FormatEstimate {
  const lines = countLines(text);
  const estimateMs = lines * ESTIMATE_MS_PER_LINE;
  return {
    lines,
    estimate_ms: Number(estimateMs.toFixed(3)),
    over_budget: lines > FORMAT_LINE_BUDGET,
  };
}

function stripTrailingWhitespace(line: string): string {
  return line.replace(/[ \t]+$/u, "");
}

interface FenceState {
  char: string;
  length: number;
}

/** 围栏开：≤3 个前导空格 + 3 个以上同种反引号/波浪号（反引号 fence 的 info 串里不能再有反引号）。 */
export function matchFenceOpen(line: string): FenceState | null {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
  if (match === null) {
    return null;
  }
  const marker = match[1] ?? "";
  const info = match[2] ?? "";
  if (marker.startsWith("`") && info.includes("`")) {
    return null;
  }
  return { char: marker.slice(0, 1), length: marker.length };
}

/** 闭：同长度 fence（卡片边界表第 2 行「同长度 fence 才闭合」），其后只允许空白。 */
export function isFenceClose(line: string, fence: FenceState): boolean {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
  if (match === null) {
    return false;
  }
  const marker = match[1] ?? "";
  return marker.slice(0, 1) === fence.char && marker.length === fence.length;
}

/** 标题：`level = min(n, 4)`；只换行首井号，正文原样。 */
function formatHeading(line: string): string {
  const match = /^(#{1,6})([ \t]+)(.*)$/u.exec(line);
  if (match === null) {
    return line;
  }
  const hashes = match[1] ?? "";
  const gap = match[2] ?? " ";
  const content = stripTrailingWhitespace(match[3] ?? "");
  const level = Math.min(hashes.length, 4);
  return `${"#".repeat(level)}${gap}${content}`;
}

/** 列表：行首标记统一 `- `；checkbox 统一 `- [ ]` / `- [x]`；缩进原样。 */
function formatList(line: string): string {
  const match = /^([ \t]*)([*+-])([ \t]+)(.*)$/u.exec(line);
  if (match === null) {
    return line;
  }
  const indent = match[1] ?? "";
  const body = match[4] ?? "";
  const checkbox = /^\[([ xX])\]([ \t]+)(.*)$/u.exec(body);
  if (checkbox !== null) {
    const mark = (checkbox[1] ?? " ").toLowerCase() === "x" ? "x" : " ";
    return `${indent}- [${mark}] ${checkbox[3] ?? ""}`;
  }
  return `${indent}- ${body}`;
}

/** 逐行分类（状态机分派表）：调用方已排除 frontmatter 与围栏内。 */
export function classifyLine(line: string): BodyLineKind {
  if (matchFenceOpen(line) !== null) {
    return "fence";
  }
  if (/^#{1,6}[ \t]+/u.test(line)) {
    return "heading";
  }
  if (/^[ \t]*[*+-][ \t]+/u.test(line)) {
    return "list";
  }
  return "text";
}

/** 格式化单行（不含 frontmatter/fence；入参须已去掉行尾空白）。 */
export function formatBodyLine(line: string): string {
  switch (classifyLine(line)) {
    case "heading":
      return formatHeading(line);
    case "list":
      return formatList(line);
    default:
      return line;
  }
}

/**
 * C-08 §4：格式化整篇笔记。纯函数，不改入参、不读库。
 * `changed` 计「被改写或删除的行数」：4 个 `*` 列表项 + 1 个 `#####` 标题 + 2 个被压掉的空行 = 7。
 */
export function formatNote(input: string): FormatResult {
  const normalized = input.replace(/\r\n?/gu, "\n");
  const endsWithNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (endsWithNewline) {
    lines.pop();
  }
  const linesIn = lines.length;

  const out: string[] = [];
  let changed = 0;
  let skippedFence = 0;

  // ---------------------------------------------------------------- frontmatter
  let frontmatterEnd = -1;
  if ((lines[0] ?? "") === "---") {
    frontmatterEnd = lines.length - 1;
    for (let index = 1; index < lines.length; index += 1) {
      if ((lines[index] ?? "") === "---") {
        frontmatterEnd = index;
        break;
      }
    }
  }
  for (let index = 0; index <= frontmatterEnd; index += 1) {
    out.push(lines[index] ?? "");
  }

  // ---------------------------------------------------------------- body 单遍状态机
  let fence: FenceState | null = null;
  let previousBlank = false;
  for (let index = frontmatterEnd + 1; index < lines.length; index += 1) {
    const original = lines[index] ?? "";

    if (fence !== null) {
      out.push(original);
      if (isFenceClose(original, fence)) {
        fence = null;
      }
      previousBlank = false;
      continue;
    }

    const opening = matchFenceOpen(original);
    if (opening !== null) {
      fence = opening;
      out.push(original);
      previousBlank = false;
      continue;
    }

    const trimmed = stripTrailingWhitespace(original);
    if (trimmed === "") {
      if (previousBlank) {
        changed += 1;
        continue;
      }
      if (trimmed !== original) {
        changed += 1;
      }
      out.push("");
      previousBlank = true;
      continue;
    }

    previousBlank = false;
    const formatted = formatBodyLine(trimmed);
    if (formatted !== original) {
      changed += 1;
    }
    out.push(formatted);
  }

  if (fence !== null) {
    skippedFence = 1;
  }

  // 文件末尾恰好一个换行：尾部空行全部去掉（每去掉一行计 1 处改动）。
  while (out.length > 0 && (out[out.length - 1] ?? "") === "") {
    out.pop();
    changed += 1;
  }
  if (out.length > 0 && !endsWithNewline) {
    changed += 1;
  }

  const text = out.length === 0 ? "" : `${out.join("\n")}\n`;
  return {
    text,
    changed,
    skipped_fence: skippedFence,
    lines_in: linesIn,
    lines_out: out.length,
  };
}

/** 只判定是否需要放弃格式化；保存钩子用它打 `skipped_budget`。 */
export function shouldSkipBudget(text: string): boolean {
  return estimateFormatMs(text).over_budget;
}

/**
 * 去掉 frontmatter 里的 `last-updated:` 行后再比较正文：
 * `processFrontMatter` 写回 last-updated 后磁盘内容会变，但「用户内容」没变，
 * 保存钩子用本函数判断 A5 的「内容未变」。
 */
export function stripLastUpdatedLine(text: string): string {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  if ((lines[0] ?? "") !== "---") {
    return normalized;
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "") === "---") {
      end = index;
      break;
    }
  }
  if (end === -1) {
    return normalized;
  }
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const inFrontmatterBody = index > 0 && index < end;
    if (inFrontmatterBody && new RegExp(`^${LAST_UPDATED_KEY}[ \\t]*:`, "u").test(lines[index] ?? "")) {
      continue;
    }
    kept.push(lines[index] ?? "");
  }
  return kept.join("\n");
}

