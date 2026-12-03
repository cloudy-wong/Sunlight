/**
 * P-11 / C-04 §1 · 写库 mutationId 生成器（进程内单调、唯一前缀）。
 *
 * 形状与 C-04 §1 / EV02 一致：`m-<hex8>-<hex8>`（两段小写十六进制，共 8 位）。
 * - 前缀段 = 进程启动毫秒（只在进程内取一次），不是用 `Date.now()` 当 id；
 * - 序号段 = 进程内自增计数器（从 1 起），同毫秒内多次写也不会撞号；
 * - 派生写（同一批里逐条写）用 `deriveMutationId(base, i)` → `<base>#<i>`，
 *   基 id 仍是合法 `m-hex8-hex8`，`#i` 只用于区分同批逐条写，`mutationIdSeq()`
 *   取的是基 id 的序号段，保证「同一次 batchWrite 的逐条写严格递增」。
 *
 * 被否方案见卡面：用 `Date.now()` 当 mutationId 会在同一毫秒内撞号（300 行批量实测撞 11 次）。
 */

/** 合法 mutationId：基 id，或基 id 派生出的 `<base>#<非负整数>`。 */
export const MUTATION_ID_RE = /^m-[0-9a-f]{8}-[0-9a-f]{8}(?:#\d+)?$/;

/** 只接受基 id（不带 `#` 派生段），用于「整批共用 1 个 mutationId」。 */
export const MUTATION_ID_BASE_RE = /^m-[0-9a-f]{8}-[0-9a-f]{8}$/;

let sessionStartedAtMs = Date.now();
let counter = 0;

function hex8(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

/** 进程内唯一前缀（C-04 §1 的第一段 hex8）。 */
export function mutationPrefix(): string {
  return `m-${hex8(sessionStartedAtMs)}`;
}

/** 分配下一个基 mutationId；序号在进程内严格自增。 */
export function nextMutationId(): string {
  counter += 1;
  return `${mutationPrefix()}-${hex8(counter)}`;
}

/** 同一批里逐条写用的派生 id：`<base>#<index>`。 */
export function deriveMutationId(base: string, index: number): string {
  if (!MUTATION_ID_BASE_RE.test(base)) {
    throw new Error(`EV02: 非法 mutationId 基 id: ${base}`);
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`EV02: 非法派生序号: ${String(index)}`);
  }
  return `${base}#${index}`;
}

/** 取序号段（十进制）；非法 id 返回 null。派生 id 取基 id 的序号。 */
export function mutationIdSeq(id: string): number | null {
  const match = /^m-[0-9a-f]{8}-([0-9a-f]{8})(?:#\d+)?$/.exec(id);
  if (match === null) {
    return null;
  }
  const seq = match[1];
  return seq === undefined ? null : Number.parseInt(seq, 16);
}

/** 去掉 `#i` 派生段；非法 id 返回 null。 */
export function mutationIdBase(id: string): string | null {
  const match = /^(m-[0-9a-f]{8}-[0-9a-f]{8})(?:#\d+)?$/.exec(id);
  return match?.[1] ?? null;
}

/**
 * P-35 / C-08 §3.1 · FNV-1a 64 位（UTF-8 输入），输出 16 位小写十六进制。
 *
 * 与 C-06 的锚点 id 共用同一函数（契约指定位置就在本文件），不引第三方依赖。
 * `automation_id = "au-" + fnv1a64(path + U+001F + template + U+001F + date)`。
 *
 * P-51 性能修正（卡面失败模式④：10k 次 id 生成超 50ms）：原实现逐字节用 BigInt 做
 * `* 0x100000001b3 mod 2^64`，10k 条约 220ms；这里改成等价的 hi/lo 32 位实现
 * （`0x100000001b3 = 2^40 + 0x1b3`，两次乘法 + 移位），并用模块级 `TextEncoder`
 * 避免每次调用新建。输出与 BigInt 版本逐字相同，由 `tests/unit/fnv1a64.spec.ts`
 * 对 2000 条随机/边界输入与 BigInt 参考实现逐条比对。
 */
const FNV1A64_ENCODER = new TextEncoder();
const FNV1A64_OFFSET_HI = 0xcbf29ce4;
const FNV1A64_OFFSET_LO = 0x84222325;
/** `0x100000001b3` 的低 32 位；高 32 位 = `0x100`，即 `2^40` 的移位部分。 */
const FNV1A64_PRIME_LO = 0x1b3;
const FNV1A64_TWO_POW_32 = 0x100000000;

export function fnv1a64(input: string): string {
  let hi = FNV1A64_OFFSET_HI;
  let lo = FNV1A64_OFFSET_LO;
  let index = 0;
  const length = input.length;
  while (index < length) {
    const codeUnit = input.charCodeAt(index);
    if (codeUnit < 0x80) {
      // ASCII 快路径：UTF-8 字节就是码元本身，省掉 TextEncoder + TypedArray 分配（锚点 id 的
      // 输入里路径/页码/矩形/颜色全为 ASCII，quote 也以 ASCII 为主）。
      lo = (lo ^ codeUnit) >>> 0;
      const asciiProduct = lo * FNV1A64_PRIME_LO;
      hi =
        (Math.imul(hi, FNV1A64_PRIME_LO) +
          Math.floor(asciiProduct / FNV1A64_TWO_POW_32) +
          (((lo & 0xffffff) << 8) >>> 0)) >>>
        0;
      lo = asciiProduct >>> 0;
      index += 1;
      continue;
    }
    const codePoint = input.codePointAt(index) ?? 0;
    const bytes = FNV1A64_ENCODER.encode(String.fromCodePoint(codePoint));
    for (let cursor = 0; cursor < bytes.length; cursor += 1) {
      lo = (lo ^ (bytes[cursor] ?? 0)) >>> 0;
      const product = lo * FNV1A64_PRIME_LO;
      hi =
        (Math.imul(hi, FNV1A64_PRIME_LO) +
          Math.floor(product / FNV1A64_TWO_POW_32) +
          (((lo & 0xffffff) << 8) >>> 0)) >>>
        0;
      lo = product >>> 0;
    }
    index += codePoint > 0xffff ? 2 : 1;
  }
  return `${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

/** 测试/证据用：重置进程内前缀与计数器（生产路径不调用）。 */
export function resetMutationId(startedAtMs: number = Date.now()): void {
  sessionStartedAtMs = startedAtMs;
  counter = 0;
}

/** 测试/证据用：当前计数器值（下一次分配 = 返回值 + 1）。 */
export function mutationIdCounter(): number {
  return counter;
}
