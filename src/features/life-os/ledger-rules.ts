/**
 * completeness B2 · 设置页「账本分类规则」textarea 的解析/序列化（纯函数）。
 *
 * 行格式（一行一条，空行与 `#` 注释忽略）：
 *   merchant|星巴克=餐饮      —— 商户精确匹配
 *   keyword|咖啡=餐饮         —— 商户包含关键词
 *   range|0-20=小额           —— 金额区间，端点都含；`20-` 的 max 为空 = 无上限
 *
 * 解析是容错的：格式错误只记 `issues`（1 起行号）并跳过该行，不抛异常。
 * 序列化按数组顺序输出（规则在前、区间在后），保证 `parse(serialize(x))` 往返相等。
 */
import type { LedgerAmountRange, LedgerRule } from "../../core/settings/schema";
import { roundHalfUp } from "./schema";

export interface LedgerRuleIssue {
  /** 1 起行号（便于设置页提示）。 */
  line: number;
  text: string;
  reason: string;
}

export interface ParsedLedgerRules {
  rules: LedgerRule[];
  amountRanges: LedgerAmountRange[];
  issues: LedgerRuleIssue[];
}

const RANGE_RE = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)?$/;
const MATCH_MAX_CODE_UNITS = 32;
const CATEGORY_MAX_CODE_UNITS = 32;

function formatNumber(value: number): string {
  return String(roundHalfUp(value, 2));
}

/** 解析 textarea 文本；`issues` 非空时调用方应保留旧设置、不落盘。 */
export function parseLedgerRulesText(text: string): ParsedLedgerRules {
  const rules: LedgerRule[] = [];
  const amountRanges: LedgerAmountRange[] = [];
  const issues: LedgerRuleIssue[] = [];

  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = (lines[index] ?? "").trim();
    const line = index + 1;
    if (raw.length === 0 || raw.startsWith("#")) {
      continue;
    }
    const issue = (reason: string): void => {
      issues.push({ line, text: raw, reason });
    };

    const eq = raw.indexOf("=");
    if (eq <= 0 || eq === raw.length - 1) {
      issue("缺少 `=` 或分类为空");
      continue;
    }
    const left = raw.slice(0, eq).trim();
    const category = raw.slice(eq + 1).trim();
    if (category.length === 0 || category.length > CATEGORY_MAX_CODE_UNITS) {
      issue(`分类必须是 1…${CATEGORY_MAX_CODE_UNITS} 码元`);
      continue;
    }

    const pipe = left.indexOf("|");
    if (pipe <= 0 || pipe === left.length - 1) {
      issue("缺少 `kind|` 前缀");
      continue;
    }
    const kind = left.slice(0, pipe).trim();
    const match = left.slice(pipe + 1).trim();

    if (kind === "range") {
      const matchResult = RANGE_RE.exec(match);
      if (matchResult === null) {
        issue("金额区间必须是 `min-max`（max 可空，如 `0-20` / `20-`）");
        continue;
      }
      const min = roundHalfUp(Number(matchResult[1]), 2);
      const maxText = matchResult[2];
      const max = maxText === undefined ? null : roundHalfUp(Number(maxText), 2);
      if (max !== null && max < min) {
        issue("金额区间上限小于下限");
        continue;
      }
      amountRanges.push({ min, max, category });
      continue;
    }

    if (kind === "merchant" || kind === "keyword") {
      if (match.length === 0 || match.length > MATCH_MAX_CODE_UNITS) {
        issue(`匹配文本必须是 1…${MATCH_MAX_CODE_UNITS} 码元`);
        continue;
      }
      rules.push({ kind, match, category });
      continue;
    }

    issue("未知类型（只支持 merchant / keyword / range）");
  }

  return { rules, amountRanges, issues };
}

/** 序列化为 textarea 文本；空规则返回空串。 */
export function serializeLedgerRules(
  rules: readonly LedgerRule[],
  amountRanges: readonly LedgerAmountRange[],
): string {
  const lines: string[] = [];
  for (const rule of rules) {
    lines.push(`${rule.kind}|${rule.match}=${rule.category}`);
  }
  for (const range of amountRanges) {
    const max = range.max === null ? "" : formatNumber(range.max);
    lines.push(`range|${formatNumber(range.min)}-${max}=${range.category}`);
  }
  return lines.join("\n");
}
