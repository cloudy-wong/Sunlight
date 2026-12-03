/**
 * P-25 / 动作 3 · 卡片摘要（纯函数）。
 *
 * 口径（A5 可复算）：
 * - `title` = 笔记名前 40 字符（超出截断并加省略号，仍 ≤40）；
 * - `meta` = due + owner，缺 `owner` 时不渲染 `undefined`（空串直接不拼）；
 * - 整卡（`text`）≤120 字符，超出截断加省略号；`meta` 的预算随 title 长度收缩。
 *
 * 被否方案③：直接渲染正文前 200 字符 —— 单列 2000 卡时文本节点内存约 3 倍、触屏滚动掉帧。
 */
import type { BoardRow } from "./columns";

export const CARD_TITLE_MAX = 40 as const;
export const CARD_TEXT_MAX = 120 as const;
export const SUMMARY_ELLIPSIS = "…" as const;

export interface CardSummary {
  /** 首行标题（≤40 字符）。 */
  title: string;
  /** 第二行 due · owner（不含 `undefined`；可能为空串）。 */
  meta: string;
  /** 整卡文本（title + meta，≤120 字符）。 */
  text: string;
  /** 是否有任何一段被截断（证据用）。 */
  truncated: boolean;
}

export interface SummaryInput {
  path: string;
  title?: string;
  due?: string;
  owner?: string;
}

function noteName(input: SummaryInput): string {
  const title = (input.title ?? "").trim();
  if (title !== "") {
    return title;
  }
  return input.path.split("/").pop()?.replace(/\.md$/i, "") ?? input.path;
}

function clip(value: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) {
    return { text: "", truncated: value.length > 0 };
  }
  const chars = Array.from(value);
  if (chars.length <= max) {
    return { text: value, truncated: false };
  }
  return { text: `${chars.slice(0, Math.max(0, max - 1)).join("")}${SUMMARY_ELLIPSIS}`, truncated: true };
}

/**
 * `summarize(row)`：10k 语料前 100 张逐张调用，超长卡片数必须为 0（A5）。
 * 输入是 `BoardRow`，字段缺失按空串处理；不读取任何全局状态。
 */
export function summarize(row: BoardRow | SummaryInput): CardSummary {
  const rawTitle = noteName(row);
  const titleClip = clip(rawTitle, CARD_TITLE_MAX);
  const parts = [row.due ?? "", row.owner ?? ""]
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const rawMeta = parts.join(" · ");
  const titleLength = Array.from(titleClip.text).length;
  const separator = rawMeta === "" ? 0 : 3;
  const metaClip = clip(rawMeta, Math.max(0, CARD_TEXT_MAX - titleLength - separator));
  const text = metaClip.text === "" ? titleClip.text : `${titleClip.text} · ${metaClip.text}`;
  return {
    title: titleClip.text,
    meta: metaClip.text,
    text,
    truncated: titleClip.truncated || metaClip.truncated,
  };
}
