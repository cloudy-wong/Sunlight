/**
 * P-26 / C-02 §2 · 三视图同源门禁的行快照（纯函数、零 `obsidian` import、零 I/O）。
 *
 * 为什么需要它：表格（`sunlight-task-table`）、看板（`sunlight-task-board`）、甘特（`sunlight-gantt`）
 * 各自维护自己的内存模型，行序/列分组/条排序都不同；C-02 §1 要求三视图读的是**同一份事实**。
 * 这里只做一件事：把三个视图的行压成同一个四字段结构，排序后取 sha256 —— 哈希相等即同源。
 *
 * 口径（卡面「动作序列 2」「深度附录·算法」）：
 * - `toSameSourceRow`：只留 `path/status/start/due`，全部 `String()`，`undefined`/`null` → `""`
 *   （失败模式①：数值字段 `undefined` 与 `null` 的序列化差异会造出假哈希差异，先在这里归一口径）；
 * - `sortRows`：`path` 按 `localeCompare("en")` 升序，再比 `status/start/due`（四字段全升序）；
 * - `hashRows`：先排序、再逐行重建四字段（保证 JSON 键序恒为 `path,status,start,due`）、
 *   最后一次性 `sha256(JSON.stringify(sorted))`（失败模式④：禁止每行单独 `JSON.stringify`）；
 * - `compareSnapshots`：三哈希全等 **且** 逐行 diff 为 0 才 `exit_code = 0`；行数不同不取交集放行
 *   （边界表第 1 行），而是把缺行记进 `missing_in` 并计入 `mismatch_rows`。
 */

/** 快照的四个字段：C-01 §2 任务字段里唯一跨三视图可比的最小集。 */
export const SNAPSHOT_FIELDS = ["path", "status", "start", "due"] as const;

export type SnapshotField = (typeof SNAPSHOT_FIELDS)[number];

/** 三视图共用的行快照。字段顺序即 JSON 键序（哈希稳定性的一部分）。 */
export interface SameSourceRow {
  path: string;
  status: string;
  start: string;
  due: string;
}

/** 各视图内存模型的「够用」结构：多出来的字段一律忽略。 */
export interface SameSourceRowInput {
  path: string;
  status?: string | null;
  start?: string | null;
  due?: string | null;
}

/** `sha256("[]")`：空库时三份导出的哈希都必须是这个常量（卡面 A1）。 */
export const EMPTY_SNAPSHOT_HASH = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

/** `undefined`/`null` → 空串；其余一律 `String()`（不 trim：三视图取原始 frontmatter 值）。 */
function textOf(value: string | null | undefined): string {
  if (value === undefined || value === null) {
    return "";
  }
  return String(value);
}

/**
 * 行 → 快照行（逐字段映射 `O(1)`）。
 * 只读入参，不读时钟/随机数；同输入两次调用逐字节相等。
 */
export function toSameSourceRow(row: SameSourceRowInput): SameSourceRow {
  return {
    path: textOf(row.path),
    status: textOf(row.status),
    start: textOf(row.start),
    due: textOf(row.due),
  };
}

function compareText(left: string, right: string): number {
  const diff = left.localeCompare(right, "en");
  return diff === 0 ? 0 : diff < 0 ? -1 : 1;
}

/** 四字段升序（`path` → `status` → `start` → `due`）；返回新数组，不改入参。`O(n log n)`。 */
export function sortRows(rows: readonly SameSourceRow[]): SameSourceRow[] {
  return [...rows].sort(
    (left, right) =>
      compareText(left.path, right.path) ||
      compareText(left.status, right.status) ||
      compareText(left.start, right.start) ||
      compareText(left.due, right.due),
  );
}

/** 已排序数组的哈希：一次 `O(n)` 序列化 + 一次 sha256。 */
function hashSorted(rows: readonly SameSourceRow[]): string {
  return sha256Hex(JSON.stringify(rows));
}

/**
 * 门禁哈希：排序 → 逐行重建四字段（锁键序）→ `sha256(JSON.stringify(sorted))`，64 位小写十六进制。
 */
export function hashRows(rows: readonly SameSourceRow[]): string {
  return hashSorted(sortRows(rows).map((row) => toSameSourceRow(row)));
}

/** 一个视图的导出结果（视图名用于 `hashes` 键与 `missing_in` 文案）。 */
export interface SnapshotView {
  name: string;
  rows: readonly SameSourceRow[];
}

/** 一条差异行：`values` 里带着两侧（乃至三侧）四字段原值，便于直接打印。 */
export interface SnapshotDiffRow {
  path: string;
  /** 缺这一行的视图名（边界表第 1 行）。 */
  missing_in: string[];
  /** 取值不一致的字段名（`SNAPSHOT_FIELDS` 的子集）。 */
  fields: SnapshotField[];
  /** 视图名 → 该路径在该视图里的快照行；无此行时为 `null`。 */
  values: Record<string, SameSourceRow | null>;
}

/** 门禁结果（卡面「接口契约」的 `compare([table, board, gantt])` 返回值）。 */
export interface SameSourceGate {
  /** 0 = 放行；1 = 不放行（三哈希不全等或逐行 diff 非 0）。 */
  exit_code: 0 | 1;
  /** 视图名 → 该视图归一后的 sha256。 */
  hashes: Record<string, string>;
  /** 三视图完全一致的行数。 */
  same_rows: number;
  /** 至少一个字段不一致（或某视图缺行）的行数。 */
  mismatch_rows: number;
  /** 缺行清单：`{view, path}`，不做取交集放行。 */
  missing_in: { view: string; path: string }[];
  /** 差异明细（`mismatch_rows` 为 0 时为空数组）。 */
  detail: SnapshotDiffRow[];
  /** 三哈希全等 且 `mismatch_rows === 0`。 */
  equal: boolean;
}

const FIELD_SET: readonly SnapshotField[] = SNAPSHOT_FIELDS;

/**
 * 同源门禁：对每个视图取快照哈希，并按 `path` 做逐行四字段 diff。
 * `O(n)` 建索引 + `O(n log n)` 排序；不改入参。
 */
export function compareSnapshots(views: readonly SnapshotView[]): SameSourceGate {
  const normalized = views.map((view) => ({
    name: view.name,
    rows: sortRows(view.rows).map((row) => toSameSourceRow(row)),
  }));

  const hashes: Record<string, string> = {};
  for (const view of normalized) {
    hashes[view.name] = hashSorted(view.rows);
  }

  const indexes = normalized.map((view) => ({
    name: view.name,
    rows: new Map<string, SameSourceRow>(view.rows.map((row) => [row.path, row])),
  }));
  // 并集去重：`Set` 建索引 O(n)，不用 `Array.includes`（10k 行会退化成 O(n²)，A5 会超阈值）。
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const view of normalized) {
    for (const row of view.rows) {
      if (!seen.has(row.path)) {
        seen.add(row.path);
        paths.push(row.path);
      }
    }
  }
  paths.sort(compareText);

  const detail: SnapshotDiffRow[] = [];
  const missing: { view: string; path: string }[] = [];
  let sameRows = 0;
  for (const path of paths) {
    const values: Record<string, SameSourceRow | null> = {};
    const missingIn: string[] = [];
    for (const index of indexes) {
      const row = index.rows.get(path) ?? null;
      values[index.name] = row;
      if (row === null) {
        missingIn.push(index.name);
        missing.push({ view: index.name, path });
      }
    }
    const fields: SnapshotField[] = [];
    if (missingIn.length === 0) {
      const first = values[normalized[0]?.name ?? ""] ?? null;
      for (const field of FIELD_SET) {
        const base = first === null ? "" : first[field];
        for (const view of normalized) {
          const candidate = values[view.name] ?? null;
          if (candidate === null) {
            continue;
          }
          if (candidate[field] !== base) {
            fields.push(field);
            break;
          }
        }
      }
    }
    if (missingIn.length === 0 && fields.length === 0) {
      sameRows += 1;
      continue;
    }
    detail.push({
      path,
      missing_in: missingIn,
      fields: missingIn.length > 0 && fields.length === 0 ? [] : fields,
      values,
    });
  }

  const hashValues = Object.values(hashes);
  const hashEqual = hashValues.length > 0 && hashValues.every((value) => value === hashValues[0]);
  const mismatchRows = paths.length - sameRows;
  const equal = normalized.length > 0 && hashEqual && mismatchRows === 0;
  return {
    exit_code: equal ? 0 : 1,
    hashes,
    same_rows: sameRows,
    mismatch_rows: mismatchRows,
    missing_in: missing,
    detail,
    equal,
  };
}

/** 卡面接口契约里的名字：`compare([table, board, gantt])`。 */
export const compare = compareSnapshots;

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

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

const HEX = "0123456789abcdef";

function toHex(value: number): string {
  let out = "";
  for (let shift = 28; shift >= 0; shift -= 4) {
    out += HEX[(value >>> shift) & 0xf] ?? "0";
  }
  return out;
}

/**
 * 纯 TypeScript sha256（小程序，64 位小写十六进制）。
 *
 * 为什么不用 `node:crypto`：本模块同时被打进 Obsidian 渲染进程的 bundle（浏览器环境），
 * `node:` 前缀在那里不可用；`row-snapshot.ts` 必须零平台依赖，故自带实现。
 * 与 Node `createHash("sha256")` 的对拍见 `tests/unit/same-source.spec.ts`。
 */
export function sha256Hex(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const bitLength = bytes.length * 8;
  const totalLength = (((bytes.length + 9) + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLength - 8, Math.floor(bitLength / 0x100000000) >>> 0);
  view.setUint32(totalLength - 4, bitLength >>> 0);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = w[index - 15]!;
      const w2 = w[index - 2]!;
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0;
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
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + (SHA256_K[index] ?? 0) + w[index]!) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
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

  return toHex(h0) + toHex(h1) + toHex(h2) + toHex(h3) + toHex(h4) + toHex(h5) + toHex(h6) + toHex(h7);
}
