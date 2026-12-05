/**
 * P-60/P-61 · 移动浏览器导入端：剪贴板与 `obsidian://sunlight?action=clip&url=...` 两条入口
 *
 * 口径（P-60 卡面动作 6 / A5，P-61 动作 2）：
 *  - `parseUri` 按 **参数名** 取值，不依赖参数顺序；`action=clip` + 合法 http(s) `url` 才 ok，
 *    其余一律 `CLIP-BAD-URI`（纯解析在 `parse.ts`，这里 re-export 保持旧 import 路径）；
 *  - 剪贴板：首行必须是 URL，其余行原样作为正文；`Platform.isMobile` 时同样走这条路径
 *    （Obsidian 移动端没有扩展通道，剪贴板/分享 URI 是 v1 的两条入口）；
 *  - P-61 起两条入口都走 `fallback.ts`：`privacy.networkEnabled` 打开且抓页成功 → `capture_status: ok`
 *    并复用 `parseClip` 渲染路径；关闭/超时/403 → `capture_status: degraded`，正文只写 URL + 剪贴板正文；
 *  - 入库复用 P-59 `dedupeClip` + P-61 `race.ts`（同 URL 冲突收敛），本文件不重写去重、不改八键；
 *  - `flags.webclip=false` 时装配层不注册命令/视图；协议入口由 `view.ts` 的 flag-off handler 返回
 *    `CLIP-FLAG-OFF`，不写库（A6）。
 */

import { Notice, Platform, requestUrl, type App } from "obsidian";
import { toIsoTimestamp } from "../../core/event-bus/bus";
import { matchTemplate, type TemplateRule } from "./template-match";
import { CLIP_TEMPLATE_IDS, CLIP_TEMPLATE_RULES, DEFAULT_CLIP_TEMPLATE_ID } from "./templates";
import { dedupeClip, DEFAULT_CLIP_FOLDER, type ClipVaultLike } from "./dedupe-window";
import { isHttpUrl, type ClipCaptureStatus, type ClipErrorCode, type ClipField } from "./schema";
import type { ClipOfflineCode } from "./offline";
import {
  importFromUrlText,
  type ClipEntrySource,
  type FallbackDeps,
  type FallbackImportResult,
} from "./fallback";
import { CLIP_PROTOCOL_ACTION, CLIP_URI_BAD, parseClipboardText, parseUri } from "./parse";
import type { ClipUriCode } from "./parse";
import { t } from "../../core/i18n/index";

export { CLIP_PROTOCOL_ACTION, CLIP_URI_BAD, parseClipboardText, parseUri } from "./parse";
export type { ClipUriFailure, ClipboardClip, ParseClipboardResult, ParseUriResult, ParsedClipUri } from "./parse";

export const CLIP_COMMAND_ID = "clip-clipboard";
export const CLIP_COMMAND_NAME = t("features.webclip.dc05d26d");
export const CLIP_FLAG_OFF = "CLIP-FLAG-OFF" as const;

export type { ClipUriCode };
export const DEFAULT_DEDUPE_WINDOW_DAYS = 30;

/* ------------------------------- 剪贴板 ---------------------------------- */

/** 移动端/桌面统一走 `navigator.clipboard`（Obsidian 命令执行是用户手势）。 */
export async function readClipboardText(): Promise<string> {
  if (typeof navigator === "undefined" || navigator.clipboard === undefined || typeof navigator.clipboard.readText !== "function") {
    throw new Error("CLIP-NO-CLIPBOARD");
  }
  return navigator.clipboard.readText();
}

/* -------------------------------- 入库 ----------------------------------- */

export interface ClipImportDeps {
  vault: ClipVaultLike;
  dedupeWindowDays: number;
  now: () => Date;
  folder?: string;
  templateIds?: readonly string[];
  rules?: readonly TemplateRule[];
  /** 覆盖模板匹配（单测/证据固定模板 id）。 */
  siteTemplate?: string;
}

export interface ClipImportResult {
  ok: boolean;
  deduped: boolean;
  path: string;
  site_template: string;
  code?: ClipErrorCode | ClipUriCode | ClipOfflineCode | "CLIP-FLAG-OFF";
  field?: ClipField;
  error?: string;
  /** P-61：实际落盘状态（ok/degraded/failed）。 */
  capture_status?: ClipCaptureStatus;
  /** P-61：同 URL 并发收敛时带 `race-same-url`。 */
  reason?: "race-same-url";
  /** P-61：入口来源。 */
  source?: ClipEntrySource;
}

/** P-59 `matchTemplate` → 模板 id；无命中 `default`。 */
export function matchClipSiteTemplate(url: string, rules: readonly TemplateRule[] = CLIP_TEMPLATE_RULES): string {
  const match = matchTemplate(url, rules);
  return match.id === DEFAULT_CLIP_TEMPLATE_ID ? DEFAULT_CLIP_TEMPLATE_ID : match.id;
}

/**
 * P-60 兼容路径：只落 URL + 剪贴板正文、不抓页（`clip-uri.spec.ts` 仍走它）。
 * P-61 的两条真实入口已改走 `fallback.ts`（抓页/降级），本函数保留给既有调用方与回归。
 */
export async function importClipUrl(deps: ClipImportDeps, url: string, text = ""): Promise<ClipImportResult> {
  const siteTemplate = deps.siteTemplate ?? matchClipSiteTemplate(url, deps.rules ?? CLIP_TEMPLATE_RULES);
  const now = deps.now();
  try {
    const result = await dedupeClip(
      {
        vault: deps.vault,
        dedupeWindowDays: deps.dedupeWindowDays,
        now: () => now,
        folder: deps.folder ?? DEFAULT_CLIP_FOLDER,
        templateIds: deps.templateIds ?? CLIP_TEMPLATE_IDS,
      },
      {
        url,
        clipped_at: toIsoTimestamp(now.getTime()),
        body: text,
        site_template: siteTemplate,
        capture_status: "ok",
      },
    );
    return {
      ok: result.ok,
      deduped: result.deduped,
      path: result.path,
      site_template: siteTemplate,
      ...(result.code === undefined ? {} : { code: result.code }),
      ...(result.field === undefined ? {} : { field: result.field }),
      ...(result.capture_status === undefined ? {} : { capture_status: result.capture_status }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      source: "clipboard",
    };
  } catch (error) {
    return {
      ok: false,
      deduped: false,
      path: "",
      site_template: siteTemplate,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/* ----------------------------- Obsidian 装配 ----------------------------- */

export interface ClipPluginLike {
  app: App;
  /** `capture.dedupeWindowDays` / `privacy.networkEnabled` / `flags.webclip`（C-03）。 */
  settings?: {
    capture: { dedupeWindowDays: number };
    privacy?: { networkEnabled: boolean; ouraEnabled?: boolean };
    flags?: { webclip?: boolean };
  };
  registerObsidianProtocolHandler?(action: string, handler: (params: Record<string, string>) => void): void;
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
}

export interface ClipRuntime {
  lastClipboard: ClipImportResult | null;
  lastUri: ClipImportResult | null;
  lastError: string | null;
  clipboardText: string | null;
  lastCommandAt: string | null;
  /** 真实协议投递收到的参数（Obsidian 1.15.1 形状：`{action:"sunlight", url,...}`）。 */
  lastProtocolParams: Record<string, string> | null;
}

export function createClipRuntime(): ClipRuntime {
  return {
    lastClipboard: null,
    lastUri: null,
    lastError: null,
    clipboardText: null,
    lastCommandAt: null,
    lastProtocolParams: null,
  };
}

/** `app.vault` → P-59 `ClipVaultLike`（同步 `exists` 走 `getAbstractFileByPath`，不碰真实 vault 以外路径）。 */
export function appClipVault(app: App): ClipVaultLike {
  return {
    async create(path: string, data: string): Promise<unknown> {
      return app.vault.create(path, data);
    },
    async read(path: string): Promise<string> {
      return app.vault.adapter.read(path);
    },
    exists(path: string): boolean {
      return app.vault.getAbstractFileByPath(path) !== null;
    },
    listMarkdown(folder: string): string[] {
      const root = folder.replace(/\/+$/, "");
      return app.vault
        .getMarkdownFiles()
        .map((file) => file.path)
        .filter((path) => path.startsWith(`${root}/`))
        .sort();
    },
  };
}

function configuredDedupeWindowDays(plugin: ClipPluginLike): number {
  const configured = plugin.settings?.capture?.dedupeWindowDays;
  return typeof configured === "number" && Number.isFinite(configured) ? configured : DEFAULT_DEDUPE_WINDOW_DAYS;
}

/** 生产侧 `fetchPage` 的 request 包装：唯一出网通道 `ANCHORS#requestUrl`。 */
function requestPage(url: string): Promise<{ status: number; text: string }> {
  return requestUrl({ url, throw: false }).then((response) => ({ status: response.status, text: response.text }));
}

function fallbackDeps(plugin: ClipPluginLike): FallbackDeps {
  return {
    vault: appClipVault(plugin.app),
    dedupeWindowDays: configuredDedupeWindowDays(plugin),
    now: () => new Date(),
    folder: DEFAULT_CLIP_FOLDER,
    templateIds: CLIP_TEMPLATE_IDS,
    rules: CLIP_TEMPLATE_RULES,
    networkEnabled: plugin.settings?.privacy?.networkEnabled === true,
    request: requestPage,
    timeoutMs: 3000,
    retries: 1,
  };
}

function toClipImportResult(result: FallbackImportResult): ClipImportResult {
  return {
    ok: result.ok,
    deduped: result.deduped,
    path: result.path,
    site_template: result.site_template,
    ...(result.code === undefined ? {} : { code: result.code }),
    capture_status: result.capture_status,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    source: result.source,
  };
}

async function runFallback(
  plugin: ClipPluginLike,
  source: ClipEntrySource,
  url: string,
  text: string,
): Promise<ClipImportResult> {
  return toClipImportResult(await importFromUrlText(url, text, fallbackDeps(plugin), source));
}

/**
 * 协议参数（Obsidian 1.15.1 的形状：`{action:"sunlight", url, ...}`）→ 入库。
 *
 * 关键事实（审计 A5-PROTOCOL-HANDLER 复算）：Obsidian 的 `Loe()` 先解析出
 * `{action:"sunlight", queryData:{action:"clip",url}}`，随后把 host 写回 `e.action`
 * （`e.action = t`），**query 里的 `action=clip` 会被覆盖**，`dispatch(e)` 再按
 * `e.action` 找 handler。因此本函数不能要求 `params.action === "clip"`：
 *  - 真实投递时 `action === "sunlight"` + `url` 存在 → 视为 clip；
 *  - 直接调用/单测时保留 `action === "clip"` 兼容；
 *  - 其余（缺 url、坏 scheme）→ `CLIP-BAD-URI`；
 *  - P-61：`flags.webclip=false` → `CLIP-FLAG-OFF`，不写库。
 */
export async function importFromProtocolParams(
  plugin: ClipPluginLike,
  params: Record<string, string>,
): Promise<ClipImportResult> {
  const runtime = runtimeOf(plugin);
  runtime.lastCommandAt = new Date().toISOString();
  runtime.lastProtocolParams = { ...params };
  if (plugin.settings?.flags?.webclip === false) {
    runtime.lastError = CLIP_FLAG_OFF;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: CLIP_FLAG_OFF };
  }
  const action = (params.action ?? "").toLowerCase();
  if (action !== "clip" && action !== CLIP_PROTOCOL_ACTION) {
    runtime.lastError = CLIP_URI_BAD;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: "CLIP-BAD-URI" };
  }
  const url = params.url ?? "";
  if (!isHttpUrl(url)) {
    runtime.lastError = CLIP_URI_BAD;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: "CLIP-BAD-URI" };
  }
  const text = params.text ?? "";
  const result = await runFallback(plugin, "uri", url, text);
  runtime.lastUri = result;
  runtime.lastError = result.ok ? null : (result.code ?? "CLIP-BAD-URI");
  return result;
}

/**
 * 完整 URI 入口（命令/调试用；真实分享必须经 Obsidian 的
 * `app.workspace.protocolHandler.execCapacitorUrl(uri)` → `dispatch` → handler）。
 */
export async function importFromUri(plugin: ClipPluginLike, uri: string): Promise<ClipImportResult> {
  const runtime = runtimeOf(plugin);
  runtime.lastCommandAt = new Date().toISOString();
  if (plugin.settings?.flags?.webclip === false) {
    runtime.lastError = CLIP_FLAG_OFF;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: CLIP_FLAG_OFF };
  }
  const parsed = parseUri(uri);
  if (!parsed.ok) {
    runtime.lastError = parsed.code;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: "CLIP-BAD-URI" };
  }
  const result = await runFallback(plugin, "uri", parsed.url, parsed.text ?? "");
  runtime.lastUri = result;
  runtime.lastError = result.ok ? null : (result.code ?? null);
  return result;
}

/** 「Sunlight: 剪藏剪贴板」命令体：读剪贴板 → 首行 URL + 其余正文 → 抓页/降级落库。 */
export async function importFromClipboard(plugin: ClipPluginLike): Promise<ClipImportResult> {
  const runtime = runtimeOf(plugin);
  runtime.lastCommandAt = new Date().toISOString();
  if (plugin.settings?.flags?.webclip === false) {
    runtime.lastError = CLIP_FLAG_OFF;
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: CLIP_FLAG_OFF };
  }
  let text = "";
  try {
    text = await readClipboardText();
  } catch (error) {
    runtime.lastError = error instanceof Error ? error.message : String(error);
    new Notice(t("features.webclip.0a0cc7bc"));
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: "CLIP-BAD-URI" };
  }
  runtime.clipboardText = text;
  const parsed = parseClipboardText(text);
  if (!parsed.ok) {
    runtime.lastError = parsed.code;
    new Notice(t("features.webclip.2161a2ab"));
    return { ok: false, deduped: false, path: "", site_template: DEFAULT_CLIP_TEMPLATE_ID, code: "CLIP-BAD-URI" };
  }
  const result = await runFallback(plugin, "clipboard", parsed.url, parsed.text);
  runtime.lastClipboard = result;
  runtime.lastError = result.ok ? null : (result.code ?? null);
  if (result.ok) {
    new Notice(result.deduped ? t("features.webclip.88b6e810", { v0: result.path }) : t("features.webclip.eed995f8", { v0: result.path }));
  }
  return result;
}

const RUNTIMES = new WeakMap<ClipPluginLike, ClipRuntime>();

function runtimeOf(plugin: ClipPluginLike): ClipRuntime {
  let runtime = RUNTIMES.get(plugin);
  if (runtime === undefined) {
    runtime = createClipRuntime();
    RUNTIMES.set(plugin, runtime);
  }
  return runtime;
}

/** 注册命令 + `obsidian://sunlight` 协议入口（仅 `flags.webclip=true` 时由装配层调用）。 */
export function attachMobileImport(plugin: ClipPluginLike): ClipRuntime {
  const runtime = runtimeOf(plugin);
  plugin.addCommand?.({
    id: CLIP_COMMAND_ID,
    name: CLIP_COMMAND_NAME,
    callback: () => {
      void importFromClipboard(plugin);
    },
  });
  plugin.registerObsidianProtocolHandler?.(CLIP_PROTOCOL_ACTION, (params) => {
    void importFromProtocolParams(plugin, params);
  });
  // `Platform.isMobile` 分支的证据入口：移动端剪贴板/分享两条路径都记在 runtime 上。
  runtime.lastError = null;
  return runtime;
}

/** 移动端标记（A4 期望 `Platform.isMobile` 为 true；由 CDP/证据读取）。 */
export function clipPlatformFlags(): { isMobile: boolean; isPhone: boolean; isTablet: boolean } {
  return { isMobile: Platform.isMobile, isPhone: Platform.isPhone, isTablet: Platform.isTablet };
}
