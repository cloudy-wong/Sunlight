/**
 * P-40 / F4 · 日记自动填充的幂等键与标记段（`%% sunlight:journal-fill fillId=… %%`）。
 *
 * 口径（卡面「算法」段与 A4）：
 *  - `fillId = fnv1a64(path + U+001F + template + U+001F + date)` 前 **12 位**小写十六进制；
 *    哈希函数复用 `src/core/mutation/mutation-id.ts` 的 `fnv1a64`（与 `C-08` §3.1 的
 *    `automation_id = "au-" + fnv1a64(path + U+001F + template + U+001F + date)` 同源）。
 *    本文件取 16 位输出的前 12 位，与 P-35 `apply-log.makeAutomationId` 的 16 位互不冲突。
 *  - `template` 取**模板路径**（`Templates/Daily.md`），不是模板正文：与 P-35 的
 *    `makeAutomationId(path, rule.template, date)` 同口径，模板正文改写不会让同一篇日记
 *    的幂等键漂移（提示：模板标题/正文变化属于用户内容，不该触发重复插段）。
 *  - 标记段是正文里的一行 HTML 注释式标记，整篇只允许 1 个；用户在标记后删光内容也仍算
 *    「已填充」（边界表第 2 行：标记优先，计 `skipped_marker`，写 0 次）。
 *  - `hasMarker` 的正则是单次扫描（`matchAll`），复杂度 O(文件字符数)，不建索引、不递归。
 *
 * 纯函数、零 I/O、零 `obsidian` import：命令路径、磁盘证据脚本、单测共用同一份实现。
 */

import { fnv1a64 } from "../../core/mutation/mutation-id";

/** 标记的固定前缀（`%% sunlight:journal-fill fillId=`）。 */
export const JOURNAL_FILL_MARKER_KIND = "sunlight:journal-fill";

/** `fillId` 的十六进制位数（卡面 A4：取 `fnv1a64` 前 12 位）。 */
export const JOURNAL_FILL_ID_LENGTH = 12;

/** 幂等键三段之间的分隔符（U+001F，与 `C-08` §3.1 一致）。 */
export const JOURNAL_FILL_ID_SEPARATOR = "\u001F";

/** 标记段正则（卡面「算法」段逐字）：只认小写十六进制、只认单行空格分隔写法。 */
export const JOURNAL_FILL_MARKER_RE = /%% sunlight:journal-fill fillId=([0-9a-f]{12}) %%/g;

/** `fnv1a64(path + U+001F + template + U+001F + date)` 的前 12 位小写十六进制。 */
export function computeFillId(path: string, template: string, date: string): string {
  return fnv1a64(`${path}${JOURNAL_FILL_ID_SEPARATOR}${template}${JOURNAL_FILL_ID_SEPARATOR}${date}`).slice(
    0,
    JOURNAL_FILL_ID_LENGTH,
  );
}

/** 幂等键 `(path,date,fillId)` 的可比较字符串形态（证据里逐字记录，不含歧义分隔符）。 */
export function idempotencyKey(path: string, date: string, fillId: string): string {
  return [path, date, fillId].join(JOURNAL_FILL_ID_SEPARATOR);
}

/** 正文里的标记段（单独一行；`\n` 由调用方拼接，保持「整篇 1 个段落」）。 */
export function markerLine(fillId: string): string {
  return `%% ${JOURNAL_FILL_MARKER_KIND} fillId=${fillId} %%`;
}

/**
 * 单次扫描取出正文里所有标记的 `fillId`（按出现顺序）。
 *
 * 用新建的 RegExp 实例，避免共享 `lastIndex` 在多次调用间串状态。
 */
export function findMarkerFillIds(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }
  const pattern = new RegExp(JOURNAL_FILL_MARKER_RE.source, "g");
  const ids: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const id = match[1];
    if (id !== undefined) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * `hasMarker(text, fillId?)`（卡面「接口契约」）。
 *
 * - 传 `fillId`：正文里有**这个** id 的标记才算命中（重名/改 id 时不会误判幂等）；
 * - 不传：正文里只要有任意标记就算命中（边界表第 2 行「标记优先」）。
 */
export function hasMarker(text: string, fillId?: string): boolean {
  const ids = findMarkerFillIds(text);
  return fillId === undefined ? ids.length > 0 : ids.includes(fillId);
}

/** 标记段计数（A4：同日三次执行必须恒为 1）。 */
export function countMarkers(text: string): number {
  return findMarkerFillIds(text).length;
}

/** 标记段在正文里的字符偏移；找不到返回 -1（证据脚本用于确认标记在正文首段）。 */
export function markerOffset(text: string, fillId?: string): number {
  const pattern = new RegExp(JOURNAL_FILL_MARKER_RE.source, "g");
  for (const match of text.matchAll(pattern)) {
    if (fillId === undefined || match[1] === fillId) {
      return match.index ?? -1;
    }
  }
  return -1;
}

/** 证据/测试用：把 `(path,date,fillId)` 的三段原文与哈希输入拆开记录，便于复算。 */
export function describeFillId(
  path: string,
  template: string,
  date: string,
): { fillId: string; input: string; hash: string; separator: string } {
  const input = `${path}${JOURNAL_FILL_ID_SEPARATOR}${template}${JOURNAL_FILL_ID_SEPARATOR}${date}`;
  const hash = fnv1a64(input);
  return {
    fillId: hash.slice(0, JOURNAL_FILL_ID_LENGTH),
    input,
    hash,
    separator: "U+001F",
  };
}
