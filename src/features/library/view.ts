/**
 * P-20 · 收藏库渲染壳：把「已排序 + 已筛选」的行交给 `computeWindow`，只挂窗口内的行。
 *
 * 为什么不在本文件 `extends ItemView`：`C-02` §1 的 viewType 清单是唯一清单，
 * `sunlight-library` 不在其中，新增 viewType 要走 `C-02` §7 的提案/批准（P-20 无权自行追加）。
 * 所以这里只做**可复用的窗口渲染壳**：宿主（未来的 library 视图 / CDP 探针 / 单测）
 * 提供 `viewportH`、`scrollTop` 与 `RowMount`，本文件返回本次挂载的行与统计。
 *
 * 不变式：DOM 行数 = `computeWindow` 的窗口宽度（10k 行、812px 视口下 ≤35，卡面阈值 ≤800）；
 * 隐藏 leaf（`viewportH = 0`）挂 0 行，不除零（C-02 §2.3 / `computeWindow` 边界）。
 */

import {
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  computeWindow,
  mountVirtualRows,
  type MountStats,
  type RowMount,
  type VirtualRow,
  type VirtualWindow,
} from "../../core/view-kit/virtual-list";
import { formatRating, issueBadges, mediaKindGroup } from "./schema";
import type { LibraryRow } from "./sort-filter";

/** 行高 44px（与 `DEFAULT_ROW_HEIGHT` 同口径，人机交接 ③ 的 375px 单列也按它算行数）。 */
export const LIBRARY_ROW_HEIGHT = DEFAULT_ROW_HEIGHT;

/** 渲染壳的宿主能力：视口参数 + `RowMount`（真实 DOM / 单测替身都实现这几项）。 */
export interface LibraryRenderHost {
  readonly viewportH: number;
  readonly scrollTop: number;
  readonly rowHeight?: number;
  readonly overscan?: number;
  /** R2-B2：宽屏多列。缺省 1 = 旧版单列（窗口按行数算，行为不变）。 */
  readonly columns?: number;
  readonly mount: RowMount;
}

export interface LibraryRenderStats {
  /** 排序 + 筛选后的总行数（= 滚动容器总行数）。 */
  readonly total: number;
  /** 本次算出的窗口（`start` 含、`end` 开区间）。 */
  readonly window: VirtualWindow;
  /** 本次交给 `mountVirtualRows` 的窗口行。 */
  readonly mounted: VirtualRow[];
  /** 差异 patch 统计（added/removed/kept/mounted）。 */
  readonly mount: MountStats;
  /** `[data-row]` 节点数 = 当前挂载行数（A6 量的就是这个数）。 */
  readonly domRows: number;
}

/**
 * 渲染一窗。`rows` 必须是**已排序、已筛选**的结果（`sortLibrary` 的返回值）；
 * 这里不再排序，避免滚动时按可见行现算（被否方案 ①）。
 */
export function renderLibrary(host: LibraryRenderHost, rows: readonly LibraryRow[]): LibraryRenderStats {
  const rowHeight = host.rowHeight ?? LIBRARY_ROW_HEIGHT;
  const overscan = host.overscan ?? DEFAULT_OVERSCAN;
  const perLine = Math.max(1, Math.floor(host.columns ?? 1));
  // 虚拟化的单位是「行」（一行可放 N 项）：单列时 lineCount = rows.length，与旧实现一致。
  const lineCount = perLine === 1 ? rows.length : Math.ceil(rows.length / perLine);
  const win = computeWindow(lineCount, host.scrollTop, host.viewportH, rowHeight, overscan);
  const mounted: VirtualRow[] = [];
  for (let line = win.start; line < win.end; line += 1) {
    for (let column = 0; column < perLine; column += 1) {
      const index = line * perLine + column;
      const row = rows[index];
      if (row === undefined) {
        continue;
      }
      mounted.push({ key: row.path, index, top: line * rowHeight - win.offsetY });
    }
  }
  const stats = mountVirtualRows(host.mount, mounted, win);
  return { total: rows.length, window: win, mounted, mount: stats, domRows: stats.mounted };
}

/** 一行 → DOM/证据模型：`data-row` 是 1-based 行号，`rating` 坏值显示 `—`，坏行带 badges。 */
export interface LibraryRowModel {
  readonly index: number;
  readonly dataRow: number;
  readonly path: string;
  readonly title: string;
  readonly rating: string;
  readonly status: string;
  readonly mediaKind: string;
  readonly group: string;
  readonly flagged: boolean;
  readonly badges: string[];
}

export function toRowModel(row: LibraryRow, index: number): LibraryRowModel {
  return {
    index,
    dataRow: index + 1,
    path: row.path,
    title: row.title,
    rating: formatRating(row.fields),
    status: row.fields.status,
    mediaKind: row.fields.media_kind,
    group: mediaKindGroup(row.fields),
    flagged: row.flagged,
    badges: issueBadges(row.issues),
  };
}

/** 一窗的行模型（渲染/证据共用；保持与 `renderLibrary` 同一窗口口径）。 */
export function windowRowModels(
  rows: readonly LibraryRow[],
  win: Pick<VirtualWindow, "start" | "end">,
): LibraryRowModel[] {
  const out: LibraryRowModel[] = [];
  for (let index = win.start; index < win.end; index += 1) {
    const row = rows[index];
    if (row !== undefined) {
      out.push(toRowModel(row, index));
    }
  }
  return out;
}
