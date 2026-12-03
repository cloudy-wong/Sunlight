/**
 * P-45 · 写作边界守卫（`S003`/`S005`/`S006`）：只读探测 → 三元组指纹 → citekey 唯一性 → 原子写 → 发事件。
 *
 * 契约依据（卡面第 3 节「算法（写前守卫）」与 C-04 §1/§5）：
 *  - **顺序固定**：`probeReadonly()` → `compareFingerprint()` → `checkCitekeyUnique()` → `Vault.process/create`
 *    → `sunlight:write`。任一步失败即返回错误码、写调用数保持 0；
 *  - **只读库（`S005`）**：`adapter.stat()` 抛错或 `writable=false` 时直接返回，不重试、不写 `.tmp`、
 *    不调用 `vault.process`（A3 的 `adapter.write` 调用数=0 靠这条保证）；
 *  - **冲突（`S006`）**：指纹三元组 `{mtime, size, headHash}` 任一不等即判冲突——磁盘版本为准，
 *    本地内容落 `conflictCopyPath()` 副本（同日最多 5 个，超出复用第 5 个），不覆盖磁盘；
 *    `headHash = sha1(正文前 64 字节 UTF-8)`，因此「同秒同大小但内容不同」也能命中（失败模式④）；
 *  - **重复 citekey（`S003`）**：写入内容若是 `type: source` 笔记，用 `FieldIndex` 的 O(1) 查重
 *    （`citekey` 值在 `serializeValue` 里已小写归一），命中即返回 `existingPath` 且零写入；
 *  - 写成功后才发 1 条 `sunlight:write`（`source=feature.research`，`mutationId` 由调用方给）。
 *
 * 与卡面接口契约的差异（已记 `QA/P-45/run.log` / `result.json.notes`）：
 *  - 卡面把 `guardWrite(path, expected, mutationId)` 写成同步三元组，但真实落盘是
 *    `Vault.process(): Promise<string>`；本实现为 **async**，并补第 4 个参数 `content`（要写的正文）：
 *    没有正文就无法做「冲突时把本地改动落副本」与「原子写」，卡面算法里这两步都需要它。
 *  - 指纹比对前需要读当前正文；读失败按 `S005` 处理（只读库读也可能失败）。
 *
 * 纯逻辑、不 import obsidian：Node 单测与 Obsidian 渲染进程跑同一份实现。
 */
import { FieldIndex } from "../../core/index/field-index";
import { toIsoTimestamp } from "../../core/event-bus/bus";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { rebuildReferenceBlock, type Entry } from "./reference-block";

/** 冲突判定的内容前缀字节数（卡面：`headHash = sha1(前 64 字节)`）。 */
export const HEAD_HASH_BYTES = 64;
/** 冲突副本同日上限（卡面失败模式②：`-2`/`-3`… 且上限 5 个）。 */
export const MAX_CONFLICT_COPIES = 5;
/** C-04 §1：`source` 必须是 `<feature>.<part>` 小写形式。 */
export const WRITE_GUARD_SOURCE = "feature.research";

/* ------------------------------------------------------------------------- */
/* 三元组指纹                                                                  */
/* ------------------------------------------------------------------------- */

/** 卡面接口：`{mtime, size, headHash}`（mtime = 毫秒时间戳）。 */
export interface Fingerprint {
  mtime: number;
  size: number;
  headHash: string;
}

/** 文件不存在时的期望指纹（新建来源笔记用）。 */
export const ABSENT_FINGERPRINT: Fingerprint = { mtime: 0, size: 0, headHash: "" };

export function isAbsentFingerprint(fingerprint: Fingerprint): boolean {
  return fingerprint.mtime === 0 && fingerprint.size === 0 && fingerprint.headHash === "";
}

function rotl(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/**
 * SHA-1（输出 40 位小写十六进制）。
 * 不引 `node:crypto`：Obsidian 渲染进程与 Node 单测共用同一实现，且 `headHash` 要能同步算。
 */
export function sha1Hex(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLength >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 80; index += 1) {
      words[index] = rotl(
        (words[index - 3] ?? 0) ^ (words[index - 8] ?? 0) ^ (words[index - 14] ?? 0) ^ (words[index - 16] ?? 0),
        1,
      );
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let index = 0; index < 80; index += 1) {
      let f: number;
      let k: number;
      if (index < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (index < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + (f >>> 0) + e + k + (words[index] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, "0")).join("");
}

function utf8(body: string): Uint8Array {
  return new TextEncoder().encode(body);
}

/** `sha1(前 64 字节 UTF-8)`。 */
export function headHash(body: string): string {
  return sha1Hex(utf8(body).slice(0, HEAD_HASH_BYTES));
}

/** 正文 + 磁盘 mtime → 三元组指纹。 */
export function computeFingerprint(body: string, mtime: number): Fingerprint {
  const bytes = utf8(body);
  return {
    mtime: typeof mtime === "number" && Number.isFinite(mtime) ? mtime : 0,
    size: bytes.length,
    headHash: sha1Hex(bytes.slice(0, HEAD_HASH_BYTES)),
  };
}

/** 三元组逐项相等（大小写不敏感比较 headHash）。 */
export function sameFingerprint(left: Fingerprint, right: Fingerprint): boolean {
  return (
    left.mtime === right.mtime &&
    left.size === right.size &&
    left.headHash.toLowerCase() === right.headHash.toLowerCase()
  );
}

/** 本地日期 `YYYYMMDD`（冲突副本文件名用；取本地时区）。 */
export function compactDate(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * 冲突副本路径：`Papers/thesis.md` + `20261130` + seq 1 → `Papers/thesis.conflict-20261130.md`；
 * seq 2..5 → `…-2.md` … `…-5.md`；>5 夹到 5（同日最多 5 个，不无限膨胀）。
 */
export function conflictCopyPath(path: string, date: string, seq: number): string {
  const normalized = path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  const dot = normalized.lastIndexOf(".");
  const hasExtension = dot > slash;
  const base = hasExtension ? normalized.slice(0, dot) : normalized;
  const extension = hasExtension ? normalized.slice(dot) : "";
  const bounded = Math.min(MAX_CONFLICT_COPIES, Math.max(1, Math.trunc(seq) || 1));
  const suffix = bounded === 1 ? "" : `-${bounded}`;
  return `${base}.conflict-${date}${suffix}${extension}`;
}

/* ------------------------------------------------------------------------- */
/* citekey 归一与唯一性（复用 core/index/field-index 的 O(1) 查）              */
/* ------------------------------------------------------------------------- */

/** P-43 归一规则：去首尾空白 + 小写（C-01 §2 的 `[A-Za-z0-9:_-]{1,64}` 不在这里重复校验）。 */
export function normalizeCitekey(raw: string): string {
  return raw.trim().toLowerCase();
}

export interface SourceCitekeyEntry {
  path: string;
  citekey: string;
}

export interface SourceCitekeyIndex {
  /** 含该 citekey 的库内路径集合（O(1) 哈希查；空集 = 未占用）。 */
  getCitekeyPaths(citekey: string): ReadonlySet<string>;
  readonly size: number;
}

/**
 * 用 `FieldIndex` 建 citekey 倒排：`field="citekey"`，值经 `serializeValue()` 小写归一，
 * 因此 `doe2024` 与 `Doe2024` 命中同一桶（A5 的折叠口径）。
 */
export function buildSourceCitekeyIndex(entries: readonly SourceCitekeyEntry[]): SourceCitekeyIndex {
  const index = new FieldIndex();
  for (const entry of entries) {
    index.add(entry.path, { citekey: normalizeCitekey(entry.citekey) });
  }
  return {
    getCitekeyPaths(citekey: string): ReadonlySet<string> {
      return index.get("citekey", normalizeCitekey(citekey));
    },
    get size(): number {
      return index.pathCount();
    },
  };
}

/** 从正文 frontmatter 里读 `type` / `citekey`（只认顶格 `key: value`，不引 YAML 依赖）。 */
export interface FrontmatterIdentity {
  type?: string;
  citekey?: string;
}

export function parseFrontmatterIdentity(content: string): FrontmatterIdentity {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (match === null) {
    return {};
  }
  const identity: FrontmatterIdentity = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (field === null) {
      continue;
    }
    const key = field[1] ?? "";
    let value = (field[2] ?? "").trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key === "type") {
      identity.type = value;
    } else if (key === "citekey") {
      identity.citekey = value;
    }
  }
  return identity;
}

/* ------------------------------------------------------------------------- */
/* 宿主接口与计数                                                              */
/* ------------------------------------------------------------------------- */

/** `adapter.stat()` 的返回；`null` = 文件不存在（新建来源笔记的路径）。 */
export interface GuardStat {
  mtime: number;
  size: number;
  /** `false` = 只读库（A3）；缺省视为可写。 */
  writable?: boolean;
}

export interface GuardAdapter {
  stat(path: string): Promise<GuardStat | null>;
  read(path: string): Promise<string>;
  /** 写冲突副本用；A3 把它换成抛 `EACCES` 的 tripwire，断言调用数为 0。 */
  write(path: string, content: string): Promise<void>;
}

export interface GuardVault {
  /** 原子读改写（`ANCHORS#VaultProcess`）。 */
  process(path: string, fn: (data: string) => string): Promise<string>;
  /** 新建文件（来源笔记）；缺省时用 `process` 兜底。 */
  create?(path: string, content: string): Promise<unknown>;
}

export interface GuardEventSink {
  emit(
    name: "sunlight:write",
    input: { mutationId: string; source: string; paths: string[]; ts: string },
  ): unknown;
}

export interface GuardCounters {
  S003: number;
  S004: number;
  S005: number;
  S006: number;
  writes: number;
  events: number;
  conflicts: number;
}

export function createGuardCounters(): GuardCounters {
  return { S003: 0, S004: 0, S005: 0, S006: 0, writes: 0, events: 0, conflicts: 0 };
}

export interface GuardDeps {
  adapter: GuardAdapter;
  vault: GuardVault;
  /** 来源 citekey 倒排；省略时跳过 `S003` 查重（只做只读/冲突守卫）。 */
  sources?: SourceCitekeyIndex;
  events?: GuardEventSink;
  now?: () => number;
  iso?: (ms: number) => string;
  /** 冲突副本日期（`YYYYMMDD`）；证据里固定 `20261130` 才能复现卡面文件名。 */
  conflictDate?: () => string;
  /** 冲突序号分配（同日递增、上限 5）；缺省按 path 计数。 */
  conflictSeq?: (path: string) => number;
  counters?: GuardCounters;
}

/** 生产装配入口（`attachBrokenCitations` / 后续卡调一次）。 */
let defaultDeps: GuardDeps | null = null;

export function configureWriteGuard(deps: GuardDeps): void {
  defaultDeps = deps;
}

export function resetWriteGuard(): void {
  defaultDeps = null;
  conflictSeqByPath.clear();
}

const conflictSeqByPath = new Map<string, number>();

function resolveDeps(deps?: GuardDeps): GuardDeps {
  if (deps !== undefined) {
    return deps;
  }
  if (defaultDeps === null) {
    throw new Error("P-45 guardWrite: 未配置默认 GuardDeps（先调 configureWriteGuard）");
  }
  return defaultDeps;
}

function countersOf(deps: GuardDeps): GuardCounters {
  return deps.counters ?? createGuardCounters();
}

function nextConflictSeq(path: string, deps: GuardDeps): number {
  if (deps.conflictSeq !== undefined) {
    return deps.conflictSeq(path);
  }
  const next = (conflictSeqByPath.get(path) ?? 0) + 1;
  conflictSeqByPath.set(path, next);
  return next;
}

/* ------------------------------------------------------------------------- */
/* 结果类型                                                                     */
/* ------------------------------------------------------------------------- */

/** 卡面接口：`GuardCode = "S003" | "S004" | "S005" | "S006"`。 */
export type GuardCode = "S003" | "S004" | "S005" | "S006";

export interface GuardOk {
  ok: true;
  path: string;
  /** 本次是否真的写了库（no-op / 只检查时为 false）。 */
  wrote: boolean;
  /** 是否发出了 `sunlight:write`。 */
  emitted: boolean;
}

export interface GuardFail {
  ok: false;
  code: GuardCode;
  path?: string;
  /** `S003`：已占用该 citekey 的首条来源路径。 */
  existingPath?: string;
  /** `S006`：本地改动落下的冲突副本路径。 */
  conflictPath?: string;
  reason?: string;
}

export type GuardResult = GuardOk | GuardFail;

/* ------------------------------------------------------------------------- */
/* guardWrite                                                                  */
/* ------------------------------------------------------------------------- */

function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function isPermissionError(error: unknown): boolean {
  return /EACCES|EPERM|EROFS|read-only|readonly|权限/i.test(messageOf(error));
}

/**
 * 写前守卫 + 落盘 + 发事件（卡面「算法（写前守卫）」）。
 *
 * 顺序（失败即返回，写调用数保持 0）：
 *  1. `adapter.stat()`：抛错 / `writable === false` → `S005`（不重试、不建 `.tmp`）；
 *  2. 读当前正文并算三元组指纹，与 `expected` 不等 → `S006`，本地 `content` 落冲突副本，磁盘不动；
 *  3. `content` 是 `type: source` 时查 citekey 倒排，命中别的 path → `S003` + `existingPath`；
 *  4. `Vault.process()`（已存在）或 `Vault.create()`（不存在）原子写；
 *  5. 写成功后发 1 条 `sunlight:write`。
 *
 * @param content 本次要写的正文（卡面契约未列这个参数，但冲突副本与原子写都需要它，见文件头说明）。
 */
export async function guardWrite(
  path: string,
  expected: Fingerprint,
  mutationId: string,
  content: string,
  deps?: GuardDeps,
): Promise<GuardResult> {
  const host = resolveDeps(deps);
  const counters = countersOf(host);

  // 1) 只读探测：必须早于任何写调用（失败模式③：先写再回滚 = 已产生写调用）。
  let stat: GuardStat | null;
  try {
    stat = await host.adapter.stat(path);
  } catch (error) {
    counters.S005 += 1;
    return { ok: false, code: "S005", path, reason: `stat failed: ${messageOf(error)}` };
  }
  if (stat !== null && stat.writable === false) {
    counters.S005 += 1;
    return { ok: false, code: "S005", path, reason: "adapter.stat: writable=false" };
  }

  // 2) 指纹比对：mtime / size / headHash 任一不等即冲突，磁盘版本为准。
  let currentBody = "";
  if (stat !== null) {
    try {
      currentBody = await host.adapter.read(path);
    } catch (error) {
      counters.S005 += 1;
      return { ok: false, code: "S005", path, reason: `read failed: ${messageOf(error)}` };
    }
  }
  const current = stat === null ? ABSENT_FINGERPRINT : computeFingerprint(currentBody, stat.mtime);
  if (!sameFingerprint(current, expected)) {
    const date = host.conflictDate?.() ?? compactDate(new Date(host.now?.() ?? Date.now()));
    const copyPath = conflictCopyPath(path, date, nextConflictSeq(path, host));
    try {
      await host.adapter.write(copyPath, content);
    } catch (error) {
      counters.S006 += 1;
      return {
        ok: false,
        code: "S006",
        path,
        reason: `fingerprint conflict; conflict copy failed: ${messageOf(error)}`,
      };
    }
    counters.S006 += 1;
    counters.conflicts += 1;
    return { ok: false, code: "S006", path, conflictPath: copyPath, reason: "fingerprint mismatch" };
  }

  // 3) citekey 唯一性：只对 type: source 的写入做，O(1) 哈希查。
  const identity = parseFrontmatterIdentity(content);
  if (identity.type === "source" && identity.citekey !== undefined && host.sources !== undefined) {
    const occupied = host.sources.getCitekeyPaths(normalizeCitekey(identity.citekey));
    for (const existing of occupied) {
      if (existing !== path) {
        counters.S003 += 1;
        return {
          ok: false,
          code: "S003",
          path,
          existingPath: existing,
          reason: `citekey 已被 ${existing} 占用`,
        };
      }
    }
  }

  // 4) 落盘：已存在走 process（原子读改写），新建走 create；两条都只在检查全过后才调用。
  try {
    if (stat === null) {
      if (host.vault.create !== undefined) {
        await host.vault.create(path, content);
      } else {
        await host.vault.process(path, () => content);
      }
    } else {
      await host.vault.process(path, () => content);
    }
  } catch (error) {
    if (isPermissionError(error)) {
      counters.S005 += 1;
      return { ok: false, code: "S005", path, reason: `write failed: ${messageOf(error)}` };
    }
    counters.S006 += 1;
    return { ok: false, code: "S006", path, reason: `write failed: ${messageOf(error)}` };
  }
  counters.writes += 1;

  // 5) 写成功后才发事件（C-04 §2：提交后）。
  let emitted = false;
  if (host.events !== undefined) {
    const now = host.now?.() ?? Date.now();
    host.events.emit("sunlight:write", {
      mutationId,
      source: WRITE_GUARD_SOURCE,
      paths: [path],
      ts: (host.iso ?? toIsoTimestamp)(now),
    });
    counters.events += 1;
    emitted = true;
  }

  return { ok: true, path, wrote: true, emitted };
}

/* ------------------------------------------------------------------------- */
/* 参考文献重建的守卫包装（A3/A4 的「触发重建」入口）                          */
/* ------------------------------------------------------------------------- */

export interface GuardedRebuildResult {
  result: GuardResult;
  /** 重建统计（与 `reference-block` 同口径）。 */
  rebuild: { changed: boolean; entries: number; duplicates: number };
  before: string;
  mutationId: string;
}

/**
 * 读 → 重建参考文献 → `guardWrite`（只读探测在写之前，A3 的零写调用靠它）。
 * 重建前后逐字节相等时返回 `wrote=false`（P-44 的 no-op 口径不变）。
 */
export async function applyGuardedReferenceBlock(
  deps: GuardDeps,
  path: string,
  entries: readonly Entry[],
  style: string,
  mutationId: string = nextMutationId(),
): Promise<GuardedRebuildResult> {
  const stat = await deps.adapter.stat(path);
  const before = await deps.adapter.read(path);
  const rebuilt = rebuildReferenceBlock(before, entries, style);
  const rebuild = { changed: rebuilt.changed, entries: rebuilt.entries, duplicates: rebuilt.duplicates };
  if (!rebuilt.changed) {
    return { result: { ok: true, path, wrote: false, emitted: false }, rebuild, before, mutationId };
  }
  const expected = stat === null ? ABSENT_FINGERPRINT : computeFingerprint(before, stat.mtime);
  const result = await guardWrite(path, expected, mutationId, rebuilt.body, deps);
  return { result, rebuild, before, mutationId };
}
