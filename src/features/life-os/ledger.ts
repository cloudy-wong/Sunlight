/**
 * completeness B2 · 逐笔账本写盘（`C-01` §5.6，2026-12-07 用户授权）。
 *
 * 路径：`Ledger/<date>-<slug>.md`。slug 优先取 `merchant`，空则 `category`，再空则 `entry`；
 * 清洗为 ≤24 码元的字母/数字/中文/连字符，其余字符替换为 `-`；冲突依次加 `-2`、`-3`。
 *
 * frontmatter 文本键序固定：`type, schemaVersion, date, amount(两位小数文本), currency,
 * category, account, direction, merchant`；正文 `# <merchant 或 category> <amount>`。
 * 历史日汇总 `Ledger/<date>.md` 不经过本模块，行为不变（`entry.ts` 的 `amount` 写入仍是日汇总）。
 *
 * 校验复用 P-63 的 `validateLedger()`（`LIFE-E01…E04`），本文件只补 `merchant` 的 ≤64 码元检查；
 * 写盘用 `vault.create()`，绝不 `modify/process` 已有文件。
 */
import {
  LIFE_LIMITS,
  roundHalfUp,
  validateLedger,
  type LifeCurrency,
  type LifeDirection,
} from "./schema";
import { yamlScalar } from "../../core/yaml/scalar";

export const LEDGER_FOLDER = "Ledger";
/** `C-01` §2：`merchant` 单行文本 ≤64 码元。 */
export const LEDGER_MERCHANT_MAX_CODE_UNITS = 64;
/** slug 上限：`C-01` §5.6 的 24 码元。 */
export const LEDGER_SLUG_MAX_CODE_UNITS = 24;
/** 冲突后缀上限（防御无限循环；同一天同商户 999 条已远超正常用量）。 */
const MAX_CONFLICT_SUFFIX = 999;

export interface LedgerEntryInput {
  date: string;
  amount: number;
  currency: LifeCurrency;
  category: string;
  account: string;
  direction: LifeDirection;
  merchant: string;
}

export interface LedgerVaultLike {
  getAbstractFileByPath(path: string): unknown | null;
  create(path: string, data: string): Promise<unknown>;
  createFolder?(path: string): Promise<unknown>;
}

export interface LedgerEntryHost {
  readonly vault: LedgerVaultLike;
  /** `ST04` 前向版本只读 / 库挂载只读：短路成 `LEDGER-READONLY`，不触碰文件。 */
  readonly readOnly?: boolean;
}

export type LedgerEntryCode =
  | "LIFE-E01"
  | "LIFE-E02"
  | "LIFE-E03"
  | "LIFE-E04"
  | "LEDGER-READONLY"
  | "LEDGER-WRITE-FAILED";

export interface LedgerEntryOk {
  readonly ok: true;
  readonly path: string;
  readonly text: string;
}

export interface LedgerEntryFail {
  readonly ok: false;
  readonly code: LedgerEntryCode;
  readonly message: string;
}

export type LedgerEntryResult = LedgerEntryOk | LedgerEntryFail;

function isOneLineText(value: unknown, maxCodeUnits: number): value is string {
  return typeof value === "string" && !/[\r\n]/.test(value) && value.length <= maxCodeUnits;
}

/** slug 源文本：商户优先 → 分类 → `entry`。 */
function slugSource(input: Pick<LedgerEntryInput, "merchant" | "category">): string {
  const merchant = input.merchant.trim();
  if (merchant.length > 0) {
    return merchant;
  }
  const category = input.category.trim();
  if (category.length > 0) {
    return category;
  }
  return "entry";
}

/** 清洗 slug：仅保留字母/数字/中文/连字符，其余替 `-`，≤24 码元；空结果回 `entry`。 */
export function ledgerSlug(input: Pick<LedgerEntryInput, "merchant" | "category">): string {
  const cleaned = slugSource(input)
    .replace(/[^A-Za-z0-9\u4e00-\u9fff-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "");
  const truncated = cleaned.slice(0, LEDGER_SLUG_MAX_CODE_UNITS).replace(/-+$/, "");
  return truncated.length === 0 ? "entry" : truncated;
}

function amountTextOf(amount: number): string {
  return roundHalfUp(amount, LIFE_LIMITS.amountDecimals).toFixed(LIFE_LIMITS.amountDecimals);
}

/** 空串写成 `""`（`C-01` §1.4：`""` = 已知为空；裸 `key:` 会被 YAML 读成 null）。 */
function scalarText(value: string): string {
  return yamlScalar(value);
}

function entryTitle(input: Pick<LedgerEntryInput, "merchant" | "category">): string {
  return slugSource(input);
}

/** frontmatter + 正文的完整文本（键序固定；`amount` 固定两位小数文本）。 */
export function ledgerEntryText(input: LedgerEntryInput): string {
  const amount = amountTextOf(input.amount);
  return [
    "---",
    "type: ledger",
    "schemaVersion: 2",
    `date: ${input.date}`,
    `amount: ${amount}`,
    `currency: ${input.currency}`,
    `category: ${scalarText(input.category)}`,
    `account: ${scalarText(input.account)}`,
    `direction: ${input.direction}`,
    `merchant: ${scalarText(input.merchant)}`,
    "---",
    "",
    `# ${entryTitle(input)} ${amount}`,
    "",
  ].join("\n");
}

function validateInput(input: LedgerEntryInput): LedgerEntryFail | null {
  if (!isOneLineText(input.merchant, LEDGER_MERCHANT_MAX_CODE_UNITS)) {
    return {
      ok: false,
      code: "LIFE-E03",
      message: `merchant 必须是单行文本且 ≤${LEDGER_MERCHANT_MAX_CODE_UNITS} 码元`,
    };
  }
  const result = validateLedger({
    type: "ledger",
    schemaVersion: 2,
    date: input.date,
    amount: input.amount,
    currency: input.currency,
    category: input.category,
    account: input.account,
    direction: input.direction,
  });
  if (result.ok) {
    return null;
  }
  const issue = result.errors[0];
  return { ok: false, code: (issue?.code ?? "LIFE-E03") as LedgerEntryCode, message: issue?.reason ?? "校验失败" };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyExists(error: unknown): boolean {
  return /EEXIST|already exists|已存在/i.test(errorMessage(error));
}

async function ensureFolder(host: LedgerEntryHost): Promise<void> {
  const { vault } = host;
  if (vault.createFolder === undefined || vault.getAbstractFileByPath(LEDGER_FOLDER) !== null) {
    return;
  }
  try {
    await vault.createFolder(LEDGER_FOLDER);
  } catch {
    // 并发下目录已由别处创建：忽略，后续 create 会给出真实错误。
  }
}

/**
 * `createLedgerEntry(host, input)` —— 逐笔账本唯一写盘入口。
 *
 * 冲突（检查时已存在 / 并发 `EEXIST`）自动换下一个 `-N` 后缀，既有文件零改动。
 */
export async function createLedgerEntry(
  host: LedgerEntryHost,
  input: LedgerEntryInput,
): Promise<LedgerEntryResult> {
  const invalid = validateInput(input);
  if (invalid !== null) {
    return invalid;
  }
  if (host.readOnly === true) {
    return { ok: false, code: "LEDGER-READONLY", message: "库为只读（ST04/只读挂载），未写盘" };
  }

  const text = ledgerEntryText(input);
  const slug = ledgerSlug(input);
  await ensureFolder(host);

  for (let suffix = 1; suffix <= MAX_CONFLICT_SUFFIX; suffix += 1) {
    const name = suffix === 1 ? `${input.date}-${slug}.md` : `${input.date}-${slug}-${suffix}.md`;
    const path = `${LEDGER_FOLDER}/${name}`;
    if (host.vault.getAbstractFileByPath(path) !== null) {
      continue;
    }
    try {
      await host.vault.create(path, text);
      return { ok: true, path, text };
    } catch (error) {
      if (isAlreadyExists(error)) {
        continue;
      }
      return { ok: false, code: "LEDGER-WRITE-FAILED", message: errorMessage(error) };
    }
  }
  return { ok: false, code: "LEDGER-WRITE-FAILED", message: `同名冲突超过 ${MAX_CONFLICT_SUFFIX} 个，未写盘` };
}
