/**
 * P-65 · Oura OAuth 直连开关（`DEFERRED-07`）：**默认关**，开启需二次确认并留痕。
 *
 * 卡片「降级顺序」第 3 档与 `ADR-05`（用户裁定，隐私类）：
 *  导出文件导入（默认可用）→ 手动粘贴 JSON（无文件系统时）→ OAuth 直连（默认关、`DEFERRED-07`）。
 *
 * 三条硬口径：
 *  1. **默认关**：`privacy.ouraEnabled` 默认 `false`（C-03 §1）；本模块不提供任何「自动开启」入口。
 *  2. **总开关优先**：`privacy.networkEnabled === false` 时点直连 → 只返回提示「网络已关闭/不可达」，
 *     **不发请求、不改设置**（A4）；这与 C-03 `ST02`（`networkEnabled=false` 时 `ouraEnabled=true`
 *     无效）同一条判据，避免出现「开关写着 true 但实际出不了网」的半开状态。
 *  3. **二次确认 + 留痕**：`confirm !== true` 一律 `OURA-CONFIRM-REQUIRED`；`confirm === true` 且总开关
 *     打开时才落 `ouraEnabled = true`，并返回一条 `DECISIONS.md` 可追加的裁定记录（`ADR-17`）。
 *
 * 出网只经 `network-guard.ts` 的 `request(..., {oura:true})`（白名单 + 计数 + 开关三重判定），
 * 本模块不 import obsidian、不直接调 `requestUrl`。
 */
import { OURA_PERSONAL_INFO_URL, type NetworkGuard } from "./network-guard";
import { t } from "../../core/i18n/index";

/** 卡片与 `ADR-05` 的延后编号：直连本体延后，开关可见但默认关。 */
export const OURA_OAUTH_DEFERRED = "DEFERRED-07" as const;
/** 二次确认文案（证据逐字引用）。 */
export const OURA_CONFIRM_TEXT =
  "开启 Oura 直连会把健康数据发往 api.ouraring.com；需要二次确认，并写入 DECISIONS.md 留痕。";

export type OuraDirectCode =
  | "OURA-NET-OFF"
  | "OURA-CONFIRM-REQUIRED"
  | "OURA-PROBE-FAILED"
  | "OURA-OK";

export interface OuraPrivacySettings {
  networkEnabled: boolean;
  ouraEnabled: boolean;
}

export interface OuraDirectDecision {
  readonly id: string;
  readonly at: string;
  readonly deferred: string;
  readonly text: string;
}

export interface OuraDirectResult {
  readonly ok: boolean;
  readonly code?: OuraDirectCode;
  readonly message: string;
  /** 本次调用真正出网次数（A4 判据：开关关闭时 = 0）。 */
  readonly requested: number;
  readonly settings: OuraPrivacySettings;
  /** 开关没被改动（A4：只提示、不改设置）。 */
  readonly settings_unchanged: boolean;
  readonly decision?: OuraDirectDecision;
}

function snapshot(settings: OuraPrivacySettings): OuraPrivacySettings {
  return { networkEnabled: settings.networkEnabled, ouraEnabled: settings.ouraEnabled };
}

function samePrivacy(left: OuraPrivacySettings, right: OuraPrivacySettings): boolean {
  return left.networkEnabled === right.networkEnabled && left.ouraEnabled === right.ouraEnabled;
}

/** 设置页/证据用的只读状态。 */
export function ouraDirectStatus(settings: OuraPrivacySettings): {
  readonly enabled: boolean;
  readonly deferred: string;
  readonly allowed: boolean;
  readonly reason: string;
} {
  if (settings.networkEnabled !== true) {
    return {
      enabled: false,
      deferred: OURA_OAUTH_DEFERRED,
      allowed: false,
      reason: "privacy.networkEnabled=false：总开关关闭，直连不可用（ST02）",
    };
  }
  if (settings.ouraEnabled !== true) {
    return {
      enabled: false,
      deferred: OURA_OAUTH_DEFERRED,
      allowed: false,
      reason: "privacy.ouraEnabled=false：直连默认关（DEFERRED-07），需二次确认开启",
    };
  }
  return { enabled: true, deferred: OURA_OAUTH_DEFERRED, allowed: true, reason: "直连已开启（用户确认过的状态）" };
}

function isoWithOffset(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string => String(Math.trunc(Math.abs(value))).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}${offset}`
  );
}

/** `DECISIONS.md` 的追加条目（ADR-17）；证据里逐字引用它证明「留痕」这条路径存在。 */
export function buildDecisionRecord(ms: number): OuraDirectDecision {
  const at = isoWithOffset(ms);
  return {
    id: "ADR-17",
    at,
    deferred: OURA_OAUTH_DEFERRED,
    text:
      t("features.life-os.c39bab0d", { v0: at }) +
      `- 裁定：直连默认关（${OURA_OAUTH_DEFERRED}）；用户只能经设置页「隐私 → Oura 健康数据」二次确认开启，` +
      `开启记录写本节；` +
      `\n- 出网边界：只走 \`api.ouraring.com\`（\`docs/privacy.md\` 白名单第 1 条）+ \`privacy.networkEnabled\` 总开关；` +
      `\n- 反悔点：关 \`privacy.ouraEnabled\` 或关总开关即零请求；\n` +
      `- 最坏后果：开启后 Oura 侧仍可能 401（无 token），此时提示重连、不写半截数据。\n`,
  };
}

export interface EnableOuraDirectInput {
  /** 生产 = `plugin.settings.privacy`（本函数直接改这两个布尔）。 */
  readonly settings: OuraPrivacySettings;
  /** 唯一出网通道；开关关闭时本函数**不调用**它。 */
  readonly guard: NetworkGuard;
  /** 二次确认；缺省/false → 拒绝开启（A4 的「只提示」分支也走这里）。 */
  readonly confirm?: boolean;
  /** 开启后是否立即探测 `personal_info`（默认 true；探测失败不回滚开关，只报提示）。 */
  readonly probe?: boolean;
  readonly now?: () => number;
}

/**
 * 开启直连。判据顺序：总开关 → 二次确认 → 落 `ouraEnabled` → （可选）探测。
 * 前两步任一否决都**不改设置、不出网**，返回 `settings_unchanged: true`。
 */
export async function enableOuraDirect(input: EnableOuraDirectInput): Promise<OuraDirectResult> {
  const before = snapshot(input.settings);
  const now = input.now ?? (() => Date.now());

  if (before.networkEnabled !== true) {
    // A4：断网/总开关关闭时点直连 → 只提示，不发请求、不改设置。
    return {
      ok: false,
      code: "OURA-NET-OFF",
      message: "网络已关闭/不可达（privacy.networkEnabled=false）；直连 Oura 未开启，未发请求。",
      requested: 0,
      settings: snapshot(input.settings),
      settings_unchanged: true,
    };
  }

  if (input.confirm !== true) {
    return {
      ok: false,
      code: "OURA-CONFIRM-REQUIRED",
      message: OURA_CONFIRM_TEXT,
      requested: 0,
      settings: snapshot(input.settings),
      settings_unchanged: true,
    };
  }

  input.settings.ouraEnabled = true;
  const decision = buildDecisionRecord(now());
  const requestedBefore = input.guard.stats.requested;

  if (input.probe === false) {
    return {
      ok: true,
      code: "OURA-OK",
      message: "Oura 直连已开启（需把 ADR-17 追加进 DECISIONS.md）",
      requested: 0,
      settings: snapshot(input.settings),
      settings_unchanged: samePrivacy(before, input.settings),
      decision,
    };
  }

  const probe = await input.guard.request(OURA_PERSONAL_INFO_URL, { oura: true });
  const requested = input.guard.stats.requested - requestedBefore;
  if (!probe.ok) {
    return {
      ok: false,
      code: "OURA-PROBE-FAILED",
      message: `直连已开启但探测失败（${probe.code}：${probe.message}）；未写任何日记数据`,
      requested,
      settings: snapshot(input.settings),
      settings_unchanged: samePrivacy(before, input.settings),
      decision,
    };
  }
  return {
    ok: true,
    code: "OURA-OK",
    message: `直连已开启，personal_info 探测返回 ${probe.status}`,
    requested,
    settings: snapshot(input.settings),
    settings_unchanged: samePrivacy(before, input.settings),
    decision,
  };
}

/** 关闭直连：只把一个布尔置回 `false`，不碰总开关、不出网。 */
export function disableOuraDirect(settings: OuraPrivacySettings): OuraDirectResult {
  settings.ouraEnabled = false;
  return {
    ok: true,
    message: "Oura 直连已关闭；导出文件导入不受影响",
    requested: 0,
    settings: snapshot(settings),
    settings_unchanged: true,
  };
}
