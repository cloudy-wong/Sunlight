/**
 * P-44 · 引用拖拽：来源面板列表项 → 正文编辑器的 `@citekey` 落点。
 *
 * 职责边界（卡面「动作序列 2」+ 边界表）：
 *  - `dragstart` 固定往 `text/plain` 写 `@citekey`；wiki 链接只走另一条 MIME
 *    （`application/x-sunlight-wiki-link`），**永不**把 `[[Sources/x]]` 塞进 `text/plain`
 *    （卡面失败模式①/D8-03）。
 *  - `drop` 走 `handleCitationDrop()`：先查视图是否激活（`leaf` detach → `inactive`，零写盘），
 *    再解析 `text/plain` 的 citekey，再调 `insertCitation()`。
 *  - `insertCitation()` 是纯编辑操作：整篇已含该 citekey → `duplicate`（不写、正文 sha256 不变）；
 *    落点在表格单元格 → 插到单元格文本末尾，`|---|` 分隔行一律拒收（不改结构）；
 *    其余落点插到目标行末。
 *  - 触控：`pointerdown` 起 300ms 长按才把列表项置为「可拖」，轻扫（<300ms 或位移 >8px）不进入拖拽态，
 *    由 `createLongPressDrag()` 这个纯状态机保证（可单测，不依赖 DOM 计时器）。
 *
 * 不 import obsidian：DOM/计时器都按结构类型最小化，Node 单测与 Obsidian 渲染进程共用同一份代码。
 */

import { scanCitations } from "./cite-resolve";

/** 长按进入拖拽态的阈值（卡面 A4：轻扫不进入拖拽态，需长按 ≥300ms）。 */
export const LONG_PRESS_MS = 300;
/** 长按期间允许的手指位移（像素）；超过即取消，避免滚动被吃掉。 */
export const LONG_PRESS_MOVE_TOLERANCE_PX = 8;

/** `text/plain` 的引用载荷 MIME（唯一引用入口）。 */
export const DRAG_MIME_CITATION = "text/plain";
/** wiki 链接载荷 MIME：永远与 `text/plain` 分开（失败模式①）。 */
export const DRAG_MIME_WIKI = "application/x-sunlight-wiki-link";

export interface EditorPosition {
  line: number;
  ch: number;
}

/** 只依赖 Obsidian `Editor` 的 7 个方法，Node 单测用最小替身即可。 */
export interface EditorLike {
  getValue(): string;
  getLine(line: number): string;
  lineCount(): number;
  replaceRange(replacement: string, from: EditorPosition, to?: EditorPosition): void;
  setCursor?(pos: EditorPosition): void;
  offsetToPos?(offset: number): EditorPosition;
  getCursor?(): EditorPosition;
}

export type InsertReason = "duplicate" | "inactive" | "not-markdown";

export interface InsertResult {
  ok: boolean;
  reason?: InsertReason;
  /** 插入后的目标行文本（`ok === true` 时有值）。 */
  line?: string;
  /** 插入位置（0-based editor 行号 + 列）。 */
  at?: EditorPosition;
}

/** citekey 归一：去 `@`、trim、小写；P-43 的 schema 规则之外一律 null。 */
export function normalizeCitekey(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let value = raw.trim();
  if (value.startsWith("[[") || value.startsWith("!")) {
    return null;
  }
  if (value.startsWith("@")) {
    value = value.slice(1);
  }
  value = value.trim().toLowerCase();
  if (!/^[a-z:_][a-z0-9:_-]{0,63}$/.test(value)) {
    return null;
  }
  return value;
}

function clampLine(line: number, total: number): number {
  if (!Number.isFinite(line)) {
    return 0;
  }
  const integer = Math.trunc(line);
  if (integer < 0) {
    return 0;
  }
  return integer > total - 1 ? total - 1 : integer;
}

/** 表格行：`| a | b |`（前后可有 ≤3 空格）。 */
const TABLE_ROW_RE = /^\s{0,3}\|.*\|\s*$/;

/** 表格分隔行：`|---|:--:|`，落在这里不改结构（边界表第 4 行的前提）。 */
function isTableSeparator(text: string): boolean {
  if (!TABLE_ROW_RE.test(text)) {
    return false;
  }
  const cells = text.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length > 0 && cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
}

interface InsertionPoint {
  from: number;
  to: number;
  text: string;
}

/** 计算替换区间与文本：表格行插到单元格文本末尾（顺带收掉单元格里的多余空白），其余插到行末。 */
function insertionPoint(text: string, citekey: string): InsertionPoint {
  const token = `@${citekey}`;
  if (!TABLE_ROW_RE.test(text)) {
    if (text.length === 0) {
      return { from: 0, to: 0, text: token };
    }
    return { from: text.length, to: text.length, text: /\s$/.test(text) ? token : ` ${token}` };
  }
  const lastPipe = text.lastIndexOf("|");
  if (lastPipe <= 0) {
    return { from: text.length, to: text.length, text: ` ${token}` };
  }
  const trimmed = text.slice(0, lastPipe).replace(/\s+$/, "");
  const head = trimmed.length === 0 ? "" : " ";
  return { from: trimmed.length, to: lastPipe, text: `${head}${token} ` };
}

/**
 * 把 `@citekey` 插到目标行（0-based editor 行号）。
 *
 * 纯编辑操作：不发事件、不写库（写由调用方决定，`C-04` 的 no-op 判定在调用方）。
 * 已存在同一 citekey（整篇任意位置）→ `{ok:false, reason:"duplicate"}`，编辑器内容零改动。
 */
export function insertCitation(editor: EditorLike, citekey: string, line: number): InsertResult {
  const key = normalizeCitekey(citekey);
  if (key === null) {
    return { ok: false, reason: "not-markdown" };
  }
  const body = editor.getValue();
  for (const ref of scanCitations(body)) {
    if (ref.citekey === key) {
      return { ok: false, reason: "duplicate" };
    }
  }
  const total = editor.lineCount();
  if (total <= 0) {
    return { ok: false, reason: "inactive" };
  }
  const index = clampLine(line, total);
  const text = editor.getLine(index);
  if (isTableSeparator(text)) {
    // 分隔行不是可写单元格：拒收，结构一字不动。
    return { ok: false, reason: "not-markdown" };
  }
  const point = insertionPoint(text, key);
  editor.replaceRange(point.text, { line: index, ch: point.from }, { line: index, ch: point.to });
  return {
    ok: true,
    line: `${text.slice(0, point.from)}${point.text}${text.slice(point.to)}`,
    at: { line: index, ch: point.from + point.text.length },
  };
}

/* ------------------------------------------------------------------------- */
/* 拖拽载荷                                                                   */
/* ------------------------------------------------------------------------- */

export interface DataTransferLike {
  setData(format: string, data: string): void;
  getData(format: string): string;
  effectAllowed?: string;
  dropEffect?: string;
}

export interface DragPayload {
  /** `text/plain`：永远是 `@citekey`。 */
  plain: string;
  /** 另一分支的 wiki 链接（可选）；不进 `text/plain`。 */
  wiki?: string;
}

export function citationDragPayload(citekey: string, wiki?: string): DragPayload {
  const key = normalizeCitekey(citekey) ?? citekey.trim().toLowerCase();
  return wiki === undefined ? { plain: `@${key}` } : { plain: `@${key}`, wiki };
}

/** `dragstart` 的写数据分支：`text/plain` 固定 `@citekey`，wiki 走独立 MIME。 */
export function writeCitationDragData(data: DataTransferLike, payload: DragPayload): void {
  data.setData(DRAG_MIME_CITATION, payload.plain);
  if (typeof payload.wiki === "string" && payload.wiki.length > 0) {
    data.setData(DRAG_MIME_WIKI, payload.wiki);
  }
  data.effectAllowed = "copy";
}

/** `drop` 的读数据分支：只认 `@citekey`；wiki 链接/其他文本 → null（丢弃，零写盘）。 */
export function readCitationDragKey(data: DataTransferLike | null | undefined): string | null {
  if (data === null || data === undefined || typeof data.getData !== "function") {
    return null;
  }
  const plain = data.getData(DRAG_MIME_CITATION);
  if (typeof plain !== "string") {
    return null;
  }
  const trimmed = plain.trim();
  if (!trimmed.startsWith("@") || trimmed.startsWith("[[")) {
    return null;
  }
  return normalizeCitekey(trimmed);
}

/* ------------------------------------------------------------------------- */
/* 长按门（触控：轻扫不进入拖拽态）                                            */
/* ------------------------------------------------------------------------- */

export interface TimerApi {
  set(callback: () => void, ms: number): number;
  clear(handle: number): void;
}

export interface LongPressOptions {
  timers: TimerApi;
  thresholdMs?: number;
  moveTolerancePx?: number;
  onArm: () => void;
  onRelease: (dragging: boolean) => void;
}

export interface LongPressGate {
  pointerDown(): void;
  pointerMove(distancePx: number): void;
  pointerUp(): boolean;
  pointerCancel(): void;
  isArmed(): boolean;
  cancel(): void;
}

/**
 * 长按状态机：`pointerDown` 起计时；到点前抬起 = 轻扫（不进入拖拽态）；
 * 位移超过容差 = 取消（让滚动继续）；到点后 `isArmed()` 为 true。
 */
export function createLongPressDrag(options: LongPressOptions): LongPressGate {
  const thresholdMs = options.thresholdMs ?? LONG_PRESS_MS;
  const tolerance = options.moveTolerancePx ?? LONG_PRESS_MOVE_TOLERANCE_PX;
  let handle: number | null = null;
  let armed = false;

  const clearTimer = (): void => {
    if (handle !== null) {
      options.timers.clear(handle);
      handle = null;
    }
  };

  const disarm = (): void => {
    clearTimer();
    armed = false;
  };

  return {
    pointerDown(): void {
      clearTimer();
      armed = false;
      handle = options.timers.set(() => {
        handle = null;
        armed = true;
        options.onArm();
      }, thresholdMs);
    },
    pointerMove(distancePx: number): void {
      if (!armed && Math.abs(distancePx) > tolerance) {
        disarm();
      }
    },
    pointerUp(): boolean {
      const wasArmed = armed;
      disarm();
      options.onRelease(wasArmed);
      return wasArmed;
    },
    pointerCancel(): void {
      disarm();
      options.onRelease(false);
    },
    isArmed(): boolean {
      return armed;
    },
    cancel(): void {
      disarm();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* drop 处理与 DOM 装配                                                       */
/* ------------------------------------------------------------------------- */

export interface DropEventLike {
  target?: unknown;
  dataTransfer?: DataTransferLike | null;
  preventDefault?: () => void;
}

export interface CitationDropHost {
  getEditor(): EditorLike | null;
  isActive(): boolean;
  isMarkdown?(): boolean;
  /** DOM → editor 行号（0-based）；缺省走 `.cm-line` + CodeMirror `posAtDOM`。 */
  lineFromEvent?(event: DropEventLike): number | null;
  /** 落盘/重写参考文献的钩子（只在 `ok === true` 时调用）。 */
  afterInsert?(result: { citekey: string; line: number }): void | Promise<void>;
}

interface CmLike {
  posAtDOM?: (node: unknown, offset: number) => number | null;
}

function resolveLineFromEditor(editor: EditorLike, event: DropEventLike): number {
  const target = event.target as { closest?: (selector: string) => unknown } | undefined;
  const lineEl = typeof target?.closest === "function" ? target.closest(".cm-line") : null;
  const cm = (editor as EditorLike & { cm?: CmLike }).cm;
  if (lineEl !== null && typeof cm?.posAtDOM === "function" && typeof editor.offsetToPos === "function") {
    const offset = cm.posAtDOM(lineEl, 0);
    if (typeof offset === "number" && offset >= 0) {
      return editor.offsetToPos(offset).line;
    }
  }
  return editor.getCursor?.().line ?? 0;
}

/**
 * `drop` 的完整入口。顺序固定：视图激活 → 载荷解析 → markdown 校验 → 插入 → 落盘钩子。
 * 任一前置失败都返回 `{ok:false, reason}`，**零写盘**（边界表第 5 行 `inactive`）。
 */
export async function handleCitationDrop(
  host: CitationDropHost,
  event: DropEventLike,
): Promise<InsertResult> {
  event.preventDefault?.();
  if (!host.isActive()) {
    return { ok: false, reason: "inactive" };
  }
  const key = readCitationDragKey(event.dataTransfer);
  if (key === null) {
    return { ok: false, reason: "not-markdown" };
  }
  if (host.isMarkdown !== undefined && !host.isMarkdown()) {
    return { ok: false, reason: "not-markdown" };
  }
  const editor = host.getEditor();
  if (editor === null) {
    return { ok: false, reason: "inactive" };
  }
  const line = host.lineFromEvent?.(event) ?? resolveLineFromEditor(editor, event);
  const result = insertCitation(editor, key, line);
  if (result.ok && host.afterInsert !== undefined) {
    await host.afterInsert({ citekey: key, line: result.at?.line ?? line });
  }
  return result;
}

/* ------------------------------------------------------------------------- */

interface ElementLike {
  addEventListener?(type: string, handler: (event: unknown) => void, options?: unknown): void;
  removeEventListener?(type: string, handler: (event: unknown) => void, options?: unknown): void;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  getAttribute?(name: string): string | null;
  querySelector?(selector: string): ElementLike | null;
  style?: Record<string, string>;
}

export interface CitationDragAttachment {
  /** 接收 drop 的编辑器容器（`.cm-content` / `.cm-editor`）。 */
  getDropTarget(): ElementLike | null;
  drop: CitationDropHost;
  timers?: TimerApi;
  onDropResult?(result: InsertResult): void;
  onArm?(item: ElementLike): void;
}

const SOURCE_ITEM_SELECTOR = "[data-cite-source]";

/**
 * 把 dragover/drop/dragstart/长按门装到来源面板根节点上。
 * 返回卸载函数（`onClose` 里调用，C-02 §2.6 的手工监听清理）。
 */
export function attachCitationDrag(root: ElementLike, attachment: CitationDragAttachment): () => void {
  const view = root as unknown as {
    ownerDocument?: {
      defaultView?: { setTimeout: TimerApi["set"]; clearTimeout: TimerApi["clear"] };
    };
  };
  const win = view.ownerDocument?.defaultView;
  const timers: TimerApi =
    attachment.timers ??
    (win === undefined
      ? { set: (callback, ms) => window.setTimeout(callback, ms), clear: (handle) => window.clearTimeout(handle) }
      : { set: (callback, ms) => win.setTimeout(callback, ms), clear: (handle) => win.clearTimeout(handle) });

  const findItem = (event: unknown): ElementLike | null => {
    const target = (event as { target?: ElementLike & { closest?: (selector: string) => unknown } }).target;
    if (target === undefined || target === null) {
      return null;
    }
    if (typeof target.closest === "function") {
      return (target.closest(SOURCE_ITEM_SELECTOR) as ElementLike | null) ?? null;
    }
    return null;
  };

  let pressedItem: ElementLike | null = null;
  let startX = 0;
  let startY = 0;
  const gate = createLongPressDrag({
    timers,
    onArm: () => {
      // 长按到点：列表项置「可拖」标记；真正带数据在 dragstart。
      if (pressedItem !== null) {
        pressedItem.setAttribute?.("data-cite-drag", "armed");
        attachment.onArm?.(pressedItem);
      }
    },
    onRelease: (dragging) => {
      if (pressedItem !== null && !dragging) {
        pressedItem.removeAttribute?.("data-cite-drag");
      }
    },
  });

  const onDragStart = (event: unknown): void => {
    const dragEvent = event as { dataTransfer?: DataTransferLike };
    const item = findItem(event);
    if (item === null || dragEvent.dataTransfer === undefined) {
      return;
    }
    const citekey = item.getAttribute?.("data-cite-source") ?? "";
    if (citekey.length === 0) {
      return;
    }
    const wiki = item.getAttribute?.("data-wiki-link") ?? undefined;
    writeCitationDragData(dragEvent.dataTransfer, citationDragPayload(citekey, wiki));
  };

  const onPointerDown = (event: unknown): void => {
    const item = findItem(event);
    if (item === null) {
      return;
    }
    const detail = event as { clientX?: number; clientY?: number };
    startX = Number(detail.clientX ?? 0);
    startY = Number(detail.clientY ?? 0);
    pressedItem = item;
    gate.pointerDown();
  };

  const onPointerMove = (event: unknown): void => {
    if (pressedItem === null) {
      return;
    }
    const detail = event as { clientX?: number; clientY?: number };
    const moved = Math.hypot(Number(detail.clientX ?? startX) - startX, Number(detail.clientY ?? startY) - startY);
    gate.pointerMove(moved);
  };

  const onPointerUp = (): void => {
    gate.pointerUp();
    pressedItem = null;
  };

  /**
   * 捕获阶段拦截：CodeMirror 6 自己也监听 `drop`（会把 `text/plain` 原样插进光标处，
   * 造成「先被平台插一次、再被我们插一次」）。所以监听挂在编辑器**祖先**上并 `stopPropagation`，
   * 保证只有本模块决定落点（失败模式①）。
   */
  const onDragOver = (event: unknown): void => {
    const dragEvent = event as { preventDefault?: () => void; stopPropagation?: () => void };
    dragEvent.preventDefault?.();
    dragEvent.stopPropagation?.();
  };

  const onDrop = (event: unknown): void => {
    const dragEvent = event as { stopPropagation?: () => void };
    dragEvent.stopPropagation?.();
    const result = handleCitationDrop(attachment.drop, event as DropEventLike);
    void Promise.resolve(result).then((settled) => {
      attachment.onDropResult?.(settled);
    });
  };

  root.addEventListener?.("dragstart", onDragStart);
  root.addEventListener?.("pointerdown", onPointerDown);
  root.addEventListener?.("pointermove", onPointerMove);
  root.addEventListener?.("pointerup", onPointerUp);

  const dropTarget = attachment.getDropTarget();
  dropTarget?.addEventListener?.("dragover", onDragOver, true);
  dropTarget?.addEventListener?.("drop", onDrop, true);

  return () => {
    root.removeEventListener?.("dragstart", onDragStart);
    root.removeEventListener?.("pointerdown", onPointerDown);
    root.removeEventListener?.("pointermove", onPointerMove);
    root.removeEventListener?.("pointerup", onPointerUp);
    dropTarget?.removeEventListener?.("dragover", onDragOver, true);
    dropTarget?.removeEventListener?.("drop", onDrop, true);
    gate.cancel();
  };
}

export { SOURCE_ITEM_SELECTOR };
