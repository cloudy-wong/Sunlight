import { asTFile } from "../../core/util/tfile";
/**
 * P-56 · 触控层（A3，动作序列 5）：命中区 ≥44×44、单指拖拽与双指平移分离。
 *
 * 问题（卡面失败模式③）：375px 视口下画布整体缩放，`320×180` 的节点在屏幕上只剩几十像素，
 * 「视觉矩形」当命中区会点不中、拖不动；解决办法是**透明扩边**，而不是放大节点本身
 * （放大节点会改画布几何，等于改用户数据）。
 *
 * 做两件事：
 * 1. 屏幕空间换算：`把 --sl-canvas-scale（画布的 CSS 缩放）写到 .canvas 上`，CSS 里用
 *    `calc(44px / var(--sl-canvas-scale))` 把「屏幕 44px」折算回画布单位，于是
 *    `.canvas-node::after` 的透明扩边在任意缩放下都恰好 ≥44×44 屏幕像素；
 * 2. 手势分离：画布上的触摸指针计数 → `data-sl-touch="drag|pan"`；双指时 CSS 关掉
 *    节点扩边的 `pointer-events`，两指平移/缩放落回画布，不会误拖节点。
 *
 * 纯函数（`expandHitTarget` / `hitInsets` / `classifyGesture` / `scaleFromMatrix` /
 * `pointerToCanvas`）与 DOM 装配分开，前者可单测、后者只在装配层跑。
 *
 * P-56 A3 第三版（拖节点即移动节点，2026-12-03 晚）：
 * 平台在触摸下把「快速单指拖」当画布平移，只有「按住 650ms 再拖」才移动节点，且 y 轴
 * 有 6.7–13.2px 滞后。改为在画布容器**捕获阶段**拦下落在 `.canvas-node`（含透明扩边）
 * 上的单指 `pointerdown`：阻止平台进入手势/长按菜单状态，自己按 1:1 写节点 model 坐标，
 * `pointerup` 时只经 `write-canvas.ts` 的 guard + 原子写落盘一次。
 * 空画布上的 `pointerdown` 一律放行，平台平移/缩放/双击行为不变。
 */
import { Notice, type TFile } from "obsidian";
import { parseCanvas } from "./canvas-doc";
import { snapshotCanvas, type CanvasSnapshot } from "./conflict";
import { writeCanvas, type CanvasWriteHost } from "./write-canvas";
import { t } from "../../core/i18n/index";

/** `ANCHORS#Platform` 的最小形状（`Platform.isMobile` / `Platform.isPhone`）。 */
export interface PlatformLike {
  isMobile?: boolean;
  isPhone?: boolean;
}

/** 最小可点尺寸（卡面：命中区宽高 ≥44px）。 */
export const TOUCH_MIN_TARGET = 44 as const;

/** 加在 `.canvas` 元素上的类（`src/styles.css` 的扩边规则挂在它下面）。 */
export const CANVAS_TOUCH_CLASS = "sl-canvas-touch" as const;

/** 手势状态属性：`drag`（单指拖节点）/ `pan`（双指平移）。 */
export const MULTI_TOUCH_ATTR = "data-sl-touch" as const;

/** 接管状态属性：拖节点期间为 `active`（证据脚本用它证明「这次是我们接管的」）。 */
export const TAKEOVER_ATTR = "data-sl-takeover" as const;

/** Obsidian 1.15.1 画布节点的 DOM 类名（透明扩边也挂在这个元素的子元素上）。 */
export const NODE_SELECTOR = ".canvas-node" as const;

/** 判定「开始拖动」的屏幕死区（像素）：小于它视为点按，不写盘、不移动节点。 */
const DRAG_DEAD_ZONE_PX = 2;

/** 双指捏合的缩放边界（与平台 0.1~4 的常用范围一致，避免手感外异常值）。 */
const PINCH_MIN_SCALE = 0.1;
const PINCH_MAX_SCALE = 4;

/** 诊断日志上限（证据脚本读 `__SL_CANVAS_DRAG_LOG__`，防止长会话无限增长）。 */
const DRAG_LOG_LIMIT = 200;

/** CSS 变量：画布当前 CSS 缩放（由本文件写入，样式表只读）。 */
export const SCALE_VAR = "--sl-canvas-scale" as const;

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 以矩形中心为锚，把宽/高扩到 `min`（已够大则原样返回，中心不变）。 */
export function expandHitTarget(rect: RectLike, min: number = TOUCH_MIN_TARGET): RectLike {
  const width = Math.max(rect.width, min);
  const height = Math.max(rect.height, min);
  return {
    x: rect.x - (width - rect.width) / 2,
    y: rect.y - (height - rect.height) / 2,
    width,
    height,
  };
}

/** 节点在屏幕上的有效命中区（CSS px；视觉矩形 + 扩边，中心不变）。 */
export interface HitRectNode { getBoundingClientRect(): { left: number; top: number; width: number; height: number }; }
export function effectiveHitRect(node: HitRectNode, min: number = TOUCH_MIN_TARGET): RectLike {
  const rect = node.getBoundingClientRect();
  return expandHitTarget({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }, min);
}

/** 扩边量（每边多少像素），CSS 的 `inset` 换算用；负数归 0。 */
export function hitInsets(rect: RectLike, min: number = TOUCH_MIN_TARGET): { left: number; right: number; top: number; bottom: number } {
  const target = expandHitTarget(rect, min);
  const left = Math.max(0, rect.x - target.x);
  const top = Math.max(0, rect.y - target.y);
  const right = Math.max(0, target.x + target.width - (rect.x + rect.width));
  const bottom = Math.max(0, target.y + target.height - (rect.y + rect.height));
  return { left, right, top, bottom };
}

/** 释放/取消时的写盘计划：取消必须回退且 0 写盘。 */
export interface DragReleasePlan { write: boolean; revert: boolean; }
export function dragReleasePlan(input: { cancelled: boolean; moved: boolean }): DragReleasePlan {
  if (input.cancelled) {
    return { write: false, revert: input.moved };
  }
  return { write: input.moved, revert: false };
}

/** 指针数 → 手势：0 无、1 拖节点、≥2 平移画布（单指拖拽与双指平移分离）。 */
export function classifyGesture(pointerCount: number): "none" | "drag" | "pan" {
  if (pointerCount <= 0) {
    return "none";
  }
  return pointerCount === 1 ? "drag" : "pan";
}

/** Obsidian 的 `canvas.zoom` 是 log2 缩放：屏幕像素 = 画布单位 × 2^zoom。 */
export function scaleFromZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    return 1;
  }
  const scale = 2 ** zoom;
  return scale > 0 && Number.isFinite(scale) ? scale : 1;
}

/**
 * 从 `getComputedStyle(el).transform` 的矩阵文本取缩放（`a` 分量）。
 *
 * `none` / `matrix(1, 0, 0, 1, …)` → 1；`matrix3d(…)` 取第 1 个分量；解析失败 → 1。
 */
export function scaleFromMatrix(matrix: string | null | undefined): number {
  if (typeof matrix !== "string") {
    return 1;
  }
  const text = matrix.trim();
  if (text.length === 0 || text === "none") {
    return 1;
  }
  const numbers = text.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
  if (numbers === null || numbers.length === 0) {
    return 1;
  }
  const first = Number(numbers[0]);
  if (!Number.isFinite(first) || first <= 0) {
    return 1;
  }
  return first;
}

/** 屏幕位移 → 画布单位位移（拖拽写回 `x`/`y` 用）。 */
export function pointerToCanvas(dx: number, dy: number, scale: number): { x: number; y: number } {
  const safe = scale > 0 && Number.isFinite(scale) ? scale : 1;
  return { x: dx / safe, y: dy / safe };
}

/** 扩边量换算成 CSS 长度：`calc(44px / scale)` 的画布单位写法。 */
export function hitPadCss(scale: number, min: number = TOUCH_MIN_TARGET): string {
  const safe = scale > 0 && Number.isFinite(scale) ? scale : 1;
  return `${round(Math.max(min, min / safe))}px`;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/* ------------------------------------------------------------------------- */
/* 装配层：只在真实 Obsidian 里跑，单测不进来。                                  */
/* ------------------------------------------------------------------------- */

export interface CanvasTouchView {
  containerEl?: {
    querySelector(selector: string): unknown;
    addEventListener?(type: string, callback: (event: Event) => void, options?: unknown): void;
    removeEventListener?(type: string, callback: (event: Event) => void, options?: unknown): void;
  } | null;
  /** 画布文件（落盘走 `write-canvas.ts` 时需要库内相对路径）。 */
  file?: { path?: string } | null;
  canvas?: CanvasTouchModel | null;
}

/** 画布模型（只取拖拽需要的部分；`node.setData` 写回后由本文件触发重绘）。 */
export interface CanvasTouchModel {
  zoom?: number;
  scale?: number;
  /** viewport 原点（捏合时保持两指中点下的世界坐标不动）。 */
  tx?: number;
  ty?: number;
  /** 只读画布不拦截拖拽（平台自己也不让编辑）。 */
  readonly?: boolean;
  nodes?: Map<string, CanvasTouchNode> | null;
  pushHistory?(): void;
  requestSave?(): void;
  /** 平台的重绘入口（`setData` 已会 `markMoved`→`requestFrame`，这里显式再催一次）。 */
  requestFrame?(): void;
  /** 平台 viewport 写入（`x/y` 是画布原点、`zoom` 是 log2 缩放；双指捏合用）。 */
  setViewport?(x: number, y: number, zoom: number): void;
}

export interface CanvasTouchNode {
  id?: string;
  nodeEl?: unknown;
  x?: number;
  y?: number;
  render?(): void;
  getData?(): Record<string, unknown>;
  setData?(data: unknown): void;
}

/**
 * 库能力（`app.vault` 的结构化最小形状）。
 *
 * `process` 用 Obsidian 的 `Vault.process`（读-改-原子写；`fn` 抛错时平台不提交）；
 * `write-canvas.ts` 的 guard 在写入前做一次，`process` 回调里再核一次即将写入的 hash。
 */
export interface CanvasTouchVault {
  adapter: {
    stat(path: string): Promise<{ mtime: number; size?: number } | null>;
    read(path: string): Promise<string>;
  };
  getAbstractFileByPath(path: string): unknown;
  process?(file: TFile, transform: (data: string) => string): Promise<string>;
}

export interface CanvasTouchLeaf {
  view?: CanvasTouchView | null;
}

export interface CanvasTouchWorkspace {
  /** `Workspace.getLeavesOfType` 的原样签名；叶子形状在 `sync()` 里收窄。 */
  getLeavesOfType(viewType: string): unknown[];
  containerEl?: { ownerDocument?: Document } | null;
  on?(event: string, callback: () => void): unknown;
}

export interface CanvasTouchHost {
  app: { workspace: CanvasTouchWorkspace; vault?: CanvasTouchVault };
  /** 装配层是 `Plugin.registerEvent` / `Plugin.register`；不传时本文件自己清理。 */
  registerEvent?(ref: unknown): void;
  register?(callback: () => void): void;
}

export interface CanvasTouchAttachment {
  /** 手动同步一次（证据脚本/单测可直接调）。 */
  sync(): number;
  detach(): void;
}

interface ObservedView {
  canvasEl: HTMLElement;
  observer: MutationObserver;
  scale: number;
  removeGesture: () => void;
}

type ElementLike = {
  style?: { setProperty(name: string, value: string): void; getPropertyValue?(name: string): string };
  classList?: { add(token: string): void; remove(token: string): void };
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  querySelector?(selector: string): unknown;
  addEventListener?(type: string, callback: (event: Event) => void, options?: unknown): void;
  removeEventListener?(type: string, callback: (event: Event) => void, options?: unknown): void;
};

function isElementLike(value: unknown): value is ElementLike {
  return typeof value === "object" && value !== null;
}

/** 一次拖拽的完整状态（pointerdown 时建立，pointerup/cancel 时消费并清空）。 */
interface CanvasDragState {
  pointerId: number;
  node: CanvasTouchNode;
  nodeId: string;
  view: CanvasTouchView;
  canvasEl: HTMLElement;
  path: string;
  startX: number;
  startY: number;
  startClientX: number;
  startClientY: number;
  /** 第一指最后一次位置（第二指落下时用它作为捏合起点）。 */
  lastClientX: number;
  lastClientY: number;
  /** 是否越过了点按死区（true 才落盘）。 */
  moved: boolean;
  /** pointerdown 时抓的文件快照；`write-canvas.ts` 的 guard 用它做 P-57 冲突判定。 */
  expected: Promise<CanvasSnapshot | null>;
  writeHost: CanvasWriteHost;
}

/**
 * 从节点上起手的双指捏合状态。
 *
 * 为什么不是「把第二指还给平台」：第一指被本层在捕获阶段拦下后，平台的
 * `onTouchdown` 从未启动（实测接管期间 window 上 pointermove/up 监听为 0），
 * 只放行第二指时平台既没有第一指状态、也不会自己捏合。这里按平台同样的
 * midpoint + distance ratio 直接改 viewport（`setViewport`），保证双指缩放/平移
 * 仍然可用，且节点 model 已回退、不写盘。
 */
interface CanvasPinchState {
  /** 两指 id（[第一指, 第二指]）。 */
  ids: [number, number];
  points: Map<number, { x: number; y: number }>;
  startDistance: number;
  startScale: number;
  /** 手势开始时，两指中点下方的画布世界坐标（缩放时保持它在指下）。 */
  anchor: { x: number; y: number };
  /** `.canvas` 元素的屏幕中心（viewport 变换的锚点）。 */
  center: { x: number; y: number };
}

/**
 * `app.vault` → `write-canvas.ts` 的宿主。
 *
 * 落盘只走 `Vault.process`（Obsidian 的读-改-原子写），guard 由 `writeCanvas` 在写入前
 * 做一次；这里不写第二份实现，也不自己 stat/read 两遍。
 */
function writeHostFor(vault: CanvasTouchVault): CanvasWriteHost | null {
  if (typeof vault.process !== "function") {
    return null;
  }
  const process = vault.process.bind(vault);
  return {
    stat: async (path: string) => {
      const stat = await vault.adapter.stat(path);
      return stat === null ? null : { mtime: stat.mtime, ...(stat.size === undefined ? {} : { size: stat.size }) };
    },
    read: (path: string) => vault.adapter.read(path),
    process: (path: string, transform: (data: string) => string) => {
      const file = asTFile(vault.getAbstractFileByPath(path));
      if (file === null) {
        return Promise.reject(new Error("E-CANVAS-GONE"));
      }
      return process(file, transform);
    },
    exists: (path: string) => vault.getAbstractFileByPath(path) !== null,
  };
}

/** 事件目标 → 最近的 `.canvas-node`（透明扩边的命中也会落到它的宿主元素上）。 */
function closestCanvasNode(target: EventTarget | null): unknown {
  if (target === null || typeof target !== "object") {
    return null;
  }
  const element = target as { closest?: (selector: string) => unknown };
  if (typeof element.closest !== "function") {
    return null;
  }
  return element.closest(NODE_SELECTOR);
}

/** DOM 节点元素 → 画布模型里的节点对象（Obsidian 不把 id 写在 DOM 上，只能反查）。 */
function nodeByElement(canvas: CanvasTouchModel | null | undefined, nodeEl: unknown): CanvasTouchNode | null {
  const nodes = canvas?.nodes;
  if (nodes === null || nodes === undefined) {
    return null;
  }
  for (const node of nodes.values()) {
    if (node.nodeEl === nodeEl) {
      return node;
    }
  }
  return null;
}

/** 拖拽换算用的缩放：优先画布 model 的实时 `scale`，再退 `.canvas` 的计算样式。 */
function dragScale(view: CanvasTouchView, canvasEl: HTMLElement): number {
  const modelScale = view.canvas?.scale;
  if (typeof modelScale === "number" && Number.isFinite(modelScale) && modelScale > 0) {
    return modelScale;
  }
  const docWindow = canvasEl.ownerDocument?.defaultView ?? null;
  if (docWindow !== null && typeof docWindow.getComputedStyle === "function") {
    return scaleFromMatrix(docWindow.getComputedStyle(canvasEl).transform);
  }
  return scaleFromZoom(typeof view.canvas?.zoom === "number" ? view.canvas.zoom : 0);
}

/** 把节点 model 坐标写到 `x/y`（优先 `setData`：平台会取整并标脏重绘，边随之更新）。 */
function moveNodeTo(node: CanvasTouchNode, x: number, y: number): boolean {
  const data = typeof node.getData === "function" ? node.getData() : null;
  if (data !== null && typeof node.setData === "function") {
    node.setData({ ...data, x, y });
    return true;
  }
  if (typeof node.x === "number" && typeof node.y === "number") {
    node.x = x;
    node.y = y;
    node.render?.();
    return true;
  }
  return false;
}

/** 冲突/失败时把节点 model 退回起点（UI 与磁盘保持一致，不静默覆盖外部改动）。 */
function revertNode(state: CanvasDragState): void {
  moveNodeTo(state.node, state.startX, state.startY);
  state.view.canvas?.requestFrame?.();
}

type DragLogEntry = Record<string, unknown>;

/** 证据脚本读的诊断日志（`globalThis.__SL_CANVAS_DRAG_LOG__`），只记录接管/写盘结果。 */
function dragLog(entry: DragLogEntry): void {
  const global = window as unknown as Record<string, unknown>;
  const existing = global["__SL_CANVAS_DRAG_LOG__"];
  const log = Array.isArray(existing) ? (existing as DragLogEntry[]) : [];
  if (!Array.isArray(existing)) {
    global["__SL_CANVAS_DRAG_LOG__"] = log;
  }
  log.push({ at: Date.now(), ...entry });
  if (log.length > DRAG_LOG_LIMIT) {
    log.splice(0, log.length - DRAG_LOG_LIMIT);
  }
}

/**
 * 松手后落盘一次：读磁盘 → 只改被拖节点的 `x/y` → `write-canvas.ts` 的 guard + 原子写。
 *
 * 读磁盘而不是用 pointerdown 时的文本，是为了让 guard 的 `expected`（pointerdown 快照）
 * 与实际写入内容来自同一份文件；若期间有外部改动，guard 直接判冲突并回退 UI，不静默覆盖。
 */
async function persistDrag(state: CanvasDragState): Promise<void> {
  const expected = await state.expected;
  if (expected === null) {
    dragLog({ event: "drag-write-skip", nodeId: state.nodeId, reason: "snapshot-null" });
    revertNode(state);
    new Notice(t("features.canvas-room.72c1c6ee"));
    return;
  }
  const x = typeof state.node.x === "number" ? Math.round(state.node.x) : state.startX;
  const y = typeof state.node.y === "number" ? Math.round(state.node.y) : state.startY;
  let text: string;
  try {
    text = await state.writeHost.read(state.path);
  } catch {
    dragLog({ event: "drag-write-skip", nodeId: state.nodeId, reason: "read-failed" });
    revertNode(state);
    new Notice(t("features.canvas-room.c4e19689"));
    return;
  }
  const parsed = parseCanvas(text);
  if (!parsed.ok) {
    new Notice(t("features.canvas-room.97323f33"));
    dragLog({ event: "drag-write-skip", nodeId: state.nodeId, reason: parsed.error.code });
    revertNode(state);
    return;
  }
  const target = parsed.value.nodes.find((node) => node.id === state.nodeId);
  if (target === undefined) {
    dragLog({ event: "drag-write-skip", nodeId: state.nodeId, reason: "node-missing" });
    revertNode(state);
    return;
  }
  target.x = x;
  target.y = y;
  const result = await writeCanvas(state.writeHost, { path: state.path, expected, doc: parsed.value });
  if (result.ok) {
    dragLog({ event: "drag-write-ok", nodeId: state.nodeId, x, y, guards: result.guards });
    return;
  }
  dragLog({ event: "drag-write-fail", nodeId: state.nodeId, code: result.code });
  new Notice(
    result.code === "E-CONFLICT"
      ? "画布已在别处修改，本次移动未保存"
      : result.code === "E-CANVAS-GONE"
        ? "画布已被删除，本次移动未保存"
        : "移动未保存（写入失败）",
  );
  revertNode(state);
}

/**
 * 给每个打开的画布视图：写缩放变量 + 挂手势计数。
 *
 * 缩放来源优先 `getComputedStyle(.canvas).transform`（真实缩放），再退 `canvas.zoom`；
 * 缩放变化靠 `.canvas` 的 `style` 属性 MutationObserver 感知（Obsidian 每帧改 transform）。
 */
export function attachCanvasTouch(host: CanvasTouchHost): CanvasTouchAttachment {
  const observed = new Map<unknown, ObservedView>();
  let scheduled = false;
  let disposed = false;

  const doc: Document | null = host.app.workspace.containerEl?.ownerDocument ?? (typeof activeDocument === "undefined" ? null : activeDocument);

  const readScale = (view: CanvasTouchView, canvasEl: HTMLElement): number => {
    const docWindow = canvasEl.ownerDocument?.defaultView ?? null;
    if (docWindow !== null && typeof docWindow.getComputedStyle === "function") {
      const scale = scaleFromMatrix(docWindow.getComputedStyle(canvasEl).transform);
      if (scale !== 1) {
        return scale;
      }
    }
    return scaleFromZoom(typeof view.canvas?.zoom === "number" ? view.canvas.zoom : 0);
  };

  // 诊断开关（证据用）：`__SL_CANVAS_TOUCH_NO_CSS__ = true` 时不写 `sl-canvas-touch` 类，
  // 用来单独测量「扩边样式」的影响（类一旦写上，样式表立即生效）。
  const cssSuppressed = (): boolean => (window as unknown as Record<string, unknown>)["__SL_CANVAS_TOUCH_NO_CSS__"] === true;

  const writeScale = (canvasEl: HTMLElement, scale: number): void => {
    canvasEl.setCssProps({ [SCALE_VAR]: `${round(scale)}` });
    if (!cssSuppressed()) {
      canvasEl.classList?.add(CANVAS_TOUCH_CLASS);
    }
  };

  /**
   * 指针层：**拖节点即移动节点**（不再依赖平台「按住 650ms 再拖」）。
   *
   * - 捕获阶段先看落点：落在 `.canvas-node`（含透明扩边）且是单指主指针 → `preventDefault`
   *   + `stopPropagation`，平台 `onPointerdown`/长按菜单完全收不到；随后 `setPointerCapture`、
   *   记起点、抓文件快照（P-57 的 `expected`）。
   * - `pointermove`：按 1:1 写节点 model 坐标（`node.setData`，平台取整并重绘，连线跟随），
   *   不调用 `canvas.requestSave()`，所以拖动过程不写盘、也不触发画布平移。
   * - `pointerup` 释放 capture 并**只落盘一次**；`pointercancel` 回退 model、**0 写盘**。
   * - 第二指落下：立即中止接管（回退 model、释放 capture、**不写盘**），随后按平台的
   *   midpoint + distance ratio 算法接管这一次捏合/双指平移（见 `CanvasPinchState` 注释）。
   * - 背景（非节点）上的 `pointerdown` 一律放行：平台平移、双指缩放、双击等既有行为不变。
   *
   * 手势层挂在 `.canvas` 的父元素（`.canvas-wrapper`）上，因为第二指/背景触摸可能不落在
   * `.canvas` 内容层；`.canvas` 仍是缩放变量、接管标记与 pointer capture 的宿主。
   */
  const attachPointerLayer = (view: CanvasTouchView, canvasEl: HTMLElement): (() => void) => {
    const active = new Set<number>();
    const vault = host.app.vault;
    const writeHost = vault === undefined ? null : writeHostFor(vault);
    const gestureRoot: HTMLElement = canvasEl.parentElement ?? canvasEl;
    let drag: CanvasDragState | null = null;
    let pinch: CanvasPinchState | null = null;

    const updateAttr = (): void => {
      const gesture = classifyGesture(active.size);
      if (gesture === "none") {
        canvasEl.removeAttribute?.(MULTI_TOUCH_ATTR);
      } else {
        canvasEl.setAttribute?.(MULTI_TOUCH_ATTR, gesture);
      }
    };

    // 诊断开关（证据用，不改默认行为）：`__SL_CANVAS_TOUCH_DISABLED__ = true` 时
    // 连指针计数都不做，等价于「插件这一层完全不存在」，用于对照测量。
    const handlersDisabled = (): boolean => (window as unknown as Record<string, unknown>)["__SL_CANVAS_TOUCH_DISABLED__"] === true;

    const pointOf = (pointer: PointerEvent): { x: number; y: number } => ({ x: pointer.clientX, y: pointer.clientY });
    const midpoint = (a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number } => ({
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
    });
    const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

    /** 中止本次单指接管：回退节点 model、释放 capture、移除标记、**不写盘**。 */
    const abortTakeover = (reason: string): void => {
      if (drag === null) {
        return;
      }
      const state = drag;
      drag = null;
      try {
        canvasEl.releasePointerCapture?.(state.pointerId);
      } catch {
        // 已经释放/平台不支持。
      }
      canvasEl.removeAttribute?.(TAKEOVER_ATTR);
      revertNode(state);
      dragLog({ event: "takeover-abort", pointerId: state.pointerId, nodeId: state.nodeId, reason, moved: state.moved });
    };

    const endPinch = (reason: string): void => {
      if (pinch === null) {
        return;
      }
      const state = pinch;
      pinch = null;
      updateAttr();
      dragLog({ event: "pinch-end", reason, scale: dragScale(view, canvasEl), pointerIds: state.ids });
    };

    /** 两指中点/距离 → viewport；`setViewport(tx, ty, zoom)` 的 zoom 是 log2。 */
    const applyPinch = (): void => {
      if (pinch === null) {
        return;
      }
      const first = pinch.points.get(pinch.ids[0]);
      const second = pinch.points.get(pinch.ids[1]);
      if (first === undefined || second === undefined) {
        return;
      }
      const mid = midpoint(first, second);
      const span = distance(first, second);
      if (span <= 0 || pinch.startDistance <= 0) {
        return;
      }
      const nextScale = Math.min(PINCH_MAX_SCALE, Math.max(PINCH_MIN_SCALE, pinch.startScale * (span / pinch.startDistance)));
      const x = pinch.anchor.x - (mid.x - pinch.center.x) / nextScale;
      const y = pinch.anchor.y - (mid.y - pinch.center.y) / nextScale;
      const canvas = view.canvas;
      if (canvas !== null && canvas !== undefined && typeof canvas.setViewport === "function") {
        canvas.setViewport(x, y, Math.log2(nextScale));
      }
    };

    /**
     * 第二指落下 → 中止单指接管并开始捏合。
     *
     * 这里刻意**不** `preventDefault` 第二指的 pointerdown：它继续冒泡给平台，平台即使
     * 因为缺少第一指状态而不会启动自己的手势，也不会被我们再拦一次；画布缩放由本层
     * 用 `setViewport` 完成（平台在本层接管第一指后从未收到 pointerdown，实测其 window
     * 上的 pointermove/up 监听为 0）。
     */
    const startPinch = (second: PointerEvent): void => {
      if (drag === null || pinch !== null) {
        return;
      }
      const state = drag;
      const scale = dragScale(view, canvasEl);
      if (!(scale > 0)) {
        return;
      }
      const canvas = view.canvas;
      const tx = typeof canvas?.tx === "number" ? canvas.tx : 0;
      const ty = typeof canvas?.ty === "number" ? canvas.ty : 0;
      const rect = canvasEl.getBoundingClientRect();
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const first = { x: state.lastClientX, y: state.lastClientY };
      const secondPoint = pointOf(second);
      const span = distance(first, secondPoint);
      if (span <= 0) {
        return;
      }
      const mid = midpoint(first, secondPoint);
      abortTakeover("second-pointer");
      pinch = {
        ids: [state.pointerId, second.pointerId],
        points: new Map([
          [state.pointerId, first],
          [second.pointerId, secondPoint],
        ]),
        startDistance: span,
        startScale: scale,
        anchor: { x: tx + (mid.x - center.x) / scale, y: ty + (mid.y - center.y) / scale },
        center,
      };
      updateAttr();
      dragLog({ event: "pinch-begin", pointerIds: pinch.ids, startScale: scale, span });
    };

    const down = (event: Event): void => {
      if (handlersDisabled()) {
        return;
      }
      const pointer = event as PointerEvent;
      if (pointer.pointerType !== "touch") {
        return;
      }
      active.add(pointer.pointerId);
      updateAttr();
      if (!pointer.isPrimary) {
        // 第二指：中止单指接管，转成捏合/双指平移；不拦这枚 pointerdown。
        if (pinch === null && drag !== null) {
          startPinch(pointer);
        }
        return;
      }
      if (pinch !== null || drag !== null) {
        return;
      }
      const nodeEl = closestCanvasNode(pointer.target);
      if (nodeEl === null) {
        // 空画布：不拦截，交给平台做平移/缩放/框选。
        return;
      }
      if (writeHost === null || vault === undefined) {
        return;
      }
      const node = nodeByElement(view.canvas, nodeEl);
      const path = view.file?.path ?? "";
      if (node === null || path.length === 0 || typeof node.x !== "number" || typeof node.y !== "number") {
        return;
      }
      if (view.canvas?.readonly === true) {
        return;
      }
      // 先拦事件：平台在 `wrapperEl` 冒泡阶段注册 pointerdown（onPointerdown→onTouchdown），
      // 捕获阶段 stopPropagation 后它不会启动「按住 650ms」计时，也不会弹长按菜单。
      pointer.preventDefault();
      pointer.stopPropagation();
      const expected = snapshotCanvas(writeHost, path).catch(() => null);
      drag = {
        pointerId: pointer.pointerId,
        node,
        nodeId: node.id ?? "",
        view,
        canvasEl,
        path,
        startX: node.x,
        startY: node.y,
        startClientX: pointer.clientX,
        startClientY: pointer.clientY,
        lastClientX: pointer.clientX,
        lastClientY: pointer.clientY,
        moved: false,
        expected,
        writeHost,
      };
      canvasEl.setAttribute?.(TAKEOVER_ATTR, "active");
      try {
        canvasEl.setPointerCapture?.(pointer.pointerId);
      } catch {
        // 个别平台/时序下 capture 会抛 NotFoundError；没有 capture 也还能靠隐式触摸捕获走完。
      }
      dragLog({ event: "takeover-begin", pointerId: pointer.pointerId, nodeId: node.id ?? "", path, scale: dragScale(view, canvasEl) });
    };

    const move = (event: Event): void => {
      if (handlersDisabled()) {
        return;
      }
      const pointer = event as PointerEvent;
      if (pointer.pointerType !== "touch") {
        return;
      }
      if (pinch !== null) {
        if (!pinch.points.has(pointer.pointerId)) {
          return;
        }
        pointer.preventDefault();
        pointer.stopPropagation();
        pinch.points.set(pointer.pointerId, pointOf(pointer));
        applyPinch();
        return;
      }
      if (drag === null || pointer.pointerId !== drag.pointerId || !pointer.isPrimary) {
        return;
      }
      pointer.preventDefault();
      pointer.stopPropagation();
      drag.lastClientX = pointer.clientX;
      drag.lastClientY = pointer.clientY;
      const dx = pointer.clientX - drag.startClientX;
      const dy = pointer.clientY - drag.startClientY;
      if (!drag.moved) {
        if (dx * dx + dy * dy < DRAG_DEAD_ZONE_PX * DRAG_DEAD_ZONE_PX) {
          return;
        }
        drag.moved = true;
        dragLog({ event: "drag-start", pointerId: pointer.pointerId, nodeId: drag.nodeId, dx, dy });
      }
      const scale = dragScale(view, canvasEl);
      const x = drag.startX + dx / scale;
      const y = drag.startY + dy / scale;
      if (!moveNodeTo(drag.node, x, y)) {
        dragLog({ event: "drag-abort", nodeId: drag.nodeId, reason: "node-not-movable" });
        abortTakeover("node-not-movable");
        return;
      }
      view.canvas?.requestFrame?.();
    };

    const up = (event: Event): void => {
      if (handlersDisabled()) {
        return;
      }
      const pointer = event as PointerEvent;
      if (pointer.pointerType !== "touch") {
        return;
      }
      active.delete(pointer.pointerId);
      updateAttr();
      if (pinch !== null) {
        if (pinch.points.has(pointer.pointerId)) {
          pointer.preventDefault();
          pointer.stopPropagation();
          endPinch("pointerup");
        }
        return;
      }
      if (drag === null || pointer.pointerId !== drag.pointerId) {
        return;
      }
      pointer.preventDefault();
      pointer.stopPropagation();
      const state = drag;
      drag = null;
      try {
        canvasEl.releasePointerCapture?.(pointer.pointerId);
      } catch {
        // 已经释放/平台不支持。
      }
      canvasEl.removeAttribute?.(TAKEOVER_ATTR);
      dragLog({ event: "takeover-end", pointerId: pointer.pointerId, nodeId: state.nodeId, moved: state.moved });
      const plan = dragReleasePlan({ cancelled: false, moved: state.moved });
      if (plan.write) {
        void persistDrag(state);
      }
    };

    // pointercancel：回退 model、0 写盘（与 lostpointercapture 同口径）。
    const cancel = (event: Event): void => {
      if (handlersDisabled()) {
        return;
      }
      const pointer = event as PointerEvent;
      if (pointer.pointerType !== "touch") {
        return;
      }
      active.delete(pointer.pointerId);
      updateAttr();
      if (pinch !== null) {
        if (pinch.points.has(pointer.pointerId)) {
          pointer.preventDefault();
          pointer.stopPropagation();
          endPinch("pointercancel");
        }
        return;
      }
      if (drag === null || pointer.pointerId !== drag.pointerId) {
        return;
      }
      pointer.preventDefault();
      pointer.stopPropagation();
      dragReleasePlan({ cancelled: true, moved: drag.moved });
      abortTakeover("pointercancel");
    };

    // 平台/浏览器强制收回 capture：回退 UI、不写盘，避免下一次手势卡在 drag 状态。
    const lostCapture = (event: Event): void => {
      if (handlersDisabled() || drag === null) {
        return;
      }
      const pointer = event as PointerEvent;
      if (pointer.pointerId !== drag.pointerId) {
        return;
      }
      active.delete(pointer.pointerId);
      updateAttr();
      abortTakeover("lostpointercapture");
    };

    gestureRoot.addEventListener?.("pointerdown", down, { capture: true });
    gestureRoot.addEventListener?.("pointermove", move, { capture: true });
    gestureRoot.addEventListener?.("pointerup", up, { capture: true });
    gestureRoot.addEventListener?.("pointercancel", cancel, { capture: true });
    canvasEl.addEventListener?.("lostpointercapture", lostCapture);
    return () => {
      gestureRoot.removeEventListener?.("pointerdown", down, true);
      gestureRoot.removeEventListener?.("pointermove", move, true);
      gestureRoot.removeEventListener?.("pointerup", up, true);
      gestureRoot.removeEventListener?.("pointercancel", cancel, true);
      canvasEl.removeEventListener?.("lostpointercapture", lostCapture);
      if (drag !== null) {
        const state = drag;
        drag = null;
        try {
          canvasEl.releasePointerCapture?.(state.pointerId);
        } catch {
          // 已经释放/平台不支持。
        }
        revertNode(state);
      }
      pinch = null;
      active.clear();
      updateAttr();
      canvasEl.removeAttribute?.(TAKEOVER_ATTR);
    };
  };

  const observe = (view: CanvasTouchView, canvasEl: HTMLElement): void => {
    if (observed.has(view)) {
      return;
    }
    const scale = readScale(view, canvasEl);
    writeScale(canvasEl, scale);
    const observer = new MutationObserver(() => {
      const next = readScale(view, canvasEl);
      const current = observed.get(view);
      if (current !== undefined && current.scale === next) {
        return;
      }
      if (current !== undefined) {
        current.scale = next;
      }
      writeScale(canvasEl, next);
    });
    observer.observe(canvasEl, { attributes: true, attributeFilter: ["style"] });
    observed.set(view, { canvasEl, observer, scale, removeGesture: attachPointerLayer(view, canvasEl) });
  };

  const sync = (): number => {
    let count = 0;
    for (const leaf of host.app.workspace.getLeavesOfType("canvas")) {
      const view = (leaf as CanvasTouchLeaf | null)?.view;
      if (view === null || view === undefined || !isElementLike(view.containerEl)) {
        continue;
      }
      const canvasEl = view.containerEl.querySelector?.(".canvas");
      if (!isElementLike(canvasEl)) {
        continue;
      }
      observe(view, canvasEl as HTMLElement);
      count += 1;
    }
    return observed.size >= count ? observed.size : count;
  };

  const schedule = (): void => {
    if (scheduled || disposed) {
      return;
    }
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      sync();
    };
    const docWindow = doc?.defaultView ?? null;
    if (docWindow !== null && typeof docWindow.requestAnimationFrame === "function") {
      docWindow.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 0);
    }
  };

  const detach = (): void => {
    disposed = true;
    for (const entry of observed.values()) {
      entry.observer.disconnect();
      entry.removeGesture();
      entry.canvasEl.classList?.remove(CANVAS_TOUCH_CLASS);
      entry.canvasEl.removeAttribute?.(MULTI_TOUCH_ATTR);
    }
    observed.clear();
  };

  const onLayout = (): void => schedule();
  const workspace = host.app.workspace;
  if (typeof workspace.on === "function") {
    const ref = workspace.on("layout-change", onLayout);
    host.registerEvent?.(ref);
    const activeRef = workspace.on("active-leaf-change", onLayout);
    host.registerEvent?.(activeRef);
    // 插件加载时没有画布标签（例如重载后工作区里只有笔记）时，之后再打开画布必须能补挂。
    const fileOpenRef = workspace.on("file-open", onLayout);
    host.registerEvent?.(fileOpenRef);
  }
  host.register?.(detach);

  // 新建/关闭画布标签不会改已观察元素的 style，靠 body 的 childList 变化兜底。
  let bodyObserver: MutationObserver | null = null;
  if (doc !== null && typeof MutationObserver !== "undefined") {
    bodyObserver = new MutationObserver(() => schedule());
    bodyObserver.observe(doc.body, { childList: true });
  }
  if (host.register !== undefined) {
    host.register(() => bodyObserver?.disconnect());
  }
  sync();
  schedule();

  return { sync, detach };
}

/** 平台判定：只在窄视口/移动端启用扩边（样式表里另有 `@media` 兜底）。 */
export function isTouchPlatform(platform: PlatformLike | undefined): boolean {
  return platform?.isMobile === true || platform?.isPhone === true;
}
