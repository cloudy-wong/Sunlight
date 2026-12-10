/**
 * UI 设计系统 v2 · JS 侧唯一色板（2026-12-10）。
 *
 * 为什么 JS 里还允许出现十六进制：SVG 呈现属性与 canvas 不解析 `var(--x)`，必须给实色。
 * 因此把「需要实色的调色板」集中到本文件——**全项目只有这里可以写十六进制色值**，
 * 视图代码一律 import 常量或 `statusColor()`，不再各自维护一份调色板。
 *
 * 分层对应 `docs/UI-DESIGN-SYSTEM.md` §4：状态色只表达状态（不做重要度编码），
 * 重要度由字号/字重/留白表达；同一状态的深浅只做 ±1 档（shadeHex 步长 6），不靠色相区分。
 */

/** 任务状态 → 主色（甘特条、看板列头共用）。 */
export const STATUS_COLORS: Readonly<Record<string, string>> = {
  done: "#3f9c5a",
  doing: "#3b76c4",
  blocked: "#c4663b",
  cancelled: "#8a8f98",
  todo: "#7c8aa5",
  planned: "#0ea5a4",
  review: "#8b5cf6",
  waiting: "#d4a017",
  paused: "#a855f7",
};

/** 未知状态的回退色（与 todo 同色）。 */
export const STATUS_FALLBACK = "#7c8aa5";

/** Life OS 三条趋势的线色（SVG `stroke`）。 */
export const METRIC_COLORS: Readonly<Record<string, string>> = {
  sleep_hours: "#3b76c4",
  exercise_min: "#3f9c5a",
  spend: "#c4663b",
};

/** 图表网格线（SVG `stroke`）。 */
export const CHART_GRID_COLOR = "#e4e4e7";

/** 图表弱文字（SVG `fill`）；暗色主题由 CSS `var(--sl-ink-2)` 覆盖。 */
export const CHART_MUTED_COLOR = "#6b7280";

/**
 * 按种子串做 ±4 档明度扰动（每档 6），避免同状态一片同色。
 * 纯函数：同一 `(hex, delta)` 必得同一 `rgb()` 串。
 */
export function shadeHex(hex: string, delta: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const clamp = (channel: number): number => Math.max(0, Math.min(255, Math.round(channel)));
  const step = delta * 6;
  const red = clamp(((value >> 16) & 0xff) + step);
  const green = clamp(((value >> 8) & 0xff) + step);
  const blue = clamp((value & 0xff) + step);
  return `rgb(${red}, ${green}, ${blue})`;
}

/** 状态 → 带扰动的颜色；`seed` 通常传路径，保证同一任务重开颜色不变。 */
export function statusColor(status: string, seed = ""): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  const delta = (hash % 9) - 4;
  return shadeHex(STATUS_COLORS[status] ?? STATUS_FALLBACK, delta);
}
