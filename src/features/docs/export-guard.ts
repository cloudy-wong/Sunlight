/**
 * P-49 · 导出守卫（覆盖 F6/L4 A2「非法目标」、F6/L7 A4「并发/中断」与边界表 6 行）。
 *
 * 卡面第 3 节动作 2–6 / 深度附录「算法（导出管线）」逐条落地：
 *  1. `validateTarget()`：`normalizePath` 后必须在 vault 内；逐段查 Windows 保留名；
 *     整串长度 ≤260；违规返回 `D002`（`escape` / `reserved` / `too-long`），**不进入写入阶段**；
 *  2. 并发锁 `.export.lock`（`export-lock.ts`）：存在且未过期 → `D007`；成功后 `finally` 删锁；
 *  3. 写权限探测：`adapter.mkdir` + `adapter.stat` + 试写 1 字节临时文件再删；
 *     失败（`EACCES`/`EPERM`/`EROFS`，含锁文件写失败）→ `D005`，重试 0 次，产品写入 0；
 *  4. 图片解析：`![[x.png]]` 逐张走注入的 `resolveImage`（真实装配 = `getAvailablePathForAttachment`），
 *     未命中记 `D003` 并以 `[missing: x.png]` 占位、导出继续；命中图复制进 `assets/` 且相对引用；
 *  5. 半成品防护：逐页写进目标目录下的 `.tmp/`，全部成功后再 `rename` 换入；
 *     中断信号在每页边界检查一次，命中即删 `.tmp` 与锁；
 *  6. 未订阅降级：`publishSubscribed=false` → 按钮文案「本地导出」，**不调用** `probePublish`
 *     （真实装配该回调才会 `requestUrl` 探测站点），产物照常走本地静态导出。
 *
 * 与卡面接口契约的差异（记 `QA/P-49/run.log` / `result.json.notes`）：
 *  - `exportDeck(doc, targetDir, opts)` 的 `opts` 除 `{signal, publishSubscribed}` 外还接
 *    `adapter` / `vaultRoot` / `body` / `resolveImage` / `probePublish`：`DocStructure` 不含正文，
 *    且平台能力必须注入才能在 Node 单测与 Obsidian 渲染进程跑同一份实现（P-45 同法）；
 *  - `acquireLock` 的 IO 失败不在返回码里表达，而是抛 `ExportLockIoError`，由本文件归一为 `D005`。
 *
 * 本文件不 import `obsidian` 的运行时能力，只 import 纯函数 `normalizePath`（测试别名走 mock）。
 */
import { normalizePath } from "obsidian";
import { t } from "../../core/i18n/index";
import {
  EXPORT_ASSET_DIR,
  EXPORT_CSS_NAME,
  EXPORT_INDEX_NAME,
  EXPORT_JS_NAME,
  EXPORT_MANIFEST_NAME,
  buildDeckCss,
  buildDeckJs,
  buildExportManifest,
  buildStaticIndexHtml,
  type ManifestFile,
} from "./export-static";
import type { DocStructure } from "./doc-schema";
import {
  acquireLock,
  hasLock,
  type AcquireLockOptions,
  type AcquireLockResult,
  type ExportLockHost,
} from "./export-lock";

/* ------------------------------------------------------------------------- */
/* 错误码与类型                                                               */
/* ------------------------------------------------------------------------- */

export type ExportCode = "D002" | "D003" | "D005" | "D006" | "D007";
export type TargetRejectReason = "escape" | "reserved" | "too-long";
export type ExportStage = "validate" | "lock" | "probe" | "render" | "rename" | "abort";

export type TargetValidation = { ok: true; target: string } | { ok: false; code: "D002"; reason: TargetRejectReason };

export interface ExportStat {
  type: "file" | "folder";
  size: number;
}

export interface ExportList {
  files: string[];
  folders: string[];
}

/**
 * 平台文件能力（`app.vault.adapter` 与 `node:fs` 的结构化子集）。
 * 证据侧用 `node:fs` 实现；真实 Obsidian 装配时把 `getAvailablePathForAttachment` 结果传给 `resolveImage`。
 */
export interface ExportAdapter {
  stat(path: string): Promise<ExportStat>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  exists(path: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  list(path: string): Promise<ExportList>;
  /** 文本读（可选；本文件只在调试用）。 */
  read?(path: string): Promise<string>;
  /** 二进制读（图片哈希用；缺省时 manifest 的图片 hash 为空串）。 */
  readBinary?(path: string): Promise<Uint8Array>;
  /** 二进制复制（命中图从库内复制到 `.tmp/assets/`；缺省时命中图按 `D006` 失败）。 */
  copy?(from: string, to: string): Promise<void>;
}

/** 图片解析：返图库内/磁盘可读路径；`null` = 未命中（`D003` + 占位）。 */
export type GuardImageResolver = (name: string) => string | null | Promise<string | null>;

export interface ExportCounters {
  /** 每次 `exportDeck` 固定 +1（A1 的「重试次数=0」= `attempts===1 && retries===0`）。 */
  attempts: number;
  /** 失败后自动重试次数；本实现恒 0。 */
  retries: number;
  probes: number;
  writes: number;
  pages: number;
  missing: number;
  requestUrlCalls: number;
}

export function createExportCounters(): ExportCounters {
  return { attempts: 0, retries: 0, probes: 0, writes: 0, pages: 0, missing: 0, requestUrlCalls: 0 };
}

export interface ExportDeckOptions {
  /** 中断信号；每页边界检查一次（A6）。 */
  signal?: AbortSignal;
  /**
   * `false` → 按钮「本地导出」、零 `requestUrl`、产物照常；
   * `true` → 才允许调 `probePublish`（真实装配里它才会 `requestUrl`）。
   */
  publishSubscribed: boolean;
  adapter?: ExportAdapter;
  vaultRoot?: string;
  /** 原文（`DocStructure` 不含正文；缺省写空页，只保证页数）。 */
  body?: string;
  title?: string;
  resolveImage?: GuardImageResolver;
  /** 仅在 `publishSubscribed=true` 时调用（证据侧用计数替身，A5 断言 0 次）。 */
  probePublish?: () => void;
  lockHost?: ExportLockHost;
  lock?: AcquireLockOptions;
  counters?: ExportCounters;
}

export interface ExportDeckResult {
  ok: boolean;
  code?: ExportCode;
  /** 成功 = 页数；失败/中断 = 0 或中断前已渲染页数。 */
  written: number;
  pages: number;
  missing: number;
  placeholders: string[];
  codes: ExportCode[];
  aborted: boolean;
  buttonLabel: string;
  requestUrlCalls: number;
  networkError: boolean;
  attempts: number;
  retries: number;
  stage?: ExportStage;
  reason?: TargetRejectReason;
  holderPid?: number;
  error?: string;
  writtenFiles: string[];
  lockRemoved: boolean;
}

/** 中断是控制流，不是错误码（A6 只判副作用）。 */
export class ExportAbortedError extends Error {
  constructor() {
    super("export aborted");
    this.name = "ExportAbortedError";
  }
}

/* ------------------------------------------------------------------------- */
/* 目标校验（A2）                                                             */
/* ------------------------------------------------------------------------- */

/** Windows 保留名（含 `COM1..9` / `LPT1..9`）；带扩展名也保留（`CON.md` 同样非法）。 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);

/** Windows `MAX_PATH`（整串 ≤260）。 */
export const WINDOWS_MAX_PATH = 260;

const DRIVE_RE = /^[a-zA-Z]:/;

interface ResolvedPath {
  segments: string[];
  escaped: boolean;
}

/** 逐段消解 `.`/`..`；`..` 越过盘根记 `escaped`。 */
function resolveSegments(path: string): ResolvedPath {
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (segments.length <= 1) {
        return { segments, escaped: true };
      }
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return { segments, escaped: false };
}

function isAbsolutePath(raw: string): boolean {
  return raw.startsWith("/") || raw.startsWith("\\") || DRIVE_RE.test(raw);
}

function isUnderRoot(target: ResolvedPath, root: ResolvedPath): boolean {
  if (target.segments.length < root.segments.length) {
    return false;
  }
  for (let index = 0; index < root.segments.length; index += 1) {
    if ((target.segments[index] ?? "").toLowerCase() !== (root.segments[index] ?? "").toLowerCase()) {
      return false;
    }
  }
  return true;
}

function hasReservedSegment(segments: readonly string[]): boolean {
  for (const segment of segments) {
    const base = segment.split(".")[0] ?? "";
    if (RESERVED_NAMES.has(base.toUpperCase())) {
      return true;
    }
  }
  return false;
}

/**
 * 校验导出目标目录。
 * 优先级：超长 → 越界 → 保留名（三者任一命中即 `D002`，不读盘、不写盘）。
 */
export function validateTarget(targetDir: string, vaultRoot: string): TargetValidation {
  const raw = targetDir.trim();
  const root = normalizePath(vaultRoot.trim());
  const normalized = normalizePath(raw.length === 0 ? root : raw);
  const joined = raw.length === 0 || isAbsolutePath(raw) ? normalized : normalizePath(`${root}/${raw}`);

  if (joined.length > WINDOWS_MAX_PATH) {
    return { ok: false, code: "D002", reason: "too-long" };
  }
  if (raw.length === 0) {
    return { ok: false, code: "D002", reason: "escape" };
  }

  const resolvedTarget = resolveSegments(joined);
  const resolvedRoot = resolveSegments(root);
  if (resolvedTarget.escaped || !isUnderRoot(resolvedTarget, resolvedRoot)) {
    return { ok: false, code: "D002", reason: "escape" };
  }
  if (hasReservedSegment(resolvedTarget.segments)) {
    return { ok: false, code: "D002", reason: "reserved" };
  }
  return { ok: true, target: joined };
}

/* ------------------------------------------------------------------------- */
/* 装配默认宿主（生产/证据各调一次）                                           */
/* ------------------------------------------------------------------------- */

export interface ExportGuardDeps {
  adapter: ExportAdapter;
  vaultRoot: string;
}

let defaultDeps: ExportGuardDeps | null = null;

export function configureExportGuard(deps: ExportGuardDeps): void {
  defaultDeps = deps;
}

export function resetExportGuard(): void {
  defaultDeps = null;
}

function resolveDeps(options: ExportDeckOptions): ExportGuardDeps {
  if (options.adapter !== undefined && options.vaultRoot !== undefined) {
    return { adapter: options.adapter, vaultRoot: options.vaultRoot };
  }
  if (defaultDeps === null) {
    throw new Error("P-49 exportDeck: 未配置默认 ExportGuardDeps（先调 configureExportGuard）");
  }
  return {
    adapter: options.adapter ?? defaultDeps.adapter,
    vaultRoot: options.vaultRoot ?? defaultDeps.vaultRoot,
  };
}

/* ------------------------------------------------------------------------- */
/* 未订阅降级（A5）                                                           */
/* ------------------------------------------------------------------------- */

export const EXPORT_BUTTON_LOCAL = t("features.docs.168a8af0");
export const EXPORT_BUTTON_PUBLISH = t("features.docs.49ac5f3f");
export const EXPORT_BUSY_TEXT = "导出进行中";

/** 订阅态 → 按钮文案；`false` 恒「本地导出」，不探测站点。 */
export function exportButtonLabel(publishSubscribed: boolean): string {
  return publishSubscribed ? EXPORT_BUTTON_PUBLISH : EXPORT_BUTTON_LOCAL;
}

/* ------------------------------------------------------------------------- */
/* 图片占位（A3）                                                             */
/* ------------------------------------------------------------------------- */

const IMAGE_EMBED_RE = /!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]/g;

interface PreparedImage {
  name: string;
  assetName: string;
  sourcePath: string;
  sentinel: string;
}

interface PreparedBody {
  body: string;
  images: PreparedImage[];
  missing: string[];
  placeholders: string[];
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 扫描 `![[x.png]]`（同图去重）：
 *  - 命中 → 正文替换为 `@@SLIMG:<n>@@` 占位标记，导出时再换成 `<img src="assets/...">`；
 *  - 未命中 → 正文替换为 `[missing: x.png]`，`D003` 计数 +1，导出继续。
 */
async function prepareImages(
  body: string,
  resolveImage: GuardImageResolver | undefined,
  counters: ExportCounters,
): Promise<PreparedBody> {
  const images: PreparedImage[] = [];
  const missing: string[] = [];
  const byName = new Map<string, string>();

  const names: string[] = [];
  IMAGE_EMBED_RE.lastIndex = 0;
  let match: RegExpExecArray | null = IMAGE_EMBED_RE.exec(body);
  while (match !== null) {
    const name = (match[1] ?? "").trim();
    if (name.length > 0 && !names.includes(name)) {
      names.push(name);
    }
    match = IMAGE_EMBED_RE.exec(body);
  }

  for (const name of names) {
    const hit = resolveImage === undefined ? null : await resolveImage(name);
    if (hit === null || hit === undefined) {
      missing.push(name);
      byName.set(name, `[missing: ${name}]`);
      continue;
    }
    const index = images.length;
    const sentinel = `@@SLIMG:${index}@@`;
    images.push({ name, assetName: basename(hit) || basename(name), sourcePath: hit, sentinel });
    byName.set(name, sentinel);
  }

  counters.missing = missing.length;
  const replaced = body.replace(IMAGE_EMBED_RE, (full, rawName: string) => {
    const name = rawName.trim();
    return byName.get(name) ?? full;
  });

  return {
    body: replaced,
    images,
    missing,
    placeholders: missing.map((name) => `[missing: ${name}]`),
  };
}

function applyImageSentinels(html: string, images: readonly PreparedImage[]): string {
  let result = html;
  for (const image of images) {
    const tag = `<img class="sl-doc-image" src="assets/${escapeAttribute(image.assetName)}" alt="${escapeAttribute(image.name)}">`;
    result = result.split(image.sentinel).join(tag);
  }
  return result;
}

/* ------------------------------------------------------------------------- */
/* 基础工具                                                                   */
/* ------------------------------------------------------------------------- */

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? String((error as { code: string }).code)
    : "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const READONLY_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"]);

function isReadonlyError(error: unknown): boolean {
  return READONLY_CODES.has(errorCode(error)) || READONLY_CODES.has(errorCode((error as { cause?: unknown })?.cause));
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function fnv1a32Bytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function fnv1a32Text(text: string): string {
  return fnv1a32Bytes(new TextEncoder().encode(text));
}

/** 递归删树；删除失败不抛（调用方已处于失败/收尾路径）。 */
async function removeTree(adapter: ExportAdapter, path: string): Promise<void> {
  let exists = false;
  try {
    exists = await adapter.exists(path);
  } catch {
    return;
  }
  if (!exists) {
    return;
  }
  try {
    const listed = await adapter.list(path);
    for (const folder of listed.folders) {
      await removeTree(adapter, folder);
    }
    for (const file of listed.files) {
      await adapter.remove(file);
    }
    await adapter.remove(path);
  } catch {
    // 尽力清理；残留 `.tmp` 不阻断返回码。
  }
}

function pageFileName(index: number): string {
  return `${String(index).padStart(4, "0")}.html`;
}

/* ------------------------------------------------------------------------- */
/* 导出主流程                                                                 */
/* ------------------------------------------------------------------------- */

function baseResult(options: ExportDeckOptions, counters: ExportCounters): ExportDeckResult {
  return {
    ok: false,
    written: 0,
    pages: 0,
    missing: counters.missing,
    placeholders: [],
    codes: [],
    aborted: false,
    buttonLabel: exportButtonLabel(options.publishSubscribed),
    requestUrlCalls: counters.requestUrlCalls,
    networkError: false,
    attempts: counters.attempts,
    retries: counters.retries,
    writtenFiles: [],
    lockRemoved: false,
  };
}

function failure(
  result: ExportDeckResult,
  code: ExportCode,
  stage: ExportStage,
  error?: unknown,
): ExportDeckResult {
  return {
    ...result,
    ok: false,
    code,
    stage,
    error: error === undefined ? result.error : messageOf(error),
  };
}

/** 写权限探测：stat 必须是目录 + 试写 1 字节临时文件再删（在任何产品写入之前）。 */
async function probeWritable(adapter: ExportAdapter, targetDir: string, counters: ExportCounters): Promise<void> {
  try {
    await adapter.mkdir(targetDir, { recursive: true });
  } catch {
    // 目录已存在（EEXIST 等）由下面的 stat 判定；真正的权限失败在 stat/write 抛出。
  }
  const stat = await adapter.stat(targetDir);
  if (stat.type !== "folder") {
    const error = new Error(t("features.docs.ff2e7893", { v0: targetDir })) as Error & { code?: string };
    error.code = "ENOTDIR";
    throw error;
  }
  const probePath = `${targetDir.replace(/[\\/]+$/, "")}/.write-probe`;
  counters.probes += 1;
  await adapter.write(probePath, "x");
  await adapter.remove(probePath);
}

/** 逐页渲染进 `.tmp/parts/`，每页边界检查一次中断信号。 */
async function renderPages(
  adapter: ExportAdapter,
  html: string,
  partsDir: string,
  signal: AbortSignal | undefined,
  counters: ExportCounters,
): Promise<{ indexHtml: string; pages: number }> {
  const lines = html.split("\n");
  const sectionLines: string[] = [];
  let firstSection = -1;
  let lastSection = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if ((lines[index] ?? "").startsWith('<section class="sl-deck-slide"')) {
      if (firstSection < 0) {
        firstSection = index;
      }
      lastSection = index;
    }
  }
  if (firstSection >= 0) {
    sectionLines.push(...lines.slice(firstSection, lastSection + 1));
  }

  let pages = 0;
  for (const line of sectionLines) {
    if (signal?.aborted === true) {
      throw new ExportAbortedError();
    }
    pages += 1;
    counters.pages = pages;
    await adapter.write(`${partsDir}/${pageFileName(pages)}`, `${line}\n`);
    counters.writes += 1;
  }

  const head = firstSection >= 0 ? lines.slice(0, firstSection) : lines;
  const tail = firstSection >= 0 ? lines.slice(lastSection + 1) : [];
  return { indexHtml: [...head, ...sectionLines, ...tail].join("\n"), pages };
}

async function moveInto(adapter: ExportAdapter, from: string, to: string): Promise<void> {
  if (await adapter.exists(to)) {
    await removeTree(adapter, to);
  }
  await adapter.rename(from, to);
}

/**
 * 导出 deck 到 `targetDir`。返回码：
 *  - `D002` 目标非法（`validateTarget`，零写入，含零锁）；
 *  - `D005` 无写权限（锁文件写失败 / `stat` / 试写失败），重试 0 次；
 *  - `D007` 并发冲突（`.export.lock` 未过期）；
 *  - `D006` 其它渲染/落盘失败；
 *  - 成功时 `ok=true`，`missing>0` 会在 `codes` 里带 `D003`（占位已写进产物）。
 */
export async function exportDeck(
  doc: DocStructure,
  targetDir: string,
  options: ExportDeckOptions,
): Promise<ExportDeckResult> {
  const counters = options.counters ?? createExportCounters();
  counters.attempts += 1;
  const result = baseResult(options, counters);
  const label = exportButtonLabel(options.publishSubscribed);
  result.buttonLabel = label;

  let deps: ExportGuardDeps;
  try {
    deps = resolveDeps(options);
  } catch (error) {
    return failure(result, "D006", "render", error);
  }
  const { adapter, vaultRoot } = deps;

  /* 1. 校验：非法目标零写入、零锁。 */
  const validation = validateTarget(targetDir, vaultRoot);
  if (!validation.ok) {
    return { ...failure(result, "D002", "validate"), reason: validation.reason };
  }
  const target = validation.target;

  /* 2. 抢锁（同步，先到先得）：IO 失败归一 D005。 */
  let lock: AcquireLockResult;
  try {
    lock = acquireLock(target, options.lockHost, options.lock);
  } catch (error) {
    return {
      ...failure(result, "D005", "lock", error),
      lockRemoved: !hasLockSafe(target, options.lockHost),
    };
  }
  if (!lock.ok) {
    return { ...failure(result, "D007", "lock"), holderPid: lock.holderPid };
  }

  const tmpDir = `${target.replace(/[\\/]+$/, "")}/.tmp`;
  const partsDir = `${tmpDir}/parts`;
  let committed = false;
  let outcome: ExportDeckResult = result;

  try {
    /* 3. 权限探测：stat + 试写 1 字节（在任何产品写入之前）。 */
    try {
      await probeWritable(adapter, target, counters);
    } catch (error) {
      // 探测阶段任何失败都说明「现在不能安全落盘」：统一 D005，且产品写入仍是 0。
      outcome = { ...failure(result, "D005", "probe", error) };
      return outcome;
    }

    /* 4. 未订阅降级：只有订阅态才允许走站点探测（真实装配里它才 requestUrl）。 */
    if (options.publishSubscribed) {
      counters.requestUrlCalls += 1;
      options.probePublish?.();
    }

    /* 5. 图片解析 + 逐页进 .tmp。 */
    const prepared = await prepareImages(options.body ?? "", options.resolveImage, counters);
    const html = applyImageSentinels(
      buildStaticIndexHtml(doc.slides, prepared.body.length === 0 ? undefined : prepared.body, options.title ?? doc.title),
      prepared.images,
    );

    await adapter.mkdir(tmpDir, { recursive: true });
    await adapter.mkdir(partsDir, { recursive: true });
    await adapter.mkdir(`${tmpDir}/${EXPORT_ASSET_DIR}`, { recursive: true });
    const rendered = await renderPages(adapter, html, partsDir, options.signal, counters);

    const css = buildDeckCss();
    const js = buildDeckJs();
    await adapter.write(`${tmpDir}/${EXPORT_ASSET_DIR}/${EXPORT_CSS_NAME}`, css);
    await adapter.write(`${tmpDir}/${EXPORT_ASSET_DIR}/${EXPORT_JS_NAME}`, js);
    counters.writes += 2;

    const assetFiles: ManifestFile[] = [
      {
        path: `${EXPORT_ASSET_DIR}/${EXPORT_CSS_NAME}`,
        bytes: utf8Length(css),
        hash: fnv1a32Text(css),
      },
      {
        path: `${EXPORT_ASSET_DIR}/${EXPORT_JS_NAME}`,
        bytes: utf8Length(js),
        hash: fnv1a32Text(js),
      },
    ];

    for (const image of prepared.images) {
      if (adapter.copy === undefined) {
        throw new Error(`adapter.copy 不可用，无法把命中图复制进 assets/：${image.sourcePath}`);
      }
      await adapter.copy(image.sourcePath, `${tmpDir}/${EXPORT_ASSET_DIR}/${image.assetName}`);
      counters.writes += 1;
      const stat = await adapter.stat(`${tmpDir}/${EXPORT_ASSET_DIR}/${image.assetName}`);
      const bytes = adapter.readBinary === undefined ? new Uint8Array() : await adapter.readBinary(image.sourcePath);
      assetFiles.push({
        path: `${EXPORT_ASSET_DIR}/${image.assetName}`,
        bytes: stat.size,
        hash: adapter.readBinary === undefined ? "" : fnv1a32Bytes(bytes),
      });
    }

    const manifest = buildExportManifest(rendered.indexHtml, assetFiles, doc.slides.length, options.title ?? doc.title);
    await adapter.write(`${tmpDir}/${EXPORT_INDEX_NAME}`, rendered.indexHtml);
    await adapter.write(`${tmpDir}/${EXPORT_MANIFEST_NAME}`, manifest);
    counters.writes += 2;

    /* 6. 中断在提交前再判一次；命中即整体删 .tmp。 */
    if (options.signal?.aborted === true) {
      throw new ExportAbortedError();
    }

    /* 7. 原子换入：assets → manifest → index（index 最后，避免引用缺失）。 */
    await moveInto(adapter, `${tmpDir}/${EXPORT_ASSET_DIR}`, `${target}/${EXPORT_ASSET_DIR}`);
    await moveInto(adapter, `${tmpDir}/${EXPORT_MANIFEST_NAME}`, `${target}/${EXPORT_MANIFEST_NAME}`);
    await moveInto(adapter, `${tmpDir}/${EXPORT_INDEX_NAME}`, `${target}/${EXPORT_INDEX_NAME}`);
    committed = true;

    const codes: ExportCode[] = prepared.missing.length > 0 ? ["D003"] : [];
    outcome = {
      ...result,
      ok: true,
      written: rendered.pages,
      pages: rendered.pages,
      missing: prepared.missing.length,
      placeholders: prepared.placeholders,
      codes,
      requestUrlCalls: counters.requestUrlCalls,
      writtenFiles: [
        `${EXPORT_INDEX_NAME}`,
        `${EXPORT_MANIFEST_NAME}`,
        `${EXPORT_ASSET_DIR}/${EXPORT_CSS_NAME}`,
        `${EXPORT_ASSET_DIR}/${EXPORT_JS_NAME}`,
        ...prepared.images.map((image) => `${EXPORT_ASSET_DIR}/${image.assetName}`),
      ],
    };
    return outcome;
  } catch (error) {
    if (error instanceof ExportAbortedError) {
      outcome = {
        ...result,
        ok: false,
        aborted: true,
        written: counters.pages,
        pages: counters.pages,
        missing: counters.missing,
        placeholders: [],
        stage: "abort",
      };
      return outcome;
    }
    outcome = {
      ...failure(result, isReadonlyError(error) ? "D005" : "D006", committed ? "rename" : "render", error),
      written: counters.pages,
      pages: counters.pages,
      missing: counters.missing,
    };
    return outcome;
  } finally {
    // 成功时 `.tmp/parts` 仍在、失败/中断时 `.tmp` 可能半套：两条路径都整体删。
    await removeTree(adapter, tmpDir);
    lock.release();
    outcome.lockRemoved = !hasLockSafe(target, options.lockHost);
    outcome.requestUrlCalls = counters.requestUrlCalls;
    outcome.attempts = counters.attempts;
    outcome.retries = counters.retries;
  }
}

function hasLockSafe(targetDir: string, host: ExportLockHost | undefined): boolean {
  try {
    return hasLock(targetDir, host);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------- */
/* 导出按钮（A5 的「按钮文案 + 点击通道」）                                    */
/* ------------------------------------------------------------------------- */

/** 最小 DOM 子集（真实 `HTMLElement` 与 `tests/mocks/obsidian.ts#MockEl` 都满足）。 */
export interface ExportButtonElementLike {
  text?: string;
  setText?(text: string): unknown;
  setAttr?(name: string, value: string): unknown;
  addEventListener?(type: string, handler: () => void): unknown;
}

export interface ExportButtonContainerLike {
  createEl(
    tag: string,
    options?: { cls?: string; text?: string; attr?: Record<string, string> },
  ): ExportButtonElementLike;
}

export interface ExportButtonOptions extends ExportDeckOptions {
  doc: DocStructure;
  targetDir: string;
}

export interface ExportButtonHandle {
  el: ExportButtonElementLike;
  label: string;
  click(): Promise<ExportDeckResult>;
  running(): boolean;
  last(): ExportDeckResult | null;
}

/**
 * 渲染导出按钮：`publishSubscribed=false` → 文案「本地导出」且点击只走本地静态导出
 * （不调 `probePublish` → 零 `requestUrl`）。真实 DOM 会自动绑 click；MockEl 用 `handle.click()`。
 */
export function createExportButton(
  container: ExportButtonContainerLike,
  options: ExportButtonOptions,
): ExportButtonHandle {
  const label = exportButtonLabel(options.publishSubscribed);
  const el = container.createEl("button", {
    cls: "sl-export-button",
    text: label,
    attr: { "data-export-mode": options.publishSubscribed ? "publish" : "local" },
  });
  el.setText?.(label);

  let running = false;
  let last: ExportDeckResult | null = null;

  const click = async (): Promise<ExportDeckResult> => {
    if (running) {
      const busy: ExportDeckResult = {
        ok: false,
        code: "D007",
        written: 0,
        pages: 0,
        missing: 0,
        placeholders: [],
        codes: ["D007"],
        aborted: false,
        buttonLabel: label,
        requestUrlCalls: 0,
        networkError: false,
        attempts: 0,
        retries: 0,
        error: EXPORT_BUSY_TEXT,
        writtenFiles: [],
        lockRemoved: false,
      };
      last = busy;
      return busy;
    }
    running = true;
    try {
      const result = await exportDeck(options.doc, options.targetDir, options);
      last = result;
      return result;
    } finally {
      running = false;
    }
  };

  el.addEventListener?.("click", () => {
    void click();
  });

  return { el, label, click, running: () => running, last: () => last };
}
