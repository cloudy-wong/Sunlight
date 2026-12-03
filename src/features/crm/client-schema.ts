/**
 * P-67 / C-01 §2 · `type: client` 的 CRM schema（v2）。
 *
 * 职责边界：
 *  - `normalizeClient(fm, path)` → `{fields, issues, unknown}`：5 个必备字段
 *    （`client_kind` / `last_contact` / `cadence_days` / `channel` / `order_ids`）+ 2 个 P-67 扩展字段
 *    （`last_contact_source` / `ignored_sources`）按 C-01 默认值补齐；坏值进 `issues`、**不抛异常**；
 *    未知字段（`my_tag`、`aliases` 之类）不进 `fields`、也不在这里删——`unknown` 原样带回，
 *    写回由 `rewriteFrontmatterText()`（migrate-crm.ts）按行替换，保证未知字段逐字保留（A1）。
 *  - 推断值与用户确认值分字段存储：`last_contact` 是值，`last_contact_source ∈ {user, inferred}`
 *    说明它从哪来；`user` 一旦置上，推断不得覆盖（A3 / D8-04）。
 *  - 纠错是**持久拉黑**：`ignored_sources` 记误报来源日记路径，推断时排除（A5）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：Node 单测与 Obsidian 渲染进程共用同一份实现。
 */
import { isValidLocalDate } from "../../core/query/evaluate";
import { daysBetween } from "../../core/time/dates";

/** `schemaVersion: 2`（C-01 §1.2）。 */
export const CRM_SCHEMA_VERSION = 2 as const;
export const CLIENT_TYPE = "client" as const;

/** 卡面 A1 的「5 个必备字段」（C-01 §2 client 行，逐字）。 */
export const CLIENT_REQUIRED_FIELDS = [
  "client_kind",
  "last_contact",
  "cadence_days",
  "channel",
  "order_ids",
] as const;
export type ClientRequiredField = (typeof CLIENT_REQUIRED_FIELDS)[number];
export const CLIENT_REQUIRED_FIELD_COUNT = CLIENT_REQUIRED_FIELDS.length;

/** 卡面「2 个扩展字段」：`last_contact_source` 区分推断/用户，`ignored_sources` 是持久拉黑。 */
export const CLIENT_EXTENSION_FIELDS = ["last_contact_source", "ignored_sources"] as const;
export type ClientExtensionField = (typeof CLIENT_EXTENSION_FIELDS)[number];

/** 全部受管字段（写回白名单：patch 只允许出现这些键）。 */
export const CLIENT_FIELDS = [...CLIENT_REQUIRED_FIELDS, ...CLIENT_EXTENSION_FIELDS] as const;
export type ClientField = (typeof CLIENT_FIELDS)[number];

/** C-01 §2：client.client_kind 三值。 */
export const CLIENT_KIND_VALUES = ["person", "customer", "supplier"] as const;
export type ClientKind = (typeof CLIENT_KIND_VALUES)[number];

/** A1：`last_contact_source ∈ {user, inferred}`。 */
export const LAST_CONTACT_SOURCE_VALUES = ["user", "inferred"] as const;
export type LastContactSource = (typeof LAST_CONTACT_SOURCE_VALUES)[number];

/** C-01 §2：`cadence_days` 默认 14、值域 1…365；0 钳到 1 并记 `E-CRM-CADENCE`。 */
export const CRM_DEFAULT_CADENCE_DAYS = 14;
export const CRM_MIN_CADENCE_DAYS = 1;
export const CRM_MAX_CADENCE_DAYS = 365;

/** 归一后的 7 个字段。 */
export interface ClientFields {
  client_kind: string;
  last_contact: string;
  cadence_days: number;
  channel: string;
  order_ids: string[];
  last_contact_source: LastContactSource;
  ignored_sources: string[];
}

/** C-01 §2 默认值（只在读取时补齐，不落盘；C-01 §5.3）。 */
export const CLIENT_DEFAULTS: Readonly<ClientFields> = Object.freeze({
  client_kind: "person",
  last_contact: "",
  cadence_days: CRM_DEFAULT_CADENCE_DAYS,
  channel: "",
  order_ids: [] as string[],
  last_contact_source: "inferred" as LastContactSource,
  ignored_sources: [] as string[],
});

/**
 * 问题码。`E-CRM-NAME` / `E-CRM-CADENCE` 是卡面边界表逐字给的；
 * 其余是同一套校验里必须区分出来的分支（不新增语义，只给「类型不符 / 枚举外 / 日期非法」各自一个可定位的码）。
 */
export type CrmIssueCode =
  | "E-CRM-NAME"
  | "E-CRM-CADENCE"
  | "E-CRM-FIELD-TYPE"
  | "E-CRM-DATE"
  | "E-CRM-KIND"
  | "E-CRM-SOURCE"
  | "E-CRM-FM";

export interface CrmIssue {
  readonly code: CrmIssueCode;
  readonly field: ClientField | "name";
  readonly path: string;
  readonly raw: unknown;
  readonly message: string;
}

export interface NormalizedClient {
  readonly fields: ClientFields;
  /** C-01 之外的字段（`my_tag` / `aliases` …），写回时逐字保留。 */
  readonly unknown: Record<string, unknown>;
  readonly issues: CrmIssue[];
}

/** 只接受普通对象（排除 null / 数组 / 标量）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isClientField(key: string): key is ClientField {
  return (CLIENT_FIELDS as readonly string[]).includes(key);
}

/* ------------------------------- 客户名 / 链接 ---------------- */

/** 路径非法字符（C-01：`[[客户 A/B]]` 里的 `/` 合法，`\ : * ? " < > |` 与控制字符不合法）。 */
const ILLEGAL_PATH_CHARS = /[\\:*?"<>|\u0000-\u001f]/;
const MAX_CLIENT_NAME_LENGTH = 128;

export interface ParsedClientLink {
  readonly ok: boolean;
  /** 去掉 `[[ ]]`、`|显示名`、`#标题` 之后的链接目标名。 */
  readonly name: string;
  readonly code: CrmIssueCode | null;
  readonly reason: string;
}

/**
 * 解析 `[[客户名]]`（边界表第 1 行）：允许空格与 `/`，拒绝路径非法字符。
 * 解析失败不抛异常，只回 `E-CRM-NAME` + 原因（调用方决定是否标红）。
 */
export function parseClientLink(linkText: unknown): ParsedClientLink {
  let text = typeof linkText === "string" ? linkText.trim() : "";
  if (text.startsWith("[[") && text.endsWith("]]")) {
    text = text.slice(2, -2);
  }
  // `[[客户 A|客户 A（华东）]]`、`[[客户 A#备注]]`
  const pipe = text.indexOf("|");
  if (pipe >= 0) {
    text = text.slice(0, pipe);
  }
  const hash = text.indexOf("#");
  if (hash >= 0) {
    text = text.slice(0, hash);
  }
  text = text.trim();
  if (text === "") {
    return { ok: false, name: "", code: "E-CRM-NAME", reason: "空链接：无法定位客户" };
  }
  if (text.length > MAX_CLIENT_NAME_LENGTH) {
    return { ok: false, name: text, code: "E-CRM-NAME", reason: `客户名超过 ${MAX_CLIENT_NAME_LENGTH} 字符` };
  }
  if (ILLEGAL_PATH_CHARS.test(text)) {
    return { ok: false, name: text, code: "E-CRM-NAME", reason: '客户名含路径非法字符（\\ : * ? " < > | 或控制字符）' };
  }
  const segments = text.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { ok: false, name: text, code: "E-CRM-NAME", reason: "客户名含空路径段或 `..` 穿越" };
  }
  return { ok: true, name: text, code: null, reason: "合法（空格与 `/` 均可，由索引层按 C-01 §1.5 解析）" };
}

/* ------------------------------- cadence ---------------------- */

export interface CadenceClamp {
  readonly value: number;
  readonly clamped: boolean;
  readonly code: CrmIssueCode | null;
}

/**
 * `cadence_days` 钳位：缺失/非数 → 默认 14；`0`（或负数）→ 1；`>365` → 365。
 * 卡面边界表第 4 行：`cadence_days: 0` 钳到 1 并记 `E-CRM-CADENCE`。
 */
export function clampCadenceDays(raw: unknown, fallback = CRM_DEFAULT_CADENCE_DAYS): CadenceClamp {
  if (raw === undefined || raw === null || raw === "") {
    return { value: fallback, clamped: false, code: null };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { value: fallback, clamped: true, code: "E-CRM-FIELD-TYPE" };
  }
  const rounded = Math.round(raw);
  if (rounded < CRM_MIN_CADENCE_DAYS) {
    return { value: CRM_MIN_CADENCE_DAYS, clamped: true, code: "E-CRM-CADENCE" };
  }
  if (rounded > CRM_MAX_CADENCE_DAYS) {
    return { value: CRM_MAX_CADENCE_DAYS, clamped: true, code: "E-CRM-CADENCE" };
  }
  if (rounded !== raw) {
    return { value: rounded, clamped: true, code: "E-CRM-CADENCE" };
  }
  return { value: rounded, clamped: false, code: null };
}

/* ------------------------------- 归一 ------------------------- */

function stringArray(raw: unknown, field: ClientField, path: string, issues: CrmIssue[]): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    issues.push({
      code: "E-CRM-FIELD-TYPE",
      field,
      path,
      raw,
      message: `${field} 期望 string[]，收到 ${typeof raw}：按空数组处理`,
    });
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      issues.push({
        code: "E-CRM-FIELD-TYPE",
        field,
        path,
        raw: item,
        message: `${field} 的第 ${out.length + 1} 项不是字符串：丢弃该项（原文不改写）`,
      });
      continue;
    }
    const value = item.trim();
    if (value === "" || seen.has(value)) {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * 归一 `type: client` 的 frontmatter。
 * 不变式：对任意输入都不抛异常；`issues[i].field` 能定位坏字段；未定义字段原样进 `unknown`。
 */
export function normalizeClient(frontmatter: unknown, path = ""): NormalizedClient {
  const issues: CrmIssue[] = [];
  if (frontmatter === null || (frontmatter !== undefined && !isPlainRecord(frontmatter))) {
    issues.push({
      code: "E-CRM-FM",
      field: "client_kind",
      path,
      raw: frontmatter,
      message: "frontmatter 不可解析/不是对象：按 7 字段默认值显示，不抛异常",
    });
  }
  const fm = isPlainRecord(frontmatter) ? frontmatter : {};

  // client_kind：缺失 → person；枚举外值保留原文并记 issue（不丢卡）。
  let clientKind: string = CLIENT_DEFAULTS.client_kind;
  const rawKind = fm["client_kind"];
  if (rawKind !== undefined && rawKind !== null) {
    if (typeof rawKind !== "string") {
      issues.push({
        code: "E-CRM-FIELD-TYPE",
        field: "client_kind",
        path,
        raw: rawKind,
        message: `client_kind 期望 string，收到 ${typeof rawKind}：按 person 处理`,
      });
    } else {
      clientKind = rawKind;
      if (!(CLIENT_KIND_VALUES as readonly string[]).includes(rawKind)) {
        issues.push({
          code: "E-CRM-KIND",
          field: "client_kind",
          path,
          raw: rawKind,
          message: `client_kind 枚举外（${CLIENT_KIND_VALUES.join("/")}）：原值保留，按 person 参与筛选`,
        });
      }
    }
  }

  // last_contact："" = 从未联系（边界表第 6 行）；非空必须是严格本地日期。
  let lastContact: string = CLIENT_DEFAULTS.last_contact;
  const rawLastContact = fm["last_contact"];
  if (rawLastContact !== undefined && rawLastContact !== null) {
    if (typeof rawLastContact !== "string") {
      issues.push({
        code: "E-CRM-FIELD-TYPE",
        field: "last_contact",
        path,
        raw: rawLastContact,
        message: `last_contact 期望 string（YYYY-MM-DD），收到 ${typeof rawLastContact}：按空（从未联系）处理`,
      });
    } else {
      lastContact = rawLastContact;
      if (rawLastContact !== "" && !isValidLocalDate(rawLastContact)) {
        issues.push({
          code: "E-CRM-DATE",
          field: "last_contact",
          path,
          raw: rawLastContact,
          message: "last_contact 不是合法 YYYY-MM-DD：保留原文、不参与「该联系」计算（C-07 T-01）",
        });
      }
    }
  }

  const cadence = clampCadenceDays(fm["cadence_days"]);
  if (cadence.code !== null) {
    issues.push({
      code: cadence.code,
      field: "cadence_days",
      path,
      raw: fm["cadence_days"],
      message:
        cadence.code === "E-CRM-CADENCE"
          ? `cadence_days 越界（合法 1…365）：钳到 ${cadence.value}（原文不改写）`
          : `cadence_days 期望 number，收到 ${typeof fm["cadence_days"]}：按默认 ${cadence.value} 处理`,
    });
  }

  // channel：单行文本，≤32 码元。
  let channel: string = CLIENT_DEFAULTS.channel;
  const rawChannel = fm["channel"];
  if (rawChannel !== undefined && rawChannel !== null) {
    if (typeof rawChannel !== "string") {
      issues.push({
        code: "E-CRM-FIELD-TYPE",
        field: "channel",
        path,
        raw: rawChannel,
        message: `channel 期望 string，收到 ${typeof rawChannel}：按空处理`,
      });
    } else {
      channel = rawChannel;
      if (channel.length > 32) {
        issues.push({
          code: "E-CRM-FIELD-TYPE",
          field: "channel",
          path,
          raw: rawChannel,
          message: "channel 超过 32 码元：原值保留，仅截断展示",
        });
      }
    }
  }

  // last_contact_source：A1 只允许 user / inferred；缺失 = inferred。
  let lastContactSource: LastContactSource = CLIENT_DEFAULTS.last_contact_source;
  const rawSource = fm["last_contact_source"];
  if (rawSource !== undefined && rawSource !== null) {
    if (typeof rawSource === "string" && (LAST_CONTACT_SOURCE_VALUES as readonly string[]).includes(rawSource)) {
      lastContactSource = rawSource as LastContactSource;
    } else {
      issues.push({
        code: "E-CRM-SOURCE",
        field: "last_contact_source",
        path,
        raw: rawSource,
        message: "last_contact_source 只允许 user/inferred：按 inferred 处理（推断值可被重算）",
      });
    }
  }

  const fields: ClientFields = {
    client_kind: clientKind,
    last_contact: lastContact,
    cadence_days: cadence.value,
    channel,
    order_ids: stringArray(fm["order_ids"], "order_ids", path, issues),
    last_contact_source: lastContactSource,
    ignored_sources: stringArray(fm["ignored_sources"], "ignored_sources", path, issues),
  };

  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (key === "type" || key === "schemaVersion" || isClientField(key)) {
      continue;
    }
    unknown[key] = value;
  }
  return { fields, unknown, issues };
}

/** 别名（边界表第 2 行：同一客户有两个别名笔记 → 以 `aliases` 合并推断，别名不重复建卡）。 */
export function clientAliases(frontmatter: unknown): string[] {
  if (!isPlainRecord(frontmatter)) {
    return [];
  }
  const raw = frontmatter["aliases"];
  if (typeof raw === "string") {
    return raw === "" ? [] : [raw];
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "" && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out;
}

/* ------------------------------- 写回 ------------------------- */

/** 写回 patch：只取本次真正要改的键（未知字段永远不会出现在 patch 里）。 */
export function clientWritePatch(patch: Partial<ClientFields>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of CLIENT_FIELDS) {
    const value = patch[field];
    if (value !== undefined) {
      out[field] = value;
    }
  }
  return out;
}

/** 新建一篇 client 笔记的 7 字段（`type` / `schemaVersion` 之外不写任何键）。 */
export function emptyClientFrontmatter(): Record<string, unknown> {
  return {
    type: CLIENT_TYPE,
    schemaVersion: CRM_SCHEMA_VERSION,
    ...CLIENT_DEFAULTS,
  };
}

export function isClientFrontmatter(frontmatter: unknown): frontmatter is Record<string, unknown> {
  return isPlainRecord(frontmatter) && frontmatter["type"] === CLIENT_TYPE;
}

/* ------------------------------- 状态 / 动作 ------------------ */

export type ContactStateKind = "never" | "future" | "dated";

export interface ContactState {
  readonly state: ContactStateKind;
  readonly last_contact: string;
  /** `今天 − last_contact` 的天数；从未联系 / 非法日期 → null。 */
  readonly days_since: number | null;
}

/**
 * 联系状态（边界表第 5、6 行）：
 *  - `""` → `never`，列表显示「从未联系」；
 *  - 未来日期 → `future`，保留但不参与「该联系」计算；
 *  - 其余 → `dated` + 距今天数。
 */
export function contactState(fields: Pick<ClientFields, "last_contact">, today: string): ContactState {
  const last = fields.last_contact;
  if (last === "") {
    return { state: "never", last_contact: "", days_since: null };
  }
  if (!isValidLocalDate(today) || !isValidLocalDate(last)) {
    return { state: "dated", last_contact: last, days_since: null };
  }
  const days = daysBetween(last, today);
  return { state: days < 0 ? "future" : "dated", last_contact: last, days_since: days };
}

/** 列表文案：空 = 「从未联系」（C-01 §1.4 的「已知为空」在客户卡里就是从未联系）。 */
export function contactLabel(state: ContactState): string {
  if (state.state === "never") {
    return "从未联系";
  }
  return state.last_contact;
}

/**
 * 「该联系谁」的排序键（P-68 用）：按超期天数降序。
 * 从未联系没有日期，给 `-Infinity` → 降序时排最后（边界表第 6 行「不排序到最前」）。
 */
export function contactSortKey(state: ContactState): number {
  return state.days_since === null ? Number.NEGATIVE_INFINITY : state.days_since;
}

export interface UserLastContactResult {
  readonly ok: boolean;
  readonly code: CrmIssueCode | null;
  readonly patch: Record<string, unknown>;
  readonly fields: ClientFields | null;
}

/**
 * 用户手改上次联系（A3）：`last_contact` 与 `last_contact_source: user` **同一笔**写回，
 * 之后推断只看 source 就不再覆盖（D8-04 失败模式②）。
 */
export function setUserLastContact(fields: ClientFields, date: string): UserLastContactResult {
  if (!isValidLocalDate(date)) {
    return { ok: false, code: "E-CRM-DATE", patch: {}, fields: null };
  }
  return {
    ok: true,
    code: null,
    patch: { last_contact: date, last_contact_source: "user" },
    fields: { ...fields, last_contact: date, last_contact_source: "user" },
  };
}

export interface IgnoreSourceResult {
  readonly patch: Record<string, unknown>;
  readonly fields: ClientFields;
  readonly added: boolean;
}

/**
 * 「不是联系」纠错（A5）：把来源日记路径追加进 `ignored_sources`（去重、保序）。
 * 持久拉黑而不是一次性改日期，否则下次推断又回来（卡面「误报与纠错」）。
 */
export function addIgnoredSource(fields: ClientFields, sourcePath: string): IgnoreSourceResult {
  const source = sourcePath.trim();
  const existing = fields.ignored_sources;
  if (source === "" || existing.includes(source)) {
    return { patch: {}, fields, added: false };
  }
  const ignored = [...existing, source];
  return {
    patch: { ignored_sources: ignored },
    fields: { ...fields, ignored_sources: ignored },
    added: true,
  };
}
