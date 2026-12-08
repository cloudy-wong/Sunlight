/**
 * completeness B2 · 账本自动分类（`C-03` §1 匹配顺序固定）。
 *
 * 顺序：`merchant` 精确（trim、ASCII 不区分大小写）→ `keyword` 包含 → `amountRanges`
 * （`min <= amount <= max`，端点含；`max: null` = 无上限）→ `defaultCategory`。
 * `rules`/`amountRanges` 内先命中先得；空 `match` 的规则不参与匹配。
 *
 * 纯函数、零 I/O、零 `obsidian` import；规则/区间的类型来自设置契约（`core/settings/schema`）。
 */
import type { LedgerAmountRange, LedgerRule } from "../../core/settings/schema";

export type LedgerClassifyRule = LedgerRule;
export type LedgerClassifyRange = LedgerAmountRange;

export type LedgerMatchedBy = "merchant" | "keyword" | "range" | "default";

export interface ClassifyLedgerInput {
  /** 商户/对方（逐笔账本的 `merchant`）。 */
  merchant: string;
  amount: number;
  rules: readonly LedgerRule[];
  amountRanges: readonly LedgerAmountRange[];
  defaultCategory: string;
}

export interface LedgerClassification {
  category: string;
  matchedBy: LedgerMatchedBy;
}

/** 只折叠 ASCII 字母（需求口径：`ASCII 不区分大小写`；不碰中文/全角）。 */
export function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function ruleIsMerchant(rule: LedgerRule): boolean {
  return rule.kind === "merchant" && rule.match.trim().length > 0;
}

function ruleIsKeyword(rule: LedgerRule): boolean {
  return rule.kind === "keyword" && rule.match.trim().length > 0;
}

export function classifyLedger(input: ClassifyLedgerInput): LedgerClassification {
  const merchant = typeof input.merchant === "string" ? input.merchant.trim() : "";
  const merchantKey = asciiLower(merchant);

  if (merchantKey.length > 0) {
    for (const rule of input.rules) {
      if (!ruleIsMerchant(rule)) {
        continue;
      }
      if (asciiLower(rule.match.trim()) === merchantKey) {
        return { category: rule.category, matchedBy: "merchant" };
      }
    }
    for (const rule of input.rules) {
      if (!ruleIsKeyword(rule)) {
        continue;
      }
      if (merchant.includes(rule.match.trim())) {
        return { category: rule.category, matchedBy: "keyword" };
      }
    }
  }

  if (Number.isFinite(input.amount)) {
    for (const range of input.amountRanges) {
      const min = range.min;
      const max = range.max;
      const minOk = typeof min === "number" && Number.isFinite(min) && input.amount >= min;
      const maxOk = max === null || (typeof max === "number" && Number.isFinite(max) && input.amount <= max);
      if (minOk && maxOk) {
        return { category: range.category, matchedBy: "range" };
      }
    }
  }

  return { category: input.defaultCategory, matchedBy: "default" };
}
