import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-67 · CRM 卡片 v1 → v2 迁移（`schemaVersion: 1` → `2`）。
 *
 * 卡面四行映射（只在迁移函数内出现，不污染读取路径）：
 *   `lastContact` → `last_contact`
 *   `freq`        → `cadence_days`（缺失/非数 → 默认 14；0 → 钳 1 并记 `E-CRM-CADENCE`；>365 → 365）
 *   `schemaVersion` 1 → 2
 *   其余键（`my_tag` …）**逐字保留**。
 *
 * 纪律：
 *  - **幂等**：已是 v2 且没有 v1 旧键 → `changed=false`、`patch={}`、`rewriteFrontmatterText` 原样返回
 *    （A4：第二次 `migrated=0`，文件字节不变）。判据是 `!==` 而不是 `>=`（失败模式③）。
 *  - **字节稳定**：写回是**按行**替换/删除目标键，`my_tag: v` 这类未知行一个字符都不动。
 *  - `schemaVersion > 2` 视为未来版本（C-01 §5.3 / N-01）：只读，不迁、不删。
 *  - 纯函数、零 I/O；写盘由调用方（单测 / 证据脚本 / Obsidian 侧）执行。
 */
import {
  CLIENT_DEFAULTS,
  CLIENT_TYPE,
  CRM_SCHEMA_VERSION,
  clampCadenceDays,
  isPlainRecord,
} from "./client-schema";

/** v1 两个旧键（迁移后从文件里删除）。 */
export const CRM_V1_KEYS = ["lastContact", "freq"] as const;
export type CrmV1Key = (typeof CRM_V1_KEYS)[number];

export type CrmMigrateCode =
  | "MIGRATED"
  | "ALREADY_V2"
  | "FUTURE_SCHEMA"
  | "FM_PARSE_ERROR"
  | "CADENCE_DEFAULTED"
  | "CADENCE_CLAMPED"
  | "LAST_CONTACT_TYPE";

export interface CrmMigrationValues {
  last_contact?: string;
  cadence_days?: number;
  schemaVersion?: number;
}

export interface CrmMigrationResult {
  patch: Record<string, unknown>;
  remove: string[];
  changed: boolean;
  codes: CrmMigrateCode[];
  values: CrmMigrationValues;
  messages: string[];
}

/** YAML 标量最简序列化（只服务本卡写回的 7 个字段，不追求通用）。 */
export function formatYamlScalar(value: unknown): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? stringifyUnknown(value) : "0";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatYamlScalar(item)).join(", ")}]`;
  }
  if (value === null || value === undefined) {
    return '""';
  }
  const text = stringifyUnknown(value);
  if (text === "") {
    return '""';
  }
  if (/^[A-Za-z0-9_\-./]+$/.test(text)) {
    return text;
  }
  return JSON.stringify(text);
}

/** 迁移一篇 v1 client frontmatter。对任意输入都不抛异常。 */
export function migrateCrmClient(frontmatter: unknown): CrmMigrationResult {
  const messages: string[] = [];
  if (!isPlainRecord(frontmatter)) {
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["FM_PARSE_ERROR"],
      values: {},
      messages: ["frontmatter 不可解析/不是对象 → FM_PARSE_ERROR，跳过迁移"],
    };
  }

  const rawVersion = frontmatter["schemaVersion"];
  if (typeof rawVersion === "number" && Number.isFinite(rawVersion) && rawVersion > CRM_SCHEMA_VERSION) {
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["FUTURE_SCHEMA"],
      values: { schemaVersion: rawVersion },
      messages: [`schemaVersion=${rawVersion} 是未来版本 → 只读，不迁移（N-01）`],
    };
  }

  const presentV1 = CRM_V1_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(frontmatter, key));
  const isV2 = rawVersion === CRM_SCHEMA_VERSION;
  if (isV2 && presentV1.length === 0) {
    return {
      patch: {},
      remove: [],
      changed: false,
      codes: ["ALREADY_V2"],
      values: { schemaVersion: CRM_SCHEMA_VERSION },
      messages: ["已是 v2 且无 v1 旧键 → changed=false（第二次迁移必须零写盘）"],
    };
  }

  const patch: Record<string, unknown> = {};
  const remove: string[] = [];
  const codes: CrmMigrateCode[] = [];
  const values: CrmMigrationValues = { schemaVersion: CRM_SCHEMA_VERSION };

  if (frontmatter["type"] === undefined) {
    patch["type"] = CLIENT_TYPE;
  }

  const rawLastContact = frontmatter["lastContact"];
  if (rawLastContact !== undefined) {
    if (typeof rawLastContact === "string") {
      patch["last_contact"] = rawLastContact;
      values.last_contact = rawLastContact;
    } else if (rawLastContact === null) {
      patch["last_contact"] = "";
      values.last_contact = "";
    } else {
      codes.push("LAST_CONTACT_TYPE");
      messages.push(`lastContact 不是字符串（${typeof rawLastContact}）→ 按字符串迁移`);
      patch["last_contact"] = stringifyUnknown(rawLastContact);
      values.last_contact = stringifyUnknown(rawLastContact);
    }
    remove.push("lastContact");
  }

  // `freq` → cadence_days：缺失也要落默认 14（A4「cadence_days 默认 14」）。
  const rawFreq = frontmatter["freq"];
  if (rawFreq === undefined) {
    patch["cadence_days"] = CLIENT_DEFAULTS.cadence_days;
    values.cadence_days = CLIENT_DEFAULTS.cadence_days;
    codes.push("CADENCE_DEFAULTED");
    messages.push(`freq 缺失 → cadence_days 默认 ${CLIENT_DEFAULTS.cadence_days}`);
  } else {
    const clamp = clampCadenceDays(rawFreq);
    patch["cadence_days"] = clamp.value;
    values.cadence_days = clamp.value;
    if (clamp.code === "E-CRM-CADENCE") {
      codes.push("CADENCE_CLAMPED");
      messages.push(`freq=${stringifyUnknown(rawFreq)} 越界 → 钳到 ${clamp.value}（E-CRM-CADENCE）`);
    } else if (clamp.code !== null) {
      codes.push("CADENCE_DEFAULTED");
      messages.push(`freq=${stringifyUnknown(rawFreq)} 非数字 → 默认 ${clamp.value}`);
    }
    remove.push("freq");
  }

  patch["schemaVersion"] = CRM_SCHEMA_VERSION;
  const changed = remove.length > 0 || Object.keys(patch).length > 0 || rawVersion !== CRM_SCHEMA_VERSION;
  codes.unshift(changed ? "MIGRATED" : "ALREADY_V2");
  if (changed) {
    messages.push(`v1→v2：写 ${Object.keys(patch).join("/")}，删 ${remove.join("/") || "无"}`);
  }
  return { patch, remove, changed, codes, values, messages };
}

export interface RewriteResult {
  text: string;
  changed: boolean;
  removed: string[];
  replaced: string[];
  inserted: string[];
}

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_-]+):(\s*)(.*)$/;

/**
 * 按行重写 frontmatter：只动 `patch` / `remove` 里的键，其余行逐字保留（A4「除目标键外字节不变」）。
 * 未匹配到 frontmatter 时原样返回（不新建、不抛异常）。
 */
export function rewriteFrontmatterText(
  text: string,
  patch: Record<string, unknown>,
  remove: readonly string[],
): RewriteResult {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const noop: RewriteResult = { text, changed: false, removed: [], replaced: [], inserted: [] };
  if (lines.length === 0 || (lines[0] ?? "").trim() !== "---") {
    return noop;
  }
  let closeIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "").trim() === "---") {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex < 0) {
    return noop;
  }

  const removeSet = new Set(remove);
  const patchKeys = Object.keys(patch);
  const patchSet = new Set(patchKeys);
  const consumed = new Set<string>();
  const removed: string[] = [];
  const replaced: string[] = [];
  const head: string[] = [lines[0] ?? "---"];
  for (let index = 1; index < closeIndex; index += 1) {
    const line = lines[index] ?? "";
    const match = FRONTMATTER_KEY_RE.exec(line);
    if (match === null) {
      head.push(line);
      continue;
    }
    const key = match[1] ?? "";
    if (removeSet.has(key)) {
      removed.push(key);
      continue;
    }
    if (patchSet.has(key)) {
      const value = patch[key];
      head.push(`${key}: ${formatYamlScalar(value)}`);
      consumed.add(key);
      replaced.push(key);
      continue;
    }
    head.push(line);
  }
  const inserted: string[] = [];
  for (const key of patchKeys) {
    if (consumed.has(key)) {
      continue;
    }
    head.push(`${key}: ${formatYamlScalar(patch[key])}`);
    inserted.push(key);
  }
  head.push(lines[closeIndex] ?? "---");
  const tail = lines.slice(closeIndex + 1);
  let out = [...head, ...tail].join(newline);
  if (hadTrailingNewline) {
    out += newline;
  }
  const changed = removed.length > 0 || replaced.length > 0 || inserted.length > 0;
  return { text: changed ? out : text, changed, removed, replaced, inserted };
}
