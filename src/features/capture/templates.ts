/**
 * P-13 · 采集笔记模板（七键最小集合 + title 回退链）
 *
 * C-01 `type: source`：`source_kind` / `authors` / `year` / `doi` / `url` / `citekey` / `read_status`；
 * 卡面要求采集笔记 frontmatter **至少**含：
 *   `type / source_kind / url / title / captured_at / content_hash / schemaVersion`（`schemaVersion: 2`）。
 * 另按 A2 追加 `capture_status`（`ok` / `failed`）——采集结果必须可回读，不能靠正文猜。
 *
 * title 回退链（卡面动作 4）：`og:title` → `<title>` → 正文首行（≤80 字符）→ host。
 * 空 `url` 一律写空串 `""`（A2：不是 `undefined`、不是缺键）。
 */

import { contentHash as hashBody } from "./dedupe";

export const CAPTURE_SCHEMA_VERSION = 2 as const;

/** A1 逐键核对的七键（顺序即落盘顺序）。 */
export const CAPTURE_FRONTMATTER_KEYS = [
  "type",
  "source_kind",
  "url",
  "title",
  "captured_at",
  "content_hash",
  "schemaVersion",
] as const;
export type CaptureFrontmatterKey = (typeof CAPTURE_FRONTMATTER_KEYS)[number];

export type CaptureSourceKind = "web";
export type CaptureStatus = "ok" | "failed";

export interface CaptureFrontmatter {
  type: "source";
  source_kind: CaptureSourceKind;
  url: string;
  title: string;
  captured_at: string;
  content_hash: string;
  schemaVersion: 2;
  capture_status: CaptureStatus;
}

export interface CaptureNoteDraft {
  frontmatter: CaptureFrontmatter;
  /** 正文逐字（不 trim、不换行重排）：A2 要求「首尾空白不吞」。 */
  body: string;
  /** frontmatter + 正文的最终落盘文本。 */
  text: string;
}

export interface BuildNoteInput {
  sourceKind: CaptureSourceKind;
  url: string;
  text: string;
  capturedAt: string;
  captureStatus: CaptureStatus;
  title?: string;
  html?: string;
}

const MAX_TITLE_LENGTH = 80;

/** 单行化：HTML 实体解码 + 连续空白并 1 + trim。 */
function cleanTitle(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, " ").trim();
}

/** 只处理命名实体与十进制/十六进制数字实体（页面标题够用，不引第三方解析器）。 */
export function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ndash: "\u2013",
    mdash: "\u2014",
    hellip: "\u2026",
  };
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return named[body.toLowerCase()] ?? match;
  });
}

/** `og:title`：兼容 `property` 在 `content` 前后两种写法。 */
export function extractOgTitle(html: string): string | null {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const property = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (property === undefined || property.toLowerCase() !== "og:title") {
      continue;
    }
    const content = /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (content !== undefined && content.trim().length > 0) {
      return cleanTitle(content);
    }
  }
  return null;
}

/** `<title>…</title>`（含 `</title >` 这类宽松写法）。 */
export function extractHtmlTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (match === null) {
    return null;
  }
  const title = cleanTitle(match[1] ?? "");
  return title.length > 0 ? title : null;
}

/** 正文首行（跳过空行，行内首尾空白去掉）。 */
export function firstLine(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

/**
 * 卡面回退链：显式 title → og:title → `<title>` → 正文首行（≤80）→ host。
 * `title` 找不到时返回 `untitled`（剪贴板空文本且无 URL）。
 */
export function resolveTitle(input: { html?: string; text: string; url?: string; title?: string }): string {
  if (input.title !== undefined) {
    const explicit = cleanTitle(input.title);
    if (explicit.length > 0) {
      return explicit.slice(0, MAX_TITLE_LENGTH);
    }
  }
  if (input.html !== undefined) {
    const og = extractOgTitle(input.html);
    if (og !== null) {
      return og.slice(0, MAX_TITLE_LENGTH);
    }
    const htmlTitle = extractHtmlTitle(input.html);
    if (htmlTitle !== null) {
      return htmlTitle.slice(0, MAX_TITLE_LENGTH);
    }
  }
  const line = firstLine(input.text);
  if (line.length > 0 && line.length <= MAX_TITLE_LENGTH) {
    return line;
  }
  if (input.url !== undefined && input.url.length > 0) {
    try {
      return new URL(input.url).host.toLowerCase();
    } catch {
      // 落到 untitled
    }
  }
  return "untitled";
}

/**
 * 文件名 slug：小写、空白/非法字符转 `-`、去首尾点横线、≤80。
 * `Same Title` → `same-title`；中文原样保留（vault 允许）。
 */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[<>:"/\\|?*#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-]+/, "")
    .replace(/[.\-]+$/, "")
    .slice(0, MAX_TITLE_LENGTH);
  return slug.length > 0 ? slug : "untitled";
}

/**
 * 同名不覆盖（A6）：`Inbox/same-title.md` 已存在 → `Inbox/same-title-1.md`。
 * 调用方传 `exists`，同一批次里刚 create 的路径也必须能被看见。
 */
export function notePath(folder: string, title: string, exists: (path: string) => boolean): string {
  const base = slugify(title);
  const root = folder.replace(/\/+$/, "");
  for (let index = 0; index < 1000; index += 1) {
    const name = index === 0 ? base : `${base}-${index}`;
    const candidate = `${root}/${name}.md`;
    if (!exists(candidate)) {
      return candidate;
    }
  }
  throw new Error(`capture: 同名笔记超过上限（${base}）`);
}

const SAFE_SCALAR_RE = /^[A-Za-z0-9_./?=&%+@:-]+$/;
const RESERVED_SCALAR_RE = /^(true|false|null|yes|no|on|off|[-+]?\d+(?:\.\d+)?)$/i;

/** YAML 标量：空串必须写 `""`（A2）；会歧义/含空格的值加双引号（JSON 转义兼容 YAML）。 */
function yamlScalar(value: string | number): string {
  if (typeof value === "number") {
    return String(value);
  }
  if (value.length === 0) {
    return '""';
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return JSON.stringify(value);
  }
  if (!SAFE_SCALAR_RE.test(value) || RESERVED_SCALAR_RE.test(value) || value.startsWith("-")) {
    return JSON.stringify(value);
  }
  return value;
}

export function renderFrontmatter(frontmatter: CaptureFrontmatter): string {
  const lines = [
    `type: ${yamlScalar(frontmatter.type)}`,
    `source_kind: ${yamlScalar(frontmatter.source_kind)}`,
    `url: ${yamlScalar(frontmatter.url)}`,
    `title: ${yamlScalar(frontmatter.title)}`,
    `captured_at: ${yamlScalar(frontmatter.captured_at)}`,
    `content_hash: ${yamlScalar(frontmatter.content_hash)}`,
    `schemaVersion: ${yamlScalar(frontmatter.schemaVersion)}`,
    `capture_status: ${yamlScalar(frontmatter.capture_status)}`,
  ];
  return `---\n${lines.join("\n")}\n---\n`;
}

/** 落盘文本 = frontmatter + 正文逐字（正文前不再插空行，避免吞/加空白）。 */
export function renderNote(draft: CaptureNoteDraft): string {
  return renderFrontmatter(draft.frontmatter) + draft.body;
}

/** `buildNote(input)`（卡面接口契约）：采集输入 → 七键 frontmatter + 正文。 */
export function buildNote(input: BuildNoteInput): CaptureNoteDraft {
  const title = resolveTitle({ html: input.html, text: input.text, url: input.url, title: input.title });
  const frontmatter: CaptureFrontmatter = {
    type: "source",
    source_kind: input.sourceKind,
    url: input.url,
    title,
    captured_at: input.capturedAt,
    content_hash: hashBody(input.text),
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    capture_status: input.captureStatus,
  };
  const draft: CaptureNoteDraft = { frontmatter, body: input.text, text: "" };
  draft.text = renderNote(draft);
  return draft;
}

/* ------------------------------ 最小 YAML 读取 ------------------------------ */

export interface ParsedCaptureNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === '""' || value === "''") {
    return "";
  }
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (/^-?\d+$/.test(value)) {
    return Number(value);
  }
  if (value === "true" || value === "false") {
    return value === "true";
  }
  return value;
}

/**
 * 读回采集笔记：只认本模块写出的 `key: scalar` 形态（去重扫描 / A7 读回用）。
 * 坏 YAML 不抛异常，返回空 frontmatter + 原文正文。
 */
export function parseCaptureNote(text: string): ParsedCaptureNote {
  if (!text.startsWith("---\n")) {
    return { frontmatter: {}, body: text };
  }
  const end = text.indexOf("\n---\n", 4);
  if (end === -1) {
    return { frontmatter: {}, body: text };
  }
  const rawFrontmatter = text.slice(4, end);
  const body = text.slice(end + 5);
  const frontmatter: Record<string, unknown> = {};
  for (const line of rawFrontmatter.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):\s?(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const key = match[1];
    if (key === undefined) {
      continue;
    }
    frontmatter[key] = parseScalar(match[2] ?? "");
  }
  return { frontmatter, body };
}
