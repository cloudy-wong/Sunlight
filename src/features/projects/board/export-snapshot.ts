/**
 * P-26 · 看板的同源快照导出（看板 = 列内卡片展平）。
 *
 * 只读看板会话已经建好的内存模型 `BoardSession.model`（`BoardLayout`），不重读 vault、不碰 DOM。
 * 展平顺序 = `layout.columns` 的列序 × 列内卡片序；三视图的**行序**本来就不同（被否方案②），
 * 所以这里不做任何排序，排序统一交给 `row-snapshot.sortRows`。
 *
 * `BoardLayout.columns` 末尾是固定的「未分组」列（`columns.ts`），故遍历 `columns` 恰好覆盖
 * `layout.total` 行一次，不会漏 cancelled/无 status 的卡片。
 */
import {
  toSameSourceRow,
  type SameSourceRow,
  type SameSourceRowInput,
} from "../../../core/view-kit/row-snapshot";

/** 够用的 `BoardLayout` 结构：只要「有若干列，每列有若干行」。 */
export interface BoardSnapshotLayout {
  columns: readonly { rows: readonly SameSourceRowInput[] }[];
}

/** 看板内存模型 → 同源快照行（列内卡片展平，全量）。 */
export function exportSnapshot(layout: BoardSnapshotLayout): SameSourceRow[] {
  const rows: SameSourceRow[] = [];
  for (const column of layout.columns) {
    for (const row of column.rows) {
      rows.push(toSameSourceRow(row));
    }
  }
  return rows;
}
