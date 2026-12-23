/**
 * P-28 / C-01 §5 + C-04 · 文献库批量生成（`planBatch` 纯函数 + `runBatch` 写入）。
 *
 * 数据流（卡面「算法与数据流」）：
 *   plan = parseFrontmatter(严格，坏 YAML = null) → partition(type: library + repair 判定)
 *        → dedupeBy(normalizeDoi) → sortBy(path) → counts + digest
 *
 * 关键口径：
 *  - `matched` = 目录下 `.md` 总数；`parseable` = frontmatter 可解析且 `type: library`；
 *    其余（坏 YAML / 空 frontmatter / 非 library）计入 `unparseable`（对齐 p-20 语料口径：
 *    library-10k 的 1000 篇坏行里 500 篇坏 YAML、500 篇空 frontmatter）。
 *  - 坏 frontmatter 与 `rating: abc` 这类行级坏值**只进 skip、不写盘**（repair.ts）；
 *  - `rating: 15` 夹到 10 后照常写（RATING_CLAMPED）；`rating: 10` 原样 10；
 *  - `digest = sha256(按 path 排序后的 path + 意图串)`：**skip 的 path 也进 digest**
 *    （失败模式①：digest 漏 skip 路径会让 dry-run 与执行条数对不上）；
 *  - 执行前先比 digest（`expectedDigest` / `recheck`），不一致 → `E-BULK-STALE`、written=0；
 *  - 每 20 条一个 chunk、每条一个 `mutationId`（`<base>#i`），chunk 间隔 200ms；
 *  - 写完 `written != 计划条数` → `E-BULK-MISMATCH`；
 *  - 落盘统一走 `core/mutation/batch.ts` 的 `batchWrite()`（内部再走 `writeFrontMatter()`）。
 *
 * 本文件不 import obsidian / node:内置模块：Node 证据脚本、单测与 Obsidian 渲染进程跑同一份代码。
 */
import { batchWrite } from "../../core/mutation/batch";
import { nextMutationId } from "../../core/mutation/mutation-id";
import type { MutationHost } from "../../core/mutation/process";
import type { EventBus } from "../../core/event-bus/bus";
import type { LoopGuard } from "../../core/event-bus/loop-guard";
import type { UndoStack } from "../../core/view-kit/undo-stack";
import {
  LIBRARY_REQUIRED_FIELDS,
  LIBRARY_SCHEMA_VERSION,
  isPlainRecord,
} from "./schema";
import { repairFrontmatter, type RepairCode } from "./repair";

/** 卡面「50 篇按 20 条一刀切成 3 个 chunk」。 */
export const BULK_CHUNK_SIZE = 20 as const;
/** chunk 间隔：让事件循环刷一次索引（卡面 200ms）。 */
export const BULK_CHUNK_GAP_MS = 200 as const;
export const BULK_SOURCE = "feature.library-bulk";

/** 目录扫描出来的一篇（`path` = 相对 vault 根的 POSIX 路径）。 */
export interface BulkNote {
  path: string;
  text: string;
  /** 扫描时的 mtime（stale 检测用；纯函数不读它）。 */
  mtimeMs?: number;
  /** 扫描时的整篇 sha256（stale 检测用；纯函数不读它）。 */
  sha256?: string;
}

export interface BulkSpec {
  notes: readonly BulkNote[];
  /** 分类名，仅用于证据。 */
  category?: string;
}

/** 行级跳过码：坏 YAML / 非 library / DOI 重复。 */
export type BulkSkipCode = "FM_PARSE_ERROR" | "NOT_LIBRARY" | "DUP_DOI";

export interface BulkSkip {
  path: string;
  code: BulkSkipCode;
  message: string;
}

/** 要写的一篇：patch 只含六字段 + schemaVersion（未知字段不在其中）。 */
export interface BulkWrite {
  path: string;
  patch: Record<string, unknown>;
  codes: RepairCode[];
}

export interface BulkCounts {
  matched: number;
  parseable: number;
  unparseable: number;
  toCreate: number;
  toUpdate: number;
}

/** 卡面接口：`BatchPlan{create,update,skip,counts,digest}`。 */
export interface BatchPlan {
  /** 缺 `schemaVersion`/六字段 → 「生成」补齐。 */
  create: BulkWrite[];
  /** 六字段齐全且 schemaVersion=2 → 「更新」归一值。 */
  update: BulkWrite[];
  skip: BulkSkip[];
  counts: BulkCounts;
  /** sha256(排序后的 `path + 意图串`)；skip 的 path 也在内。 */
  digest: string;
}

/* ------------------------------------------------------------------------------------------
 * 严格 frontmatter 解析（坏 YAML → null；空 `---\n---` → {}）
 * ---------------------------------------------------------------------------------------- */

export interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
}

const INVALID = Symbol("invalid-yaml");
const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const KEY_RE = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/;
const LIST_ITEM_RE = /^[ \t]+-[ \t]*(.*)$/;

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === "") {
    return "";
  }
  if (value === "null" || value === "~") {
    return null;
  }
  if (value === '""' || value === "''") {
    return "";
  }
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      return INVALID;
    }
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return INVALID;
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      return INVALID;
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (/^-?\d+$/.test(value)) {
    return Number(value);
  }
  if (/^-?\d+\.\d+$/.test(value)) {
    return Number(value);
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      return INVALID;
    }
    const inner = value.slice(1, -1).trim();
    if (inner === "") {
      return [];
    }
    const items: unknown[] = [];
    let current = "";
    let quote: string | null = null;
    for (const char of inner) {
      if (quote !== null) {
        current += char;
        if (char === quote) {
          quote = null;
        }
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        current += char;
        continue;
      }
      if (char === ",") {
        items.push(parseScalar(current));
        current = "";
        continue;
      }
      current += char;
    }
    items.push(parseScalar(current));
    return items.some((item) => item === INVALID) ? INVALID : items;
  }
  // 未加引号的值里出现 `: ` 在 YAML 里是语法错误（如 `status: done: extra`）。
  if (value.includes(": ")) {
    return INVALID;
  }
  return value;
}

/**
 * 把整篇文本拆成 frontmatter + body。坏 YAML（缺闭合 `---`、缺 `:` 的行、未闭合引号、
 * tab 缩进、行内列表未闭合）→ **返回 null**（调用方按 `FM_PARSE_ERROR` 跳过，不写盘）。
 */
export function parseFrontmatterText(text: string): ParsedFrontmatter | null {
  const match = FRONTMATTER_RE.exec(text);
  if (match === null) {
    return null;
  }
  const block = match[1] ?? "";
  const body = text.slice(match[0].length);
  const frontmatter: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    if (/^\s*\t/.test(line)) {
      return null;
    }
    if (line.trimStart().startsWith("#")) {
      continue;
    }
    const listItem = LIST_ITEM_RE.exec(line);
    if (listItem !== null && listKey !== null) {
      const value = parseScalar(listItem[1] ?? "");
      if (value === INVALID) {
        return null;
      }
      const current = frontmatter[listKey];
      if (Array.isArray(current)) {
        current.push(value);
      } else {
        frontmatter[listKey] = [value];
      }
      continue;
    }
    const keyMatch = KEY_RE.exec(line);
    if (keyMatch === null) {
      return null;
    }
    const key = keyMatch[1] ?? "";
    const rest = keyMatch[2];
    if (rest === undefined || rest.trim() === "") {
      frontmatter[key] = [];
      listKey = key;
      continue;
    }
    const value = parseScalar(rest);
    if (value === INVALID) {
      return null;
    }
    frontmatter[key] = value;
    listKey = null;
  }
  return { frontmatter, body };
}

/* ------------------------------------------------------------------------------------------
 * sha256（纯 JS，无 node:crypto —— Obsidian 渲染进程也要能算 digest）
 * ---------------------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, shift: number): number {
  return ((value >>> shift) | (value << (32 - shift))) >>> 0;
}

/** 纯 JS SHA-256（UTF-8 编码后按标准流程），返回 64 位十六进制。 */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const bitLength = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const words = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15] ?? 0;
      const w2 = words[index - 2] ?? 0;
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const choice = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + sum1 + choice + (SHA256_K[index] ?? 0) + (words[index] ?? 0)) >>> 0;
      const sum0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const majority = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => value.toString(16).padStart(8, "0"))
    .join("");
}

/* ------------------------------------------------------------------------------------------
 * planBatch
 * ---------------------------------------------------------------------------------------- */

/** DOI/ISBN 归一：小写、去空格与连字符（C-01 §2 `isbn_or_doi` 口径）。 */
export function normalizeDoi(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.toLowerCase().replace(/[\s-]/g, "");
}

/** 补丁的稳定串（键排序），digest 用。 */
export function canonicalPatch(patch: Record<string, unknown>): string {
  const keys = Object.keys(patch).sort();
  return JSON.stringify(keys.map((key) => [key, patch[key]]));
}

function digestOfIntent(lines: readonly string[]): string {
  return sha256Hex([...lines].sort().join("\n"));
}

/**
 * 纯函数：扫描结果 → 写入计划。不碰 `Vault`、不读盘、不抛异常（单篇坏值只进 skip）。
 */
export function planBatch(spec: BulkSpec): BatchPlan {
  const notes = [...spec.notes].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const create: BulkWrite[] = [];
  const update: BulkWrite[] = [];
  const skip: BulkSkip[] = [];
  const seenDoi = new Map<string, string>();
  let parseable = 0;
  let unparseable = 0;

  for (const note of notes) {
    const parsed = parseFrontmatterText(note.text);
    if (parsed === null) {
      unparseable += 1;
      skip.push({ path: note.path, code: "FM_PARSE_ERROR", message: "frontmatter 不可解析（坏 YAML），跳过不写" });
      continue;
    }
    const frontmatter = parsed.frontmatter;
    if (!isPlainRecord(frontmatter) || frontmatter["type"] !== "library") {
      unparseable += 1;
      skip.push({
        path: note.path,
        code: "NOT_LIBRARY",
        message: `frontmatter 可解析但不是 type: library（type=${String(frontmatter["type"])}），跳过不写`,
      });
      continue;
    }
    parseable += 1;
    const repaired = repairFrontmatter(frontmatter, note.path);
    if (repaired.action === "skip") {
      skip.push({ path: note.path, code: "FM_PARSE_ERROR", message: repaired.messages.join("；") });
      continue;
    }
    const doi = normalizeDoi(frontmatter["isbn_or_doi"]);
    if (doi !== "") {
      const first = seenDoi.get(doi);
      if (first !== undefined) {
        skip.push({ path: note.path, code: "DUP_DOI", message: `isbn_or_doi 与 ${first} 归一后相同，去重跳过` });
        continue;
      }
      seenDoi.set(doi, note.path);
    }
    const entry: BulkWrite = { path: note.path, patch: repaired.patch, codes: repaired.codes };
    const hasSchema = frontmatter["schemaVersion"] === LIBRARY_SCHEMA_VERSION;
    const complete = LIBRARY_REQUIRED_FIELDS.every(
      (field) => frontmatter[field] !== undefined && frontmatter[field] !== null,
    );
    if (hasSchema && complete) {
      update.push(entry);
    } else {
      create.push(entry);
    }
  }

  const counts: BulkCounts = {
    matched: notes.length,
    parseable,
    unparseable,
    toCreate: create.length,
    toUpdate: update.length,
  };
  const digest = digestOfIntent([
    ...create.map((write) => `${write.path}\u0000write\u0000${canonicalPatch(write.patch)}`),
    ...update.map((write) => `${write.path}\u0000write\u0000${canonicalPatch(write.patch)}`),
    ...skip.map((entry) => `${entry.path}\u0000skip\u0000${entry.code}`),
  ]);
  return { create, update, skip, counts, digest };
}

/* ------------------------------------------------------------------------------------------
 * runBatch
 * ---------------------------------------------------------------------------------------- */

export interface BulkRunOptions {
  /** 必填：`true` = 只算条数（written 恒 0），`false` = 走 batchWrite 落盘。 */
  dryRun: boolean;
  /** 执行模式必填；dry-run 可省略。 */
  host?: MutationHost;
  bus?: EventBus;
  guard?: LoopGuard;
  undoStack?: UndoStack;
  /** 每 chunk 条数（默认 20）。 */
  chunkSize?: number;
  /** chunk 间隔毫秒（默认 200）。 */
  chunkGapMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  source?: string;
  /** dry-run 落盘的 digest；执行前比对，不一致 → `E-BULK-STALE`。 */
  expectedDigest?: string;
  /** 写前最后一刻重算 digest（CLI 用：重新扫盘并 planBatch）；不一致 → `E-BULK-STALE`。 */
  recheck?: () => string | Promise<string>;
}

export interface BulkResult {
  ok: boolean;
  dryRun: boolean;
  written: number;
  skippedBad: number;
  skippedReadonly: number;
  skippedDuplicate: number;
  codes: string[];
  counts: BulkCounts;
  digest: string;
  /** 计划写入条数（create+update）。 */
  planned: number;
  chunks: number;
  writeIds: string[];
  stale: boolean;
  mismatch: boolean;
  error?: "E-BULK-STALE" | "E-BULK-MISMATCH";
  /** 写失败的原始原因（`write-failed` 等）。 */
  failure?: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function uniqueCodes(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * 执行 / 预演同一份 `BatchPlan`。dry-run 不读盘、不写盘、不发事件。
 * 执行：先比 digest（expectedDigest / recheck），再按 20 条一个 chunk 逐条写（每条一个 mutationId）。
 */
export async function runBatch(plan: BatchPlan, options: BulkRunOptions): Promise<BulkResult> {
  const writes = [...plan.create, ...plan.update];
  const planned = writes.length;
  const skippedBad = plan.skip.filter((entry) => entry.code !== "DUP_DOI").length;
  const skippedDuplicate = plan.skip.filter((entry) => entry.code === "DUP_DOI").length;
  const codes = uniqueCodes([
    ...plan.skip.map((entry) => entry.code),
    ...writes.flatMap((write) => write.codes),
  ]);
  const base: BulkResult = {
    ok: true,
    dryRun: options.dryRun,
    written: 0,
    skippedBad,
    skippedReadonly: 0,
    skippedDuplicate,
    codes,
    counts: plan.counts,
    digest: plan.digest,
    planned,
    chunks: 0,
    writeIds: [],
    stale: false,
    mismatch: false,
  };

  if (options.dryRun) {
    return base;
  }

  const stale = (): BulkResult => ({
    ...base,
    ok: false,
    stale: true,
    error: "E-BULK-STALE",
    written: 0,
  });

  if (options.expectedDigest !== undefined && options.expectedDigest !== plan.digest) {
    return stale();
  }
  if (options.recheck !== undefined) {
    const live = await options.recheck();
    if (live !== plan.digest) {
      return stale();
    }
  }
  const host = options.host;
  if (host === undefined) {
    throw new Error("runBatch: 执行模式必须注入 host（MutationHost）");
  }

  const chunkSize = Math.max(1, Math.min(200, Math.floor(options.chunkSize ?? BULK_CHUNK_SIZE)));
  const gap = Math.max(0, options.chunkGapMs ?? BULK_CHUNK_GAP_MS);
  const sleep = options.sleep ?? defaultSleep;
  const writeIds: string[] = [];
  let written = 0;
  let skippedReadonly = 0;
  let chunks = 0;
  let failure: string | undefined;

  for (let start = 0; start < writes.length; start += chunkSize) {
    if (chunks > 0) {
      await sleep(gap);
    }
    chunks += 1;
    const slice = writes.slice(start, start + chunkSize);
    for (let offset = 0; offset < slice.length; offset += 1) {
      const entry = slice[offset];
      if (entry === undefined) {
        continue;
      }
      // 每条一个 mutationId（batchWrite 内部再派生 `<base>#<i>`，单条即 `#0`）。
      const mutationId = nextMutationId();
      const result = await batchWrite(host, [entry.path], entry.patch, {
        mutationId,
        chunk: 1,
        minGapMs: 0,
        bus: options.bus,
        guard: options.guard,
        undoStack: options.undoStack,
        now: options.now,
        sleep: options.sleep,
        source: options.source ?? BULK_SOURCE,
      });
      writeIds.push(...result.writeIds);
      if (!result.ok) {
        if (result.reason === "read-only") {
          skippedReadonly += 1;
          continue;
        }
        failure = result.reason ?? "write-failed";
        break;
      }
      written += 1;
    }
    if (failure !== undefined) {
      break;
    }
  }

  const expected = planned - skippedReadonly;
  const mismatch = written !== expected || failure !== undefined;
  const result: BulkResult = {
    ...base,
    ok: !mismatch,
    written,
    skippedReadonly,
    planned,
    chunks,
    writeIds,
    mismatch,
  };
  if (mismatch) {
    result.error = "E-BULK-MISMATCH";
    if (failure !== undefined) {
      result.failure = failure;
    }
  }
  return result;
}

/** 一篇文章 → 期望写入条数（供调用方核对；含 duplicate 扣除）。 */
export function expectedWrites(plan: BatchPlan): number {
  return plan.create.length + plan.update.length;
}
