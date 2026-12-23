/**
 * P-13 · 采集入库管线：URI / 剪贴板 → `buildNote(input)` → vault.create
 *
 * 卡面动作 2：`captureFromUri(uri)` 与 `captureFromClipboard({text,html})` 都归一到同一个
 * `buildNote(input)`；**出网前**先过 scheme 白名单（只 `http`/`https`），其余在 `request` 之前短路。
 *
 * 平台解耦：vault 与 request 都是注入依赖。Obsidian 侧由装配层传
 * `app.vault` 适配器与 `requestUrl` 包装（ANCHORS#requestUrl），Node 单测传 mock。
 * 出网还受 `privacy.networkEnabled` 门控：关闭时**一次都不调用** request，
 * 按边界表 403 行同构处理（建 failed 笔记、正文写原始 URL、title 退到 host）。
 *
 * 去重（卡面算法）：先按 `dedupeKey`（sha1）查 Map，未命中再按 `contentHash`（sha256）查；
 * 两段都未命中才 `vault.create`。每次调用先扫描采集目录已有 `type: source` 笔记重建索引，
 * 因此独立调用（不是常驻服务）也能命中前一次写入的笔记。
 */
import { nextMutationId } from "../../core/mutation/mutation-id";
import {
  canonicalUrl,
  contentHash,
  createDedupeState,
  dedupeKey,
  hostOf,
  type DedupeState,
} from "./dedupe";
import {
  buildNote,
  decodeEntities,
  notePath,
  parseCaptureNote,
  resolveTitle,
  type CaptureNoteDraft,
  type CaptureStatus,
} from "./templates";

/** 采集落点（默认库内 `Inbox/`；调用方可通过 `CaptureDeps.folder` 覆盖）。 */
export const DEFAULT_CAPTURE_FOLDER = "Inbox";

export type CaptureFailureReason = "bad-uri" | "scheme-not-allowed";

export interface CaptureRequestOutcome {
  status: number;
  text: string;
}

/** ANCHORS#requestUrl 的最小形状：只取状态码与文本（`throw:false` 语义）。 */
export type CaptureRequest = (url: string) => Promise<CaptureRequestOutcome>;

/** Obsidian `app.vault` 的最小适配面（Node 单测用 mock 实现同一接口）。 */
export interface CaptureVaultLike {
  create(path: string, data: string): Promise<unknown>;
  read(path: string): Promise<string>;
  exists(path: string): boolean;
  /** 采集目录下的 `.md` 路径（非递归即可；调用方决定是否递归）。 */
  listMarkdown(folder: string): string[];
}

export interface CaptureDeps {
  vault: CaptureVaultLike;
  request: CaptureRequest;
  /** C-03 `privacy.networkEnabled`：false 时绝不调用 `request`。 */
  networkEnabled: boolean;
  folder?: string;
  now?: () => Date;
  /** 可选复用索引（多次采集同目录时避免重复扫描）；不传则每次重建。 */
  state?: DedupeState;
  /** C-04 `sunlight:write` 信封（装配层接 event-bus；内核只负责发一份带 mutationId 的事件）。 */
  emit?: (event: CaptureWriteEvent) => void;
  /**
   * C-03 `capture.dedupeWindowDays`：只把窗口内（按 `captured_at`）的旧笔记当重复。
   * 0 / 缺省 = 不做时间窗过滤（历史行为）；调用方传设置值。
   */
  dedupeWindowDays?: number;
}

/** C-04 §1 信封：一次 `vault.create` 恰好 1 条，`mutationId` 进程内唯一。 */
export interface CaptureWriteEvent {
  name: "sunlight:write";
  mutationId: string;
  source: string;
  paths: string[];
  ts: string;
}

export interface CaptureResult {
  ok: boolean;
  path?: string;
  deduped?: boolean;
  existing?: string;
  reason?: CaptureFailureReason;
  dedupeKey?: string;
  contentHash?: string;
}

export interface ClipInput {
  text: string;
  html?: string;
  /** 剪贴板里若带来源 URL（网页复制），一并采集；否则 `url: ""`（A2）。 */
  url?: string;
  title?: string;
}

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/** 无 scheme（`not a url`）返回 null；`javascript:`/`file:` 返回对应小写 scheme。 */
export function schemeOf(uri: string): string | null {
  const match = SCHEME_RE.exec(uri.trim());
  const scheme = match?.[1];
  return scheme === undefined ? null : scheme.toLowerCase();
}

const pad2 = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, "0");

/** ISO-8601 带本地偏移（C-01 §1.3）；`captured_at` 用。 */
export function isoTimestamp(date: Date = new Date()): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad2(offsetMinutes / 60)}:${pad2(offsetMinutes % 60)}`;
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.` +
    `${String(date.getMilliseconds()).padStart(3, "0")}${offset}`
  );
}

/**
 * 极简正文抽取：去 script/style/注释，块级闭合与 `<br>` 转换行，其余标签去壳。
 * 采集正文不追求阅读模式保真，只保证「网页文本 → 笔记正文」可读、可哈希。
 */
export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|header|footer|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * `capture.dedupeWindowDays` 判定：`days <= 0` 不做时间窗过滤；解析失败/未来时间按「窗口内」处理，
 * 避免坏时间戳让去重静默失效。
 */
export function isWithinDedupeWindow(capturedAt: string, now: Date, days: number): boolean {
  if (days <= 0) {
    return true;
  }
  const at = Date.parse(capturedAt);
  if (Number.isNaN(at)) {
    return true;
  }
  const age = now.getTime() - at;
  return age < 0 || age <= days * 24 * 60 * 60 * 1000;
}

async function resolveState(deps: CaptureDeps): Promise<DedupeState> {
  if (deps.state !== undefined) {
    return deps.state;
  }
  const state = createDedupeState();
  const folder = deps.folder ?? DEFAULT_CAPTURE_FOLDER;
  const windowDays = deps.dedupeWindowDays ?? 0;
  const now = deps.now?.() ?? new Date();
  for (const path of deps.vault.listMarkdown(folder)) {
    try {
      const parsed = parseCaptureNote(await deps.vault.read(path));
      const frontmatter = parsed.frontmatter;
      if (frontmatter.type !== "source") {
        continue;
      }
      // C-03 capture.dedupeWindowDays：窗口外的旧笔记不再算重复（可重新采集同一 URL）。
      const capturedAt = typeof frontmatter.captured_at === "string" ? frontmatter.captured_at : "";
      if (!isWithinDedupeWindow(capturedAt, now, windowDays)) {
        continue;
      }
      const url = typeof frontmatter.url === "string" ? frontmatter.url : "";
      const hash = typeof frontmatter.content_hash === "string" ? frontmatter.content_hash : "";
      if (url.length > 0) {
        try {
          state.byKey.set(dedupeKey(url), path);
        } catch {
          // 坏 url 不阻断扫描
        }
      }
      if (hash.length > 0) {
        state.byContent.set(hash, path);
      }
    } catch {
      // 读不了的单文件跳过，不阻断其它笔记
    }
  }
  deps.state = state;
  return state;
}

function remember(state: DedupeState, path: string, url: string, body: string): void {
  if (url.length > 0) {
    state.byKey.set(dedupeKey(url), path);
  }
  state.byContent.set(contentHash(body), path);
}

async function commit(draft: CaptureNoteDraft, state: DedupeState, deps: CaptureDeps, key: string | null): Promise<CaptureResult> {
  const byContent = state.byContent.get(draft.frontmatter.content_hash);
  if (byContent !== undefined) {
    return {
      ok: true,
      path: byContent,
      deduped: true,
      existing: byContent,
      ...(key === null ? {} : { dedupeKey: key }),
      contentHash: draft.frontmatter.content_hash,
    };
  }
  const path = notePath(deps.folder ?? DEFAULT_CAPTURE_FOLDER, draft.frontmatter.title, (path) => deps.vault.exists(path));
  await deps.vault.create(path, draft.text);
  deps.emit?.({
    name: "sunlight:write",
    mutationId: nextMutationId(),
    source: "feature.capture",
    paths: [path],
    ts: isoTimestamp(deps.now?.() ?? new Date()),
  });
  remember(state, path, draft.frontmatter.url, draft.body);
  return {
    ok: true,
    path,
    deduped: false,
    ...(key === null ? {} : { dedupeKey: key }),
    contentHash: draft.frontmatter.content_hash,
  };
}

/**
 * 网页/URI 采集。`networkEnabled=false` 时不发请求，生成 `capture_status: failed` 的笔记
 * （正文写原始 URL、title 退 host）——与边界表 403 行同构，不抛异常。
 */
export async function captureFromUri(uri: string, deps: CaptureDeps): Promise<CaptureResult> {
  const trimmed = uri.trim();
  const scheme = schemeOf(trimmed);
  if (scheme === null) {
    return { ok: false, reason: "bad-uri" };
  }
  if (scheme !== "http" && scheme !== "https") {
    return { ok: false, reason: "scheme-not-allowed" };
  }

  let url: string;
  let key: string;
  try {
    url = canonicalUrl(trimmed);
    key = dedupeKey(trimmed);
  } catch {
    return { ok: false, reason: "bad-uri" };
  }

  const state = await resolveState(deps);
  const existing = state.byKey.get(key);
  if (existing !== undefined) {
    return { ok: true, path: existing, deduped: true, existing, dedupeKey: key };
  }

  let captureStatus: CaptureStatus = "failed";
  let body = url;
  let html: string | undefined;
  if (deps.networkEnabled) {
    try {
      const response = await deps.request(url);
      if (response.status >= 200 && response.status < 300) {
        html = response.text;
        const extracted = htmlToText(response.text);
        body = extracted.length > 0 ? extracted : url;
        captureStatus = "ok";
      }
      // 4xx/5xx：保留原始 URL 正文与 host 标题，不重试（卡面边界表 403 行）
    } catch {
      // 网络错误同样落 failed 笔记，不抛异常
    }
  }

  const draft = buildNote({
    sourceKind: "web",
    url,
    text: body,
    html,
    title: captureStatus === "failed" ? hostOf(url) : undefined,
    capturedAt: isoTimestamp(deps.now?.() ?? new Date()),
    captureStatus,
  });
  return commit(draft, state, deps, key);
}

/**
 * 剪贴板采集：`url` 缺省写空串（A2），正文逐字（首尾空白不吞），
 * 默认 `capture_status: ok`。剪贴板里的 `javascript:` 等非 http(s) 来源按「无 URL」处理。
 */
export async function captureFromClipboard(clip: ClipInput, deps: CaptureDeps): Promise<CaptureResult> {
  const text = clip.text ?? "";
  let url = "";
  let key: string | null = null;
  const rawUrl = typeof clip.url === "string" ? clip.url.trim() : "";
  if (rawUrl.length > 0) {
    const scheme = schemeOf(rawUrl);
    if (scheme === "http" || scheme === "https") {
      try {
        url = canonicalUrl(rawUrl);
        key = dedupeKey(rawUrl);
      } catch {
        url = "";
        key = null;
      }
    }
  }

  const state = await resolveState(deps);
  if (key !== null) {
    const existing = state.byKey.get(key);
    if (existing !== undefined) {
      return { ok: true, path: existing, deduped: true, existing, dedupeKey: key };
    }
  }

  const title = resolveTitle({ html: clip.html, text, url, title: clip.title });
  const draft = buildNote({
    sourceKind: "web",
    url,
    text,
    title,
    html: clip.html,
    capturedAt: isoTimestamp(deps.now?.() ?? new Date()),
    captureStatus: "ok",
  });
  return commit(draft, state, deps, key);
}
