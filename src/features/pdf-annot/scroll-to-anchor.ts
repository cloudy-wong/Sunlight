/**
 * P-52 · 跳转定位（C-06 §4 + 边界表「点第 137 条 → 第 42 页」）。
 *
 * 口径（工单 §3 接口契约）：`scrollToAnchor(leaf, a): Promise<{ page, scrollTop }>`，
 * 「按 `page` 与 `rect.y` 定位，±0.5 页收敛，重复调用结果同值」。
 *
 * 三个容易踩的坑，这里各有一条防线：
 *  1. **0 基/1 基混用**（失败模式④）：`page` 一律 1 基（C-06 §1），`pageToTop(page) = (page-1)×H`；
 *     类型上把 1 基写在 `AnnotationFm.page` 的注释里，出口再 `Math.round` 回 1 基。
 *  2. **重复调用漂移**：目标 `scrollTop` 只由 `(page, rect.y, pageHeight)` 决定，是纯函数；
 *     第二次调用不会在已滚位置上再叠一次偏移。
 *  3. **宿主钳位**：视口内容不足时宿主会把 `scrollTop` 钳到上限，此时回报**实测**页而不是
 *     目标页，宁可让断言失败也不谎报收敛。
 */
import type { AnnotationFm } from "./anchor";

/** A4 纵向 1 页的高度（72dpi × 11in = 792px）；缩放时按 `PAGE_HEIGHT_PX × zoom/100`。 */
export const PAGE_HEIGHT_PX = 792;

/** 收敛容差：视口顶所在页与目标页差值 ≤ 0.5 页（卡面逐字）。 */
export const PAGE_TOLERANCE = 0.5;

/** 1 基页号 → 该页顶部的滚动偏移。 */
export function pageToTop(page: number, pageHeight: number = PAGE_HEIGHT_PX): number {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.round(page)) : 1;
  return round3((safePage - 1) * pageHeight);
}

/** 滚动偏移 → 1 基（小数）页号；`topToPage(0) === 1`。 */
export function topToPage(scrollTop: number, pageHeight: number = PAGE_HEIGHT_PX): number {
  if (!(pageHeight > 0)) {
    return 1;
  }
  return (Number.isFinite(scrollTop) ? scrollTop : 0) / pageHeight + 1;
}

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export interface ScrollTarget {
  /** 目标页（1 基）。 */
  page: number;
  scrollTop: number;
  /** scrollTop 落在目标页内的比例（0…1），由 `rect.y` 决定。 */
  offset_in_page: number;
}

/**
 * 纯函数目标解算：`scrollTop = (page-1)×H + rect.y×H`。
 * 同一 `(page, rect, pageHeight)` 恒等，所以「再点一次结果逐值相同」是构造性成立的。
 */
export function resolveScrollTarget(
  annotation: Pick<AnnotationFm, "page" | "rect">,
  pageHeight: number = PAGE_HEIGHT_PX,
): ScrollTarget {
  const rawPage = Number.isFinite(annotation.page) ? Math.max(1, Math.round(annotation.page)) : 1;
  const rawY = Array.isArray(annotation.rect) ? annotation.rect[1] : 0;
  const y = Number.isFinite(rawY) ? Math.min(1, Math.max(0, rawY)) : 0;
  const height = pageHeight > 0 ? pageHeight : PAGE_HEIGHT_PX;
  return {
    page: rawPage,
    scrollTop: round3((rawPage - 1) * height + y * height),
    offset_in_page: round3(y),
  };
}

/** 视口顶页号与目标页是否在 ±0.5 页内。 */
export function withinTolerance(
  targetPage: number,
  viewportTop: number,
  pageHeight: number = PAGE_HEIGHT_PX,
): boolean {
  return Math.abs(topToPage(viewportTop, pageHeight) - targetPage) <= PAGE_TOLERANCE;
}

/** 视图侧提供的最小滚动宿主（`margin-view` 实现，证据脚本可替换）。 */
export interface AnchorScrollHost {
  getPageHeight(): number;
  getScrollTop(): number;
  setScrollTop(next: number): void;
}

/** `scrollToAnchor()` 的入参形态：只认平台 `WorkspaceLeaf` 的这两个成员。 */
export interface AnchorScrollLeaf {
  view?: {
    getViewType?: () => string;
    getAnchorScrollHost?: () => AnchorScrollHost | null;
  };
}

export interface AnchorScrollResult {
  /** 实测视口顶所在页（1 基，四舍五入）；宿主钳位时可能与 `target_page` 不同。 */
  page: number;
  scrollTop: number;
  /** 纯函数解算出的目标页（1 基）。 */
  target_page: number;
  viewport_page: number;
  applied: boolean;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    const raf = (window as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
    if (typeof raf === "function") {
      raf(() => resolve());
      return;
    }
    window.setTimeout(resolve, 0);
  });
}

/**
 * 点到页边注 → 滚到该页并按 `rect.y` 定位。
 *
 * 宿主不存在（leaf 不是页边注视图）时**只解算不落盘**：返回同一个纯函数结果并标
 * `applied: false`，不抛错、不猜别的 leaf（C-06 §4.3 的「不自动猜测」同口径）。
 */
export async function scrollToAnchor(
  leaf: AnchorScrollLeaf | null | undefined,
  annotation: Pick<AnnotationFm, "page" | "rect">,
): Promise<AnchorScrollResult> {
  const host = leaf?.view?.getAnchorScrollHost?.() ?? null;
  const pageHeight = host?.getPageHeight() ?? PAGE_HEIGHT_PX;
  const target = resolveScrollTarget(annotation, pageHeight);
  if (host === null) {
    return {
      page: target.page,
      scrollTop: target.scrollTop,
      target_page: target.page,
      viewport_page: target.page,
      applied: false,
    };
  }
  host.setScrollTop(target.scrollTop);
  await nextFrame();
  const appliedTop = host.getScrollTop();
  const viewportPage = topToPage(appliedTop, pageHeight);
  return {
    // `page` = 视口顶所在的那一页（1 基，`floor`）：视口顶落在第 42 页中部时仍是 42，
    // 正好贴页顶时进位到下一页；小数进度另给 `viewport_page`，A1 的 ±0.5 页判据用它。
    page: Math.max(1, Math.floor(viewportPage)),
    scrollTop: round3(appliedTop),
    target_page: target.page,
    viewport_page: round3(viewportPage),
    applied: true,
  };
}
