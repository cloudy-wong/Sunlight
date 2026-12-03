/**
 * P-26 · 甘特的同源快照导出（甘特 = 条对应的行）。
 *
 * 只读甘特视图已经建好的内存模型 `GanttModel.bars`，不重读 vault、不碰 DOM。
 *
 * 关键取舍 —— `start` 用 `bar.baseStart`（frontmatter 原值）而不是 `bar.start`（有效起点）：
 * `bar.start` 可能被 P-24 的依赖顺延改写，那是**渲染派生值**；同源门禁比的是三个视图读到的
 * 同一份库内事实，所以必须取未顺延的原值（`bar-layout.ts` 对 `baseStart` 的注释即「绝不回写」）。
 * `status` 同理取 `bar.status`（`layoutBars` 里已按 C-01 默认值补齐成 `todo`）。
 */
import {
  toSameSourceRow,
  type SameSourceRow,
} from "../../../core/view-kit/row-snapshot";

/** 够用的 `Bar` 结构：只要四字段（其中 `baseStart` 映射到快照的 `start`）。 */
export interface GanttSnapshotBar {
  path: string;
  status?: string | null;
  /** frontmatter 原 `start`（未顺延）。 */
  baseStart?: string | null;
  due?: string | null;
}

/** 甘特内存模型 → 同源快照行（一条 bar 一行，全量）。 */
export function exportSnapshot(bars: readonly GanttSnapshotBar[]): SameSourceRow[] {
  return bars.map((bar) =>
    toSameSourceRow({ path: bar.path, status: bar.status, start: bar.baseStart, due: bar.due }),
  );
}
