/**
 * P-63 / C-01 §5 · v1 Life OS frontmatter → v2 迁移。
 *
 * v1（S6 前开发期草稿）键映射（卡片「动作序列」第 4 步逐字）：
 *   `sleep` → `sleep_hours`、`exercise` → `exercise_min`、`money` → `amount`、
 *   `cur` → `currency`、`kind` → `direction`；另兼容 `C-01` §5.1 的 `sv` → `schemaVersion`。
 *
 * 三条硬口径：
 *  1) **原对象改键**：旧键删除、新键就位，未知键逐字透传（不删、不重排、不改值）；
 *  2) **目标态等值则跳过**：同一文件连跑两次，第二次 `changed=false`、`changedKeys=[]`、
 *     文件字节不动（`amount` 每次重新格式化会产生尾差，所以先判等值再写）；
 *  3) `amount` 归一为定点两位数值（`"128.5"` → `128.50` 的数值形态 `128.5`），
 *     `schemaVersion` 一律置 2；字符串数字、大小写枚举作为「坏值」在迁移里顺手归一，
 *     不静默改成默认值、也不丢原值（归一结果写进 `normalized[]`）。
 *
 * 纯函数、零 I/O、零 `obsidian` import。
 */

import { LIFE_LIMITS, LIFE_SCHEMA_VERSION, roundHalfUp } from "./schema";

/** 五个键改名（顺序固定，证据脚本按此顺序报告）。 */
export const LIFE_V1_KEY_RENAMES = [
  { from: "sleep", to: "sleep_hours" },
  { from: "exercise", to: "exercise_min" },
  { from: "money", to: "amount" },
  { from: "cur", to: "currency" },
  { from: "kind", to: "direction" },
] as const;

export interface MigrateResult {
  readonly ok: boolean;
  /** 迁移后的 frontmatter（与入参同一对象：原对象改键）。 */
  readonly frontmatter: Record<string, unknown>;
  /** 被改名的键（新键名）；`schemaVersion` 变更也计入。 */
  readonly changedKeys: string[];
  /** 值被归一（而非改键）的字段，如 `amount`、`currency`。 */
  readonly normalized: string[];
  /** 本次是否改动了任何键或值；第二次调用必须为 `false`。 */
  readonly changed: boolean;
  /** 归一过程中值得注意但未阻断的项（如未知枚举原样保留）。 */
  readonly warnings: string[];
}

function toNumberish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  return value.trim().toUpperCase();
}

function normalizeDirection(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  return value.trim().toLowerCase();
}

/**
 * `migrateLifeOSv1toV2(fm)` —— 接口契约主入口。
 *
 * `ok` 在 v1 结构可迁移时为 `true`；即使个别值不在 v2 值域（如未知币种），
 * 也原样保留并记 `warnings`，不静默落默认值（`C-01` §5.3）。
 */
export function migrateLifeOSv1toV2(input: Record<string, unknown>): MigrateResult {
  const frontmatter = input;
  const changedKeys: string[] = [];
  const normalized: string[] = [];
  const warnings: string[] = [];

  for (const { from, to } of LIFE_V1_KEY_RENAMES) {
    if (!(from in frontmatter)) {
      continue;
    }
    const hadTarget = to in frontmatter;
    const previous = frontmatter[from];
    if (!hadTarget) {
      frontmatter[to] = previous;
    }
    delete frontmatter[from];
    changedKeys.push(to);
    if (hadTarget) {
      warnings.push(`v1 键 ${from} 与 v2 键 ${to} 同时存在：保留 ${to}、删除 ${from}`);
    }
  }

  if ("sv" in frontmatter) {
    const previous = frontmatter.sv;
    if (!("schemaVersion" in frontmatter)) {
      frontmatter.schemaVersion = previous;
    }
    delete frontmatter.sv;
    changedKeys.push("schemaVersion");
  }
  if (frontmatter.schemaVersion !== LIFE_SCHEMA_VERSION) {
    frontmatter.schemaVersion = LIFE_SCHEMA_VERSION;
    if (!changedKeys.includes("schemaVersion")) {
      changedKeys.push("schemaVersion");
    }
  }

  // 值归一：只处理 v1 的宽松写法（字符串数字、大小写枚举），不改其它键。
  const sleep = toNumberish(frontmatter.sleep_hours);
  if (sleep !== null) {
    const next = roundHalfUp(sleep, LIFE_LIMITS.sleepHoursDecimals);
    if (!Object.is(next, frontmatter.sleep_hours)) {
      frontmatter.sleep_hours = next;
      normalized.push("sleep_hours");
    }
  }

  const exercise = toNumberish(frontmatter.exercise_min);
  if (exercise !== null) {
    const next = Math.round(exercise);
    if (!Object.is(next, frontmatter.exercise_min)) {
      frontmatter.exercise_min = next;
      normalized.push("exercise_min");
    }
  }

  const amount = toNumberish(frontmatter.amount);
  if (amount !== null) {
    const next = roundHalfUp(amount, LIFE_LIMITS.amountDecimals);
    if (!Object.is(next, frontmatter.amount)) {
      frontmatter.amount = next;
      normalized.push("amount");
    }
  }

  const currency = normalizeCurrency(frontmatter.currency);
  if (currency !== null) {
    if (currency !== frontmatter.currency) {
      frontmatter.currency = currency;
      normalized.push("currency");
    }
    if (!(LIFE_LIMITS.currencies as readonly string[]).includes(currency)) {
      warnings.push(`currency 不在 C-01 值域（${LIFE_LIMITS.currencies.join("/")}）：原样保留 ${currency}`);
    }
  }

  const direction = normalizeDirection(frontmatter.direction);
  if (direction !== null) {
    if (direction !== frontmatter.direction) {
      frontmatter.direction = direction;
      normalized.push("direction");
    }
    if (!(LIFE_LIMITS.directions as readonly string[]).includes(direction)) {
      warnings.push(`direction 不在 C-01 值域（${LIFE_LIMITS.directions.join("/")}）：原样保留 ${direction}`);
    }
  }

  return {
    ok: true,
    frontmatter,
    changedKeys,
    normalized,
    changed: changedKeys.length > 0 || normalized.length > 0,
    warnings,
  };
}
