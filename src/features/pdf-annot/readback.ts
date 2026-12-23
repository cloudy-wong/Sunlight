import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-53 · C-06 §1 / ANCHORS#VaultProcess · 批注前端只改指定键的原子写回。
 *
 * 口径（卡面 A5 与动作序列 5）：
 *  - 只走 `Vault.process`（整篇文本原子替换；`fn` 抛错时平台不提交，不留半写文件），
 *    不走「读 → 改 → 覆盖写」两段式；
 *  - 只改调用方传入的键（`color`/`note_path`/`quote`/`page`/`rect` 等），其余键**逐字保留**：
 *    实现是逐行替换，未命中的行（含未知键、块状 `rect`、注释、空行）原样拼回；
 *  - `annotation_id` / `type` / `schemaVersion` 不可改（C-06 §2.6：id 一经写入不再重算）；
 *  - 每次写都刷新 `updated`（ISO-8601 带偏移、毫秒精度），由平台时钟给出，恒晚于 `created`；
 *  - 只读库：平台抛 EACCES/EPERM/EROFS → 归一为 `E-ANNOT-READONLY`（A1 ③），磁盘字节不变。
 *
 * 对 obsidian 运行时零依赖：宿主注入 `app.vault` 的最小面（同 `core/mutation/process.ts` 口径）。
 */
import { ANNOTATION_KEYS, toIsoWithOffset, type AnnotationFm } from "./annotation-schema";
import { t } from "../../core/i18n/index";

/** A1 ③：只读库写批注的拒绝码。 */
export const ANNOT_READONLY = "E-ANNOT-READONLY" as const;

/** 不可通过 `writeAnnotation` 修改的键（id 稳定性 / 版本号 / 类型）。 */
export const IMMUTABLE_KEYS: readonly string[] = ["type", "schemaVersion", "annotation_id"];

export interface ReadbackVault {
  getAbstractFileByPath?(path: string): unknown;
  read(file: { path: string }): Promise<string>;
  process(file: { path: string }, fn: (data: string) => string): Promise<string>;
}

export interface ReadbackHost {
  vault: ReadbackVault;
}

export interface WriteResult {
  ok: boolean;
  code?: string;
  path: string;
  /** 本次实际改动的键（含 `updated`）。 */
  changedKeys: string[];
  updated?: string;
  before?: Record<string, unknown>;
  /** `Vault.process` 读到的原文本（逐行比对基准）。 */
  beforeText?: string;
  /** `Vault.process` 提交后的整篇文本（证据侧逐行比对「只改传入键」用）。 */
  text?: string;
  error?: string;
}

function errorCode(error: unknown): string {
  return stringifyUnknown((error as { code?: unknown } | null)?.code ?? "");
}

function failure(path: string, code: string, error: unknown): WriteResult {
  return {
    ok: false,
    code,
    path,
    changedKeys: [],
    error: error instanceof Error ? error.message : String(error),
  };
}

function yamlString(value: string): string {
  // 与 P-51 落盘风格一致：中文/空格路径保持裸值；含 `:`、`#`、引号等 YAML 元字符才加引号。
  const plainSafe =
    value.trim() === value &&
    value.length > 0 &&
    !/[:#[\]{}",\n\r\t]/.test(value) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
    !/^-?\d+(?:\.\d+)?$/.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

function yamlScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value === "string") {
    return yamlString(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => yamlScalar(item)).join(", ")}]`;
  }
  return JSON.stringify(value);
}

export interface FrontmatterBlock {
  /** frontmatter 区块内的原始行（不含首尾 `---`）。 */
  lines: string[];
  /** 尾部 `---` 之后的正文（逐字）。 */
  body: string;
}

/** 只拆「文件头部的 `---` 区块」，正文原样保留（不动行尾、不动空行）。 */
export function splitFrontmatterText(text: string): FrontmatterBlock | null {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const close = normalized.indexOf("\n---", 3);
  if (close < 0) {
    return null;
  }
  const after = normalized.indexOf("\n", close + 4);
  const block = normalized.slice(4, close);
  const body = after < 0 ? "" : normalized.slice(after + 1);
  return { lines: block.split("\n"), body };
}

function lineKey(line: string): string | null {
  if (line.length === 0 || line.startsWith(" ") || line.startsWith("\t") || line.startsWith("#")) {
    return null;
  }
  const separator = line.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  return line.slice(0, separator).trim();
}

function joinFrontmatterText(block: FrontmatterBlock): string {
  return `---\n${block.lines.join("\n")}\n---\n${block.body}`;
}

/**
 * 逐行替换：命中键的**值**被换掉，其余行逐字保留；未出现的键追加到区块末尾（`---` 之前）。
 * 值统一成单行标量（`color`/`note_path`/`updated` 都是单行键；`rect` 会被写成内联数组）。
 */
export function patchFrontmatterText(
  text: string,
  patch: Record<string, unknown>,
  updated: string,
): { ok: true; text: string; changedKeys: string[] } | { ok: false; code: string } {
  const block = splitFrontmatterText(text);
  if (block === null) {
    return { ok: false, code: "E-ANN-FM" };
  }
  const values = new Map<string, unknown>(Object.keys(patch).map((key) => [key, patch[key]]));
  values.set("updated", updated);
  const changed: string[] = [];
  const lines: string[] = [];
  for (const line of block.lines) {
    const key = lineKey(line);
    if (key !== null && values.has(key)) {
      lines.push(`${key}: ${yamlScalar(values.get(key))}`);
      changed.push(key);
      continue;
    }
    lines.push(line);
  }
  // 未出现在原文件的键：追加到区块末尾（保持原有键序，不重排）。
  for (const key of values.keys()) {
    if (!changed.includes(key)) {
      lines.push(`${key}: ${yamlScalar(values.get(key))}`);
      changed.push(key);
    }
  }
  return { ok: true, text: joinFrontmatterText({ ...block, lines }), changedKeys: changed };
}

/** 极简 frontmatter 读取（单行标量 + 内联/块状数组）；证据侧读数以平台 metadataCache 为准。 */
export function readFrontmatterText(text: string): Record<string, unknown> | null {
  const block = splitFrontmatterText(text);
  if (block === null) {
    return null;
  }
  const out: Record<string, unknown> = {};
  let pending: string | null = null;
  for (const line of block.lines) {
    if (line.startsWith("  - ") || line.startsWith("- ")) {
      const raw = line.startsWith("  - ") ? line.slice(4).trim() : line.slice(2).trim();
      if (pending !== null) {
        const current = out[pending];
        if (Array.isArray(current)) {
          current.push(parseScalar(raw));
        }
      }
      continue;
    }
    const key = lineKey(line);
    if (key === null) {
      continue;
    }
    const rest = line.slice(line.indexOf(":") + 1).trim();
    if (rest === "") {
      out[key] = [];
      pending = key;
      continue;
    }
    pending = null;
    out[key] = parseScalar(rest);
  }
  return out;
}

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "") {
    return "";
  }
  if (text === "true") {
    return true;
  }
  if (text === "false") {
    return false;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    if (inner.length === 0) {
      return [];
    }
    return inner.split(",").map((part) => parseScalar(part));
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1);
  }
  return text;
}

export interface WriteOptions {
  /** 注入时钟（测试/证据用）；默认平台 `Date.now()`。 */
  now?: () => number;
}

/**
 * 卡面契约：`writeAnnotation(path, patch)` —— 只改传入键、其余逐字保留、刷新 `updated`。
 * 走 `Vault.process`；只读 → `E-ANNOT-READONLY`；无 frontmatter → `E-ANN-FM`。
 */
export async function writeAnnotation(
  host: ReadbackHost,
  path: string,
  patch: Partial<AnnotationFm> & Record<string, unknown>,
  options: WriteOptions = {},
): Promise<WriteResult> {
  const now = options.now ?? (() => Date.now());
  for (const key of Object.keys(patch)) {
    if (IMMUTABLE_KEYS.includes(key)) {
      return failure(path, "E-ANN-FM", new Error(`${key} 不可通过 writeAnnotation 修改`));
    }
    if (!(ANNOTATION_KEYS as readonly string[]).includes(key)) {
      return failure(path, "E-ANN-FM", new Error(`未知键 ${key}`));
    }
  }
  const updated = toIsoWithOffset(now());
  const file = (host.vault.getAbstractFileByPath?.(path) ?? { path }) as { path: string };
  try {
    let before: Record<string, unknown> | null = null;
    let beforeText = "";
    let changedKeys: string[] = [];
    let afterText = "";
    await host.vault.process(file, (data) => {
      before = readFrontmatterText(data);
      beforeText = data;
      const patched = patchFrontmatterText(data, patch, updated);
      if (!patched.ok) {
        const error = new Error(t("features.pdf-annot.b4d075aa"));
        (error as Error & { code?: string }).code = patched.code;
        throw error;
      }
      changedKeys = patched.changedKeys;
      afterText = patched.text;
      return patched.text;
    });
    return {
      ok: true,
      path,
      changedKeys,
      updated,
      before: before ?? undefined,
      beforeText,
      text: afterText,
    };
  } catch (error) {
    const code = errorCode(error);
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      return failure(path, ANNOT_READONLY, error);
    }
    if (code === "E-ANN-FM") {
      return failure(path, "E-ANN-FM", error);
    }
    return failure(path, code === "" ? "io" : code, error);
  }
}

/** 读回一条批注的 frontmatter（证据侧与平台 metadataCache 对拍用）。 */
export async function readAnnotation(
  host: ReadbackHost,
  path: string,
): Promise<Record<string, unknown> | null> {
  const file = (host.vault.getAbstractFileByPath?.(path) ?? { path }) as { path: string };
  const text = await host.vault.read(file);
  return readFrontmatterText(text);
}
