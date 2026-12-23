import { stringifyUnknown } from "../util/stringify";
/**
 * P-11 / C-04 §2 · 原子写封装（只走平台 API，不直接碰磁盘）。
 *
 * - frontmatter 改动只走 `fileManager.processFrontMatter`（ANCHORS#processFrontMatter），
 *   回调里只改 patch 里的目标键，其余键（含未知字段、注释）由平台原样保留；
 * - 整篇文本改动只走 `Vault.process`（ANCHORS#VaultProcess，1.10.2 签名：
 *   `process(file: TFile, fn: (data: string) => string, options?: DataWriteOptions): Promise<string>`），
 *   `fn` 抛错时平台不提交，杜绝半写文件；
 * - 返回值统一带 `{ok, mutationId, bytes}`；只读（EACCES/EPERM/EROFS）归一到
 *   `{ok:false, reason:"read-only", written:0}`，由 batch 层整批失败。
 *
 * 本文件不 import obsidian 运行时（只 import 本目录纯模块），Node 单测与 CDP 注入都能跑；
 * 宿主用结构化接口注入 `app.vault` / `app.fileManager` / `app.metadataCache`。
 */
import { MUTATION_ID_RE } from "./mutation-id";
import { parseYaml, stringifyYaml } from "obsidian";

export interface FileRefLike {
  readonly path: string;
}

/** `app.vault` 的最小结构化接口（见 ANCHORS#VaultProcess）。 */
export interface MutationVault {
  read(file: FileRefLike): Promise<string>;
  process(file: FileRefLike, fn: (data: string) => string, options?: unknown): Promise<string>;
  /**
   * 真实 Obsidian 的 `Vault.read` 会剥掉 UTF-8 BOM，只有 `adapter.read(path)` 返回原始字节文本；
   * BOM 检测必须走 adapter，缺失时才退回 `read`（仅测试替身/裁剪宿主）。
   * 只读检测仍靠写操作抛 EACCES，不靠适配器类型。
   */
  adapter?: { read?(path: string): Promise<string> };
  /**
   * P-15：平台 API 只接受真正的 `TFile`——`fileManager.processFrontMatter({path}, fn)` 在真实
   * Obsidian 1.15.1 里会静默不落盘（实测：返回成功但磁盘 sha256/mtime 不变）。真实 `Vault` 有这个
   * 方法，这里用可选签名把它接出来，写库前先把路径换成 `TFile`；测试替身不实现它就退回 `{path}`。
   */
  getAbstractFileByPath?(path: string): FileRefLike | null;
}

/** `app.fileManager` 的最小结构化接口（见 ANCHORS#processFrontMatter）。 */
export interface MutationFileManager {
  processFrontMatter(
    file: FileRefLike,
    fn: (frontmatter: Record<string, unknown>) => void,
    options?: unknown,
  ): Promise<void>;
}

/** `app.metadataCache` 的最小结构化接口（拿写前 frontmatter 做差量/撤销）。 */
export interface FrontmatterCacheLike {
  getFileCache(file: FileRefLike): { frontmatter?: Record<string, unknown> } | null;
}

/** 写库入口需要的宿主能力。 */
export interface MutationHost {
  vault: MutationVault;
  fileManager: MutationFileManager;
  metadataCache?: FrontmatterCacheLike;
}

export type MutationFailureReason = "read-only" | "not-found" | "invalid-path" | "io";

export interface MutationWriteResult {
  /** 成功=true；失败=false。 */
  ok: boolean;
  mutationId: string;
  /** 写入字节数（frontmatter 为差量 JSON 字节数；整篇文本为写完后的全文字节数）。 */
  bytes: number;
  /** 成功 1、失败 0。 */
  written: number;
  reason?: MutationFailureReason;
  error?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface WriteCall {
  mutationId: string;
  path: string;
  kind: "frontmatter" | "text";
  ok: boolean;
  at: number;
}

const calls: WriteCall[] = [];

/** 证据/断言用：按发生顺序记录每次平台写调用（mutationId 在这里可观测）。返回快照。 */
export function writeCalls(): readonly WriteCall[] {
  return [...calls];
}

/** 证据/断言用：清空调用日志。 */
export function resetWriteCalls(): void {
  calls.length = 0;
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function cloneFrontmatter(value: Record<string, unknown> | undefined): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  const clone: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    clone[key] = item === undefined ? undefined : JSON.parse(JSON.stringify(item)) as unknown;
  }
  return clone;
}

/** C-04 §6 EV03：库内相对路径，`/` 分隔，不含盘符与 `..`。 */
export function isInvalidVaultPath(path: string): boolean {
  if (path.length === 0 || /^[A-Za-z]:/.test(path) || path.startsWith("/") || path.includes("\\")) {
    return true;
  }
  return path.split("/").some((segment) => segment === ".." || segment.length === 0);
}

function classifyError(error: unknown): MutationFailureReason {
  const shaped = error as { code?: unknown; name?: unknown } | null;
  const code = stringifyUnknown(shaped?.code ?? "");
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return "read-only";
  }
  if (code === "ENOENT") {
    return "not-found";
  }
  return "io";
}

function failure(mutationId: string, reason: MutationFailureReason, error: unknown): MutationWriteResult {
  return {
    ok: false,
    mutationId,
    bytes: 0,
    written: 0,
    reason,
    error: error instanceof Error ? error.message : String(error),
  };
}

/** 平台 API 要真 `TFile`：能解析就解析，解析不到再退回 `{path}`（Node 替身路径）。 */
function fileRef(host: MutationHost, path: string): FileRefLike {
  try {
    return host.vault.getAbstractFileByPath?.(path) ?? { path };
  } catch {
    return { path };
  }
}

function readFrontmatter(host: MutationHost, path: string): Record<string, unknown> {
  try {
    return cloneFrontmatter(host.metadataCache?.getFileCache(fileRef(host, path))?.frontmatter);
  } catch {
    return {};
  }
}

export interface WriteOptions {
  /** 注入单调时钟（证据/断言用；生产不传）。 */
  now?: () => number;
  /** 测试可注入 YAML 编解码；生产走 Obsidian 的 parseYaml/stringifyYaml。 */
  yamlCodec?: FrontmatterYamlCodec;
}

export interface FrontmatterYamlCodec {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}

const DEFAULT_YAML_CODEC: FrontmatterYamlCodec = {
  parse: parseYaml,
  stringify: stringifyYaml,
};

const UTF8_BOM = "\uFEFF";

function lineAt(text: string, pos: number): { line: string; next: number; end: number } {
  const nl = text.indexOf("\n", pos);
  if (nl === -1) {
    return { line: text.slice(pos).replace(/\r$/, ""), next: text.length, end: text.length };
  }
  return { line: text.slice(pos, nl).replace(/\r$/, ""), next: nl + 1, end: nl };
}

function isFenceLine(line: string, close = false): boolean {
  return close ? /^(?:---|\.\.\.)[ \t]*$/.test(line) : /^---[ \t]*$/.test(line);
}

/**
 * 在文本层面解析/改写 frontmatter（供带 BOM 的 Note 走单次 `Vault.process` 使用）。
 * 与平台 `processFrontMatter` 语义一致：只改回调里的键，其余键交由 YAML 序列化保留；
 * 保留开头的 UTF-8 BOM、正文和换行风格。
 */
export function applyFrontmatterPatchToText(
  raw: string,
  fn: (frontmatter: Record<string, unknown>) => void,
  codec: FrontmatterYamlCodec = DEFAULT_YAML_CODEC,
): string {
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const content = hasBom ? raw.slice(1) : raw;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const first = lineAt(content, 0);

  let hasFrontmatter = false;
  let frontmatterText = "";
  let body = "";
  if (isFenceLine(first.line)) {
    let cursor = first.next;
    while (cursor <= content.length) {
      const current = lineAt(content, cursor);
      if (isFenceLine(current.line, true)) {
        // 闭合围栏从 cursor 处开始，不能把它本身交给 YAML 解析器（真实 YAML 会报
        // 「Source contains multiple documents」并拒绝整次写）。
        frontmatterText = content.slice(first.next, cursor);
        body = content.slice(current.next);
        hasFrontmatter = true;
        break;
      }
      if (current.next === cursor) {
        break;
      }
      cursor = current.next;
    }
  }

  const parsed = hasFrontmatter && frontmatterText.trim().length > 0 ? codec.parse(frontmatterText) : {};
  const frontmatter: Record<string, unknown> =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  fn(frontmatter);

  const yamlText = codec.stringify(frontmatter).replace(/\r?\n$/, "").replace(/\r?\n/g, eol);
  const fence = `---${eol}`;
  const block = yamlText.length > 0 ? `${fence}${yamlText}${eol}---${eol}` : `${fence}---${eol}`;
  const nextContent = hasFrontmatter ? `${block}${body}` : `${block}${content}`;
  return hasBom ? `${UTF8_BOM}${nextContent}` : nextContent;
}

export interface SafeFrontMatterVault {
  read?(file: FileRefLike): Promise<string>;
  process(file: FileRefLike, fn: (data: string) => string, options?: unknown): Promise<string>;
  adapter?: { read?(path: string): Promise<string> };
}

export interface SafeFrontMatterFileManager {
  processFrontMatter(
    file: FileRefLike,
    fn: (frontmatter: Record<string, unknown>) => void,
    options?: unknown,
  ): Promise<void>;
}

/**
 * 读取原始文本用于判断 BOM：Obsidian 1.15.1 的 `Vault.read` 会剥 BOM，adapter.read 不会。
 * 两者都失败时返回 null（调用方按非 BOM 的平台路径处理，保持向后兼容）。
 */
async function readForBom(
  vault: { read?(file: FileRefLike): Promise<string>; adapter?: { read?(path: string): Promise<string> } },
  file: FileRefLike,
): Promise<string | null> {
  if (vault.adapter !== undefined && typeof vault.adapter.read === "function") {
    try {
      return await vault.adapter.read(file.path);
    } catch {
      // 继续退回 vault.read
    }
  }
  if (typeof vault.read === "function") {
    try {
      return await vault.read(file);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 平台 `processFrontMatter` 在 Obsidian 1.15.1 对首字节 BOM 的 Markdown 会生成双 frontmatter。
 * 检测到 BOM 时改为一次 `Vault.process` 原子改写，并保留 BOM；其余文件保持原平台路径。
 */
export async function processFrontMatterSafely(
  host: { vault: SafeFrontMatterVault; fileManager: SafeFrontMatterFileManager },
  file: FileRefLike,
  fn: (frontmatter: Record<string, unknown>) => void,
  yamlCodec: FrontmatterYamlCodec = DEFAULT_YAML_CODEC,
): Promise<void> {
  const raw = await readForBom(host.vault, file);
  if (raw !== null && raw.charCodeAt(0) === 0xfeff) {
    await host.vault.process(file, (data) => applyFrontmatterPatchToText(data, fn, yamlCodec));
    return;
  }
  await host.fileManager.processFrontMatter(file, fn);
}

/**
 * 改 frontmatter：只走 `processFrontMatter`，回调内只改 patch 里的键。
 * 返回 `{ok,mutationId,bytes}`，并用 `before/after` 出整批撤销需要的差量。
 */
export async function writeFrontMatter(
  host: MutationHost,
  path: string,
  patch: Record<string, unknown>,
  mutationId: string,
  options: WriteOptions = {},
): Promise<MutationWriteResult> {
  const at = options.now?.() ?? Date.now();
  if (!MUTATION_ID_RE.test(mutationId) || isInvalidVaultPath(path)) {
    const reason = isInvalidVaultPath(path) ? "invalid-path" : "io";
    calls.push({ mutationId, path, kind: "frontmatter", ok: false, at });
    return failure(mutationId, reason, new Error("invalid frontmatter write input"));
  }
  const before = readFrontmatter(host, path);
  try {
    const applyPatch = (frontmatter: Record<string, unknown>): void => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete frontmatter[key];
        } else {
          frontmatter[key] = value;
        }
      }
    };
    const ref = fileRef(host, path);
    const raw = await readForBom(host.vault, ref);
    let bomAfter: Record<string, unknown> | null = null;
    if (raw !== null && raw.charCodeAt(0) === 0xfeff) {
      await host.vault.process(ref, (data) =>
        applyFrontmatterPatchToText(
          data,
          (frontmatter) => {
            applyPatch(frontmatter);
            try {
              bomAfter = cloneFrontmatter(frontmatter);
            } catch {
              bomAfter = null;
            }
          },
          options.yamlCodec ?? DEFAULT_YAML_CODEC,
        ),
      );
    } else {
      await host.fileManager.processFrontMatter(ref, applyPatch);
    }
    const after = bomAfter ?? readFrontmatter(host, path);
    calls.push({ mutationId, path, kind: "frontmatter", ok: true, at });
    return { ok: true, mutationId, bytes: byteLength(JSON.stringify({ before, after })), written: 1, before, after };
  } catch (error) {
    calls.push({ mutationId, path, kind: "frontmatter", ok: false, at });
    return failure(mutationId, classifyError(error), error);
  }
}

/**
 * 改整篇文本：只走 `Vault.process`；`transform` 只改目标行，注释/未知字段由调用方保证原样。
 * 平台保证 `fn` 抛错不提交，因此不会留半写文件。
 */
export async function writeText(
  host: MutationHost,
  path: string,
  transform: (data: string) => string,
  mutationId: string,
  options: WriteOptions = {},
): Promise<MutationWriteResult> {
  const at = options.now?.() ?? Date.now();
  if (!MUTATION_ID_RE.test(mutationId) || isInvalidVaultPath(path)) {
    const reason = isInvalidVaultPath(path) ? "invalid-path" : "io";
    calls.push({ mutationId, path, kind: "text", ok: false, at });
    return failure(mutationId, reason, new Error("invalid text write input"));
  }
  try {
    await host.vault.read(fileRef(host, path));
  } catch (error) {
    calls.push({ mutationId, path, kind: "text", ok: false, at });
    return failure(mutationId, classifyError(error), error);
  }
  try {
    const after = await host.vault.process(fileRef(host, path), transform);
    calls.push({ mutationId, path, kind: "text", ok: true, at });
    return { ok: true, mutationId, bytes: byteLength(after), written: 1 };
  } catch (error) {
    calls.push({ mutationId, path, kind: "text", ok: false, at });
    return failure(mutationId, classifyError(error), error);
  }
}
