/**
 * P-52 · F11/L5「触控命中区 ≥44×44 且不侵入正文」。
 *
 * 契约（工单 §3 接口契约）：`hitAreaOf(el: HTMLElement): Rect`（外扩到 44×44，
 * 且与正文容器求交为空）。第二个参数是可选扩展，不改变上面这条调用形态。
 *
 * 口径：
 *  - 44 是**视觉矩形之外的可点区域**下限（W3C/Apple 触控目标），页边注正文本身可以更矮，
 *    命中矩形由 `getBoundingClientRect()` 向外补；
 *  - 补边**只向远离正文容器的一侧长**（左栏向左、右栏向右、单列时向下），这样
 *    「命中区与正文交集为空」是构造出来的，而不是事后裁出来的；
 *  - `clampOutside()` 是兜底：G 取 `clamp(200px, 22vw, 280px)` 时永远用不上，但窄屏/极端
 *    transform 下若不慎长进正文，它会平移整个命中矩形（不改尺寸），保证 A4 的
 *    「与正文容器交集=0」不靠运气。
 */
import { rectHeight, rectWidth, rectsIntersect, rectOf, type Rect, type RectReadable } from "./overlap-check";

/** 触控命中区下限（px，双向）。 */
export const MIN_TOUCH_PX = 44;

/** 布局不变量：页边注与正文之间的最小间距（工单 §3 布局不变量 8px）。 */
export const BODY_GAP_PX = 8;

/**
 * 把矩形在**远离 `avoid` 的方向**撑到 `min × min`。
 * 某一维已经够大就不动；`avoid` 缺省（无正文容器）时按居中撑。
 */
export function expandToMinSize(rect: Rect, min: number = MIN_TOUCH_PX, avoid: Rect | null = null): Rect {
  const grow = (lo: number, hi: number, avoidLo: number, avoidHi: number): [number, number] => {
    const size = hi - lo;
    if (size >= min) {
      return [lo, hi];
    }
    const need = min - size;
    if (avoid === null) {
      return [lo - need / 2, hi + need / 2];
    }
    const center = (lo + hi) / 2;
    const avoidCenter = (avoidLo + avoidHi) / 2;
    // 中心在正文左侧/上方 → 向负方向长（远离正文）；否则向正方向长。
    return center <= avoidCenter ? [lo - need, hi] : [lo, hi + need];
  };
  const [left, right] = grow(rect.left, rect.right, avoid?.left ?? 0, avoid?.right ?? 0);
  const [top, bottom] = grow(rect.top, rect.bottom, avoid?.top ?? 0, avoid?.bottom ?? 0);
  return { left, top, right, bottom };
}

/**
 * 兜底：整块平移到 `forbidden` 之外（尺寸不变）。
 * 只沿水平方向让位——页边注永远在正文左右（宽屏）或下方（单列），水平让位更贴近语义；
 * 单列模式下 `expandToMinSize` 已向下长，这里不会触发。
 */
export function clampOutside(rect: Rect, forbidden: Rect, gap: number = BODY_GAP_PX): Rect {
  if (!rectsIntersect(rect, forbidden).hit) {
    return rect;
  }
  const width = rectWidth(rect);
  const height = rectHeight(rect);
  const center = (rect.left + rect.right) / 2;
  const forbiddenCenter = (forbidden.left + forbidden.right) / 2;
  const left = center <= forbiddenCenter ? forbidden.left - gap - width : forbidden.right + gap;
  return { left, top: rect.top, right: left + width, bottom: rect.top + height };
}

export interface HitAreaOptions {
  /** 正文容器实测矩形；给了就保证「命中区 ∩ 正文 = ∅」。 */
  avoid?: Rect | null;
  min?: number;
}

/**
 * 命中区读数的唯一入口：先取 DOM 实测矩形，再按 `avoid` 向外撑到 44×44，最后兜底平移。
 * 返回的矩形与正文容器交集必为空（`avoid` 给定时）。
 */
export function hitAreaOf(el: RectReadable, options: HitAreaOptions = {}): Rect {
  const min = options.min ?? MIN_TOUCH_PX;
  const avoid = options.avoid ?? null;
  const visual = rectOf(el);
  const expanded = expandToMinSize(visual, min, avoid);
  return avoid === null ? expanded : clampOutside(expanded, avoid);
}

/** A4 的读数形状：20 条页边注逐条命中区 + 汇总。 */
export interface HitAreaReport {
  count: number;
  min_width: number;
  min_height: number;
  intrusions: number;
  under_min: number;
  rows: Array<{ index: number; id: string; width: number; height: number; area: number }>;
}

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 逐条算命中区并汇总（`avoid` 给定时 `intrusions` 必为 0 才是 pass）。 */
export function measureHitAreas(
  notes: readonly (RectReadable & { dataset?: Record<string, string | undefined> })[],
  avoid: Rect | null,
  min: number = MIN_TOUCH_PX,
): HitAreaReport {
  const rows: HitAreaReport["rows"] = [];
  let minWidth = Number.POSITIVE_INFINITY;
  let minHeight = Number.POSITIVE_INFINITY;
  let intrusions = 0;
  let underMin = 0;
  notes.forEach((note, index) => {
    const area = hitAreaOf(note, { avoid, min });
    const width = round3(rectWidth(area));
    const height = round3(rectHeight(area));
    rows.push({
      index,
      id: note.dataset?.["annotationId"] ?? `#${index}`,
      width,
      height,
      area: round3(width * height),
    });
    minWidth = Math.min(minWidth, width);
    minHeight = Math.min(minHeight, height);
    if (width < min || height < min) {
      underMin += 1;
    }
    if (avoid !== null && rectsIntersect(area, avoid).hit) {
      intrusions += 1;
    }
  });
  return {
    count: rows.length,
    min_width: rows.length === 0 ? 0 : round3(minWidth),
    min_height: rows.length === 0 ? 0 : round3(minHeight),
    intrusions,
    under_min: underMin,
    rows,
  };
}
