/**
 * P-39 / C-01 §2 `journal.weather` · 天气来源与降级链。
 *
 * 链路（卡面「算法」与失败模式②③）：
 *   `privacy.networkEnabled=false` → 直接 `weather: ""`（不发请求）
 *   → `privacy.weatherCity` 解析失败（`location=null`）→ 直接 `weather: ""`（不发请求）
 *   → 只允许白名单域名（默认 `api.open-meteo.com`，https）
 *   → `requestUrl` 外再套 2000ms `Promise.race` 超时
 *   → 任何失败（非 200 / 429 / 超时 / 解析不出 / 空串）一律 `weather: ""` + `degraded: true`
 *   → 0 次重试（最坏 6 秒阻塞新建日记是被否方案②）
 *
 * 传输函数可注入（`WeatherOptions.transport` 或 `configureWeatherTransport`），
 * 生产由 `main.ts` 注入 `(url) => requestUrl({ url })`；单测用假传输，不碰真实网络、不真等 2 秒。
 * 返回串按 UTF-16 码元截到 ≤32（`C-01` §2 边界表「返回串超 32 码元」）。
 *
 * 纯函数、零 I/O、零 `obsidian` import（只依赖同域 `fields.ts` / `cities.ts`）。
 */

import { isValidIsoDate, type IsoDate } from "./date";
import type { WeatherLocation } from "./cities";
import { JOURNAL_LIMITS, truncateWeather } from "./fields";

/** 天气超时阈值（卡面 A3：失败时创建 p95 ≤2000ms）。 */
export const WEATHER_TIMEOUT_MS = 2000;

/** 唯一允许请求的域名（白名单；新增来源须改本表并补测试）。 */
export const WEATHER_ALLOWED_HOSTS = ["api.open-meteo.com"] as const;

/** 默认端点（白名单内）。 */
export const WEATHER_ENDPOINT = "https://api.open-meteo.com/v1/forecast";

/** 位置默认值：仅保留给不传 `location` 的旧调用/测试；生产必须传 `resolveWeatherLocation()` 的结果。 */
export const DEFAULT_WEATHER_LOCATION = { latitude: 31.2304, longitude: 121.4737 } as const;

/** 响应最小形状；`obsidian.requestUrl()` 的返回值结构兼容（`status` / `text` / `json`）。 */
export interface WeatherHttpResponse {
  status: number;
  text?: string;
  json?: unknown;
}

/** 传输函数：只拿 URL 与超时提示，返回响应；自身抛错也按失败降级。 */
export type WeatherTransport = (url: string, timeoutMs: number) => Promise<WeatherHttpResponse>;

export type WeatherDegradedReason =
  | "network-disabled"
  | "no-location"
  | "no-transport"
  | "invalid-date"
  | "host-not-allowed"
  | "http-error"
  | "timeout"
  | "request-failed"
  | "empty";

export interface WeatherResult {
  /** 可直接写进 `weather` 的串：成功为非空 ≤32 码元，失败为 `""`。 */
  weather: string;
  /** true = 走过降级分支（`weather` 必为 `""`）。 */
  degraded: boolean;
  reason?: WeatherDegradedReason;
}

let activeTransport: WeatherTransport | null = null;

/** 由 `main.ts` 在 onload 注入真实 `requestUrl`；传 `null` 解除（测试/卸载）。 */
export function configureWeatherTransport(transport: WeatherTransport | null): void {
  activeTransport = transport;
}

export function getWeatherTransport(): WeatherTransport | null {
  return activeTransport;
}

/** WMO 天气代码 → 中文短标签（open-meteo `weather_code`）；未收录代码返回空串。 */
const WEATHER_CODE_LABELS: Readonly<Record<number, string>> = {
  0: "晴",
  1: "晴间多云",
  2: "多云",
  3: "阴",
  45: "雾",
  48: "雾凇",
  51: "毛毛雨",
  53: "毛毛雨",
  55: "毛毛雨",
  56: "冻雨",
  57: "冻雨",
  61: "小雨",
  63: "中雨",
  65: "大雨",
  66: "冻雨",
  67: "冻雨",
  71: "小雪",
  73: "中雪",
  75: "大雪",
  77: "雪粒",
  80: "阵雨",
  81: "阵雨",
  82: "强阵雨",
  85: "阵雪",
  86: "强阵雪",
  95: "雷雨",
  96: "雷雨伴冰雹",
  99: "雷雨伴冰雹",
};

/** 白名单判定：必须 https 且 hostname 逐字在表内（不做后缀匹配，防 `evil-api.open-meteo.com`）。 */
export function isAllowedWeatherUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  return (WEATHER_ALLOWED_HOSTS as readonly string[]).includes(parsed.hostname);
}

/** 组请求 URL（白名单内）；`date` 用作 start/end，`timezone=auto` 让服务端按本地日返回。 */
export function weatherUrl(
  date: IsoDate,
  options: { endpoint?: string; latitude?: number; longitude?: number } = {},
): string {
  const url = new URL(options.endpoint ?? WEATHER_ENDPOINT);
  url.searchParams.set("latitude", String(options.latitude ?? DEFAULT_WEATHER_LOCATION.latitude));
  url.searchParams.set("longitude", String(options.longitude ?? DEFAULT_WEATHER_LOCATION.longitude));
  url.searchParams.set("current", "weather_code,temperature_2m");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("start_date", date);
  url.searchParams.set("end_date", date);
  return url.toString();
}

function extractWeather(response: WeatherHttpResponse): string {
  const json = response.json;
  if (json !== null && typeof json === "object") {
    const record = json as Record<string, unknown>;
    if (typeof record.weather === "string") {
      return record.weather;
    }
    const current = record.current;
    if (current !== null && typeof current === "object") {
      const weatherCode = (current as Record<string, unknown>).weather_code;
      if (typeof weatherCode === "number") {
        return WEATHER_CODE_LABELS[weatherCode] ?? "";
      }
    }
  }
  return typeof response.text === "string" ? response.text : "";
}

class WeatherTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`weather request timeout after ${timeoutMs}ms`);
    this.name = "WeatherTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new WeatherTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface WeatherOptions {
  /** `privacy.networkEnabled`；默认 false（隐私优先，默认离线）。 */
  networkEnabled?: boolean;
  /**
   * `resolveWeatherLocation(privacy.weatherCity)` 的结果。
   * `null` = 城市为空/无法解析 → 直接空串、0 请求；不传（undefined）只保留给旧调用/测试的默认位置。
   */
  location?: WeatherLocation | null;
  /** 覆盖全局注入；`null` 表示明确没有传输函数。 */
  transport?: WeatherTransport | null;
  timeoutMs?: number;
  /** 覆盖端点（仍走白名单校验；A5/测试用）。 */
  url?: string;
  latitude?: number;
  longitude?: number;
}

/**
 * `fetchWeather(date)`（卡面「接口契约」）——永不抛错。
 *
 * 成功：`{weather: "晴", degraded: false}`；失败：`{weather: "", degraded: true, reason}`。
 * 2000ms 内必返回（超时由 `Promise.race` 兜底），不重试。
 * 隐私开关关闭或 `location === null` 时在传输函数之前返回，`requested` 计数保持 0。
 */
export async function fetchWeather(date: IsoDate, options: WeatherOptions = {}): Promise<WeatherResult> {
  const degraded = (reason: WeatherDegradedReason): WeatherResult => ({ weather: "", degraded: true, reason });

  if (!isValidIsoDate(date)) {
    return degraded("invalid-date");
  }
  if (options.networkEnabled !== true) {
    return degraded("network-disabled");
  }
  if (options.location === null) {
    return degraded("no-location");
  }
  const transport = options.transport === undefined ? activeTransport : options.transport;
  if (transport === null) {
    return degraded("no-transport");
  }

  let url: string;
  try {
    url =
      options.url ??
      weatherUrl(date, {
        latitude: options.location?.latitude ?? options.latitude,
        longitude: options.location?.longitude ?? options.longitude,
      });
  } catch {
    return degraded("request-failed");
  }
  if (!isAllowedWeatherUrl(url)) {
    return degraded("host-not-allowed");
  }

  const timeoutMs = options.timeoutMs ?? WEATHER_TIMEOUT_MS;
  try {
    const response = await withTimeout(transport(url, timeoutMs), timeoutMs);
    if (response.status !== 200) {
      return degraded("http-error");
    }
    const weather = truncateWeather(extractWeather(response));
    return weather === "" ? degraded("empty") : { weather, degraded: false };
  } catch (error) {
    return degraded(error instanceof WeatherTimeoutError ? "timeout" : "request-failed");
  }
}

/** 供设置页/测试引用的码元上限，避免两处各写一个 32。 */
export const WEATHER_MAX_CODE_UNITS = JOURNAL_LIMITS.weatherMaxCodeUnits;
