import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-59 · 剪藏（`type: clip`）schema：八键、值域校验、未知键透传、`source_hash`
 *
 * 契约：C-01 §2/§7.3（`schemaVersion: 2`；clip 四键 `title`/`clipped_at`/`source_hash`/`site_template`
 * 按 ADR-08 作为「新增可选字段」追加，不改既有七类字段名）、C-03 `capture.dedupeWindowDays`、
 * C-07（`clipped_at` 用 ISO-8601 带偏移，本地日期换算走 `core/time/dates`）。
 *
 * 边界口径（卡面附录 + A5，两处冲突处按 A5 验收断言执行，见 `QA/P-59/run.log`）：
 *  - `url` 非 http/https（`file:`、`javascript:`、无 scheme）→ `CLIP-BAD-SCHEME`，调用方不写盘；
 *  - `clipped_at` 非法（如 `2026-13-45`）→ `CLIP-BAD-DATE`，不写盘；
 *  - `site_template` 显式指向模板表里不存在的 id → `CLIP-BAD-TEMPLATE`，不写盘、不落默认值；
 *  - 模板表为空 / 未给 `site_template` → 落 `site_template: "default"` 并记 `CLIP-BAD-TEMPLATE`（警告），
 *    八键照写；排序时非法 `clipped_at` 排最后且不抛异常（`compareClipsByClippedAt`）。
 *
 * `source_hash = sha256(stripNoise(normalize(body)))`（卡面算法）；`sha256Hex` 与
 * `dedupeKey` 同一份 core 实现，不在本域复制。
 */

import { sha256Hex } from "../../core/hash/sha";
import { parseIsoDate } from "../../core/time/dates";

/** C-01 `schemaVersion`（数字 2，不是字符串）。 */
export const CLIP_SCHEMA_VERSION = 2 as const;

/** 卡面「八键」，顺序即落盘顺序。 */
export const CLIP_KEYS = [
  "type",
  "schemaVersion",
  "title",
  "url",
  "clipped_at",
  "source_hash",
  "site_template",
  "capture_status",
] as const;

export type ClipKey = (typeof CLIP_KEYS)[number];

export const CLIP_TYPE = "clip" as const;
export const DEFAULT_SITE_TEMPLATE = "default";
/**
 * P-61：C-01/ADR-08 的 clip 追加域把 `capture_status` 定为三值（`ok`/`degraded`/`failed`，默认 `ok`）。
 * P-59 只落了 ok/failed；本卡补 `degraded`（无网/隐私拦截仍落笔记，但不静默改 ok）。
 */
export type ClipCaptureStatus = "ok" | "degraded" | "failed";
export type ClipErrorCode = "CLIP-BAD-SCHEME" | "CLIP-BAD-DATE" | "CLIP-BAD-TEMPLATE";
export type ClipField = "url" | "clipped_at" | "site_template";

export interface ClipFrontmatter {
  type: typeof CLIP_TYPE;
  schemaVersion: typeof CLIP_SCHEMA_VERSION;
  title: string;
  url: string;
  clipped_at: string;
  source_hash: string;
  site_template: string;
  capture_status: ClipCaptureStatus;
  /** C-01 §1.1：未知键读时忽略、写时逐字保留（如 `supersedes`、迁移遗留键）。 */
  [key: string]: unknown;
}

export interface ClipBuildInput {
  url: unknown;
  clipped_at: unknown;
  title?: unknown;
  /** 页面正文/HTML，用 `sourceHash()` 计算 `source_hash`。 */
  body?: string;
  /** 已有 `source_hash`（64 hex）时直接复用；否则由 `body` 计算。 */
  source_hash?: unknown;
  site_template?: unknown;
  capture_status?: unknown;
  /** 模板表里已知的模板 id；`null` = 调用方没有模板表（跳过 id 校验）。 */
  templateIds?: readonly string[] | null;
  /** 未知键透传（C-01 §1.1）；与八键同名时以 schema 校验值为准。 */
  extra?: Record<string, unknown>;
}

export type ClipBuildResult =
  | { ok: true; frontmatter: ClipFrontmatter; warnings: ClipErrorCode[] }
  | { ok: false; code: ClipErrorCode; field: ClipField };

const CLIP_KEY_SET: ReadonlySet<string> = new Set(CLIP_KEYS);

export function isClipKey(key: string): key is ClipKey {
  return CLIP_KEY_SET.has(key);
}

/* --------------------------------- 值域校验 -------------------------------- */

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** `http`/`https` 绝对 URL；`file:` / `javascript:` / 无 scheme 一律 false。 */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** ISO-8601 带偏移的 `clipped_at`（C-07 §1.3）；`2026-13-45` 这类非法日期返回 false。 */
export function isClipTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_TS_RE.test(value)) {
    return false;
  }
  const datePart = value.slice(0, 10);
  if (parseIsoDate(datePart) === null) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

/** `clipped_at` → 毫秒；缺失/非法返回 `Infinity`（排序时排最后，不抛异常）。 */
export function clipTimeMs(value: unknown): number {
  return isClipTimestamp(value) ? Date.parse(value) : Number.POSITIVE_INFINITY;
}

/** 按 `clipped_at` 升序；非法/缺失一律排最后（卡面边界表第 2 行）。 */
export function compareClipsByClippedAt(
  left: { clipped_at?: unknown },
  right: { clipped_at?: unknown },
): number {
  const a = clipTimeMs(left.clipped_at);
  const b = clipTimeMs(right.clipped_at);
  if (a === b) {
    return 0;
  }
  if (!Number.isFinite(a)) {
    return 1;
  }
  if (!Number.isFinite(b)) {
    return -1;
  }
  return a - b;
}

/* ------------------------------- source_hash ------------------------------- */

/** 卡面 normalize：CRLF→LF、连续空白并 1、去首尾空白。 */
export function normalizeClipBody(body: string): string {
  return body.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

/** 卡面 stripNoise：去 `script`/`style`/`nav`/`footer`/`aside` 节点与 HTML 注释。 */
export function stripNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/gi, " ")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer\s*>/gi, " ")
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside\s*>/gi, " ");
}

/** `source_hash = sha256(stripNoise(normalize(body)))`，64 位小写十六进制。 */
export function sourceHash(body: string): string {
  return sha256Hex(stripNoise(normalizeClipBody(body)));
}

/* ------------------------------ build 八键 --------------------------------- */

function fallbackTitle(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "untitled";
  }
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

/**
 * 剪藏输入 → 八键 frontmatter。三条坏输入返回 `{ok:false, code, field}`，**不产出任何默认值**，
 * 调用方据此拒绝写盘（A5）。
 */
export function buildClipFrontmatter(input: ClipBuildInput): ClipBuildResult {
  if (!isHttpUrl(input.url)) {
    return { ok: false, code: "CLIP-BAD-SCHEME", field: "url" };
  }
  if (!isClipTimestamp(input.clipped_at)) {
    return { ok: false, code: "CLIP-BAD-DATE", field: "clipped_at" };
  }

  const warnings: ClipErrorCode[] = [];
  const templateIds = input.templateIds ?? null;
  let siteTemplate = typeof input.site_template === "string" ? input.site_template.trim() : "";
  if (
    templateIds !== null &&
    siteTemplate.length > 0 &&
    siteTemplate !== DEFAULT_SITE_TEMPLATE &&
    !templateIds.includes(siteTemplate)
  ) {
    return { ok: false, code: "CLIP-BAD-TEMPLATE", field: "site_template" };
  }
  if (siteTemplate.length === 0) {
    siteTemplate = DEFAULT_SITE_TEMPLATE;
    warnings.push("CLIP-BAD-TEMPLATE");
  }

  const title = typeof input.title === "string" && input.title.trim().length > 0
    ? input.title.trim()
    : fallbackTitle(input.url);
  const hash = isSha256Hex(input.source_hash) ? input.source_hash : sourceHash(input.body ?? "");
  const captureStatus: ClipCaptureStatus =
    input.capture_status === "failed"
      ? "failed"
      : input.capture_status === "degraded"
        ? "degraded"
        : "ok";

  const frontmatter: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.extra ?? {})) {
    if (!isClipKey(key)) {
      frontmatter[key] = value;
    }
  }
  frontmatter.type = CLIP_TYPE;
  frontmatter.schemaVersion = CLIP_SCHEMA_VERSION;
  frontmatter.title = title;
  frontmatter.url = input.url;
  frontmatter.clipped_at = input.clipped_at;
  frontmatter.source_hash = hash;
  frontmatter.site_template = siteTemplate;
  frontmatter.capture_status = captureStatus;

  return { ok: true, frontmatter: frontmatter as ClipFrontmatter, warnings };
}

/* ----------------------------- 落盘 / 读回 --------------------------------- */

const SAFE_SCALAR_RE = /^[A-Za-z0-9_./?=&%+@:-]+$/;
const RESERVED_SCALAR_RE = /^(true|false|null|yes|no|on|off|[-+]?\d+(?:\.\d+)?)$/i;

/** YAML 标量：空串写 `""`；会歧义/含空格的值加双引号（JSON 转义与 YAML 兼容）。 */
function yamlScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return stringifyUnknown(value);
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  const text = stringifyUnknown(value);
  if (text.length === 0) {
    return '""';
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    return JSON.stringify(text);
  }
  if (!SAFE_SCALAR_RE.test(text) || RESERVED_SCALAR_RE.test(text) || text.startsWith("-")) {
    return JSON.stringify(text);
  }
  return text;
}

/** 八键按 `CLIP_KEYS` 顺序落盘，未知键（如 `supersedes`）随后逐字写出。 */
export function renderClipFrontmatter(frontmatter: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const key of CLIP_KEYS) {
    lines.push(`${key}: ${yamlScalar(frontmatter[key])}`);
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!isClipKey(key)) {
      lines.push(`${key}: ${yamlScalar(value)}`);
    }
  }
  return `---\n${lines.join("\n")}\n---\n`;
}

export interface ParsedClipNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === '""' || value === "''") {
    return "";
  }
  if (value.startsWith('"') || value.startsWith("[") || value.startsWith("{")) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }
  if (value === "true" || value === "false") {
    return value === "true";
  }
  if (value === "null") {
    return null;
  }
  return value;
}

/**
 * 读回剪藏笔记：只认本模块写出的 `key: scalar` 形态（含 `supersedes` 等未知键）。
 * 坏 YAML 不抛异常，返回空 frontmatter + 原文正文。
 */
export function parseClipNote(text: string): ParsedClipNote {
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
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s?(.*)$/.exec(line);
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
