/**
 * P-64 / F7-L3 · Life OS 趋势图：原生 SVG `polyline`，缺失日断段、不补 0。
 *
 * 口径（卡片「算法」段逐字）：
 *  - 单遍扫描 N 个日键（O(N)），把**连续有值段**切成子数组，每段 1 条 `polyline`；
 *    360 天 + 40 天缺失时上界 `ceil(360/2)+1`，本卡 A1 的 90 天/缺 12 天实测 4 段（≤41）。
 *  - 坐标是线性变换：`x = i/(N-1)*W`、`y = H - (v-min)/(max-min)*H`；
 *    `W` = `CHART_WIDTH`（token `chart-width`），`H` = `CHART_PLOT_HEIGHT`（token `chart-plot-height`），
 *    都来自 `viewBox` 与 design token，不用 CSS 百分比（避免重排时重算）。
 *  - `max-min=0` 时 Y 轴兜底 `[0,1]`（边界表第 2 行：全为 0 时画一条水平线、不除零）。
 *  - 每个数据点**不建 DOM 节点**：3 条趋势 = 3 个 `<polyline>`（失败模式 ① 的反面）。
 *    每个日刻度 1 个 `[data-cell]`（`N` 个，≤`N×3`，A3 的代理指标）。
 *
 * 纯函数 + DOM 构造；不读时钟、不读 vault、不写库。`document` 由调用方注入环境（Obsidian/单测 shim）。
 * 颜色/字号/间距逐值取自 `docs/design-tokens.md`（本卡新建）。
 */
import type { SeriesPoint } from "./trend";
import { t } from "../../core/i18n/index";
import { CHART_GRID_COLOR, CHART_MUTED_COLOR, METRIC_COLORS } from "../../ui/palette";

/** 三条趋势的 metric（与 P-63 的 `TrendMetric` 同值，本卡不新增字段名）。 */
export type ChartMetric = "sleep_hours" | "exercise_min" | "spend";

/** design token §1：三条折线各一色（唯一色板见 src/ui/palette.ts；此处仅为兼容旧引用）。 */
export const SERIES_COLORS: Readonly<Record<string, string>> = METRIC_COLORS;

/** design token §1/§3：坐标轴与刻度文字。 */
const GRID_COLOR = CHART_GRID_COLOR;
const MUTED_COLOR = CHART_MUTED_COLOR;
/** P-71 · A3：SVG 文本填充走设计 token（暗色主题下 MUTED_COLOR 在深底上只有 3.5:1，不达标）。
 *  属性仍写 MUTED_COLOR 供单测/静态检查读；样式覆盖用 var(--sl-color-muted) 让暗色生效。 */
const MUTED_FILL_TOKEN = "var(--sl-ink-2, #5b6270)";
const TICK_FONT_SIZE = 11;

/** design token §2：`chart-width` / `chart-plot-height` / `chart-axis-height`。 */
export const CHART_WIDTH = 720;
export const CHART_PLOT_HEIGHT = 160;
export const CHART_AXIS_HEIGHT = 40;
export const CHART_VIEWBOX_HEIGHT = CHART_PLOT_HEIGHT + CHART_AXIS_HEIGHT;

const SVG_NS = "http://www.w3.org/2000/svg";

/** 一条趋势输入：`metric` + `trend()` 输出的 `series`（逐日 `value|null`）。 */
export interface TrendSeries {
  readonly metric: string;
  readonly points: readonly SeriesPoint[];
}

export interface BuildChartOptions {
  /** `viewBox` 宽（缺省 token `chart-width`）。 */
  readonly width?: number;
  /** 绘图区高（缺省 token `chart-plot-height`）。 */
  readonly height?: number;
  /** 主指标：写进 `data-metric`，并排在图例第一位；缺省取第一条。 */
  readonly metric?: string;
}

export interface SeriesGeometry {
  readonly metric: string;
  /** 有值天数（`null` 不计）。 */
  readonly points: number;
  /** 连续有值段数（= `<polyline>` 条数）。 */
  readonly segments: number;
  readonly segmentLengths: number[];
  readonly min: number | null;
  readonly max: number | null;
  /** `[min,max]`；`max-min=0` 时为兜底 `[0,1]`。 */
  readonly domain: readonly [number, number];
  /** 逐日值（`null` = 缺失，不补 0）。 */
  readonly values: ReadonlyArray<number | null>;
  /** 逐日顶点（缺失日为 `null`）；`y` 已按 `[0,H]` 兜底裁剪。 */
  readonly coords: ReadonlyArray<{ x: number; y: number } | null>;
  /** 每条折线的 `points` 属性原文（与 DOM 上的一致）。 */
  readonly polylinePoints: string[];
  /** 有值日被裁剪过（只在 `max-min=0` 且值 >1 的退化情形出现）。 */
  readonly clamped: boolean;
}

export interface ChartTick {
  readonly index: number;
  readonly date: string;
  readonly x: number;
  /** 是否渲染可见日期标签（每 7 天一个：`i % 7 === 0`，A2 的「13 个 → 5 个」口径）。 */
  readonly label: boolean;
}

export interface ChartModel {
  readonly svg: SVGElement;
  /** 全部折线的点数合计（per-series 见 `series[i].points`）。 */
  readonly points: number;
  /** 全部折线段数合计（per-series 见 `series[i].segments`）。 */
  readonly segments: number;
  readonly series: SeriesGeometry[];
  readonly ticks: ChartTick[];
  readonly width: number;
  readonly plotHeight: number;
  /** 悬停文本：有值 → `日期 数值`；缺失 → `日期 —`（A6 的「悬停缺失日显示 —」）。 */
  hoverAt(index: number, metric?: string): string;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(value >= 100 ? 2 : 1).replace(/\.0$/, "");
}

/** 缺失日的悬停文本固定 `—`（C-01 §1 第 4 条：键缺失 = 未知）。 */
export function hoverText(point: SeriesPoint): string {
  return `${point.date} ${point.value === null ? "—" : formatValue(point.value)}`;
}

function createSvgElement(name: string): Element {
  const doc = (globalThis as { document?: Document }).document;
  if (doc === undefined) {
    throw new Error("buildChart: 缺少 document（Obsidian 渲染进程或单测 DOM shim）");
  }
  return doc.createElementNS(SVG_NS, name);
}

function setAttrs(el: Element, attrs: Record<string, string | number>): void {
  for (const [name, value] of Object.entries(attrs)) {
    el.setAttribute(name, String(value));
  }
}

/** 一条趋势的几何：单遍扫描切段 + 线性映射。 */
export function computeSeriesGeometry(
  series: TrendSeries,
  width: number,
  plotHeight: number,
): SeriesGeometry {
  const points = series.points;
  const values: Array<number | null> = [];
  const coords: Array<{ x: number; y: number } | null> = [];
  const segmentLengths: number[] = [];
  const polylinePoints: string[] = [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let count = 0;

  for (const point of points) {
    const value = point.value;
    values.push(value);
    if (value === null) {
      continue;
    }
    count += 1;
    if (value < min) min = value;
    if (value > max) max = value;
  }

  const empty = count === 0;
  const degenerate = !empty && min === max;
  const domain: [number, number] = empty || degenerate ? [0, 1] : [min, max];
  const [low, high] = domain;
  const span = high - low;
  const denominator = points.length - 1;
  let clamped = false;

  let start = -1;
  for (let index = 0; index < points.length; index += 1) {
    const value = values[index] ?? null;
    if (value === null) {
      if (start !== -1) {
        segmentLengths.push(index - start);
        start = -1;
      }
      coords.push(null);
      continue;
    }
    const x = denominator <= 0 ? 0 : round2((index / denominator) * width);
    let y = round2(plotHeight - ((value - low) / span) * plotHeight);
    if (y < 0) {
      y = 0;
      clamped = true;
    } else if (y > plotHeight) {
      y = plotHeight;
      clamped = true;
    }
    coords.push({ x, y });
    if (start === -1) {
      start = index;
    }
  }
  if (start !== -1) {
    segmentLengths.push(points.length - start);
  }

  // 第二遍按段拼 points 属性（段边界 = 连续有值区；`coords` 的索引仍是完整日键）。
  let chunk: string[] = [];
  for (let index = 0; index < coords.length; index += 1) {
    const coord = coords[index] ?? null;
    if (coord === null) {
      if (chunk.length > 0) {
        polylinePoints.push(chunk.join(" "));
        chunk = [];
      }
      continue;
    }
    chunk.push(`${coord.x},${coord.y}`);
  }
  if (chunk.length > 0) {
    polylinePoints.push(chunk.join(" "));
  }

  return {
    metric: series.metric,
    points: count,
    segments: segmentLengths.length,
    segmentLengths,
    min: empty ? null : min,
    max: empty ? null : max,
    domain,
    values,
    coords,
    polylinePoints,
    clamped,
  };
}

/**
 * `buildChart(series, opts)` —— 卡片接口契约主入口。
 *
 * `series` 可以是单条 `TrendSeries` 或三条的数组（本卡看板一次画三条）。
 * 返回 `{svg, points, segments}`：`points` = 全部折线点数合计，`segments` = 全部段数合计；
 * 逐条明细在 `series[i]`（A1 的「每条 points=78 / 段数≤41」按此判）。
 */
export function buildChart(
  series: TrendSeries | readonly TrendSeries[],
  opts: BuildChartOptions = {},
): ChartModel {
  const width = opts.width ?? CHART_WIDTH;
  const plotHeight = opts.height ?? CHART_PLOT_HEIGHT;
  if (!(width > 0) || !(plotHeight > 0)) {
    throw new RangeError(`buildChart: width/height 必须 > 0（收到 ${width}/${plotHeight}）`);
  }
  const list: readonly TrendSeries[] = Array.isArray(series) ? series : [series as TrendSeries];
  if (list.length === 0) {
    throw new RangeError("buildChart: 至少一条趋势");
  }
  // 所有序列的日键必须同源（同一窗口），否则 X 轴刻度无意义。
  const n = list[0]!.points.length;
  for (const item of list) {
    if (item.points.length !== n) {
      throw new RangeError(`buildChart: 序列日键数不一致（${item.metric}=${item.points.length}，期望 ${n}）`);
    }
  }

  const svg = createSvgElement("svg") as unknown as SVGElement;
  const primary = opts.metric ?? list[0]!.metric;
  const viewBoxHeight = plotHeight + CHART_AXIS_HEIGHT;
  setAttrs(svg, {
    viewBox: `0 0 ${width} ${viewBoxHeight}`,
    width: "100%",
    role: "img",
    "aria-label": t("features.life-os.745b46c9", { v0: list.map((item) => item.metric).join(" / ") }),
    class: "sl-lifeos-chart",
    "data-metric": primary,
    "data-days": n,
    "data-series-count": list.length,
  });

  // 轴：底线 + 上界/下界数值（数值用主序列的 domain）。
  const order = [primary, ...list.map((item) => item.metric).filter((metric) => metric !== primary)];
  const geometries = order.map((metric) => {
    const found = list.find((item) => item.metric === metric);
    if (found === undefined) {
      throw new RangeError(`buildChart: metric ${metric} 不在输入序列里`);
    }
    return computeSeriesGeometry(found, width, plotHeight);
  });

  const axis = createSvgElement("g");
  setAttrs(axis, { class: "sl-lifeos-axis" });
  const baseline = createSvgElement("line");
  setAttrs(baseline, {
    x1: 0,
    y1: plotHeight,
    x2: width,
    y2: plotHeight,
    stroke: GRID_COLOR,
    "stroke-width": 1,
    "data-axis": "baseline",
  });
  axis.appendChild(baseline);

  const main = geometries[0]!;
  for (const [key, value, y] of [
    ["max", main.max, 10] as const,
    ["min", main.min, plotHeight - 2] as const,
  ]) {
    const label = createSvgElement("text");
    setAttrs(label, {
      x: 2,
      y,
      fill: MUTED_COLOR,
      "font-size": TICK_FONT_SIZE,
      "data-axis": key,
      // 走 style 属性而不是 `el.style.fill`：`createSvgElement()` 的返回类型是 Element（tsc 下没有
      // `.style`），用属性写入既过类型检查又与内联样式同效（inline style 覆盖 `fill` 表现属性）。
      style: `fill: ${MUTED_FILL_TOKEN}`,
    });
    label.textContent = value === null ? "—" : formatValue(value);
    axis.appendChild(label);
  }
  svg.appendChild(axis);

  // 日刻度：N 个 [data-tick]/[data-cell]，每 7 天一个可见标签（90→13、30→5）。
  const ticks: ChartTick[] = [];
  const tickLayer = createSvgElement("g");
  setAttrs(tickLayer, { class: "sl-lifeos-ticks" });
  for (let index = 0; index < n; index += 1) {
    const point = list[0]?.points[index];
    const date = point?.date ?? "";
    const x = n === 1 ? 0 : round2((index / (n - 1)) * width);
    const label = index % 7 === 0;
    const tick = createSvgElement("line");
    setAttrs(tick, {
      x1: x,
      y1: plotHeight,
      x2: x,
      y2: plotHeight + 4,
      stroke: GRID_COLOR,
      "stroke-width": 1,
      "data-tick": index,
      "data-cell": index,
      "data-date": date,
    });
    tickLayer.appendChild(tick);
    if (label) {
      const text = createSvgElement("text");
      setAttrs(text, {
        x,
        y: plotHeight + 16,
        fill: MUTED_COLOR,
        "font-size": TICK_FONT_SIZE,
        "text-anchor": index === 0 ? "start" : "middle",
        "data-tick-label": index,
        // 同 min/max 刻度：style 属性承载 token，避免 `Element.style` 的类型缺口。
        style: `fill: ${MUTED_FILL_TOKEN}`,
      });
      text.textContent = date.slice(5);
      tickLayer.appendChild(text);
    }
    ticks.push({ index, date, x, label });
  }
  svg.appendChild(tickLayer);

  // 折线层：每段 1 个 polyline，数据点不建节点。
  const lineLayer = createSvgElement("g");
  setAttrs(lineLayer, { class: "sl-lifeos-lines" });
  for (const geometry of geometries) {
    geometry.polylinePoints.forEach((pointsAttr, segment) => {
      const polyline = createSvgElement("polyline");
      setAttrs(polyline, {
        points: pointsAttr,
        fill: "none",
        stroke: SERIES_COLORS[geometry.metric] ?? MUTED_COLOR,
        "stroke-width": 2,
        "stroke-linejoin": "round",
        "data-series": geometry.metric,
        "data-segment": segment,
        "data-points": geometry.segmentLengths[segment] ?? 0,
        "data-values": geometry.values
          .filter((value): value is number => value !== null)
          .join(","),
      });
      polyline.textContent = "";
      lineLayer.appendChild(polyline);
    });
  }
  svg.appendChild(lineLayer);

  const primaryPoints = list.find((item) => item.metric === primary)?.points ?? list[0]!.points;
  return {
    svg,
    points: geometries.reduce((total, geometry) => total + geometry.points, 0),
    segments: geometries.reduce((total, geometry) => total + geometry.segments, 0),
    series: geometries,
    ticks,
    width,
    plotHeight,
    hoverAt(index: number, metric?: string): string {
      const target = list.find((item) => item.metric === (metric ?? primary)) ?? list[0]!;
      const point = target.points[index] ?? primaryPoints[index];
      if (point === undefined) {
        return "—";
      }
      return hoverText(point);
    },
  };
}
