/**
 * P-55 · Canvas 读写契约（JSON Canvas 1.0）——解析层。
 *
 * 边界（卡面 §深度附录）：
 * - 只做**文件级 JSON 读写**，不调用 Canvas 视图 API（无公开 API，见 contracts/APPENDIX-A.md 第 22 条）；
 *   视图打开时的写入冲突由 P-57 处理。
 * - `JSON.parse` 一次 + 结构校验（`nodes: Node[]`、`edges: Edge[]`、每节点 `id/type` 必填），复杂度 O(n+e)。
 * - 未知键保存在 `extra`（原对象引用）里，序列化时原样带回（见 `serialize-node.ts`）。
 * - 坏输入一律返回 `Result`，不抛异常；错误码见 `CanvasErrorCode`。
 * - 字段形状以 `ANCHORS#CanvasData` 现场核验为准：
 *   `node_modules/obsidian/canvas.d.ts` L10 `interface CanvasData { nodes; edges; [key: string]: any }`。
 */
/** 当前写出的 JSON Canvas 版本（legacy 文件缺该键时由 `migrate-canvas.ts` 补上）。 */
export const CANVAS_VERSION = "1.0" as const;

export type CanvasErrorCode =
  | "E-CANVAS-SHAPE"
  | "E-CANVAS-NODES"
  | "E-CANVAS-EDGE"
  | "E-CANVAS-DUP-ID";

export interface CanvasError {
  code: CanvasErrorCode;
  message: string;
  details: Record<string, unknown>;
}

export type Result<T, E = CanvasError> = { ok: true; value: T } | { ok: false; error: E };

/** 已知的节点基础键（`ANCHORS#CanvasData` 的 CanvasNodeData 字段）。 */
const BASE_NODE_KEYS = ["x", "y", "width", "height", "color"] as const;

/** 按节点类型分派的已知键（CanvasFileData / CanvasTextData / CanvasLinkData / CanvasGroupData）。 */
const TYPE_NODE_KEYS: Record<string, readonly string[]> = {
  file: ["file", "subpath"],
  text: ["text"],
  link: ["url"],
  group: ["label", "background", "backgroundStyle"],
};

const EDGE_KEYS = ["fromSide", "toSide", "fromEnd", "toEnd", "color", "label"] as const;

/**
 * 解析后的节点：已知字段按类型展开，未知键进 `extra`（原对象引用，不丢、不重排）。
 * 位置字段在解析层不强制（坏文件也要能把内容带回），类型以 `ANCHORS#CanvasData` 为上限。
 */
export interface CanvasNode {
  id: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  color?: string;
  file?: string;
  subpath?: string;
  text?: string;
  url?: string;
  label?: string;
  background?: string;
  backgroundStyle?: string;
  extra: Record<string, unknown>;
}

export interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: string;
  toSide?: string;
  fromEnd?: string;
  toEnd?: string;
  color?: string;
  label?: string;
  extra: Record<string, unknown>;
}

export interface CanvasDoc {
  version?: string;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  /** 顶层未知键（`version`/`nodes`/`edges` 之外的键）。 */
  extra: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: CanvasErrorCode, message: string, details: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code, message, details } };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 把已知键按类型塞进节点；类型不符的已知键降级为 `extra`，保证不丢数据。 */
function toCanvasNode(raw: Record<string, unknown>, id: string, type: string): CanvasNode {
  const knownKeys = new Set<string>(["id", "type", ...BASE_NODE_KEYS, ...(TYPE_NODE_KEYS[type] ?? [])]);
  const node: CanvasNode = { id, type, extra: {} };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "id" || key === "type") {
      continue;
    }
    if (!knownKeys.has(key) || !assignNodeField(node, key, value)) {
      node.extra[key] = value;
    }
  }
  return node;
}

function assignNodeField(node: CanvasNode, key: string, value: unknown): boolean {
  switch (key) {
    case "x":
      if (!isNumber(value)) return false;
      node.x = value;
      return true;
    case "y":
      if (!isNumber(value)) return false;
      node.y = value;
      return true;
    case "width":
      if (!isNumber(value)) return false;
      node.width = value;
      return true;
    case "height":
      if (!isNumber(value)) return false;
      node.height = value;
      return true;
    case "color":
      if (!isString(value)) return false;
      node.color = value;
      return true;
    case "file":
      if (!isString(value)) return false;
      node.file = value;
      return true;
    case "subpath":
      if (!isString(value)) return false;
      node.subpath = value;
      return true;
    case "text":
      if (!isString(value)) return false;
      node.text = value;
      return true;
    case "url":
      if (!isString(value)) return false;
      node.url = value;
      return true;
    case "label":
      if (!isString(value)) return false;
      node.label = value;
      return true;
    case "background":
      if (!isString(value)) return false;
      node.background = value;
      return true;
    case "backgroundStyle":
      if (!isString(value)) return false;
      node.backgroundStyle = value;
      return true;
    default:
      return false;
  }
}

function toCanvasEdge(raw: Record<string, unknown>, id: string, fromNode: string, toNode: string): CanvasEdge {
  const knownKeys = new Set<string>(["id", "fromNode", "toNode", ...EDGE_KEYS]);
  const edge: CanvasEdge = { id, fromNode, toNode, extra: {} };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "id" || key === "fromNode" || key === "toNode") {
      continue;
    }
    if (!knownKeys.has(key) || !assignEdgeField(edge, key, value)) {
      edge.extra[key] = value;
    }
  }
  return edge;
}

function assignEdgeField(edge: CanvasEdge, key: string, value: unknown): boolean {
  if (!isString(value)) {
    return false;
  }
  switch (key) {
    case "fromSide":
      edge.fromSide = value;
      return true;
    case "toSide":
      edge.toSide = value;
      return true;
    case "fromEnd":
      edge.fromEnd = value;
      return true;
    case "toEnd":
      edge.toEnd = value;
      return true;
    case "color":
      edge.color = value;
      return true;
    case "label":
      edge.label = value;
      return true;
    default:
      return false;
  }
}

/**
 * 读入 `.canvas` 文本 → `CanvasDoc`。
 *
 * 整条链只解析一次 JSON；坏输入按卡面返回：
 * - `E-CANVAS-SHAPE`：非法 JSON / 顶层不是对象 / 缺 `nodes` 或 `edges`；
 * - `E-CANVAS-NODES`：`nodes` 不是数组，或某节点缺 `id`/`type`；
 * - `E-CANVAS-EDGE`：`edges` 不是数组，或边缺 `id/fromNode/toNode`，或 `fromNode`/`toNode` 指向不存在的节点；
 * - `E-CANVAS-DUP-ID`：同一 `id` 出现两次（拒绝写入，不静默合并）。
 */
export function parseCanvas(text: string): Result<CanvasDoc> {
  if (!isString(text) || text.trim().length === 0) {
    return fail("E-CANVAS-SHAPE", "canvas 文本为空", {});
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    return fail("E-CANVAS-SHAPE", "canvas 不是合法 JSON", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  if (!isRecord(raw)) {
    return fail("E-CANVAS-SHAPE", "canvas 顶层必须是 JSON 对象", {
      actual: Array.isArray(raw) ? "array" : typeof raw,
    });
  }

  if (!("nodes" in raw)) {
    return fail("E-CANVAS-SHAPE", "缺少 nodes", { missing: ["nodes"] });
  }
  const rawNodes = raw["nodes"];
  if (!Array.isArray(rawNodes)) {
    return fail("E-CANVAS-NODES", "nodes 不是数组", { actual: typeof rawNodes });
  }

  if (!("edges" in raw)) {
    return fail("E-CANVAS-SHAPE", "缺少 edges", { missing: ["edges"] });
  }
  const rawEdges = raw["edges"];
  if (!Array.isArray(rawEdges)) {
    return fail("E-CANVAS-EDGE", "edges 不是数组", { actual: typeof rawEdges });
  }

  const nodes: CanvasNode[] = [];
  const ids = new Set<string>();
  const duplicateIds: string[] = [];
  for (const item of rawNodes as unknown[]) {
    if (!isRecord(item)) {
      return fail("E-CANVAS-NODES", "节点必须是 JSON 对象", { index: nodes.length });
    }
    const id = item["id"];
    if (!isString(id) || id.length === 0) {
      return fail("E-CANVAS-NODES", "节点缺少 id", { index: nodes.length });
    }
    const type = item["type"];
    if (!isString(type) || type.length === 0) {
      return fail("E-CANVAS-NODES", "节点缺少 type", { index: nodes.length, id });
    }
    if (ids.has(id)) {
      duplicateIds.push(id);
    }
    ids.add(id);
    nodes.push(toCanvasNode(item, id, type));
  }

  if (duplicateIds.length > 0) {
    return fail("E-CANVAS-DUP-ID", "节点 id 重复，拒绝写入", {
      ids: [...new Set(duplicateIds)],
    });
  }

  const edges: CanvasEdge[] = [];
  for (const item of rawEdges as unknown[]) {
    if (!isRecord(item)) {
      return fail("E-CANVAS-EDGE", "边必须是 JSON 对象", { index: edges.length });
    }
    const id = item["id"];
    const fromNode = item["fromNode"];
    const toNode = item["toNode"];
    if (!isString(id) || id.length === 0) {
      return fail("E-CANVAS-EDGE", "边缺少 id", { index: edges.length });
    }
    if (!isString(fromNode) || fromNode.length === 0) {
      return fail("E-CANVAS-EDGE", "边缺少 fromNode", { index: edges.length, id });
    }
    if (!isString(toNode) || toNode.length === 0) {
      return fail("E-CANVAS-EDGE", "边缺少 toNode", { index: edges.length, id });
    }
    edges.push(toCanvasEdge(item, id, fromNode, toNode));
  }

  const missingIds = new Set<string>();
  for (const edge of edges) {
    if (!ids.has(edge.fromNode)) {
      missingIds.add(edge.fromNode);
    }
    if (!ids.has(edge.toNode)) {
      missingIds.add(edge.toNode);
    }
  }
  if (missingIds.size > 0) {
    // 不静默丢弃边：列出所有缺失 id，交调用方显示错误码。
    return fail("E-CANVAS-EDGE", "边指向不存在的节点", { missing: [...missingIds] });
  }

  const version = isString(raw["version"]) ? raw["version"] : undefined;
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "version" || key === "nodes" || key === "edges") {
      continue;
    }
    extra[key] = value;
  }

  return { ok: true, value: { version, nodes, edges, extra } };
}
