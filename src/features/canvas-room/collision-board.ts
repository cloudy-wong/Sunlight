/**
 * P-56 · 创意碰撞板（动作序列 3）：概念卡 3 列布局，**拖拽只改坐标**。
 *
 * 口径：
 * - 3 列网格：列宽 300、行高 160、间距 24；概念卡是 `text` 节点，按输入顺序填列；
 * - 拖拽是纯函数 reducer：`beginConceptDrag` 记起点，`updateConceptDrag` 只写回目标节点的
 *   `x`/`y`，其余字段（`text`、`color`、未知键 `extra`）逐字节不动 —— 这条是单测 A3 的判据；
 * - 不改内容、不新增/删除节点、不重排数组（`nodes` 顺序与 id 稳定）。
 *
 * 本文件不读写磁盘、不碰 Obsidian 运行时；视图层拿 `doc` 去 `serializeCanvas` 即可。
 */
import type { CanvasDoc, CanvasNode } from "./canvas-doc";

/** 3 列概念卡网格（卡面：「概念卡 3 列布局」）。 */
export const CONCEPT_GRID = { columns: 3, colWidth: 300, rowHeight: 160, gap: 24 } as const;

export const CONCEPT_NODE_SIZE = { width: CONCEPT_GRID.colWidth, height: CONCEPT_GRID.rowHeight } as const;

export interface ConceptCard {
  /** 稳定 id（碰撞板内的概念标识，拖动后不变）。 */
  id: string;
  title: string;
  text?: string;
}

/** 概念卡网格坐标。 */
export function conceptPosition(index: number): { x: number; y: number } {
  const column = index % CONCEPT_GRID.columns;
  const row = Math.floor(index / CONCEPT_GRID.columns);
  return {
    x: column * (CONCEPT_GRID.colWidth + CONCEPT_GRID.gap),
    y: row * (CONCEPT_GRID.rowHeight + CONCEPT_GRID.gap),
  };
}

/** 概念卡 → `text` 节点（标题做首行，正文跟后面）。 */
function conceptNode(card: ConceptCard, index: number): CanvasNode {
  const position = conceptPosition(index);
  const body = card.text === undefined || card.text.trim().length === 0 ? "" : `\n\n${card.text}`;
  const node: CanvasNode = {
    id: card.id,
    type: "text",
    text: `## ${card.title}${body}`,
    x: position.x,
    y: position.y,
    width: CONCEPT_NODE_SIZE.width,
    height: CONCEPT_NODE_SIZE.height,
    extra: { sl_role: "concept", sl_title: card.title },
  };
  return node;
}

/** 概念卡列表 → 3 列碰撞板文档（纯函数、确定性：同输入两次序列化逐字节相等）。 */
export function layoutConceptBoard(cards: ConceptCard[]): CanvasDoc {
  return {
    version: "1.0",
    nodes: cards.map((card, index) => conceptNode(card, index)),
    edges: [],
    extra: {
      sl_meta: {
        generator: "sunlight.canvas-room/collision-board",
        card: "P-56",
        concepts: cards.length,
        columns: CONCEPT_GRID.columns,
      },
    },
  };
}

export interface ConceptPoint {
  x: number;
  y: number;
}

/** 拖拽状态：起点指针与节点原坐标（后续更新只做 `origin + (pointer - start)`）。 */
export interface ConceptDragState {
  nodeId: string;
  start: ConceptPoint;
  origin: ConceptPoint;
}

/** 浅拷贝文档骨架；`nodes` 逐项浅拷贝，保证调用方旧文档不被改动。 */
function cloneDoc(doc: CanvasDoc): CanvasDoc {
  return {
    version: doc.version,
    nodes: doc.nodes.map((node) => ({ ...node, extra: { ...node.extra } })),
    edges: doc.edges.map((edge) => ({ ...edge, extra: { ...edge.extra } })),
    extra: { ...doc.extra },
  };
}

/** 开始拖拽：节点不存在返回 `null`（不抛异常）。 */
export function beginConceptDrag(doc: CanvasDoc, nodeId: string, pointer: ConceptPoint): ConceptDragState | null {
  const node = doc.nodes.find((item) => item.id === nodeId);
  if (node === undefined) {
    return null;
  }
  return { nodeId, start: { x: pointer.x, y: pointer.y }, origin: { x: node.x ?? 0, y: node.y ?? 0 } };
}

/**
 * 拖拽中：返回新文档，**只有目标节点的 `x`/`y` 变化**。
 *
 * 不用 `JSON.parse(JSON.stringify())` 深拷贝：节点里的未知键必须原样（引用语义不影响
 * 值比较，但深拷贝会把 `undefined` 键抹掉，破坏「逐字节相等」的断言口径）。
 */
export function updateConceptDrag(doc: CanvasDoc, state: ConceptDragState, pointer: ConceptPoint): CanvasDoc {
  const next = cloneDoc(doc);
  const node = next.nodes.find((item) => item.id === state.nodeId);
  if (node === undefined) {
    return next;
  }
  node.x = state.origin.x + (pointer.x - state.start.x);
  node.y = state.origin.y + (pointer.y - state.start.y);
  return next;
}

/**
 * 拖拽结束：等价于最后一次 `updateConceptDrag`，额外回报「是否真的动了」。
 * 视图层在 pointerup 时调用一次，把结果交给 P-55 的 `serializeCanvas` 落盘。
 */
export function endConceptDrag(
  doc: CanvasDoc,
  state: ConceptDragState,
  pointer: ConceptPoint,
): { doc: CanvasDoc; moved: boolean; position: ConceptPoint } {
  const next = updateConceptDrag(doc, state, pointer);
  const node = next.nodes.find((item) => item.id === state.nodeId);
  const position = { x: node?.x ?? state.origin.x, y: node?.y ?? state.origin.y };
  return { doc: next, moved: position.x !== state.origin.x || position.y !== state.origin.y, position };
}

/**
 * 两个文档之间除 `nodeId` 的 `x`/`y` 外是否完全相等（单测/证据用）。
 * `true` = 拖拽只改了坐标。
 */
export function onlyPositionChanged(before: CanvasDoc, after: CanvasDoc, nodeId: string): boolean {
  if (before.nodes.length !== after.nodes.length || before.edges.length !== after.edges.length) {
    return false;
  }
  const stripPosition = (node: CanvasNode): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...node };
    delete copy["x"];
    delete copy["y"];
    return copy;
  };
  for (let index = 0; index < before.nodes.length; index += 1) {
    const left = before.nodes[index];
    const right = after.nodes[index];
    if (left === undefined || right === undefined) {
      return false;
    }
    const sameShape = JSON.stringify(stripPosition(left)) === JSON.stringify(stripPosition(right));
    if (!sameShape) {
      return false;
    }
    if (left.id !== nodeId && (left.x !== right.x || left.y !== right.y)) {
      return false;
    }
  }
  return JSON.stringify(before.edges) === JSON.stringify(after.edges) && JSON.stringify(before.extra) === JSON.stringify(after.extra);
}
