/**
 * P-11 / A6 · 虚拟列表窗口公式。
 *
 * `window(scrollTop, viewportH, rowH, total)` → `{start,end,rows}`：
 * - `start = max(0, floor(scrollTop / rowH) - 8)`（上缓冲 8 行）；
 * - `rows  = ceil(viewportH / rowH) + 16`（下缓冲 16 行，卡面 A6 口径）；
 * - `end` 为开区间（`end = start + rows`，按 total 截断），所以实际挂载行数 = `end - start`；
 * - 容器高 0（隐藏 leaf）或 `rowH<=0` 时提前返回 0 行，不除零（边界表第 6 行）。
 *
 * 10k 行只挂窗口内的行，不整表挂载（A6）。
 */

export const ROW_OVERSCAN = 8 as const;
export const VIEWPORT_BUFFER = 16 as const;

export interface WindowRange {
  /** 第一个可见行（0-based，含）。 */
  start: number;
  /** 结束行（0-based，开区间）。 */
  end: number;
  /** 本次应挂载的行数 = end - start。 */
  rows: number;
}

export function windowRange(
  scrollTop: number,
  viewportH: number,
  rowH: number,
  total: number,
): WindowRange {
  if (!Number.isFinite(rowH) || rowH <= 0) {
    return { start: 0, end: 0, rows: 0 };
  }
  if (!Number.isFinite(viewportH) || viewportH <= 0) {
    return { start: 0, end: 0, rows: 0 };
  }
  if (!Number.isFinite(total) || total <= 0) {
    return { start: 0, end: 0, rows: 0 };
  }
  if (!Number.isFinite(scrollTop)) {
    return { start: 0, end: 0, rows: 0 };
  }
  const totalRows = Math.max(0, Math.floor(total));
  const top = Math.max(0, scrollTop);
  const firstVisible = Math.floor(top / rowH);
  const start = Math.min(Math.max(0, firstVisible - ROW_OVERSCAN), totalRows - 1);
  const rows = Math.min(totalRows, Math.ceil(viewportH / rowH) + VIEWPORT_BUFFER);
  const end = Math.min(totalRows, start + rows);
  return { start, end, rows: end - start };
}

/** 整表高度（容器撑高用）；`rowH<=0` 返回 0。 */
export function totalHeight(total: number, rowH: number): number {
  if (!Number.isFinite(rowH) || rowH <= 0 || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  return Math.max(0, Math.floor(total)) * rowH;
}

/* ------------------------------------------------------------------ *
 * P-16 · A1/A4/A5：卡面接口 `computeWindow(total, scrollTop, viewportH, rowH=44, overscan=8)`
 * 与渲染壳 `mountVirtualRows(container, rows, win)`；上文的 `windowRange` 是 P-11 的
 * 旧口径（`rows = ceil(V/ROW)+16`、无 offsetY），保留给 table-shell 与 P-11 证据，
 * 不改成新公式（改它等于改 P-11 断言）。
 * ------------------------------------------------------------------ */

/** 卡面固定行高 44px（A3 的「行高 ≥44px」与 A4 的 812→35 行上界都按它算）。 */
export const DEFAULT_ROW_HEIGHT = 44 as const;
/** 卡面 overscan = 8（上下各 8 行缓冲；窗口上界按 2×8 算）。 */
export const DEFAULT_OVERSCAN = 8 as const;

/** `computeWindow` 的返回：纯数据，不读 DOM。 */
export interface VirtualWindow {
  /** 第一个挂载行（0-based，含）。 */
  start: number;
  /** 结束行（0-based，开区间）；DOM 行数 = end − start。 */
  end: number;
  /** 渲染层偏移 = start × rowH（`transform: translateY(offsetY)`）。 */
  offsetY: number;
  /** 容器总高 = total × rowH。 */
  totalHeight: number;
}

/**
 * 卡面窗口公式（深附录）：
 * ```text
 * visible = ceil(V / ROW)
 * start   = floor(scrollTop / ROW) − overscan
 * start   = clamp(start, 0, max(0, total − visible − 2×overscan))
 * end     = min(total, start + visible + 2×overscan)
 * ```
 * 不变式：`end − start ≤ ceil(V/ROW) + 2×overscan`（812px 下 ≤35）。
 * 纯函数：同参数幂等，不读 DOM；`total`/`viewportH` 为 0（隐藏 leaf）时返回 0 行，不除零。
 */
export function computeWindow(
  total: number,
  scrollTop: number,
  viewportH: number,
  rowH: number = DEFAULT_ROW_HEIGHT,
  overscan: number = DEFAULT_OVERSCAN,
): VirtualWindow {
  const totalRows = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const row = Number.isFinite(rowH) && rowH > 0 ? rowH : 0;
  const view = Number.isFinite(viewportH) ? Math.max(0, viewportH) : 0;
  if (totalRows === 0 || row === 0) {
    return { start: 0, end: 0, offsetY: 0, totalHeight: 0 };
  }
  const containerHeight = totalRows * row;
  if (view === 0) {
    // 隐藏 leaf（`containerEl.clientHeight=0`）：不挂行，交给 `resize` 重新算（C-02 §2.3）。
    return { start: 0, end: 0, offsetY: 0, totalHeight: containerHeight };
  }
  const buffer = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : 0));
  const visible = Math.ceil(view / row);
  const maxStart = Math.max(0, totalRows - visible - 2 * buffer);
  const top = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const start = Math.min(Math.max(Math.floor(top / row) - buffer, 0), maxStart);
  const end = Math.min(totalRows, start + visible + 2 * buffer);
  return { start, end, offsetY: start * row, totalHeight: containerHeight };
}

/** 行高变更（44→46）时按「行锚点」换算 scrollTop，误差 ≤1 行（边界表第 3 行）。 */
export function remapScrollTop(scrollTop: number, oldRowH: number, newRowH: number): number {
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(oldRowH) ||
    !Number.isFinite(newRowH) ||
    oldRowH <= 0 ||
    newRowH <= 0
  ) {
    return 0;
  }
  const anchorRow = Math.max(0, Math.round(Math.max(0, scrollTop) / oldRowH));
  return anchorRow * newRowH;
}

/** 挂载行（key = 路径 / 稳定 id）。`top` 是相对渲染层的坐标（= index×rowH − offsetY）。 */
export interface VirtualRow {
  key: string;
  index: number;
  top: number;
}

/** 已挂载行的句柄：只允许移动位置（不重建元素）。 */
export interface MountedRow {
  key: string;
  setTop(top: number): void;
}

/**
 * 渲染壳的宿主适配器（真实 DOM / 单测替身都实现这五个成员）。
 * 差异 patch：`mounted` 里留窗口内的、窗口外的 remove、新进窗口的 create，
 * 单帧成本 O(Δ)，不整段 `replaceChildren`（失败模式①）。
 */
export interface RowMount {
  readonly mounted: Map<string, MountedRow>;
  create(row: VirtualRow): MountedRow;
  remove(row: MountedRow): void;
  update(row: VirtualRow, handle: MountedRow): void;
  setOffset(offsetY: number): void;
  setTotalHeight(totalHeight: number): void;
}

export interface MountStats {
  added: number;
  removed: number;
  kept: number;
  mounted: number;
}

/** `mountVirtualRows(container, rows, win)`：只增删窗口差集（卡面接口契约）。 */
export function mountVirtualRows(
  mount: RowMount,
  rows: readonly VirtualRow[],
  win: VirtualWindow,
): MountStats {
  mount.setTotalHeight(win.totalHeight);
  mount.setOffset(win.offsetY);
  const wanted = new Set(rows.map((row) => row.key));
  let removed = 0;
  for (const [key, handle] of [...mount.mounted]) {
    if (!wanted.has(key)) {
      mount.remove(handle);
      mount.mounted.delete(key);
      removed += 1;
    }
  }
  let added = 0;
  let kept = 0;
  for (const row of rows) {
    const handle = mount.mounted.get(row.key);
    if (handle !== undefined) {
      mount.update(row, handle);
      kept += 1;
    } else {
      mount.mounted.set(row.key, mount.create(row));
      added += 1;
    }
  }
  return { added, removed, kept, mounted: mount.mounted.size };
}

/** rAF 调度器接口（浏览器传 `requestAnimationFrame`/`cancelAnimationFrame`，单测传假时钟）。 */
export interface FrameScheduler {
  request(handler: () => void): number;
  cancel(handle: number): void;
}

/**
 * scroll 合并器：只写 `pendingScrollTop`，单帧内连发 200 次 wheel 也只排 1 次 rAF
 * （边界表第 6 行 / 深附录「单帧成本 O(Δ)」）。`dispose()` 撤销句柄（C-02 §2.6）。
 */
export class ScrollFrameCoalescer {
  private handle: number | null = null;
  private pendingScrollTop: number | null = null;
  private disposed = false;

  constructor(
    private readonly onFrame: (scrollTop: number) => void,
    private readonly scheduler: FrameScheduler,
  ) {}

  /** 是否有已排队的帧（证据：单帧 200 次 push 后仍为 true 一次）。 */
  get hasPendingFrame(): boolean {
    return this.handle !== null;
  }

  get pending(): number | null {
    return this.pendingScrollTop;
  }

  push(scrollTop: number): void {
    if (this.disposed) {
      return;
    }
    this.pendingScrollTop = scrollTop;
    if (this.handle !== null) {
      return;
    }
    this.handle = this.scheduler.request(() => {
      this.handle = null;
      const top = this.pendingScrollTop;
      this.pendingScrollTop = null;
      if (top !== null) {
        this.onFrame(top);
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.handle !== null) {
      this.scheduler.cancel(this.handle);
    }
    this.handle = null;
    this.pendingScrollTop = null;
  }
}
