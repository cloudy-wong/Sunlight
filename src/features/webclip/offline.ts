/**
 * P-61 · 单页抓取（`ANCHORS#requestUrl` 是唯一出网通道）
 *
 * 卡面动作 3 / A2 / A5 / 边界表：
 *  - 顺序固定为「`privacy.networkEnabled` → scheme/白名单 → `requestUrl` → 状态码」，
 *    开关判断在 request **之前**，关闭时 `request_count` 恒 0（A5）；
 *  - 卡面「requestUrl 超时 3000ms、重试 1 次」与 A2「单次导入 ≤3000ms」同时成立：
 *    `timeoutMs` 是**整次 fetchPage 的总预算**（默认 3000ms），预算在 `retries+1` 次尝试间均分；
 *    每次尝试仍有超时保护，失败重试 1 次，总耗时不超过预算（证据见 `QA/P-61/offline.json`）；
 *  - 超时/网络错误返回 `{ok:false,code:"CLIP-OFFLINE"}`；403 → `CLIP-HTTP-403`；
 *    白名单外 → `CLIP-DOMAIN-BLOCKED`；隐私拦截 → `CLIP-OFFLINE` + `blocked_by_privacy:true`；
 *  - 本模块不写库、不解析 HTML；写盘与降级由 `fallback.ts` 负责。
 */

import { isHttpUrl } from "./schema";
import { normalizeHost } from "./template-match";

export type ClipOfflineCode = "CLIP-OFFLINE" | "CLIP-HTTP-403" | "CLIP-DOMAIN-BLOCKED" | "CLIP-FLAG-OFF";

export interface PageResponse {
  status: number;
  text: string;
}

export interface FetchPageDeps {
  /** C-03 `privacy.networkEnabled`；false 时一次都不发。 */
  networkEnabled: boolean;
  /** 注入的出网函数（生产 = obsidian `requestUrl` 包装；单测/证据 = 悬挂或拒绝的 transport）。 */
  request?: (url: string) => Promise<PageResponse>;
  /** 整次抓取总预算（ms），默认 3000；在 `retries+1` 次尝试间均分。 */
  timeoutMs?: number;
  /** 失败重试次数，默认 1（即最多 2 次 request）。 */
  retries?: number;
  /** 可选域名白名单；空/未传 = 不限制（仍只允许 http/https）。 */
  allowedDomains?: readonly string[];
}

export interface FetchPageOk {
  ok: true;
  html: string;
  status: number;
  attempts: number;
  elapsed_ms: number;
}

export interface FetchPageFailure {
  ok: false;
  code: ClipOfflineCode;
  attempts: number;
  blocked_by_privacy: boolean;
  elapsed_ms: number;
  status?: number;
  reason?: string;
}

export type FetchPageResult = FetchPageOk | FetchPageFailure;

export const DEFAULT_FETCH_TIMEOUT_MS = 3000;
export const DEFAULT_FETCH_RETRIES = 1;

/** 进程内 request 调用计数（A5 证据：`request_count=0`）。 */
let requestCount = 0;

export function resetRequestCount(): void {
  requestCount = 0;
}

export function getRequestCount(): number {
  return requestCount;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`request-timeout:${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function domainAllowed(url: URL, allowedDomains: readonly string[] | undefined): boolean {
  if (allowedDomains === undefined || allowedDomains.length === 0) {
    return true;
  }
  const host = normalizeHost(url.host);
  return allowedDomains.some((domain) => {
    const rule = normalizeHost(domain);
    return rule.length > 0 && (host === rule || host.endsWith(`.${rule}`));
  });
}

/**
 * 抓一页。总预算 `timeoutMs`，最多 `retries+1` 次尝试；任何失败都返回错误码，不抛异常。
 * `request` 未注入视为「无出网通道」，按 `CLIP-OFFLINE` 处理（不伪造成功）。
 */
export async function fetchPage(url: string, deps: FetchPageDeps): Promise<FetchPageResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.floor(deps.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS));
  const retries = Math.max(0, Math.floor(deps.retries ?? DEFAULT_FETCH_RETRIES));

  if (deps.networkEnabled !== true) {
    return {
      ok: false,
      code: "CLIP-OFFLINE",
      attempts: 0,
      blocked_by_privacy: true,
      elapsed_ms: Date.now() - startedAt,
      reason: "privacy.networkEnabled=false",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      ok: false,
      code: "CLIP-OFFLINE",
      attempts: 0,
      blocked_by_privacy: false,
      elapsed_ms: Date.now() - startedAt,
      reason: "bad-url",
    };
  }
  if (!isHttpUrl(url)) {
    return {
      ok: false,
      code: "CLIP-OFFLINE",
      attempts: 0,
      blocked_by_privacy: false,
      elapsed_ms: Date.now() - startedAt,
      reason: "bad-scheme",
    };
  }
  if (!domainAllowed(parsed, deps.allowedDomains)) {
    return {
      ok: false,
      code: "CLIP-DOMAIN-BLOCKED",
      attempts: 0,
      blocked_by_privacy: false,
      elapsed_ms: Date.now() - startedAt,
      reason: `domain-not-allowed:${parsed.host}`,
    };
  }
  if (deps.request === undefined) {
    return {
      ok: false,
      code: "CLIP-OFFLINE",
      attempts: 0,
      blocked_by_privacy: false,
      elapsed_ms: Date.now() - startedAt,
      reason: "no-request-transport",
    };
  }

  const maxAttempts = retries + 1;
  // 预留 50ms 给写盘/测量，保证 A2 的「单次导入 ≤3000ms」不被计时开销顶破。
  const budget = Math.max(1, timeoutMs - 50);
  const attemptSlice = Math.max(1, Math.floor(budget / maxAttempts));
  const deadline = startedAt + budget;
  let attempts = 0;
  let lastReason = "unknown";
  let lastStatus: number | undefined;

  for (let index = 0; index < maxAttempts; index += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    attempts += 1;
    requestCount += 1;
    const slice = Math.min(attemptSlice, remaining);
    try {
      const response = await withTimeout(deps.request(url), slice);
      if (response.status === 403) {
        return {
          ok: false,
          code: "CLIP-HTTP-403",
          attempts,
          blocked_by_privacy: false,
          elapsed_ms: Date.now() - startedAt,
          status: 403,
          reason: "http-403",
        };
      }
      if (response.status >= 200 && response.status < 300) {
        return {
          ok: true,
          html: response.text,
          status: response.status,
          attempts,
          elapsed_ms: Date.now() - startedAt,
        };
      }
      lastStatus = response.status;
      lastReason = `http-${response.status}`;
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    ok: false,
    code: "CLIP-OFFLINE",
    attempts,
    blocked_by_privacy: false,
    elapsed_ms: Date.now() - startedAt,
    ...(lastStatus === undefined ? {} : { status: lastStatus }),
    reason: lastReason,
  };
}
