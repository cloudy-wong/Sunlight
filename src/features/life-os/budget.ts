/**
 * completeness B3 · 月预算写盘（`C-01` §5.7，2026-12-07 用户授权）。
 *
 * 路径：`Ledger/budgets/<YYYY-MM>.md`（`category` 空 = 该月总预算）或
 * `Ledger/budgets/<YYYY-MM>-<slug>.md`（分类预算；slug 清洗与 `ledgerSlug` 同一规则，≤24 码元）。
 *
 * frontmatter 键序固定：`type, schemaVersion, period, category, limit(两位小数文本), currency`；
 * 正文 `# <period> <category|总预算>`。字符串统一走 `yamlScalar`（分类里的 `:`/`#` 不会破坏 YAML）。
 *
 * 覆盖写：预算可改，目标已存在时**原地覆盖**（`vault.adapter.write` 或 `vault.process` 整篇写，
 * 只写盘 1 次）；不存在才 `vault.create()`。父目录 `Ledger/budgets` 自动逐级创建。
 * 本模块只写预算，不改写任何账目。
 */
import { t } from "../../core/i18n/index";
import { yamlScalar } from "../../core/yaml/scalar";
import { ledgerSlug } from "./ledger";
import {
  LIFE_LIMITS,
  roundHalfUp,
  isTwoDecimalAmount,
  type LifeCurrency,
  type LifeErrorCode,
} from "./schema";

export const BUDGET_FOLDER = "Ledger/budgets";
export const BUDGET_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const BUDGET_CATEGORY_MAX_CODE_UNITS = LIFE_LIMITS.categoryMaxCodeUnits;

export type BudgetCode = LifeErrorCode | "BUDGET-READONLY" | "BUDGET-WRITE-FAILED";

export interface BudgetInput {
  /** `YYYY-MM`（预算所属月）。 */
  month: string;
  /** `""` = 该月总预算。 */
  category: string;
  /** 定点两位小数，`>= 0`。 */
  limit: number;
  currency: LifeCurrency;
}

export interface BudgetVaultLike {
  getAbstractFileByPath(path: string): unknown | null;
  create(path: string, data: string): Promise<unknown>;
  createFolder?(path: string): Promise<unknown>;
  /** 覆盖写通道之一：`vault.process(file, () => text)` 原子整篇写。 */
  process?(file: unknown, fn: (data: string) => string): Promise<string>;
  /** 覆盖写通道之一：`vault.adapter.write(path, text)`（生产路径优先）。 */
  adapter?: { write(path: string, data: string): Promise<void> };
}

export interface BudgetHost {
  readonly vault: BudgetVaultLike;
  /** `ST04` 前向版本只读 / 库挂载只读：短路成 `BUDGET-READONLY`，不触碰文件。 */
  readonly readOnly?: boolean;
}

export interface BudgetOk {
  readonly ok: true;
  readonly path: string;
  readonly text: string;
  /** 目标已存在 → 原地覆盖；新建 → `false`。 */
  readonly overwritten: boolean;
}

export interface BudgetFail {
  readonly ok: false;
  readonly code: BudgetCode;
  readonly message: string;
}

export type BudgetResult = BudgetOk | BudgetFail;

/** 月份是否合法（`YYYY-MM`，真实月 01–12）。 */
export function isBudgetMonth(value: unknown): value is string {
  return typeof value === "string" && BUDGET_MONTH_RE.test(value);
}

/** 分类预算 slug：与 `ledgerSlug` 同一清洗规则（分类空串由调用方处理，不生成后缀）。 */
export function budgetSlug(category: string): string {
  return ledgerSlug({ merchant: category, category: "" });
}

/** `Ledger/budgets/<YYYY-MM>[-<slug>].md`。 */
export function budgetPath(month: string, category: string): string {
  const trimmed = category.trim();
  const suffix = trimmed.length === 0 ? "" : `-${budgetSlug(trimmed)}`;
  return `${BUDGET_FOLDER}/${month}${suffix}.md`;
}

function limitTextOf(limit: number): string {
  return roundHalfUp(limit, LIFE_LIMITS.amountDecimals).toFixed(LIFE_LIMITS.amountDecimals);
}

/** frontmatter + 正文的完整文本（键序固定；`limit` 固定两位小数文本；正文总预算带标签）。 */
export function budgetNoteText(input: BudgetInput): string {
  const category = input.category.trim();
  const title = category.length === 0 ? t("features.life-os.82dc484f") : category;
  // 已校验的 `YYYY-MM` 是 YAML 安全的裸标量（不是日期时间戳，读取仍是字符串）。
  const period = isBudgetMonth(input.month) ? input.month : yamlScalar(input.month);
  return [
    "---",
    "type: budget",
    "schemaVersion: 2",
    `period: ${period}`,
    `category: ${yamlScalar(category)}`,
    `limit: ${limitTextOf(input.limit)}`,
    `currency: ${input.currency}`,
    "---",
    "",
    `# ${input.month} ${title}`,
    "",
  ].join("\n");
}

function invalid(code: BudgetCode, message: string): BudgetFail {
  return { ok: false, code, message };
}

function validateInput(input: BudgetInput): BudgetFail | null {
  if (!isBudgetMonth(input.month)) {
    return invalid("LIFE-E03", "month 必须是 YYYY-MM（真实月 01–12）");
  }
  if (typeof input.category !== "string") {
    return invalid("LIFE-E03", `category 必须是单行文本且 ≤${BUDGET_CATEGORY_MAX_CODE_UNITS} 码元`);
  }
  const category = input.category.trim();
  if (/[\r\n]/.test(input.category) || category.length > BUDGET_CATEGORY_MAX_CODE_UNITS) {
    return invalid("LIFE-E03", `category 必须是单行文本且 ≤${BUDGET_CATEGORY_MAX_CODE_UNITS} 码元`);
  }
  if (typeof input.limit !== "number" || !Number.isFinite(input.limit)) {
    return invalid("LIFE-E03", "limit 必须是有限数值");
  }
  if (input.limit < 0) {
    return invalid("LIFE-E02", "limit 不得为负");
  }
  if (!isTwoDecimalAmount(input.limit)) {
    return invalid("LIFE-E04", "limit 必须是定点两位小数");
  }
  if (!(LIFE_LIMITS.currencies as readonly string[]).includes(input.currency)) {
    return invalid("LIFE-E03", `currency 必须是 ${LIFE_LIMITS.currencies.join("/")}`);
  }
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyExists(error: unknown): boolean {
  return /EEXIST|already exists|已存在/i.test(errorMessage(error));
}

async function ensureFolder(host: BudgetHost, path: string): Promise<void> {
  const { vault } = host;
  if (vault.createFolder === undefined || vault.getAbstractFileByPath(path) !== null) {
    return;
  }
  try {
    await vault.createFolder(path);
  } catch {
    // 并发下目录已由别处创建：忽略，后续 create 会给出真实错误。
  }
}

/** 覆盖写：adapter.write 优先（生产）；否则 vault.process 整篇写；都不可用则失败。 */
async function overwrite(
  host: BudgetHost,
  path: string,
  file: unknown,
  text: string,
): Promise<BudgetOk | BudgetFail> {
  const { vault } = host;
  if (vault.adapter !== undefined) {
    try {
      await vault.adapter.write(path, text);
      return { ok: true, path, text, overwritten: true };
    } catch (error) {
      return invalid("BUDGET-WRITE-FAILED", errorMessage(error));
    }
  }
  if (vault.process !== undefined) {
    try {
      await vault.process(file, () => text);
      return { ok: true, path, text, overwritten: true };
    } catch (error) {
      return invalid("BUDGET-WRITE-FAILED", errorMessage(error));
    }
  }
  return invalid("BUDGET-WRITE-FAILED", "宿主不支持覆盖写入（adapter.write / process 均不可用）");
}

/**
 * `setBudget(host, input)` —— 月预算唯一写盘入口。
 *
 * 校验（`C-01` §2）：month `YYYY-MM`、category 单行 ≤32、limit 定点两位且 `>= 0`、
 * currency ∈ {CNY,USD,EUR}。目标已存在则原地覆盖（1 次写盘），不存在则 create。
 */
export async function setBudget(host: BudgetHost, input: BudgetInput): Promise<BudgetResult> {
  const invalidInput = validateInput(input);
  if (invalidInput !== null) {
    return invalidInput;
  }
  if (host.readOnly === true) {
    return invalid("BUDGET-READONLY", "库为只读（ST04/只读挂载），未写盘");
  }

  const category = input.category.trim();
  const normalized: BudgetInput = { ...input, category };
  const text = budgetNoteText(normalized);
  const path = budgetPath(input.month, category);
  await ensureFolder(host, "Ledger");
  await ensureFolder(host, BUDGET_FOLDER);

  const existing = host.vault.getAbstractFileByPath(path);
  if (existing !== null) {
    return overwrite(host, path, existing, text);
  }
  try {
    await host.vault.create(path, text);
    return { ok: true, path, text, overwritten: false };
  } catch (error) {
    // 检查后被并发抢先创建：转为覆盖写（预算语义允许覆盖），仍只落 1 次内容。
    if (isAlreadyExists(error)) {
      const raced = host.vault.getAbstractFileByPath(path);
      if (raced !== null) {
        return overwrite(host, path, raced, text);
      }
    }
    return invalid("BUDGET-WRITE-FAILED", errorMessage(error));
  }
}
