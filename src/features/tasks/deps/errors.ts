/**
 * P-24 · 依赖引擎错误码（纯数据、零 I/O、零 `obsidian` import）。
 *
 * 本卡只产出 `DEPS-CYCLE`：`topoOrder()` 在 Kahn 剩余节点 > 0 时用一次 DFS 定位环上节点，
 * 返回 `{error:'DEPS-CYCLE', cycle}`，不抛异常（A2 自环也不递归、不栈溢出）。
 */

/** 依赖图有环。 */
export const DEPS_CYCLE = "DEPS-CYCLE" as const;

export type DepsCycleCode = typeof DEPS_CYCLE;

export interface DepsCycleResult {
  error: DepsCycleCode;
  /** 环上节点序列，首尾同节点（自环即 `['A','A']`）。 */
  cycle: string[];
}

/** 构造 `DEPS-CYCLE` 结果；复制入参数组，避免调用方后续改动影响结果。 */
export function depsCycle(cycle: readonly string[]): DepsCycleResult {
  return { error: DEPS_CYCLE, cycle: [...cycle] };
}

export function isDepsCycle(value: unknown): value is DepsCycleResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { error?: unknown; cycle?: unknown };
  return candidate.error === DEPS_CYCLE && Array.isArray(candidate.cycle);
}
