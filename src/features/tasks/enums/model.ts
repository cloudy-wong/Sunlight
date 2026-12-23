import { stringifyUnknown } from "../../../core/util/stringify";
/**
 * T25 · 状态/优先级枚举管理纯逻辑（增/删/改/调序/重置影响评估）。
 * 只操作 EnumCatalog 配置；任务原始值不进入本模块写路径。
 */
import { createDefaultEnumCatalog, EnumCatalog, EnumDefinitionError, type EnumSymbolMode } from "../../../core/enums";
import type { EnumValueSymbols } from "../../../core/enums";

export type SymbolKey = keyof EnumValueSymbols;

export interface EnumOperationResult {
  readonly catalog: EnumCatalog;
  readonly error: string | null;
  readonly code: string | null;
}

function fail(catalog: EnumCatalog, error: unknown): EnumOperationResult {
  if (error instanceof EnumDefinitionError) {
    return { catalog, error: error.message, code: error.code };
  }
  return { catalog, error: error instanceof Error ? error.message : String(error), code: "UNKNOWN" };
}

function run(catalog: EnumCatalog, action: (current: EnumCatalog) => EnumCatalog): EnumOperationResult {
  try {
    return { catalog: action(catalog), error: null, code: null };
  } catch (error) {
    return fail(catalog, error);
  }
}

export function defaultSymbolsFor(value: string, label: string): EnumValueSymbols {
  return { text: label, custom: value };
}

export function addValue(
  catalog: EnumCatalog,
  enumId: string,
  input: { value: string; label?: string; symbols?: EnumValueSymbols },
): EnumOperationResult {
  const value = typeof input.value === "string" ? input.value.trim() : "";
  const label = typeof input.label === "string" && input.label.trim() !== "" ? input.label.trim() : value;
  if (value === "") {
    return { catalog, error: "枚举值不能为空", code: "EMPTY_VALUE" };
  }
  return run(catalog, (current) =>
    current.addValue(enumId, {
      value,
      label,
      ...(input.symbols === undefined ? { symbols: defaultSymbolsFor(value, label) } : { symbols: input.symbols }),
    }),
  );
}

/** 把数据中在用但未配置的原始值加入配置（标签默认取原值，custom 符号默认原值）。 */
export function adoptValue(catalog: EnumCatalog, enumId: string, rawValue: string): EnumOperationResult {
  return addValue(catalog, enumId, { value: rawValue, label: rawValue });
}

export function removeValue(catalog: EnumCatalog, enumId: string, value: string): EnumOperationResult {
  return run(catalog, (current) => current.removeValue(enumId, value));
}

export function updateLabel(catalog: EnumCatalog, enumId: string, value: string, label: string): EnumOperationResult {
  const trimmed = typeof label === "string" ? label.trim() : "";
  if (trimmed === "") {
    return { catalog, error: "标签不能为空", code: "INVALID_VALUE_LABEL" };
  }
  return run(catalog, (current) => {
    const existing = current.getValue(enumId, value);
    return current.updateValue(enumId, value, {
      label: trimmed,
      ...(existing?.symbols === undefined ? {} : { symbols: existing.symbols }),
    });
  });
}

export function updateSymbol(
  catalog: EnumCatalog,
  enumId: string,
  value: string,
  key: SymbolKey,
  symbol: string,
): EnumOperationResult {
  return run(catalog, (current) => {
    const existing = current.getValue(enumId, value);
    if (existing === undefined) {
      throw new EnumDefinitionError("UNKNOWN_VALUE", "枚举值不存在：" + value, { enumId, value });
    }
    const base = existing.symbols ?? {};
    const next: Record<string, string> = {};
    for (const item of ["text", "emoji", "icon", "custom"] as const) {
      const raw = item === key ? symbol : base[item];
      if (typeof raw === "string" && raw.trim() !== "") {
        next[item] = raw.trim();
      }
    }
    return current.updateValue(enumId, value, { label: existing.label, symbols: next });
  });
}

export function moveValue(
  catalog: EnumCatalog,
  enumId: string,
  value: string,
  delta: -1 | 1,
): EnumOperationResult {
  const def = catalog.get(enumId);
  if (def === undefined) {
    return { catalog, error: "枚举不存在：" + enumId, code: "UNKNOWN_ENUM" };
  }
  const index = def.values.findIndex((item) => item.value === value);
  const target = index + delta;
  if (index === -1 || target < 0 || target >= def.values.length) {
    return { catalog, error: null, code: null };
  }
  const order = def.values.map((item) => item.value);
  const [item] = order.splice(index, 1);
  order.splice(target, 0, item);
  return run(catalog, (current) => current.reorderValues(enumId, order));
}

export function setDisplayMode(catalog: EnumCatalog, enumId: string, mode: string): EnumOperationResult {
  return run(catalog, (current) => current.setDisplayMode(enumId, mode));
}

export function resetAll(catalog: EnumCatalog): EnumOperationResult {
  return run(catalog, (current) => current.reset());
}

/** 统计任务数据中各字段在用原始值（只读，用于影响说明与未知值修复入口）。 */
export function countInUseValues(
  rows: readonly Record<string, unknown>[],
  field: string,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const raw = row[field];
    if (raw === undefined || raw === null) {
      continue;
    }
    const text = stringifyUnknown(raw).trim();
    if (text === "") {
      continue;
    }
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return counts;
}

export function formatInUse(count: number): string {
  return `${count} 个任务`;
}

export function removeImpactText(
  catalog: EnumCatalog,
  enumId: string,
  value: string,
  inUseCount: number,
): string {
  const def = catalog.get(enumId);
  const label = def?.label ?? enumId;
  const valueLabel = catalog.getValue(enumId, value)?.label ?? value;
  return `将从「${label}」配置中删除值 ${value}（${valueLabel}）。当前有 ${inUseCount} 个任务使用该原始值：任务原值不会被改写或删除，仍会以未知值显示、可排序/可筛选，并可在管理器中重新加入配置。`;
}

export function resetImpactText(
  catalog: EnumCatalog,
  inUseByField: Readonly<Record<string, ReadonlyMap<string, number>>>,
): string {
  const defaults = createDefaultEnumCatalog();
  const parts: string[] = [];
  for (const def of catalog.snapshot().enums) {
    const defaultValueSet = new Set((defaults.get(def.id)?.values ?? []).map((v: { value: string }) => v.value));
    const customValues = def.values.filter((v) => !defaultValueSet.has(v.value)).map((v) => v.value);
    const changedFields = (() => {
      const base = defaults.get(def.id);
      if (base === undefined) return "非默认枚举";
      return JSON.stringify(def) === JSON.stringify(base) ? null : "名称/符号/顺序/显示方式有自定义";
    })();
    const inUse = inUseByField[def.field] ?? new Map<string, number>();
    const nonDefaultInUse = Array.from(inUse.entries()).filter(([value]) => !defaultValueSet.has(value));
    const taskCount = nonDefaultInUse.reduce((sum, [, count]) => sum + count, 0);
    const bits: string[] = [];
    if (customValues.length > 0) bits.push(`自定义值 ${customValues.join("、")}`);
    if (changedFields !== null) bits.push(changedFields);
    bits.push(`非默认在用值涉及 ${formatInUse(taskCount)}（原值保留，不会丢数据）`);
    parts.push(`${def.label}：${bits.join("；")}`);
  }
  return `将恢复默认状态/优先级枚举配置（移除自定义值与名称/符号/顺序/显示方式的自定义）。${parts.join(" | ")}。`;
}

export function symbolPreview(def: EnumDefinitionLike, value: string, mode: EnumSymbolMode): string {
  const v = def.values.find((item) => item.value === value);
  if (v === undefined) return value;
  const symbol = v.symbols?.[mode];
  return typeof symbol === "string" && symbol.trim() !== "" ? symbol.trim() : v.label;
}

interface EnumDefinitionLike {
  readonly values: readonly { readonly value: string; readonly label: string; readonly symbols?: EnumValueSymbols }[];
}
