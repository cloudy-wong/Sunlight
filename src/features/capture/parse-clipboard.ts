/**
 * P-17 · 剪贴板 / URL 列表解析（A1 边界表：按行拆 URL、去 `utm_*`、白名单校验）
 *
 * 纯函数、零平台依赖：Node 单测与 Obsidian 渲染进程注入跑同一份代码。
 * 规范化复用 P-13 的 `urlNormalized` / `canonicalUrl`：
 * - `urlNormalized`（去 hash、剥 `utm_*`/`fbclid`、host 小写、去尾斜杠、query 排序）用来算幂等键；
 * - `canonicalUrl` 用来写 frontmatter `url`（保留 scheme，缺 scheme 补 `https://`）。
 *
 * 白名单只放 `http`/`https`：`javascript:`/`file:`/`ftp:`/`data:` 等在写库前短路为 `CAP-BAD-URL`，
 * 保证 1k 语料里混入坏 URL 时逐条记错误码、不中断剩余条（A6）。
 */
import { canonicalUrl, dedupeKey, urlNormalized } from "./dedupe";

/** 边界表错误码：坏 URL 一律 `CAP-BAD-URL`（逐条记，不抛异常）。 */
export const CAP_BAD_URL = "CAP-BAD-URL" as const;

/** C-03 / P-18 同口径的 URL 长度上限（P-17 只做防御，超限按坏 URL 跳过）。 */
export const CAPTURE_URL_MAX_LENGTH = 2048 as const;

export type UrlSkipCode = typeof CAP_BAD_URL;
export type UrlSkipReason =
  | "empty"
  | "unparsable"
  | "scheme-not-allowed"
  | "empty-host"
  | "too-long";

export interface ClipEntry {
  /** 写进 frontmatter 的 URL（已补 scheme、去追踪参数）。 */
  url: string;
  /** `urlNormalized` 结果（去重键的原料）。 */
  normalized: string;
  /** 40 位 sha1（`dedupeKey(url)`）。 */
  key: string;
  /** 原文行号（1-based）。 */
  line: number;
}

export interface ClipSkip {
  /** 原始行（trim 后）。 */
  url: string;
  code: UrlSkipCode;
  reason: UrlSkipReason;
  line: number;
}

export interface ParsedClipboard {
  entries: ClipEntry[];
  skipped: ClipSkip[];
  /** entries.length + skipped.length（空行不计）。 */
  total: number;
}

export type UrlParseResult =
  | { ok: true; url: string; normalized: string; key: string }
  | { ok: false; code: UrlSkipCode; reason: UrlSkipReason };

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);

function bad(reason: UrlSkipReason): UrlParseResult {
  return { ok: false, code: CAP_BAD_URL, reason };
}

/**
 * 单行 URL 归一：
 * - 缺 scheme（`example.com/a`）补 `https://`（边界表第 3 行，写补全值）；
 * - 白名单外 scheme 短路（`CAP-BAD-URL`）；
 * - 空 host / 超长 / `new URL` 抛错同样短路。
 */
export function parseUrlLine(raw: string): UrlParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return bad("empty");
  }
  const withScheme = SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (withScheme.length > CAPTURE_URL_MAX_LENGTH) {
    return bad("too-long");
  }
  let protocol: string;
  let hostname: string;
  try {
    const parsed = new URL(withScheme);
    protocol = parsed.protocol.toLowerCase();
    hostname = parsed.hostname;
  } catch {
    return bad("unparsable");
  }
  if (!ALLOWED_SCHEMES.has(protocol)) {
    return bad("scheme-not-allowed");
  }
  if (hostname.length === 0) {
    return bad("empty-host");
  }
  try {
    const normalized = urlNormalized(withScheme);
    const url = canonicalUrl(withScheme);
    return { ok: true, url, normalized, key: dedupeKey(withScheme) };
  } catch {
    return bad("unparsable");
  }
}

/** 按行拆：CRLF/LF 都认，空行跳过（不占 total）。 */
export function splitClipboardLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * 剪贴板/URL 列表全文 → `{entries, skipped}`。
 * 顺序保持原文行序（A6 要求「不中断剩余条」：坏行只记 skipped，继续解析后续行）。
 */
export function parseClipboard(text: string): ParsedClipboard {
  const entries: ClipEntry[] = [];
  const skipped: ClipSkip[] = [];
  let line = 0;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    line += 1;
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parsed = parseUrlLine(trimmed);
    if (parsed.ok) {
      entries.push({ url: parsed.url, normalized: parsed.normalized, key: parsed.key, line });
    } else {
      skipped.push({ url: trimmed, code: parsed.code, reason: parsed.reason, line });
    }
  }
  return { entries, skipped, total: entries.length + skipped.length };
}
