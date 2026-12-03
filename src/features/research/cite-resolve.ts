/**
 * P-43 · 引用解析与三种样式格式化（纯函数，不 import obsidian）。
 *
 * - `scanCitations(body)`：**单遍字符扫描**（无每字符正则），状态 `{inFence, inCode, inFrontmatter}`；
 *   跳过 frontmatter、fenced code（``` / ~~~）、行内 code；遇到 `@` 且前字符为行首/空白/`(`
 *   时起 token，读到非 `[A-Za-z0-9_-]` 止 → `{citekey(小写), offset, line}`。
 *   复杂度 O(L)（L = 正文字符数），内存 O(c)（c = 引用数）。
 * - `formatCitation(note, style, index)`：APA / MLA / GB-T 7714 三样式纯函数；作者数上限 20，
 *   APA 超 20 取前 19 + `et al.`，MLA 取前 2 + `et al.`，GB-T 取前 3 + `等`；
 *   作者为空输出 `Anon.`（APA 边界表第 3 行 `Anon. (2024).`），缺 `year` 输出 `n.d.`。
 *   未实现的样式（边界表第 2 行 `style: "chicago"`）→ `formatCitationChecked` 返回
 *   `{ok:false, code:"S002", text:"@citekey"}`（原文未替换）；`formatCitation` 直接返回原文。
 * - 复杂度 O(k)，k = min(作者数, 20)；模块顶层常量，无每调用 `new RegExp`（卡面失败模式③）。
 */

import {
  CITATION_STYLE_VALUES,
  type CitationStyle,
  type SourceNote,
} from "./source-schema";

/** 作者数上限（卡面「作者数上限 20」）。 */
export const MAX_AUTHORS = 20;

export interface CitationRef {
  /** 归一（小写）后的 citekey。 */
  citekey: string;
  /** `@` 在正文中的字符下标（0-based）。 */
  offset: number;
  /** 1-based 行号。 */
  line: number;
}

export type FormatCitationResult =
  | { ok: true; text: string }
  | { ok: false; code: "S002"; text: string };

function isKeyChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 // -
  );
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** `@` 前只允许行首 / 空白 / `(`（卡面算法）。 */
function isTokenBoundary(body: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = body.charCodeAt(index - 1);
  return prev === 40 || isWhitespace(prev);
}

/** frontmatter 结束偏移（含收尾 `---` 行）；没有 frontmatter 返回 -1。 */
function frontmatterEnd(text: string): number {
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (opening === null) {
    return -1;
  }
  const closing = /^---[ \t]*(?:\r?\n|$)/gm;
  closing.lastIndex = opening[0].length;
  const match = closing.exec(text);
  if (match === null) {
    return -1;
  }
  return match.index + match[0].length;
}

/** 该位置（必须在行首）是否是 fenced code 的围栏：≤3 空格 + 3 个以上 ` 或 ~。 */
function fenceAt(text: string, index: number): { char: string; len: number } | null {
  let cursor = index;
  let spaces = 0;
  while (cursor < text.length && text[cursor] === " " && spaces < 3) {
    cursor += 1;
    spaces += 1;
  }
  const ch = text[cursor];
  if (ch !== "`" && ch !== "~") {
    return null;
  }
  let len = 0;
  while (cursor + len < text.length && text[cursor + len] === ch) {
    len += 1;
  }
  return len >= 3 ? { char: ch, len } : null;
}

/**
 * 单遍扫描正文里的 `@citekey`。逐字符推进，不构造正则、不切分整篇正文。
 */
export function scanCitations(body: string): CitationRef[] {
  const refs: CitationRef[] = [];
  if (typeof body !== "string" || body.length === 0) {
    return refs;
  }

  const fmEnd = frontmatterEnd(body);
  let index = fmEnd >= 0 ? fmEnd : 0;
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (body.charCodeAt(cursor) === 10) {
      line += 1;
    }
  }

  let mode: "normal" | "fence" | "code" = "normal";
  let fenceChar = "";
  let fenceLen = 0;
  let tickLen = 0;

  while (index < body.length) {
    const ch = body[index];

    if (mode === "fence") {
      if (ch === "\n") {
        line += 1;
        index += 1;
        continue;
      }
      const atLineStart = index === 0 || body[index - 1] === "\n";
      if (atLineStart) {
        const fence = fenceAt(body, index);
        if (fence !== null && fence.char === fenceChar && fence.len >= fenceLen) {
          mode = "normal";
        }
      }
      const newline = body.indexOf("\n", index);
      if (newline < 0) {
        break;
      }
      index = newline;
      continue;
    }

    if (mode === "code") {
      if (ch === "`") {
        let run = 0;
        while (index + run < body.length && body[index + run] === "`") {
          run += 1;
        }
        if (run === tickLen) {
          mode = "normal";
        }
        index += run;
        continue;
      }
      if (ch === "\n") {
        line += 1;
      }
      index += 1;
      continue;
    }

    // normal
    const atLineStart = index === 0 || body[index - 1] === "\n";
    if (atLineStart) {
      const fence = fenceAt(body, index);
      if (fence !== null) {
        mode = "fence";
        fenceChar = fence.char;
        fenceLen = fence.len;
        const newline = body.indexOf("\n", index);
        if (newline < 0) {
          break;
        }
        index = newline;
        continue;
      }
    }

    if (ch === "`") {
      let run = 0;
      while (index + run < body.length && body[index + run] === "`") {
        run += 1;
      }
      mode = "code";
      tickLen = run;
      index += run;
      continue;
    }

    if (
      ch === "@" &&
      isTokenBoundary(body, index) &&
      index + 1 < body.length &&
      isKeyChar(body.charCodeAt(index + 1))
    ) {
      let end = index + 1;
      while (end < body.length && isKeyChar(body.charCodeAt(end))) {
        end += 1;
      }
      refs.push({ citekey: body.slice(index + 1, end).toLowerCase(), offset: index, line });
      index = end;
      continue;
    }

    if (ch === "\n") {
      line += 1;
    }
    index += 1;
  }

  return refs;
}

/** citekey（小写）→ note 的查找 Map；P-45 的断链检测复用这份 Map。 */
export function buildCiteMap(notes: readonly SourceNote[]): Map<string, SourceNote> {
  const map = new Map<string, SourceNote>();
  for (const note of notes) {
    map.set(note.citekey.toLowerCase(), note);
  }
  return map;
}

export interface ResolvedCitation extends CitationRef {
  note?: SourceNote;
}

/** 扫正文并查 Map（未命中的引用只给 citekey/offset/line，不抛异常）。 */
export function resolveCitations(body: string, notes: readonly SourceNote[]): ResolvedCitation[] {
  const map = buildCiteMap(notes);
  return scanCitations(body).map((ref) => {
    const note = map.get(ref.citekey);
    return note === undefined ? { ...ref } : { ...ref, note };
  });
}

/** 统一加句点，避免样式拼接出现 `..` 或漏句点。 */
function ensurePeriod(text: string): string {
  return text.endsWith(".") ? text : `${text}.`;
}

/** `year` 0 = 未知（C-01 §2）；缺年份输出 `n.d.`。 */
function yearLabel(year: number): string {
  return typeof year === "number" && Number.isFinite(year) && year !== 0 ? String(year) : "n.d.";
}

function familyAndGiven(author: string): { family: string; given: string } {
  const comma = author.indexOf(",");
  if (comma < 0) {
    return { family: author.trim(), given: "" };
  }
  return { family: author.slice(0, comma).trim(), given: author.slice(comma + 1).trim() };
}

/** `Doe, J.` → `J. Doe`（MLA 的第 2 位起用「名在前」）。 */
function mlaName(author: string): string {
  const { family, given } = familyAndGiven(author);
  if (given.length === 0) {
    return family;
  }
  return `${given} ${family}`;
}

/** `Doe, J.` → `Doe J`（GB-T 7714 的「姓 + 名缩写」）。 */
function gbtName(author: string): string {
  const { family, given } = familyAndGiven(author);
  const initials = given
    .split(/[\s.]+/)
    .filter((part) => part.length > 0)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .filter((part) => part.length > 0)
    .join(" ");
  return initials.length === 0 ? family : `${family} ${initials}`;
}

/** APA：≤20 全列（末位前 `&`）；>20 前 19 位 + `et al.`；空 → `Anon.`。 */
function apaAuthors(authors: readonly string[]): string {
  if (authors.length === 0) {
    return "Anon.";
  }
  if (authors.length > MAX_AUTHORS) {
    return `${authors.slice(0, MAX_AUTHORS - 1).join(", ")}, et al.`;
  }
  if (authors.length === 1) {
    return authors[0] ?? "Anon.";
  }
  const head = authors.slice(0, -1).join(", ");
  const tail = authors[authors.length - 1] ?? "";
  return `${head}, & ${tail}`;
}

/** MLA：1 位单列；2 位 `A, and B`；>2 前 2 位 + `et al.`；空 → `Anon.`。 */
function mlaAuthors(authors: readonly string[]): string {
  if (authors.length === 0) {
    return "Anon.";
  }
  if (authors.length === 1) {
    return authors[0] ?? "Anon.";
  }
  const first = authors[0] ?? "Anon.";
  const second = mlaName(authors[1] ?? "");
  if (authors.length === 2) {
    return `${first}, and ${second}`;
  }
  return `${first}, ${second}, et al.`;
}

/** GB-T 7714：≤3 全列；>3 前 3 位 + `等`；空 → `Anon`。 */
function gbtAuthors(authors: readonly string[]): string {
  if (authors.length === 0) {
    return "Anon";
  }
  if (authors.length > 3) {
    return `${authors.slice(0, 3).map(gbtName).join(", ")}, 等`;
  }
  return authors.map(gbtName).join(", ");
}

/** DOI/URL 落点：DOI 优先（卡面被否方案②：.bib 不是权威存储，DOI 只在属性里）。 */
function locator(note: SourceNote): string {
  if (typeof note.doi === "string" && note.doi.length > 0) {
    return `https://doi.org/${note.doi}`;
  }
  return typeof note.url === "string" ? note.url : "";
}

function apaEntry(note: SourceNote): string {
  const authors = ensurePeriod(apaAuthors(note.authors));
  const title = ensurePeriod(note.title ?? note.citekey);
  const tail = locator(note);
  return `${authors} (${yearLabel(note.year)}). ${title}${tail.length > 0 ? ` ${tail}` : ""}`;
}

function mlaEntry(note: SourceNote): string {
  const authors = ensurePeriod(mlaAuthors(note.authors));
  const title = `"${ensurePeriod(note.title ?? note.citekey)}"`;
  const tail = locator(note);
  return `${authors} ${title} ${yearLabel(note.year)}.${tail.length > 0 ? ` ${tail}.` : ""}`;
}

function gbtEntry(note: SourceNote, index: number): string {
  const typeCode = note.source_kind === "book" ? "M" : note.source_kind === "web" ? "EB/OL" : "J";
  const authors = ensurePeriod(gbtAuthors(note.authors));
  const title = `${note.title ?? note.citekey}[${typeCode}].`;
  const tail = locator(note);
  return `[${index}] ${authors} ${title} (${yearLabel(note.year)}).${tail.length > 0 ? ` ${tail}.` : ""}`;
}

function isCitationStyle(style: string): style is CitationStyle {
  return (CITATION_STYLE_VALUES as readonly string[]).includes(style);
}

/**
 * 带 `ok` 的格式化入口（引用面板/正文渲染用）：未实现的样式 → `S002` + 原文 `@citekey`。
 * A5 的逐字比对用 `formatCitation`（ok 时 text 与它完全一致）。
 */
export function formatCitationChecked(
  note: SourceNote,
  style: CitationStyle | string,
  index = 1,
): FormatCitationResult {
  if (!isCitationStyle(style)) {
    return { ok: false, code: "S002", text: `@${note.citekey}` };
  }
  const safeIndex = Number.isInteger(index) && index > 0 ? index : 1;
  if (style === "apa") {
    return { ok: true, text: apaEntry(note) };
  }
  if (style === "mla") {
    return { ok: true, text: mlaEntry(note) };
  }
  return { ok: true, text: gbtEntry(note, safeIndex) };
}

/**
 * 单次格式化（A2 的测量对象；A5 的逐字比对对象）。
 * 未实现的样式返回原文 `@citekey`（边界表第 2 行「返回原文 @citekey 未替换」）。
 */
export function formatCitation(
  note: SourceNote,
  style: CitationStyle | string,
  index = 1,
): string {
  return formatCitationChecked(note, style, index).text;
}
