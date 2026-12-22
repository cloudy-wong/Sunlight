/**
 * T11 · 内置默认种子（状态 5 值 / 优先级 4 值）。
 *
 * 这些是「配置默认值」，不是任务数据默认写回：
 *  - 原始值与当前任务 schema/现有界面完全一致，旧数据无需迁移；
 *  - 标签与符号可在设置中改；删除某个值不会删除任何任务里的原始值；
 *  - `reset` 只把配置恢复为本文件定义的种子。
 */
import type { EnumDefinition, EnumValueDefinition } from "./types";

function value(
  raw: string,
  label: string,
  symbols: { text: string; emoji: string; icon: string; custom: string },
): EnumValueDefinition {
  return Object.freeze({
    value: raw,
    label,
    symbols: Object.freeze({ ...symbols }),
  });
}

const STATUS_VALUES: readonly EnumValueDefinition[] = Object.freeze([
  value("todo", "待办", { text: "待办", emoji: "⬜", icon: "circle", custom: "TODO" }),
  value("doing", "进行中", { text: "进行中", emoji: "🔄", icon: "loader", custom: "WIP" }),
  value("blocked", "阻塞", { text: "阻塞", emoji: "⛔", icon: "ban", custom: "BLK" }),
  value("done", "已完成", { text: "已完成", emoji: "✅", icon: "check", custom: "DONE" }),
  value("cancelled", "已取消", { text: "已取消", emoji: "🚫", icon: "x", custom: "CXL" }),
]);

const PRIORITY_VALUES: readonly EnumValueDefinition[] = Object.freeze([
  value("P0", "P0 紧急", { text: "P0 紧急", emoji: "🔥", icon: "flame", custom: "P0" }),
  value("P1", "P1 高", { text: "P1 高", emoji: "⬆️", icon: "arrow-up", custom: "P1" }),
  value("P2", "P2 中", { text: "P2 中", emoji: "➖", icon: "minus", custom: "P2" }),
  value("P3", "P3 低", { text: "P3 低", emoji: "⬇️", icon: "arrow-down", custom: "P3" }),
]);

export const DEFAULT_STATUS_ENUM: EnumDefinition = Object.freeze({
  id: "status",
  field: "status",
  label: "状态",
  displayMode: "text",
  values: STATUS_VALUES,
});

export const DEFAULT_PRIORITY_ENUM: EnumDefinition = Object.freeze({
  id: "priority",
  field: "priority",
  label: "优先级",
  displayMode: "text",
  values: PRIORITY_VALUES,
});

/** 默认枚举定义（顺序：状态，然后优先级）；调用方不得原地修改。 */
export const DEFAULT_ENUM_DEFINITIONS: readonly EnumDefinition[] = Object.freeze([
  DEFAULT_STATUS_ENUM,
  DEFAULT_PRIORITY_ENUM,
]);
