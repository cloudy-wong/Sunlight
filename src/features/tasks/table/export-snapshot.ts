/**
 * P-26 · 任务表格的同源快照导出（表 = 全量行）。
 *
 * 只读表格视图已经建好的内存模型 `rowsCache`（`TableRow[]`），不重读 vault、不碰 DOM、不发事件。
 * 归一与哈希全在 `core/view-kit/row-snapshot.ts`：三视图走同一份 `toSameSourceRow` 才有意义。
 */
import {
  toSameSourceRow,
  type SameSourceRow,
  type SameSourceRowInput,
} from "../../../core/view-kit/row-snapshot";

/**
 * 表格内存行 → 同源快照行（全量，不筛选/不分页）。
 *
 * 入参用结构类型而不是 `TableRow`：`TableRow` 多出来的 `title/priority/owner` 不参与快照，
 * 且这样本文件只依赖 `core/view-kit/row-snapshot.ts`（C-02 §0 跨域红线，A7 口径）。
 */
export function exportSnapshot(rows: readonly SameSourceRowInput[]): SameSourceRow[] {
  return rows.map((row) => toSameSourceRow(row));
}
