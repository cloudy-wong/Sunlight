/**
 * P-23 · A2/A5 · 甘特条布局（纯函数、零 I/O、零 `obsidian` import）。
 *
 * 卡面算法（第 3 节动作 2 + 深度附录「算法」）：
 * ```text
 * x = daysBetween(rangeStart, start) × DAYW
 * w = (daysBetween(start, due) + 1) × DAYW
 * ```
 * `daysBetween` 只用 `core/time/dates.ts` 的本地日历日差（`ymdToUtc` 后整除 86400000），
 * 与本地时区 / DST 解耦仍得整数（C-07 §1 第 2 条；D8-04 失败模式）。
 *
 * 边界表（5 行）里本文件负责其中的几何部分：
 *  - `start` 晚于 `due`（顺序写反）→ 条宽取 1 个 `DAYW`，行标 `BAR-BAD-RANGE`，视图继续渲染；
 *  - `due: 2026-13-45`（非法）→ 行标 `BAR-BAD-DATE`，按 `due` 排序排最后，不抛异常；
 *  - `depends_on` 指向已删笔记 → 条按原 `start` 画（`missingDeps>0` 记 `DEP-MISSING`，条尾虚线）。
 *
 * 顺延值只进 `bar.shifted`（`string | null`）：本模块**不写回 frontmatter**，也不修改入参。
 */
import { addDays, daysBetween, isValidIsoDate, type IsoDate } from "../../../core/time/dates";

/** DAYW 三档：`day` 48px / `week` 24px / `quarter` 4px（卡面「DAYW 三档 48/24/4」）。 */
export const DAY_WIDTH = { day: 48, week: 24, quarter: 4 } as const;

export type GanttZoom = keyof typeof DAY_WIDTH;

/** 合法缩放档（顺序即工具栏按钮顺序）。 */
export const GANTT_ZOOMS: readonly GanttZoom[] = ["day", "week", "quarter"];

/** 非法/缺失 zoom 的回退档（卡面动作 3 + D8-02）。 */
export const DEFAULT_GANTT_ZOOM: GanttZoom = "week";

/** 甘特行高 28px（深度附录：`ROW=28`）。 */
export const GANTT_ROW_HEIGHT = 28 as const;

/** 延迟加载骨架行数（卡面 A3：`[data-gantt-skeleton]` 计数 = 8）。 */
export const GANTT_SKELETON_ROWS = 8 as const;

/** 默认时间窗 90 天（C-02 §1 `sunlight-gantt` 行）。 */
export const GANTT_WINDOW_DAYS = 90 as const;

/** 条问题标记（边界表 5 行用到的三种）。 */
export type BarIssue = "BAR-BAD-RANGE" | "BAR-BAD-DATE" | "DEP-MISSING";

export const BAR_ISSUES: readonly BarIssue[] = ["BAR-BAD-RANGE", "BAR-BAD-DATE", "DEP-MISSING"];

/** `shiftByDependencies()` 的单节点结果（P-24 `ShiftedStart` 的结构子集，避免 duplicate 类型）。 */
export interface ShiftedStartLike {
  start: string;
  blocked: boolean;
  shifted: boolean;
}

/** `layoutBars` 的输入行：`start`/`due` 是 frontmatter 原值（合法性与否都照收）。 */
export interface BarRow {
  /** 笔记路径（稳定 id，DOM `data-path`）。 */
  path: string;
  /** 标题（行首标签）。 */
  title?: string;
  /** C-01 §2 status（只用于上色，不参与几何）。 */
  status?: string;
  start?: string;
  due?: string;
  /** 直接前置里指向不存在笔记的条数（>0 → `DEP-MISSING`）。 */
  missingDeps?: number;
  /** 依赖顺延结果（只读；只进 `bar.shifted`）。 */
  shift?: ShiftedStartLike;
}

/** 一条甘特条：几何 + 问题标记 + 顺延快照。 */
export interface Bar {
  /** 笔记路径。 */
  path: string;
  /** 在排序后行序里的下标（0-based，DOM 行窗口按它取）。 */
  index: number;
  title: string;
  /** C-01 §2 status（渲染上色用）。 */
  status: string;
  /** 有效起点（有顺延则取顺延值）。 */
  start: string;
  /** frontmatter 原 `start`（未顺延；只读，绝不回写）。 */
  baseStart: string;
  due: string;
  /** 顺延后的 `start`；未顺延 / 无顺延值为 `null`（卡面：顺延值只进 `bar.shifted`）。 */
  shifted: string | null;
  /** 任一直接前置未 `done`（P-24 `blocked`）：条按原 `start` 画。 */
  blocked: boolean;
  /** 左端像素 = `daysBetween(rangeStart, start) × dayWidth`。 */
  x: number;
  /** 条宽像素 = `(daysBetween(start, due) + 1) × dayWidth`。 */
  w: number;
  issues: BarIssue[];
}

export interface LayoutOptions {
  /** 时间窗左端（`YYYY-MM-DD`）；非法值退回 1970-01-01，不抛异常。 */
  rangeStart: IsoDate;
  /** 每天的像素宽（`DAY_WIDTH[zoom]`）。 */
  dayWidth: number;
}

export function isGanttZoom(value: unknown): value is GanttZoom {
  return typeof value === "string" && (GANTT_ZOOMS as readonly string[]).includes(value);
}

/** zoom → 每天像素；非法 zoom 回退 `week`（D8-02：`parseGanttState` 之前也不抛）。 */
export function dayWidthFor(zoom: unknown): number {
  return isGanttZoom(zoom) ? DAY_WIDTH[zoom] : DAY_WIDTH[DEFAULT_GANTT_ZOOM];
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 行 → 条（卡面 `layoutBars(rows, {rangeStart, dayWidth})`）。
 *
 * 纯函数：不读时钟/随机数/`obsidian`；不改入参；同输入两次调用逐字节相等。
 * 返回按 `due` 升序（`due` 非法排最后，同键按 path 稳定兜底），`index` 即输出顺序。
 */
export function layoutBars(rows: readonly BarRow[], options: LayoutOptions): Bar[] {
  const rangeStart: IsoDate = isValidIsoDate(options.rangeStart) ? options.rangeStart : "1970-01-01";
  const dayWidth =
    Number.isFinite(options.dayWidth) && options.dayWidth > 0
      ? options.dayWidth
      : DAY_WIDTH[DEFAULT_GANTT_ZOOM];

  const bars: Bar[] = rows.map((row) => {
    const baseStart = textOf(row.start);
    const due = textOf(row.due);
    const issues: BarIssue[] = [];
    const shift = row.shift;
    const shiftedStart =
      shift !== undefined && shift.shifted && isValidIsoDate(shift.start) ? shift.start : null;
    const start = shiftedStart ?? baseStart;
    const blocked = shift?.blocked === true;

    let x = 0;
    let w = dayWidth;
    if (!isValidIsoDate(start) || !isValidIsoDate(due)) {
      // 边界表第 3 行：坏日期不抛异常，标 BAR-BAD-DATE，坐标退化到 1 个 DAYW。
      issues.push("BAR-BAD-DATE");
    } else if (start > due) {
      // 边界表第 2 行：顺序写反，条宽取 1 个 DAYW，仍按 start 定位。
      x = daysBetween(rangeStart, start) * dayWidth;
      w = dayWidth;
      issues.push("BAR-BAD-RANGE");
    } else {
      x = daysBetween(rangeStart, start) * dayWidth;
      w = (daysBetween(start, due) + 1) * dayWidth;
    }
    if ((row.missingDeps ?? 0) > 0) {
      // 边界表第 4 行：前置已删 → 按原 start 画，条尾虚线 + DEP-MISSING。
      issues.push("DEP-MISSING");
    }

    return {
      path: row.path,
      index: 0,
      title: textOf(row.title) || row.path,
      status: textOf(row.status) || "todo",
      start,
      baseStart,
      due,
      shifted: shiftedStart,
      blocked,
      x,
      w,
      issues,
    };
  });

  bars.sort((left, right) => {
    const leftBad = left.issues.includes("BAR-BAD-DATE");
    const rightBad = right.issues.includes("BAR-BAD-DATE");
    if (leftBad || rightBad) {
      // 坏日期恒排最后（不随 due 排序翻转；C-07 T-01 同口径），同键按 path 兜底。
      return leftBad === rightBad ? left.path.localeCompare(right.path) : leftBad ? 1 : -1;
    }
    const byDue = left.due.localeCompare(right.due);
    return byDue !== 0 ? byDue : left.path.localeCompare(right.path);
  });
  bars.forEach((bar, index) => {
    bar.index = index;
  });
  return bars;
}

/* ------------------------------------------------------------------------- */
/* 应用顺延（G6-08 C：显式命令写回 frontmatter start）                          */
/* ------------------------------------------------------------------------- */

/** 一条待写回记录：`path` 的唯一 `start` 目标值。 */
export interface ShiftWrite {
  path: string;
  start: string;
}

/**
 * 从当前模型挑出「待写回」的条：`shifted !== null` 且 `shifted !== baseStart`。
 *
 * 纯函数：不改入参、不读 DOM；按 `path` 去重（同一笔记若在模型里重复出现，只保留首条）。
 * 注意本函数只生成写计划，真正落盘由视图 / 命令在**二次确认后**调用 `writeFrontMatter`。
 */
export function shiftWrites(bars: readonly Bar[]): ShiftWrite[] {
  const seen = new Set<string>();
  const out: ShiftWrite[] = [];
  for (const bar of bars) {
    if (bar.shifted === null || bar.shifted === bar.baseStart) {
      continue;
    }
    if (bar.path.length === 0 || seen.has(bar.path)) {
      continue;
    }
    seen.add(bar.path);
    out.push({ path: bar.path, start: bar.shifted });
  }
  return out;
}

/** 画布宽度：至少一个 90 天时间窗，再按最右条撑开（`x + w + 一天`）。 */
export function ganttCanvasWidth(
  bars: readonly Bar[],
  dayWidth: number,
  windowDays: number = GANTT_WINDOW_DAYS,
): number {
  const width = Number.isFinite(dayWidth) && dayWidth > 0 ? dayWidth : DAY_WIDTH[DEFAULT_GANTT_ZOOM];
  const days = Number.isFinite(windowDays) && windowDays > 0 ? Math.floor(windowDays) : GANTT_WINDOW_DAYS;
  let right = days * width;
  for (const bar of bars) {
    if (Number.isFinite(bar.x) && Number.isFinite(bar.w)) {
      right = Math.max(right, bar.x + bar.w + width);
    }
  }
  return right;
}

/**
 * 拖条右端改 `due` 的纯换算（A5 写路径的几何部分）：`due' = due + round(dx / dayWidth)` 天。
 * 返回 `null` = 输入非法（不写库）；`dx=0` 原样返回（不产生写事件）。
 */
export function resizeDue(due: IsoDate, deltaPx: number, dayWidth: number): IsoDate | null {
  if (!isValidIsoDate(due) || !Number.isFinite(deltaPx)) {
    return null;
  }
  if (!Number.isFinite(dayWidth) || dayWidth <= 0) {
    return null;
  }
  const days = Math.round(deltaPx / dayWidth);
  return days === 0 ? due : addDays(due, days);
}

/* ------------------------------------------------------------------------- */
/* 依赖箭头（completeness P2-gantt）                                          */
/* ------------------------------------------------------------------------- */

export interface ArrowEdge {
  from: string;
  to: string;
}

export interface DependencyArrow {
  from: string;
  to: string;
  fromIndex: number;
  toIndex: number;
  /** SVG path 的 `d`（直角折线，终点留 2px 给箭头头部）。 */
  d: string;
}

export interface ArrowOptions {
  rowHeight?: number;
  barTop?: number;
  barHeight?: number;
  /** 当前窗口的 `translateY`（与行的 `index*ROW - offsetY` 同口径）。 */
  offsetY?: number;
  /** 折线水平段的最小留白。 */
  gap?: number;
}

/**
 * 依赖边 → 箭头几何（纯函数、零 DOM）。
 * 目标在右：`M x1 y1 H x2-gap V y2 H x2-2`；目标在左：先向右折 `gap` 再纵向再回折。
 * 缺失节点/自环直接跳过。
 */
export function dependencyArrows(
  edges: readonly ArrowEdge[],
  bars: readonly Bar[],
  options: ArrowOptions = {},
): DependencyArrow[] {
  const rowHeight = options.rowHeight ?? GANTT_ROW_HEIGHT;
  const barTop = options.barTop ?? 5;
  const barHeight = options.barHeight ?? 18;
  const offsetY = options.offsetY ?? 0;
  const gap = options.gap ?? 8;
  const byPath = new Map<string, Bar>();
  for (const bar of bars) {
    byPath.set(bar.path, bar);
  }
  const out: DependencyArrow[] = [];
  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const from = byPath.get(edge.from);
    const to = byPath.get(edge.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const x1 = from.x + from.w;
    const x2 = to.x;
    const y1 = from.index * rowHeight + barTop + barHeight / 2 - offsetY;
    const y2 = to.index * rowHeight + barTop + barHeight / 2 - offsetY;
    const d =
      x2 >= x1 + gap * 2
        ? `M ${x1} ${y1} H ${x2 - gap} V ${y2} H ${x2 - 2}`
        : `M ${x1} ${y1} H ${x1 + gap} V ${y2} H ${x2 - 2}`;
    out.push({ from: edge.from, to: edge.to, fromIndex: from.index, toIndex: to.index, d });
  }
  return out;
}

/** 行的可见窗口（深度附录：`first = floor(scrollTop/ROW) − 8`、`last = first + ceil(V/ROW) + 16`）。 */
export interface RowWindow {
  start: number;
  end: number;
  rows: number;
}

/**
 * 一帧要挂的条行：上缓冲 `ROW_OVERSCAN=8`、下缓冲 16（与 P-16 `computeWindow` 同口径）；
 * DOM 条数上界 `ceil(V/ROW) + 16`。空容器/隐藏 leaf 返回 0 行，不除零。
 */
export function barWindow(
  total: number,
  scrollTop: number,
  viewportH: number,
  rowHeight: number = GANTT_ROW_HEIGHT,
  overscan: number = 8,
): RowWindow {
  const rows = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const row = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : GANTT_ROW_HEIGHT;
  const view = Number.isFinite(viewportH) ? Math.max(0, viewportH) : 0;
  if (rows === 0 || view === 0) {
    return { start: 0, end: 0, rows: 0 };
  }
  const buffer = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : 0));
  const visible = Math.ceil(view / row);
  const top = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const maxStart = Math.max(0, rows - visible - 2 * buffer);
  const start = Math.min(Math.max(Math.floor(top / row) - buffer, 0), maxStart);
  const end = Math.min(rows, start + visible + 2 * buffer);
  return { start, end, rows: end - start };
}
