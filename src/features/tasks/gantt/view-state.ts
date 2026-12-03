/**
 * P-23 · A3/A4 · 甘特视图状态（纯函数、零 I/O、零 `obsidian` import）。
 *
 * 卡面动作 3：`GanttState = {zoom, scrollLeft, scrollTop, rangeStart}` +
 * `parseGanttState` / `serializeGanttState`，**非法 `zoom` 回退 `week`**（D8-02 失败模式：
 * `setViewState` 传入非法 zoom 时不能让渲染层 `undefined.dayWidth`）。
 *
 * 契约（C-02 §2 第 4/5 条）：`getViewState()` 是纯函数（不读时钟/随机数），同输入两次调用逐字节
 * 相等；`setViewState()` 容忍缺字段（补默认）、未知字段（丢弃）。`schemaVersion` 不在卡面
 * `GanttState` 里——本视图状态只有这 4 个字段，多出来的字段一律丢弃，不参与持久化。
 */
import { isValidIsoDate, type IsoDate } from "../../../core/time/dates";
import { DEFAULT_GANTT_ZOOM, isGanttZoom, type GanttZoom } from "./bar-layout";

/** 默认时间窗左端（常量，保证 `getViewState()` 是纯函数：不读「今天」）。 */
export const GANTT_DEFAULT_RANGE_START: IsoDate = "2026-01-01";

/** 甘特视图状态（C-02 §3 的视图状态在甘特上的 4 个字段）。 */
export interface GanttState {
  zoom: GanttZoom;
  scrollLeft: number;
  scrollTop: number;
  rangeStart: IsoDate;
}

export function defaultGanttState(): GanttState {
  return {
    zoom: DEFAULT_GANTT_ZOOM,
    scrollLeft: 0,
    scrollTop: 0,
    rangeStart: GANTT_DEFAULT_RANGE_START,
  };
}

function pixel(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 反序列化：缺字段补默认、未知字段丢弃、非法 zoom 回退 `week`、非法 `rangeStart` 回退默认。
 * 不抛异常（A4/D8-02）。
 */
export function parseGanttState(raw: unknown): GanttState {
  const next = defaultGanttState();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return next;
  }
  const source = raw as Record<string, unknown>;
  next.zoom = isGanttZoom(source.zoom) ? source.zoom : DEFAULT_GANTT_ZOOM;
  next.scrollLeft = pixel(source.scrollLeft);
  next.scrollTop = pixel(source.scrollTop);
  next.rangeStart = isValidIsoDate(source.rangeStart) ? source.rangeStart : GANTT_DEFAULT_RANGE_START;
  return next;
}

/** 序列化：深拷贝 + 归一（`parseGanttState` 保证输出只含 4 个字段、值都合法）。 */
export function serializeGanttState(state: GanttState): GanttState {
  return parseGanttState(state);
}

/** 两份状态是否逐字相等（证据/重开对比用；不做浮点容差，滚动容差在视图层判）。 */
export function ganttStateEquals(left: GanttState, right: GanttState): boolean {
  return (
    left.zoom === right.zoom &&
    left.scrollLeft === right.scrollLeft &&
    left.scrollTop === right.scrollTop &&
    left.rangeStart === right.rangeStart
  );
}
