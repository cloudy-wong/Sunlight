/**
 * T24 · 任务表格/卡片统一分页（纯逻辑）。
 *
 * 顺序固定：筛选 → 排序 → 分页 → 渲染。分页结果只渲染当前页；
 * 页码在筛选/排序/删除/刷新后由 resolvePage 自动夹取，末页删空回退到新的最后一页。
 */
export const DEFAULT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 200, 500] as const;

export interface PageInfo {
  /** 当前页（1-based，已夹取到 1..pageCount）。 */
  readonly page: number;
  readonly pageCount: number;
  readonly pageSize: number;
  /** 筛选后的总行数。 */
  readonly total: number;
  /** 当前页范围 [start, end]（1-based；总数为 0 时为 0–0）。 */
  readonly start: number;
  readonly end: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
}

export interface PageSlice<T> {
  readonly rows: T[];
  readonly info: PageInfo;
}

/** 页容量归一：有效整数 1..1000；否则回退 200。 */
export function normalizePageSize(raw: unknown, fallback = 200): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 1000) {
    return raw;
  }
  return fallback;
}

export function pageCountOf(total: number, pageSize: number): number {
  const size = normalizePageSize(pageSize);
  const count = Math.ceil(Math.max(0, total) / size);
  return count < 1 ? 1 : count;
}

/** 夹取页码：无效值回退 1；大于总页数时回退到最后一页。 */
export function clampPage(page: number, total: number, pageSize: number): number {
  const count = pageCountOf(total, pageSize);
  if (!Number.isFinite(page)) {
    return 1;
  }
  const integer = Math.trunc(page);
  if (integer < 1) {
    return 1;
  }
  return integer > count ? count : integer;
}

export function pageInfoOf(total: number, requestedPage: number, requestedSize: unknown): PageInfo {
  const pageSize = normalizePageSize(requestedSize);
  const pageCount = pageCountOf(total, pageSize);
  const page = clampPage(requestedPage, total, pageSize);
  const safeTotal = Math.max(0, Math.trunc(total));
  const start = safeTotal === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = safeTotal === 0 ? 0 : Math.min(page * pageSize, safeTotal);
  return {
    page,
    pageCount,
    pageSize,
    total: safeTotal,
    start,
    end,
    hasPrev: page > 1,
    hasNext: page < pageCount,
  };
}

export function paginateRows<T>(rows: readonly T[], requestedPage: number, requestedSize: unknown): PageSlice<T> {
  const info = pageInfoOf(rows.length, requestedPage, requestedSize);
  const offset = (info.page - 1) * info.pageSize;
  return { rows: rows.slice(offset, offset + info.pageSize), info };
}

/** 页码选项：默认容量集合；如当前页容量不在选项内则补充进去以保持显示一致。 */
export function pageSizeOptions(current: unknown): number[] {
  const size = normalizePageSize(current);
  const options = new Set<number>(DEFAULT_PAGE_SIZE_OPTIONS as readonly number[]);
  options.add(size);
  return Array.from(options).sort((a, b) => a - b);
}
