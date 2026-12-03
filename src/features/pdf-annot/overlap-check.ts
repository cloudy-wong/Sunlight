/**
 * P-52 · F11/L3「正文区域无遮挡」的读数层：**只读 DOM 实测矩形**，不按 CSS 推断。
 *
 * 契约（工单 §3 接口契约，逐字）：
 *   `type Rect = { left; top; right; bottom }`
 *   `rectsIntersect(a, b): { hit: boolean; area: number }`
 *   `A = max(0, min(r1,r2) - max(l1,l2)) × max(0, min(b1,b2) - max(t1,t2))`
 *
 * 为什么单独成文件而不是塞进视图：断言 A1/A4 要对**真实渲染结果**求交，纯函数才能在
 * Node 单测、证据脚本和 Obsidian 渲染进程三处跑同一份逻辑（与 `anchor.ts` 同口径）。
 *
 * 注意与 `anchor.ts` 的 `Rect` 区分：那里的 `Rect` 是归一化矩形 `[x,y,w,h]`（0…1，frontmatter
 * 里的存储形态），这里的 `Rect` 是 **DOM 视口坐标的四边框**（工单接口契约的命名）。两者不互换。
 */

/** DOM 矩形（视口坐标系，CSS px；与 `getBoundingClientRect()` 同口径）。 */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 零矩形：不进统计、也不与任何东西相交。 */
export const ZERO_RECT: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

export function rectWidth(rect: Rect): number {
  return Math.max(0, rect.right - rect.left);
}

export function rectHeight(rect: Rect): number {
  return Math.max(0, rect.bottom - rect.top);
}

/** 定点到 6 位小数：面积比较只看「是否 >0」，但要避免 1e-15 级浮点噪声。 */
function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 两矩形交集：`area` 严格按契约公式算，`hit` 只在面积 >0 时为真。
 *
 * 边界：贴边（`a.right === b.left`）面积 0 → `hit: false`（正文与页边注之间留 8px，
 * 贴边不算遮挡）；任一矩形宽/高为 0 → 不相交（空矩形不进统计，见边界表最后一行）。
 */
export function rectsIntersect(a: Rect, b: Rect): { hit: boolean; area: number } {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (!(width > 0) || !(height > 0)) {
    return { hit: false, area: 0 };
  }
  const area = round6(width * height);
  return { hit: area > 0, area };
}

/** 契约公式的直写形态（`rectsIntersect().area` 的别名，给证据脚本读数用）。 */
export function overlapArea(a: Rect, b: Rect): number {
  return rectsIntersect(a, b).area;
}

/** 能给出 `getBoundingClientRect()` 的最小形状（真实 Element 与测试替身都满足）。 */
export interface RectReadable {
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width?: number;
    height?: number;
  };
}

/**
 * DOM 实测矩形。**不读 offsetWidth/clientWidth、不读 CSS 变量**——A1 的口径是
 * 「逐档对每条页边注与正文容器求 DOM 矩形交集」，所以只能取 `getBoundingClientRect()`。
 * 不用 `width/height` 字段：不同实现对 transform/zoom 的折算不一致，左右下三边更稳。
 */
export function rectOf(el: RectReadable): Rect {
  const box = el.getBoundingClientRect();
  return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
}

/** 一条实测样本：`index` 是渲染顺序（0 基），`id` 是 `annotation_id`。 */
export interface OverlapSample {
  index: number;
  id: string;
  rect: Rect;
}

/** 交集报告：A1 逐值比对的形状（`overlap_count` / `overlap_area_max`）。 */
export interface OverlapReport {
  measured: number;
  overlap_count: number;
  overlap_area_max: number;
  overlaps: Array<{ index: number; id: string; area: number }>;
}

/**
 * 对一批样本求交。O(k)（k = 当页/当窗口的页边注数），逐条 O(1)。
 * 宽或高为 0 的样本（`quote` 空 + `rect=[0,0,0,0]` 的 D3 占位）**不进统计**：
 * 它们没有可比较的矩形，计入只会让 `measured` 虚高（边界表最后一行）。
 */
export function summarizeOverlaps(samples: readonly OverlapSample[], body: Rect): OverlapReport {
  const overlaps: Array<{ index: number; id: string; area: number }> = [];
  let measured = 0;
  let areaMax = 0;
  for (const sample of samples) {
    if (rectWidth(sample.rect) <= 0 || rectHeight(sample.rect) <= 0) {
      continue;
    }
    measured += 1;
    const { area } = rectsIntersect(sample.rect, body);
    if (area > 0) {
      overlaps.push({ index: sample.index, id: sample.id, area });
      if (area > areaMax) {
        areaMax = area;
      }
    }
  }
  return {
    measured,
    overlap_count: overlaps.length,
    overlap_area_max: round6(areaMax),
    overlaps,
  };
}

/** 直接读 DOM：`body` 与一批页边注元素。证据链里唯一允许的「真几何」入口。 */
export function measureOverlap(
  body: RectReadable,
  notes: readonly (RectReadable & { dataset?: Record<string, string | undefined> })[],
): OverlapReport {
  const bodyRect = rectOf(body);
  const samples: OverlapSample[] = notes.map((note, index) => ({
    index,
    id: note.dataset?.["annotationId"] ?? `#${index}`,
    rect: rectOf(note),
  }));
  return summarizeOverlaps(samples, bodyRect);
}
