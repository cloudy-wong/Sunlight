/**
 * P-61 · 导入端降级主路径：剪贴板 / URI → 抓页或降级 → 八键落盘
 *
 * 卡面动作 2/3/5、A1/A2/A5、边界表：
 *  - 浏览器扩展本体不在 v1.0（`DEFERRED-10`，`EXTENSION_PRESENT` 恒为 false），
 *    **代码里不留「扩展已安装」分支**（被否方案⑤：没有输入源，只会假阳性）；
 *  - `importFromClipboardText` / `importFromUri` 只做「首行 URL + 其余正文」或 URI 参数；
 *  - 网络开关/超时/403/白名单全部在 `offline.ts` 的 `fetchPage` 里；成功 → `parseClip` 渲染路径，
 *    失败 → `capture_status: degraded`，正文只写 URL + 剪贴板正文，不抛异常（失败模式②）；
 *  - 写盘复用 P-59 `dedupeClip`（八键/去重窗口/`mutationId`）+ P-61 `race.ts`（同 URL 冲突收敛）；
 *  - 失败分支不留下半条：`dedupeClip` 先算全 frontmatter 与正文再 create（约束见接口契约）。
 */

import { toIsoTimestamp } from "../../core/event-bus/bus";
import { dedupeClip, DEFAULT_CLIP_FOLDER, type ClipVaultLike, type ExistingClip } from "./dedupe-window";
import { fetchPage, getRequestCount, type ClipOfflineCode, type FetchPageDeps } from "./offline";
import { parseClipboardText, parseUri } from "./parse";
import { parseClip, renderClipMarkdown, type ClipDomDocument } from "./render";
import type { ClipCaptureStatus, ClipErrorCode } from "./schema";
import { matchTemplate, type TemplateRule } from "./template-match";
import { CLIP_TEMPLATE_IDS, CLIP_TEMPLATE_RULES, DEFAULT_CLIP_TEMPLATE, templateById } from "./templates";

/** `DEFERRED-10`：v1.0 不存在浏览器扩展通道；此常量恒 false，不参与分支。 */
export const EXTENSION_PRESENT = false as const;

export type ClipEntrySource = "clipboard" | "uri";

export interface FallbackDeps extends FetchPageDeps {
  vault: ClipVaultLike;
  /** C-03 `capture.dedupeWindowDays`。 */
  dedupeWindowDays: number;
  now: () => Date;
  folder?: string;
  templateIds?: readonly string[];
  rules?: readonly TemplateRule[];
  /** Node 单测/证据注入最小 HTML 解析器；Obsidian 内走全局 `DOMParser`。 */
  parseHtml?: (html: string) => ClipDomDocument;
  /** 覆盖模板（证据固定站点）；缺省按 URL 命中。 */
  siteTemplate?: string;
  /**
   * 设备端「云同步尚未到达」的 Clips 快照（A4 双端并发证据用）；不传 = 每次实时扫描。
   * 与 P-18 `capture-race.mjs` 的 stale-index 口径一致，不是绕过去重。
   */
  knownClips?: readonly ExistingClip[];
}

export interface FallbackImportResult {
  ok: boolean;
  path: string;
  deduped: boolean;
  reason?: "race-same-url";
  capture_status: ClipCaptureStatus;
  source: ClipEntrySource;
  extension_present: false;
  site_template: string;
  code?: ClipErrorCode | ClipOfflineCode | "CLIP-BAD-URI";
  url?: string;
  title?: string;
  source_hash?: string;
  fieldMiss?: string[];
  fallbackLevel?: number;
  attempts?: number;
  request_count?: number;
  blocked_by_privacy?: boolean;
  elapsed_ms?: number;
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** 降级标题：正文首行（≤80）→ host → `untitled`；不把整段正文塞进文件名。 */
export function degradedTitle(text: string, url: string): string {
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.replace(/^[#>\-*\s]+/, "").trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, 80);
    }
  }
  const host = hostOfUrl(url);
  return host.length > 0 ? host : "untitled";
}

/** 降级正文：URL + 剪贴板正文；无正文时不写空段落（边界表第 1 行）。 */
export function degradedBody(url: string, text: string): string {
  const trimmed = text.trim();
  return trimmed.length === 0 ? url : `${url}\n\n${trimmed}`;
}

function failureResult(
  code: ClipErrorCode | ClipOfflineCode | "CLIP-BAD-URI",
  source: ClipEntrySource,
  requestCount: number,
): FallbackImportResult {
  return {
    ok: false,
    path: "",
    deduped: false,
    capture_status: "failed",
    source,
    extension_present: EXTENSION_PRESENT,
    site_template: "default",
    code,
    request_count: requestCount,
  };
}

function templateIdFor(url: string, deps: FallbackDeps): string {
  if (typeof deps.siteTemplate === "string" && deps.siteTemplate.length > 0) {
    return deps.siteTemplate;
  }
  const matched = matchTemplate(url, deps.rules ?? CLIP_TEMPLATE_RULES);
  return matched.id;
}

async function runImport(
  source: ClipEntrySource,
  url: string,
  text: string,
  deps: FallbackDeps,
): Promise<FallbackImportResult> {
  const requestBefore = getRequestCount();
  const siteTemplate = templateIdFor(url, deps);
  const template = templateById(siteTemplate) ?? DEFAULT_CLIP_TEMPLATE;
  const now = deps.now();

  // 边界表第 1 行：剪贴板只有 URL、没有正文 → 不抓页、直接 degraded，正文只写来源链接。
  const emptyClipboard = source === "clipboard" && text.trim().length === 0;
  const fetched = emptyClipboard
    ? {
        ok: false as const,
        code: "CLIP-OFFLINE" as const,
        attempts: 0,
        blocked_by_privacy: false,
        elapsed_ms: 0,
        reason: "clipboard-empty-body",
      }
    : await fetchPage(url, deps);

  let captureStatus: ClipCaptureStatus;
  let title: string;
  let body: string;
  let sourceHash: string | undefined;
  let model: ReturnType<typeof parseClip> | null = null;

  if (fetched.ok) {
    model = parseClip(fetched.html, template, {
      url,
      now: () => now,
      ...(deps.parseHtml === undefined ? {} : { parseHtml: deps.parseHtml }),
    });
    captureStatus = "ok";
    title = model.frontmatter.title;
    body = renderClipMarkdown(model);
    sourceHash = model.frontmatter.source_hash;
  } else {
    captureStatus = "degraded";
    title = degradedTitle(text, url);
    body = degradedBody(url, text);
  }

  const result = await dedupeClip(
    {
      vault: deps.vault,
      dedupeWindowDays: deps.dedupeWindowDays,
      now: () => now,
      folder: deps.folder ?? DEFAULT_CLIP_FOLDER,
      templateIds: deps.templateIds ?? CLIP_TEMPLATE_IDS,
      ...(deps.knownClips === undefined ? {} : { knownClips: deps.knownClips }),
    },
    {
      url,
      clipped_at: toIsoTimestamp(now.getTime()),
      title,
      body,
      site_template: siteTemplate,
      capture_status: captureStatus,
      ...(sourceHash === undefined ? {} : { source_hash: sourceHash }),
    },
  );

  if (!result.ok) {
    return failureResult(result.code ?? "CLIP-OFFLINE", source, getRequestCount() - requestBefore);
  }

  return {
    ok: true,
    path: result.path,
    deduped: result.deduped,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    capture_status: result.capture_status ?? captureStatus,
    source,
    extension_present: EXTENSION_PRESENT,
    site_template: siteTemplate,
    url,
    title,
    ...(sourceHash === undefined ? {} : { source_hash: sourceHash }),
    ...(model === null
      ? {}
      : {
          fieldMiss: model.fieldMiss,
          fallbackLevel: model.fallbackLevel,
        }),
    attempts: fetched.attempts,
    request_count: getRequestCount() - requestBefore,
    blocked_by_privacy: fetched.ok ? false : fetched.blocked_by_privacy,
    elapsed_ms: fetched.elapsed_ms,
  };
}

/** 剪贴板入口：首行 URL + 其余正文。 */
export async function importFromClipboardText(text: string, deps: FallbackDeps): Promise<FallbackImportResult> {
  const parsed = parseClipboardText(text);
  if (!parsed.ok) {
    return failureResult(parsed.code, "clipboard", 0);
  }
  return runImport("clipboard", parsed.url, parsed.text, deps);
}

/** URI 入口：`obsidian://sunlight?action=clip&url=…&text=…`。 */
export async function importFromUri(uri: string, deps: FallbackDeps): Promise<FallbackImportResult> {
  const parsed = parseUri(uri);
  if (!parsed.ok) {
    return failureResult(parsed.code, "uri", 0);
  }
  return runImport("uri", parsed.url, parsed.text ?? "", deps);
}

/** 协议参数/命令入口（已经拿到 url + text）：与两条入口共用同一落库路径。 */
export async function importFromUrlText(
  url: string,
  text: string,
  deps: FallbackDeps,
  source: ClipEntrySource = "uri",
): Promise<FallbackImportResult> {
  return runImport(source, url, text, deps);
}
