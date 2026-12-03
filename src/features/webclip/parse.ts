/**
 * P-61 · 剪贴板 / URI 两条入口的**纯解析**（从 P-60 `mobile-import.ts` 抽出）
 *
 * 为什么抽出来：P-61 的 `fallback.ts`（Node 证据脚本也要打进内存跑）必须复用 P-60 的
 * `parseUri` / `parseClipboardText`，而 `mobile-import.ts` 顶层 import 了 obsidian 的
 * `Notice` / `Platform`，Node 侧无法直接 bundle。这里只放纯函数，`mobile-import.ts`
 * 原样 re-export，既有 import 路径（`tests/unit/clip-uri.spec.ts`）不变。
 *
 * 口径（P-60 卡面 A5，逐字保留）：
 *  - `parseUri` 按参数名取值，`action=clip` + 合法 http(s) `url` 才 ok；
 *  - 剪贴板首行必须是 URL，其余行原样作为正文；
 *  - 坏输入统一 `CLIP-BAD-URI`，不抛异常。
 */

import { isHttpUrl } from "./schema";

export const CLIP_PROTOCOL_ACTION = "sunlight";
export const CLIP_URI_BAD = "CLIP-BAD-URI" as const;

export type ClipUriCode = typeof CLIP_URI_BAD;

export interface ParsedClipUri {
  ok: true;
  url: string;
  text?: string;
  raw: string;
}

export interface ClipUriFailure {
  ok: false;
  code: ClipUriCode;
  reason: "parse" | "protocol" | "action" | "url" | "empty";
}

export type ParseUriResult = ParsedClipUri | ClipUriFailure;

function badUri(reason: ClipUriFailure["reason"]): ClipUriFailure {
  return { ok: false, code: CLIP_URI_BAD, reason };
}

/**
 * `obsidian://sunlight?action=clip&url=<encoded>&text=<optional>` → `{ok:true,url,text?}`。
 * 参数顺序无关；大小写协议/主机归一；`url` 必须是 http(s)。
 */
export function parseUri(uri: string): ParseUriResult {
  const raw = uri.trim();
  if (raw.length === 0) {
    return badUri("empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return badUri("parse");
  }
  if (parsed.protocol.toLowerCase() !== "obsidian:" || parsed.hostname.toLowerCase() !== CLIP_PROTOCOL_ACTION) {
    return badUri("protocol");
  }
  if ((parsed.searchParams.get("action") ?? "").toLowerCase() !== "clip") {
    return badUri("action");
  }
  const url = parsed.searchParams.get("url") ?? "";
  if (!isHttpUrl(url)) {
    return badUri("url");
  }
  const text = parsed.searchParams.get("text");
  const parsedUrl = new URL(url);
  return {
    ok: true,
    url: url.trim(),
    ...(text !== null && text.trim().length > 0 ? { text } : {}),
    raw: parsedUrl.href,
  };
}

export interface ClipboardClip {
  ok: true;
  url: string;
  text: string;
}

export type ParseClipboardResult = ClipboardClip | ClipUriFailure;

/** 首行 URL + 其余行正文；首行不是 http(s) → `CLIP-BAD-URI`。 */
export function parseClipboardText(raw: string): ParseClipboardResult {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex === -1) {
    return badUri("empty");
  }
  const firstLine = (lines[firstIndex] ?? "").trim();
  if (!isHttpUrl(firstLine)) {
    return badUri("url");
  }
  const text = lines.slice(firstIndex + 1).join("\n").trim();
  return { ok: true, url: firstLine, text };
}
