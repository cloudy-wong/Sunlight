/**
 * P-44 · 参考文献区间的增量重写与编号唯一化。
 *
 * 口径（卡面「算法」+ 边界表 6 行）：
 *  - 编号：`scanCitations()` 单遍扫正文，按**首次出现**顺序给 1..n；重复引用复用同号（GB/T 顺序编码制）。
 *  - 区间：`## 参考文献` 行 → 下一个同级或更高级标题（`#`/`##`）之前的最后一行；
 *    区间内**只重写以 `- ` 开头的行**，其余行（手写批注、空行）逐字节复制。
 *  - 无 `## 参考文献` → 在文末追加该段（A1 的「文末新增」形态）。
 *  - 幂等：新旧正文逐字节相等 → `changed=false`；调用方据此跳过 `Vault.process` 与
 *    `sunlight:write`（C-04：no-op 不发事件，卡面失败模式②/D8-04）。
 *  - 复杂度 O(L + c·k)：L 正文长度、c 引用数、k 单条目作者数上限 20（格式化在 cite-resolve）。
 */

import { formatCitation, scanCitations } from "./cite-resolve";
import type { SourceNote } from "./source-schema";
import { nextMutationId } from "../../core/mutation/mutation-id";

/** 参考文献标题（字面量固定，重写只认这一行）。 */
export const REFERENCE_HEADING = "## 参考文献";

/** 区间内被重写的行前缀（只认 `- `，手写行原位保留）。 */
export const REFERENCE_ENTRY_PREFIX = "- ";

export interface Entry {
  citekey: string;
  /** 有 note 时用 `formatCitation` 生成条目文本。 */
  note?: SourceNote;
  /** 没有 note 时用这条原文（手工条目/未解析来源）。 */
  text?: string;
}

export interface RebuildResult {
  body: string;
  /** 新旧正文逐字节比较的结果；false 时调用方不得写盘。 */
  changed: boolean;
  /** 重复引用次数（同 citekey 出现 >1 次的部分）。 */
  duplicates: number;
  /** 本次列出的条目数（= 正文引用到的条目数）。 */
  entries: number;
}

function headingLevel(line: string): number | null {
  const match = /^(#{1,6})\s+\S/.exec(line);
  return match === null ? null : (match[1] ?? "").length;
}

/** 跳过 frontmatter 的正文起始行号（0-based）；无 frontmatter → 0。 */
function bodyStartLine(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") {
    return 0;
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      return index + 1;
    }
  }
  return 0;
}

/** fenced code 的围栏（重写区间寻找时跳过代码块内的伪标题）。 */
function fenceMarker(line: string): { char: string; len: number } | null {
  const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
  if (match === null) {
    return null;
  }
  const run = match[1] ?? "";
  return { char: run[0] ?? "`", len: run.length };
}

interface Region {
  /** `## 参考文献` 行的下标。 */
  heading: number;
  /** 区间末（不含）：下一个同级/更高级标题的下标，或 lines.length。 */
  end: number;
}

function findRegion(lines: readonly string[], start: number): Region | null {
  let fence: { char: string; len: number } | null = null;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const marker = fenceMarker(line);
    if (fence !== null) {
      if (marker !== null && marker.char === fence.char && marker.len >= fence.len) {
        fence = null;
      }
      continue;
    }
    if (marker !== null) {
      fence = marker;
      continue;
    }
    if (line.trim() === REFERENCE_HEADING) {
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const level = headingLevel(lines[cursor] ?? "");
        if (level !== null && level <= 2) {
          return { heading: index, end: cursor };
        }
      }
      return { heading: index, end: lines.length };
    }
  }
  return null;
}

/** 正文里被引用到的 citekey 首次出现顺序（1..n）。 */
export function citeOrder(body: string): Map<string, number> {
  const order = new Map<string, number>();
  for (const ref of scanCitations(body)) {
    if (!order.has(ref.citekey)) {
      order.set(ref.citekey, order.size + 1);
    }
  }
  return order;
}

function entryText(entry: Entry, style: string, number: number): string {
  const raw =
    entry.note !== undefined
      ? formatCitation(entry.note, style, number)
      : (entry.text ?? `@${entry.citekey}`);
  // GB/T 7714 自带 `[n] ` 前缀；其余样式由这里补，保证「编号按首次出现顺序」可观察。
  return raw.startsWith(`[${number}]`) ? raw : `[${number}] ${raw}`;
}

/**
 * 重写参考文献区间。
 * 只动 `- ` 行；条目按正文首次出现顺序排列（重复引用复用同号，不重复列条）。
 */
export function rebuildReferenceBlock(
  body: string,
  entries: readonly Entry[],
  style: string,
): RebuildResult {
  const lines = body.split("\n");
  const order = citeOrder(body);
  const byKey = new Map<string, Entry>();
  for (const entry of entries) {
    const key = entry.citekey.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, entry);
    }
  }

  const desired: string[] = [];
  const refs = scanCitations(body);
  const duplicates = refs.length - order.size;
  const ordered = [...order.entries()].sort((left, right) => left[1] - right[1]);
  for (const [citekey, number] of ordered) {
    const entry = byKey.get(citekey) ?? { citekey };
    desired.push(`${REFERENCE_ENTRY_PREFIX}${entryText(entry, style, number)}`);
  }

  const region = findRegion(lines, bodyStartLine(lines));
  if (region === null) {
    // 没有参考文献段：文末追加（A1 的「文末新增」形态）。
    if (desired.length === 0) {
      return { body, changed: false, duplicates, entries: 0 };
    }
    const tail = lines.length > 0 && (lines[lines.length - 1] ?? "").length > 0 ? [""] : [];
    const next = [...lines, ...tail, REFERENCE_HEADING, "", ...desired, ""];
    const rebuilt = next.join("\n");
    return { body: rebuilt, changed: rebuilt !== body, duplicates, entries: desired.length };
  }

  const before = lines.slice(0, region.heading + 1);
  const inner = lines.slice(region.heading + 1, region.end);
  const after = lines.slice(region.end);

  const rewritten: string[] = [];
  let cursor = 0;
  let lastEntryAt = -1;
  for (const line of inner) {
    if (line.startsWith(REFERENCE_ENTRY_PREFIX)) {
      if (cursor < desired.length) {
        rewritten.push(desired[cursor] ?? line);
        lastEntryAt = rewritten.length - 1;
        cursor += 1;
      }
      // 多余的旧条目行直接删掉（cursor 已到末尾）。
      continue;
    }
    rewritten.push(line);
  }
  if (cursor < desired.length) {
    const rest = desired.slice(cursor);
    if (lastEntryAt >= 0) {
      rewritten.splice(lastEntryAt + 1, 0, ...rest);
    } else if (rewritten.length > 0 && (rewritten[rewritten.length - 1] ?? "").length > 0) {
      rewritten.push("", ...rest);
    } else {
      rewritten.push(...rest);
    }
  }

  const next = [...before, ...rewritten, ...after];
  const rebuilt = next.join("\n");
  return { body: rebuilt, changed: rebuilt !== body, duplicates, entries: desired.length };
}

/* ------------------------------------------------------------------------- */
/* 落盘包装：只在 changed 时 process + 发 1 条 sunlight:write（A5）           */
/* ------------------------------------------------------------------------- */

export interface VaultWriteApi {
  read(path: string): Promise<string>;
  process(path: string, fn: (data: string) => string): Promise<string>;
}

export interface WriteEventSink {
  emit(
    name: "sunlight:write",
    input: { mutationId: string; source: string; paths: string[] },
  ): unknown;
}

export interface ApplyDeps {
  vault: VaultWriteApi;
  events?: WriteEventSink;
  /** 事件信封的 source（`<feature>.<part>`，C-04 §1）。 */
  source?: string;
  /** 测试用：固定 mutationId 生成器。 */
  nextId?: () => string;
}

export interface ApplyResult {
  body: string;
  changed: boolean;
  duplicates: number;
  entries: number;
  /** 本次调用实际发生的 `Vault.process` 次数（0 = no-op）。 */
  processCalls: number;
  /** 本次调用实际发出的 `sunlight:write` 条数（0 = no-op）。 */
  emitted: number;
}

/**
 * 读 → 重建 → 只在 changed 时写 + 发 1 条事件。
 * 第 2、3 次对同一文档调用返回 `processCalls: 0`、`emitted: 0`，正文逐字节相等（A5）。
 */
export async function applyReferenceBlock(
  deps: ApplyDeps,
  path: string,
  entries: readonly Entry[],
  style: string,
): Promise<ApplyResult> {
  const before = await deps.vault.read(path);
  const rebuilt = rebuildReferenceBlock(before, entries, style);
  if (!rebuilt.changed) {
    return {
      body: before,
      changed: false,
      duplicates: rebuilt.duplicates,
      entries: rebuilt.entries,
      processCalls: 0,
      emitted: 0,
    };
  }
  const after = await deps.vault.process(path, () => rebuilt.body);
  let emitted = 0;
  if (deps.events !== undefined) {
    deps.events.emit("sunlight:write", {
      mutationId: (deps.nextId ?? nextMutationId)(),
      source: deps.source ?? "feature.research",
      paths: [path],
    });
    emitted = 1;
  }
  return {
    body: after,
    changed: true,
    duplicates: rebuilt.duplicates,
    entries: rebuilt.entries,
    processCalls: 1,
    emitted,
  };
}
