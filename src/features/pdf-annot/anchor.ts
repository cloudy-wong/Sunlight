/**
 * P-51 · C-06 §2 锚点 id 生成（纯函数，对 obsidian 运行时零依赖）。
 *
 * 输入串固定 8 段，用 `U+001F` 分隔：
 *   pdf_path → page → rect[0] → rect[1] → rect[2] → rect[3] → color → quote
 * 哈希复用 C-08 的 `fnv1a64`（`src/core/mutation/mutation-id.ts`，UTF-8，16 位小写十六进制），
 * 最终 `annotation_id = "ann-" + page + "-" + h16`。
 *
 * 为什么本文件不直接 import `obsidian.normalizePath`：同一份代码要在 Node 单测、
 * QA 证据脚本（Node 24 type stripping）与 Obsidian 渲染进程三处跑；平台函数只在
 * `normalizeVaultPath()` 里按 `ANCHORS#normalizePath` 实测语义内联（`\`→`/`、合并重复 `/`、
 * 去首尾 `/`、去空段与 `.`），并由 `tests/unit/anchor.spec.ts` 与 mock 的 `normalizePath`
 * 逐条比对（差异即 fail）。签名与命中行号见 `QA/P-51/run.log` §1 的 O-2 回填。
 */

import { fnv1a64 } from "../../core/mutation/mutation-id";

/** C-01 / C-06 §5：批注 frontmatter 版本号。 */
export const ANNOTATION_SCHEMA_VERSION = 2 as const;

/** C-06 §2.1：8 段分隔符（不可打印，排除自然文本碰撞）。 */
export const ANCHOR_SEPARATOR = "\u001f";

/** C-06 §1：`quote` 截断上限（码点，不是 UTF-16 单元）。 */
export const ANCHOR_QUOTE_MAX_CODE_POINTS = 256;

/** C-06 §1：`annotation_id = ann-<page>-<h16>`；page 十进制无前导零，h16 16 位小写十六进制。 */
export const ANCHOR_ID_RE = /^ann-[1-9]\d{0,3}-[0-9a-f]{16}$/;

/** C-06 §5：归一化矩形 `[x,y,w,h]`，各 0…1、三位小数。 */
export type Rect = [number, number, number, number];

/** C-06 §5 的 `AnnotationFM`（本仓库文件名是 `annotation-schema.ts`，类型在此声明避免循环 import）。 */
export interface AnnotationFm {
  type: "annotation";
  schemaVersion: 2;
  annotation_id: string;
  pdf_path: string;
  page: number;
  rect: Rect;
  color: string;
  quote: string;
  note_path: string;
  created: string;
  updated: string;
}

export type AnchorInput = Pick<AnnotationFm, "pdf_path" | "page" | "rect" | "color" | "quote">;

/**
 * `ANCHORS#normalizePath` 的最小等价实现（1.10.2 实测签名
 * `export function normalizePath(path: string): string;`）。
 * 只做库内相对路径归一，不解析 `..`（与平台/mock 行为一致，`..` 由调用方按 AN01 拒绝）。
 */
/**
 * 已解析过的库内路径缓存（有界）。10k 条批注通常只指向少量 PDF，重复 `replace/split/filter/join`
 * 是纯浪费；`normalizeVaultPath` 是纯函数，缓存不改变语义。
 */
const NORMALIZED_PATH_CACHE = new Map<string, string>();
const NORMALIZED_PATH_CACHE_LIMIT = 512;

export function normalizeVaultPath(raw: string): string {
  const cached = NORMALIZED_PATH_CACHE.get(raw);
  if (cached !== undefined) {
    return cached;
  }
  // 热路径：已经是标准库内路径（无 `\`、无重复 `/`、无首尾 `/`、无 `.` 段）直接返回。
  if (
    raw.indexOf("\\") < 0 &&
    raw.indexOf("//") < 0 &&
    !raw.startsWith("/") &&
    !raw.endsWith("/") &&
    !/(?:^|\/)\.(?:\/|$)/.test(raw)
  ) {
    NORMALIZED_PATH_CACHE.set(raw, raw);
    return raw;
  }
  const normalized = raw
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
  if (NORMALIZED_PATH_CACHE.size >= NORMALIZED_PATH_CACHE_LIMIT) {
    NORMALIZED_PATH_CACHE.clear();
  }
  NORMALIZED_PATH_CACHE.set(raw, normalized);
  return normalized;
}

/** C-06 §1：NFC + 连续空白压成一个空格 + 截断 256 码点。 */
export function normalizeQuote(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  // 热路径：纯 ASCII 可见字符、无连续空格、无首尾空格时，NFC 与空白压缩都不改变内容。
  if (
    raw.length <= ANCHOR_QUOTE_MAX_CODE_POINTS &&
    /^[\x20-\x7e]*$/.test(raw) &&
    !/ {2}/.test(raw) &&
    !raw.startsWith(" ") &&
    !raw.endsWith(" ")
  ) {
    return raw;
  }
  const collapsed = raw.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) {
    return "";
  }
  // UTF-16 长度 ≤256 时码点数必 ≤256，无需 Array.from（perf 热路径）。
  if (collapsed.length <= ANCHOR_QUOTE_MAX_CODE_POINTS) {
    return collapsed;
  }
  const points = Array.from(collapsed);
  return points.length <= ANCHOR_QUOTE_MAX_CODE_POINTS
    ? collapsed
    : points.slice(0, ANCHOR_QUOTE_MAX_CODE_POINTS).join("");
}

function toFiniteNumber(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(numeric) ? numeric : 0;
}

function clamp01(value: number): number {
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

/** 三位小数定点（不用科学计数法；`round3(0.1824) = 0.182`）。 */
export function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 已归一化到三位小数的 `0…1` 数字 → 与 `toFixed(3)` 逐字相同的串。
 * perf 用例里 10k×4 次 `toFixed(3)` 占不可忽略的耗时，故查 1001 项表（0.000…1.000）。
 */
const FIXED3_TABLE: readonly string[] = Array.from({ length: 1001 }, (_, index) =>
  (index / 1000).toFixed(3),
);

function fixed3(value: number): string {
  const scaled = Math.round(value * 1000);
  const tableValue = FIXED3_TABLE[scaled];
  return tableValue === undefined ? value.toFixed(3) : tableValue;
}

/**
 * C-06 §1：归一化矩形。
 *  - 各分量先钳到 `0…1`，再保留三位小数；
 *  - `x+w > 1` → `w = 1-x`；`y+h > 1` → `h = 1-y`（AN04 的钳位口径）；
 *  - 非数值按 0 处理（校验侧由 `parseAnnotation` 报 AN04，不在这里静默吞掉错误）。
 */
export function normalizeRect(input: unknown): Rect {
  const parts = Array.isArray(input) ? input : [];
  const x = clamp01(round3(toFiniteNumber(parts[0])));
  const y = clamp01(round3(toFiniteNumber(parts[1])));
  let w = clamp01(round3(toFiniteNumber(parts[2])));
  let h = clamp01(round3(toFiniteNumber(parts[3])));
  if (x + w > 1 + 1e-9) {
    w = round3(Math.max(0, 1 - x));
  }
  if (y + h > 1 + 1e-9) {
    h = round3(Math.max(0, 1 - y));
  }
  return [x, y, w, h];
}

/**
 * AN04 判据（C-06 §7 边界表）：`>1`、负数、`x+w>1`、`y+h>1`、`w=0`、`h=0`。
 *
 * 例外：`[0,0,0,0]` 是 C-06 §3 的 D3 降级占位（页面几何不可用 / PDF 不在库内），
 * 必须可被解析，因此不算「越界」。非全零但 `w=0`/`h=0` 仍按边界表报 AN04。
 */
export function isRectOutOfRange(input: unknown): boolean {
  if (!Array.isArray(input) || input.length !== 4) {
    return true;
  }
  const values = input.map((value) => (typeof value === "number" ? value : Number.NaN));
  if (values.some((value) => !Number.isFinite(value))) {
    return true;
  }
  const [x = 0, y = 0, w = 0, h = 0] = values as [number, number, number, number];
  if ([x, y, w, h].some((value) => value < 0 || value > 1)) {
    return true;
  }
  if (x + w > 1 + 1e-9 || y + h > 1 + 1e-9) {
    return true;
  }
  const allZero = x === 0 && y === 0 && w === 0 && h === 0;
  if (!allZero && (w === 0 || h === 0)) {
    return true;
  }
  return false;
}

/**
 * C-06 §2.2：`color` 去 `#`、转小写、校验 6 位十六进制。
 * 返回 `null` 表示非法（`yellow` 等命名色 → 调用方报 `E-ANN-COLOR`）。
 */
export function normalizeColor(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  if (/^[0-9a-f]{6}$/.test(raw)) {
    return raw;
  }
  const value = raw.trim().replace(/^#/, "").toLowerCase();
  return /^[0-9a-f]{6}$/.test(value) ? value : null;
}

/**
 * C-06 §2：生成稳定锚点 id。
 *
 * `rect` 一律先过 `normalizeRect`（三位小数定点）再参与哈希——失败模式①：
 * 用浮点原值参与哈希会让 `0.1824` 与 `0.182` 得到不同 id。
 */
export function makeAnchorId(input: AnchorInput): string {
  const path = normalizeVaultPath(String(input.pdf_path ?? ""));
  const page = Number.isInteger(input.page) ? input.page : Number(input.page);
  const rect = normalizeRect(input.rect);
  const color = normalizeColor(input.color) ?? String(input.color ?? "").replace(/^#/, "").toLowerCase();
  const quote = normalizeQuote(input.quote);
  const joined =
    path +
    ANCHOR_SEPARATOR +
    String(page) +
    ANCHOR_SEPARATOR +
    fixed3(rect[0]) +
    ANCHOR_SEPARATOR +
    fixed3(rect[1]) +
    ANCHOR_SEPARATOR +
    fixed3(rect[2]) +
    ANCHOR_SEPARATOR +
    fixed3(rect[3]) +
    ANCHOR_SEPARATOR +
    color +
    ANCHOR_SEPARATOR +
    quote;
  return `ann-${String(page)}-${fnv1a64(joined)}`;
}

/**
 * C-06 §5 / §3：按探针能力挑降级级别（P-51 只实现判定，视图与检索归 P-52/P-53）。
 *  - 页面几何可用 → D0（画矩形）；
 *  - 只能页级跳转 → D1（只存页码 + 引文）；
 *  - 页级跳转也不稳 → D2（深链 + 引用块）；
 *  - PDF 不在库内/路径失效 → D3（只存 quote + note_path，rect 置 0 并标 AN05）。
 */
export function anchorLevel(probe: { pageGeometry: boolean; pageJump: boolean; inVault: boolean }): "D0" | "D1" | "D2" | "D3" {
  if (!probe.inVault) {
    return "D3";
  }
  if (!probe.pageJump) {
    return "D2";
  }
  return probe.pageGeometry ? "D0" : "D1";
}
