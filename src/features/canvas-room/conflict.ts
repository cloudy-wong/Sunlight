/**
 * P-57 · 画布冲突判定（卡面动作序列 2 + §深度附录「冲突判定」）。
 *
 * 口径（唯一需求源 = P-57 卡片）：
 * - `guard(file, expected)` = `stat.mtime === expected.mtime && sha256(read()) === expected.hash`；
 *   任一不等即冲突，**不做内容差异自动合并**（Canvas 节点顺序与 id 无稳定合并规则，合并即数据损坏）；
 * - 冲突原因优先级：hash 不等 → `conflict: "hash"`；hash 相等但 mtime 不等 → `"mtime"`；
 *   这条顺序来自 A1（外部编辑器改节点颜色：mtime 变、hash 变 → 期望 `conflict=hash`）；
 * - 一次 guard 只做 **一次 stat + 一次 read**，不轮询：文件 1 秒内被改两次也只看最后一次 stat 的 hash
 *   （边界表第 1 行）；
 * - 画布不见了 → `E-CANVAS-GONE`，绝不重建空文件（边界表第 2 行）；
 * - guard 必须在**写入瞬间**做，不在视图打开时做（卡面「与平台边界」）：视图打开时的快照只用来做
 *   `expected`，真正比对只发生在 `write-canvas.ts` 的写入前一次。
 *
 * sha256 自带纯 TS 实现（不引第三方依赖，也不依赖浏览器 `crypto.subtle` 的异步）；
 * 由 `tests/unit/canvas-conflict.spec.ts` 对 `node:crypto` 逐字节比对。
 */

/** 与平台 `Stat` 对齐的最小形状（`ANCHORS#VaultProcess` 同源的 `Vault.adapter.stat`）。 */
export interface CanvasStat {
  /** 毫秒时间戳（平台 `Stat.mtime`）。 */
  mtime: number;
  /** 字节数；平台 `Stat.size`，证据脚本可省略。 */
  size?: number;
}

/** guard 需要的平台能力：stat + read；Node 单测/证据脚本用等价替身。 */
export interface CanvasFileHost {
  stat(path: string): Promise<CanvasStat | null>;
  read(path: string): Promise<string>;
}

/** 一份可复用的文件快照（`expected` 就是它）。 */
export interface CanvasSnapshot {
  mtime: number;
  size: number;
  hash: string;
}

export type CanvasConflictReason = "mtime" | "hash";

/** `guard` 的结论：`{ok:true}` / 冲突 / 文件已不在。 */
export type CanvasGuardResult =
  | { ok: true; expected: CanvasSnapshot; actual: CanvasSnapshot }
  | { ok: false; conflict: CanvasConflictReason; expected: CanvasSnapshot; actual: CanvasSnapshot }
  | { ok: false; code: "E-CANVAS-GONE" };

/** 冲突弹窗的三选一（+ 取消 = 第四种用户动作，A6 用它计数）。 */
export type CanvasConflictChoice = "mine" | "disk" | "save-as" | "cancel";

/** 交给视图层/弹窗的冲突上下文（纯数据，不含 DOM）。 */
export interface CanvasConflictPrompt {
  path: string;
  reason: CanvasConflictReason;
  expected: CanvasSnapshot;
  actual: CanvasSnapshot;
  /** A1「弹窗三选一」：视图层必须给齐这三项（取消是额外动作）。 */
  choices: readonly ["mine", "disk", "save-as"];
}

/** 画布写入/另存后视图层拿到的用户选择（`resolveConflictWrite` 用）。 */
export interface CanvasConflictResolver {
  resolve(info: CanvasConflictPrompt): Promise<CanvasConflictChoice>;
}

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

const SHA256_H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const rotr = (value: number, bits: number): number => ((value >>> bits) | (value << (32 - bits))) >>> 0;

/** SHA-256（FIPS 180-4），返回 32 字节摘要。输入按 UTF-8 编码。 */
export function sha256Bytes(input: Uint8Array): Uint8Array {
  const length = input.length;
  const paddedLength = Math.ceil((length + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(input);
  buffer[length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bitLength = length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const state = new Uint32Array(SHA256_H0);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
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

    let a = state[0] ?? 0;
    let b = state[1] ?? 0;
    let c = state[2] ?? 0;
    let d = state[3] ?? 0;
    let e = state[4] ?? 0;
    let f = state[5] ?? 0;
    let g = state[6] ?? 0;
    let h = state[7] ?? 0;

    for (let index = 0; index < 64; index += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + (SHA256_K[index] ?? 0) + (words[index] ?? 0)) >>> 0;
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

    state[0] = ((state[0] ?? 0) + a) >>> 0;
    state[1] = ((state[1] ?? 0) + b) >>> 0;
    state[2] = ((state[2] ?? 0) + c) >>> 0;
    state[3] = ((state[3] ?? 0) + d) >>> 0;
    state[4] = ((state[4] ?? 0) + e) >>> 0;
    state[5] = ((state[5] ?? 0) + f) >>> 0;
    state[6] = ((state[6] ?? 0) + g) >>> 0;
    state[7] = ((state[7] ?? 0) + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  for (let index = 0; index < 8; index += 1) {
    digestView.setUint32(index * 4, state[index] ?? 0);
  }
  return digest;
}

const UTF8_ENCODER = new TextEncoder();

/** UTF-8 文本的 SHA-256（小写十六进制，64 字符）。 */
export function sha256Hex(text: string): string {
  const digest = sha256Bytes(UTF8_ENCODER.encode(text));
  let out = "";
  for (const byte of digest) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/** UTF-8 字节数（`CanvasSnapshot.size` 用；`TextEncoder` 在 Node/浏览器都可用）。 */
export function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

async function statOrNull(host: CanvasFileHost, path: string): Promise<CanvasStat | null> {
  try {
    return await host.stat(path);
  } catch {
    return null;
  }
}

/**
 * 读当前文件做一份快照（stat + read + hash）。
 *
 * 顺序刻意是 **先 stat 再 read**（卡面失败模式①：不要在读完文件后才 stat）：
 * 若两次之间有人写入，hash 会反映新内容而 mtime 更旧，后续 guard 必然按 hash 冲突，不会静默覆盖。
 * 文件不在 → `null`（调用方转 `E-CANVAS-GONE`，不重建）。
 */
export async function snapshotCanvas(host: CanvasFileHost, path: string): Promise<CanvasSnapshot | null> {
  const stat = await statOrNull(host, path);
  if (stat === null) {
    return null;
  }
  let text: string;
  try {
    text = await host.read(path);
  } catch {
    return null;
  }
  return { mtime: stat.mtime, size: stat.size ?? utf8Bytes(text), hash: sha256Hex(text) };
}

/**
 * 卡面 `guard(file, expected)`：写入瞬间比对 `mtime + sha256`。
 *
 * 一次调用 = 一次 stat + 一次 read（不轮询、不重试）。返回 `{ok:true}` / `{conflict}` /
 * `{code:"E-CANVAS-GONE"}`；调用方（`write-canvas.ts`）只允许在**写入前**调用一次。
 */
export async function guard(
  host: CanvasFileHost,
  path: string,
  expected: CanvasSnapshot,
): Promise<CanvasGuardResult> {
  const stat = await statOrNull(host, path);
  if (stat === null) {
    return { ok: false, code: "E-CANVAS-GONE" };
  }
  let text: string;
  try {
    text = await host.read(path);
  } catch {
    return { ok: false, code: "E-CANVAS-GONE" };
  }
  const actual: CanvasSnapshot = {
    mtime: stat.mtime,
    size: stat.size ?? utf8Bytes(text),
    hash: sha256Hex(text),
  };
  // A1：mtime 与 hash 同时变时，冲突原因必须报 hash（hash 才是内容不一致的证据）。
  if (actual.hash !== expected.hash) {
    return { ok: false, conflict: "hash", expected, actual };
  }
  if (actual.mtime !== expected.mtime) {
    return { ok: false, conflict: "mtime", expected, actual };
  }
  return { ok: true, expected, actual };
}
