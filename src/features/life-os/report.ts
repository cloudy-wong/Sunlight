import { stringifyUnknown } from "../../core/util/stringify";
/**
 * completeness B3 · 月报（收入 / 支出 / 结余 / 分类超支）。
 *
 * 纯函数、零 I/O、零 `obsidian` import；数据由调用方从 frontmatter 读出后传入。
 *
 * 口径（用户 2026-12-07 授权 + `C-01` §2/§5.7）：
 *  - 只统计 `CNY`；`USD`/`EUR` 记入 `excludedCurrencies`（不换算、不跨币种相加），金额单位「分」；
 *  - `direction: in` 计收入；`out` 或缺失（C-01 默认 `out`）计支出；其它非法值跳过；
 *  - 缺 `currency` 按读取默认 `CNY`（`C-01` §5 第 3 条：默认值只在读取时补齐）；
 *  - 按 `date` 的 `YYYY-MM` 过滤；`Ledger/budgets/**` 的预算笔记不参与收支；
 *  - 分类空串归 `未分类`；金额一律先转「分」整数再聚合，避免 `0.1+0.2` 浮点误差；
 *  - `over = budgetCents !== null && cents > budgetCents`；分类预算只认同月、CNY 的 `limit`。
 */
import { amountToCents } from "./schema";
import { BUDGET_MONTH_RE } from "./budget";

/** 分类字段空串时归入的固定桶（与 `settings.ledger.defaultCategory` 默认值一致）。 */
export const UNCATEGORIZED_CATEGORY = "未分类";
/** 预算笔记目录前缀（`C-01` §5.7）；该目录下的记录不参与收支。 */
export const BUDGET_PATH_PREFIX = "Ledger/budgets/";

/** 月报输入记录：只要 frontmatter 里与账目相关的键。 */
export interface ReportRecord {
  path?: string;
  date?: string | null;
  amount?: unknown;
  currency?: unknown;
  direction?: unknown;
  category?: unknown;
}

/** 月报输入预算：`budget.ts` 写出的 `{period, category, limit, currency}`。 */
export interface ReportBudget {
  period?: unknown;
  category?: unknown;
  limit?: unknown;
  currency?: unknown;
}

export interface MonthlyReportInput {
  records: readonly ReportRecord[];
  budgets: readonly ReportBudget[];
  /** `YYYY-MM`。 */
  month: string;
}

export interface CategoryReport {
  readonly category: string;
  readonly cents: number;
  /** 同月同分类的 CNY 预算（分）；无预算 / 非 CNY 预算 → `null`。 */
  readonly budgetCents: number | null;
  readonly over: boolean;
}

export interface MonthlyReport {
  readonly incomeCents: number;
  readonly expenseCents: number;
  readonly netCents: number;
  readonly byCategory: CategoryReport[];
  /** 币种 → 被排除金额（分）；按出现顺序。 */
  readonly excludedCurrencies: Record<string, number>;
  /** 有支出但没有同月 CNY 分类预算的分类（按 `byCategory` 顺序）。 */
  readonly missingBudgets: string[];
  /** 同月 CNY 总预算（分）；无总预算为 null。 */
  readonly totalBudgetCents: number | null;
  /** 总支出是否超总预算。 */
  readonly overTotal: boolean;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function categoryOf(record: ReportRecord): string {
  const raw = typeof record.category === "string" ? record.category.trim() : "";
  return raw.length === 0 ? UNCATEGORIZED_CATEGORY : raw;
}

/** 同月、CNY、limit 合法（定点两位、`>= 0`）的分类预算 → 分。总预算（category 空）不参与分类比较。 */
/** 同月、CNY、category 为空的总预算（分）；多条取最后一条合法值。 */
function totalBudgetCentsOf(budgets: readonly ReportBudget[], month: string): number | null {
  let result: number | null = null;
  for (const budget of budgets) {
    if (budget.period !== month) {
      continue;
    }
    const category = typeof budget.category === "string" ? budget.category.trim() : "";
    if (category.length > 0) {
      continue;
    }
    const currency = budget.currency === undefined || budget.currency === null ? "CNY" : stringifyUnknown(budget.currency);
    if (currency !== "CNY" || !isFiniteNonNegative(budget.limit)) {
      continue;
    }
    result = amountToCents(budget.limit);
  }
  return result;
}

function categoryBudgetsCents(budgets: readonly ReportBudget[], month: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const budget of budgets) {
    if (budget.period !== month) {
      continue;
    }
    const category = typeof budget.category === "string" ? budget.category.trim() : "";
    if (category.length === 0) {
      continue;
    }
    const currency = budget.currency === undefined || budget.currency === null ? "CNY" : stringifyUnknown(budget.currency);
    if (currency !== "CNY") {
      continue;
    }
    if (!isFiniteNonNegative(budget.limit)) {
      continue;
    }
    result.set(category, amountToCents(budget.limit));
  }
  return result;
}

/**
 * `monthlyReport({records, budgets, month})` —— 月报主入口。
 *
 * 空月返回全 0（`byCategory`/`missingBudgets` 为空数组、`excludedCurrencies` 为空对象），不抛异常。
 * 非法 `month`（非 `YYYY-MM`）抛 `RangeError`。
 */
export function monthlyReport(input: MonthlyReportInput): MonthlyReport {
  const { records, budgets, month } = input;
  if (!BUDGET_MONTH_RE.test(month)) {
    throw new RangeError(`month 必须是 YYYY-MM（收到 ${String(month)}）`);
  }

  const budgetCentsByCategory = categoryBudgetsCents(budgets, month);
  const totalBudgetCents = totalBudgetCentsOf(budgets, month);
  let incomeCents = 0;
  let expenseCents = 0;
  const centsByCategory = new Map<string, number>();
  const excludedCurrencies: Record<string, number> = {};

  for (const record of records) {
    if (typeof record.path === "string" && record.path.startsWith(BUDGET_PATH_PREFIX)) {
      continue;
    }
    const date = typeof record.date === "string" ? record.date : null;
    if (date === null || date.slice(0, 7) !== month) {
      continue;
    }
    if (!isFiniteNonNegative(record.amount)) {
      continue;
    }
    const cents = amountToCents(record.amount);
    const currency = record.currency === undefined || record.currency === null ? "CNY" : stringifyUnknown(record.currency);
    if (currency !== "CNY") {
      excludedCurrencies[currency] = (excludedCurrencies[currency] ?? 0) + cents;
      continue;
    }
    if (record.direction === "in") {
      incomeCents += cents;
    } else if (record.direction === "out" || record.direction === undefined || record.direction === null) {
      expenseCents += cents;
      const category = categoryOf(record);
      centsByCategory.set(category, (centsByCategory.get(category) ?? 0) + cents);
    }
  }

  const byCategory: CategoryReport[] = [];
  for (const [category, cents] of centsByCategory) {
    const budgetCents = budgetCentsByCategory.get(category) ?? null;
    byCategory.push({ category, cents, budgetCents, over: budgetCents !== null && cents > budgetCents });
  }
  byCategory.sort((a, b) => {
    if (a.cents !== b.cents) {
      return b.cents - a.cents;
    }
    return a.category < b.category ? -1 : a.category > b.category ? 1 : 0;
  });

  return {
    incomeCents,
    expenseCents,
    netCents: incomeCents - expenseCents,
    byCategory,
    excludedCurrencies,
    missingBudgets: byCategory.filter((item) => item.budgetCents === null).map((item) => item.category),
    totalBudgetCents,
    overTotal: totalBudgetCents !== null && expenseCents > totalBudgetCents,
  };
}
