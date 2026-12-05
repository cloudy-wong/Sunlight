/**
 * P-69 · 链接缺失（F8/L4）：客户存在但**没有任何日记引用** → `last_contact: ""` + 状态「从未联系」，
 * 不参与超期排序、不报错、不写回文件。
 *
 * 卡面口径（目标 + A6 + 边界表第 6 行 + 失败模式②）：
 *  - 无引用 → `last_contact: ""`（C-01 §2：空 = 从未联系，不是 0 天）；
 *  - 状态文案「从未联系」；**不参与超期排序**（空值当 0 天会把从未联系排到最前）；
 *  - 任何输入都不报错（旧卡片缺字段、坏值都按「从未联系」兜底）；
 *  - 客户无 `cadence_days` → 读取时用默认 14，**不写回文件**（C-01 §5.3：默认值只在读取时补齐）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：日记链接数由视图从 `resolvedLinks` 统计后传入。
 */
import { CRM_DEFAULT_CADENCE_DAYS, clampCadenceDays } from "./client-schema";
import { t } from "../../core/i18n/index";

/** 状态码（证据字段；不是错误码——无链接不是错误）。 */
export const MISSING_LINK_STATE = "never-contacted" as const;
/** 列表文案（卡面逐字）。 */
export const MISSING_LINK_LABEL = t("features.crm.d28f1c3b");
/** 结构性保证：缺失链接**永不触发写回**。 */
export const MISSING_LINK_WRITE_BACK = false;

export type MissingLinkKind = typeof MISSING_LINK_STATE;

export interface MissingLinkInput {
  readonly path: string;
  /** 卡片上的 `last_contact`（`""` = 从未联系）。 */
  readonly last_contact: string;
  readonly last_contact_source?: "user" | "inferred";
  /** 该客户被日记链接的次数（`resolvedLinks` 里「日记 → 该客户」的条目数；0 = 链接缺失）。 */
  readonly journal_links: number;
}

export interface MissingLinkStatus {
  readonly path: string;
  /** true = 无日记引用（该客户从未被联系过，或引用已全部失效）。 */
  readonly missing_link: boolean;
  readonly kind: MissingLinkKind;
  /** 链接缺失时为 `""`（A6 期望值；不是 `0`、不是今天）；有引用时回显卡片上的值。 */
  readonly last_contact: string;
  readonly label: typeof MISSING_LINK_LABEL;
  /** 不参与「该联系谁」的超期排序（单列 never 分组）。 */
  readonly overdue_eligible: false;
  /** 排序键 `-Infinity`（降序时排最后，与 P-68 `contactSortKey` 同口径）。 */
  readonly sort_key: number;
  readonly journal_links: number;
  readonly write_back: false;
  /** 任何异常收敛到这里；正常为 null（A6「不报错」）。 */
  readonly error: string | null;
}

/** 是否有日记引用（链接数 > 0；非数/负数按 0）。 */
export function hasJournalLinks(journalLinks: number): boolean {
  return Number.isFinite(journalLinks) && journalLinks > 0;
}

/**
 * 缺失链接状态。`missing_link = journal_links === 0`，此时 `last_contact` 一律给 `""`；
 * 有引用时也把卡片上的值归一到字符串（坏值 → `""`，不抛异常）。
 */
export function missingLinkStatus(input: MissingLinkInput): MissingLinkStatus {
  const path = typeof input.path === "string" ? input.path : "";
  const rawLinks = Number.isFinite(input.journal_links) ? input.journal_links : 0;
  const journalLinks = rawLinks > 0 ? rawLinks : 0;
  try {
    const missing = journalLinks === 0;
    const lastContact = missing
      ? ""
      : typeof input.last_contact === "string"
        ? input.last_contact
        : "";
    return {
      path,
      missing_link: missing,
      kind: MISSING_LINK_STATE,
      last_contact: lastContact,
      label: MISSING_LINK_LABEL,
      overdue_eligible: false,
      sort_key: Number.NEGATIVE_INFINITY,
      journal_links: journalLinks,
      write_back: false,
      error: null,
    };
  } catch (error) {
    return {
      path,
      missing_link: true,
      kind: MISSING_LINK_STATE,
      last_contact: "",
      label: MISSING_LINK_LABEL,
      overdue_eligible: false,
      sort_key: Number.NEGATIVE_INFINITY,
      journal_links: 0,
      write_back: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** A6：新建/修复客户卡时「从未联系」的 patch（空串，不是今天；只在用户明确新建时用）。 */
export function missingLinkPatch(): { last_contact: "" } {
  return { last_contact: "" };
}

/* --------------------------- 缺 cadence 的默认值 ---------------- */

export interface EffectiveCadence {
  readonly value: number;
  /** true = 文件里没有 `cadence_days`，本次按默认 14 读取。 */
  readonly defaulted: boolean;
  /** 永远不写回（C-01 §5.3 / 边界表第 6 行）。 */
  readonly write_back: false;
  readonly source: "file" | "default";
  readonly raw: unknown;
  readonly issue_code: string | null;
}

/**
 * 边界表第 6 行：客户无 `cadence_days` → 用默认 14，**不写回文件**。
 * 有值但越界仍按 `clampCadenceDays` 钳位（读时钳位、原文不改）。
 */
export function effectiveCadence(raw: unknown): EffectiveCadence {
  const absent = raw === undefined || raw === null || raw === "";
  const clamp = clampCadenceDays(raw);
  return {
    value: clamp.value,
    defaulted: absent,
    write_back: false,
    source: absent ? "default" : "file",
    raw,
    issue_code: absent ? null : clamp.code,
  };
}

/** 默认 cadence（与 C-01 §2 同值；证据里直接引用）。 */
export const MISSING_LINK_DEFAULT_CADENCE = CRM_DEFAULT_CADENCE_DAYS;
