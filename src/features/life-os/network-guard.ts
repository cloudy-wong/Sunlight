/**
 * P-65 / `ANCHORS#requestUrl` · Life OS 的唯一出网通道：开关 → 白名单 → 计数 → 发请求。
 *
 * 卡片「隐私实现」的判据顺序逐字落地：
 *  1. 先查 `settings.privacy.networkEnabled`（C-03 §1，默认 `false`）——`false` 时**一次都不发**，
 *     `requested` 计数保持 0，连 `transport` 都不调用（A4 的「开关关闭时连试都不试」）；
 *  2. 再查 `ALLOWED_HOSTS`（内置 `api.ouraring.com` + 用户自定义，默认空）：非 `https`、非白名单
 *     主机一律在发请求前拒绝（`NET-SCHEME` / `NET-HOST`）；
 *  3. Oura 直连路径额外要求 `privacy.ouraEnabled === true`（C-03 `ST02`：总开关关闭时该值无效）；
 *  4. 通过之后才计数并发请求，`requested` 是**真正出网**的次数（`calls` 是调用本函数的次数）。
 *
 * 全仓只有这一个函数允许调用 `requestUrl`：本模块**不 import obsidian**，真实 `requestUrl`
 * 由宿主注入（`main.ts` / 证据脚本），单测用替身，因此本卡零真实出网也能验到「计数=0」。
 * `scripts/check-imports.mjs` 之外另有一条 CI 正则扫描（`tests/unit/oura-import.spec.ts` 的
 * 「零出网结构扫描」用例）保证 `src/features/life-os/**` 里没有第二处 `requestUrl(` / `fetch(` 调用。
 *
 * 被否方案见卡面 ②：用裸 `fetch` 绕过 CORS/CSP 且无法统一计数。
 */

/** Oura 官方 API 主机（`docs/privacy.md` 白名单第 1 条）。 */
export const OURA_API_HOST = "api.ouraring.com";

/**
 * 内置白名单：卡片要求「`api.ouraring.com` 与用户自定义，默认空」。用户自定义项由宿主通过
 * `allowedHosts` 注入（C-03 冻结表没有新增键，按「不改契约字段」处理），默认 `[]`。
 */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = [OURA_API_HOST];

export const OURA_PERSONAL_INFO_URL = `https://${OURA_API_HOST}/v2/usercollection/personal_info`;

export type NetworkErrorCode = "NET-OFF" | "NET-OURA-OFF" | "NET-SCHEME" | "NET-HOST" | "NET-TRANSPORT";

export interface NetworkSettings {
  /** C-03 §1 `privacy.networkEnabled`；默认 `false`。 */
  readonly networkEnabled: boolean;
  /** C-03 §1 `privacy.ouraEnabled`；默认 `false`。 */
  readonly ouraEnabled?: boolean;
}

export interface GuardRequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Oura 直连专用：额外要求 `privacy.ouraEnabled === true`。 */
  readonly oura?: boolean;
}

/** 与 `obsidian.requestUrl({throw:false})` 对齐的最小响应形状。 */
export interface GuardResponse {
  readonly status: number;
  readonly text: string;
}

/** 注入的出网函数（生产 = `requestUrl` 包装；单测/证据 = 计数替身或拒连替身）。 */
export type GuardTransport = (request: {
  readonly url: string;
  readonly method: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}) => Promise<GuardResponse>;

export type GuardResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly text: string;
      readonly host: string;
      readonly url: string;
    }
  | {
      readonly ok: false;
      readonly code: NetworkErrorCode;
      readonly message: string;
      readonly host: string;
      readonly url: string;
    };

export interface NetworkGuardCounters {
  /** `request()` 被调用次数（含被拦截的）。 */
  calls: number;
  /** 真正交给 `transport` 的次数（A1/A4 的判据是它 = 0）。 */
  requested: number;
  blocked_off: number;
  blocked_oura_off: number;
  blocked_host: number;
  blocked_scheme: number;
  failed: number;
  /** 实际出网的 URL（按发生顺序；被拦截的不记）。 */
  requested_urls: string[];
}

export interface NetworkGuardOptions {
  /** 每次都现读设置：`onExternalSettingsChange` 后无需重建 guard（C-03 §4.4）。 */
  readonly getSettings: () => NetworkSettings;
  /** 用户自定义白名单（默认空）。 */
  readonly allowedHosts?: readonly string[];
  /** 生产注入 `requestUrl` 包装；`null`/缺省 = 未装配出网能力，任何放行请求都归 `NET-TRANSPORT`。 */
  readonly transport?: GuardTransport | null;
  readonly now?: () => number;
}

function emptyCounters(): NetworkGuardCounters {
  return {
    calls: 0,
    requested: 0,
    blocked_off: 0,
    blocked_oura_off: 0,
    blocked_host: 0,
    blocked_scheme: 0,
    failed: 0,
    requested_urls: [],
  };
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

/** 拆 URL 并做 scheme 校验；不是合法 `https` URL → `{ok:false}`。 */
export function parseRequestUrl(url: string): { ok: boolean; host: string; scheme: string } {
  if (typeof url !== "string" || url.length === 0) {
    return { ok: false, host: "", scheme: "" };
  }
  try {
    const parsed = new URL(url);
    const host = normalizeHost(parsed.hostname);
    if (parsed.protocol !== "https:") {
      return { ok: false, host, scheme: parsed.protocol };
    }
    return { ok: true, host, scheme: parsed.protocol };
  } catch {
    return { ok: false, host: "", scheme: "" };
  }
}

/** 白名单判定（大小写不敏感；端口不参与比较）。 */
export function isAllowedHost(host: string, extraHosts: readonly string[] = []): boolean {
  const target = normalizeHost(host);
  if (target.length === 0) {
    return false;
  }
  const allowed = [...DEFAULT_ALLOWED_HOSTS, ...extraHosts].map(normalizeHost);
  return allowed.includes(target);
}

/**
 * 唯一出网入口。顺序固定：`networkEnabled` → （Oura 路径）`ouraEnabled` → scheme → 白名单 →
 * 计数 → `transport`。任何一步否决都不触碰 `transport`。
 */
export class NetworkGuard {
  private readonly options: NetworkGuardOptions;
  private counters: NetworkGuardCounters = emptyCounters();

  constructor(options: NetworkGuardOptions) {
    this.options = options;
  }

  /** 计数器快照（证据读它；返回副本，调用方改不到内部状态）。 */
  get stats(): NetworkGuardCounters {
    return { ...this.counters, requested_urls: [...this.counters.requested_urls] };
  }

  /** 证据/单测用：清零。 */
  reset(): void {
    this.counters = emptyCounters();
  }

  /** 只读判定（设置页提示用，不计数、不发请求）。 */
  check(url: string, options: GuardRequestOptions = {}): { ok: boolean; code?: NetworkErrorCode; message?: string } {
    const settings = this.options.getSettings();
    if (settings.networkEnabled !== true) {
      return { ok: false, code: "NET-OFF", message: "网络已关闭/不可达（privacy.networkEnabled=false）" };
    }
    if (options.oura === true && settings.ouraEnabled !== true) {
      return { ok: false, code: "NET-OURA-OFF", message: "Oura 直连未开启（privacy.ouraEnabled=false，DEFERRED-07）" };
    }
    const parsed = parseRequestUrl(url);
    if (!parsed.ok) {
      return { ok: false, code: "NET-SCHEME", message: `只允许 https（收到 ${parsed.scheme || "非法 URL"}）` };
    }
    if (!isAllowedHost(parsed.host, this.options.allowedHosts ?? [])) {
      return { ok: false, code: "NET-HOST", message: `主机不在白名单：${parsed.host}` };
    }
    return { ok: true };
  }

  async request(url: string, options: GuardRequestOptions = {}): Promise<GuardResult> {
    this.counters.calls += 1;
    const verdict = this.check(url, options);
    const parsed = parseRequestUrl(url);
    if (!verdict.ok) {
      const code = verdict.code ?? "NET-OFF";
      if (code === "NET-OFF") {
        this.counters.blocked_off += 1;
      } else if (code === "NET-OURA-OFF") {
        this.counters.blocked_oura_off += 1;
      } else if (code === "NET-HOST") {
        this.counters.blocked_host += 1;
      } else {
        this.counters.blocked_scheme += 1;
      }
      return {
        ok: false,
        code,
        message: verdict.message ?? "已拦截",
        host: parsed.host,
        url,
      };
    }
    const transport = this.options.transport ?? null;
    if (transport === null) {
      this.counters.failed += 1;
      return {
        ok: false,
        code: "NET-TRANSPORT",
        message: "未装配出网函数（transport=null）",
        host: parsed.host,
        url,
      };
    }
    this.counters.requested += 1;
    this.counters.requested_urls.push(url);
    try {
      const response = await transport({
        url,
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
      });
      return { ok: true, status: response.status, text: response.text, host: parsed.host, url };
    } catch (error) {
      this.counters.failed += 1;
      return {
        ok: false,
        code: "NET-TRANSPORT",
        message: error instanceof Error ? error.message : String(error),
        host: parsed.host,
        url,
      };
    }
  }
}

/** 构造器糖：证据/单测里少写一层 `new`。 */
export function createNetworkGuard(options: NetworkGuardOptions): NetworkGuard {
  return new NetworkGuard(options);
}
