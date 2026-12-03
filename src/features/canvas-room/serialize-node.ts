/**
 * P-55 · Canvas 序列化层：键序稳定 + 未知键原样带回。
 *
 * 规则（卡面 §深度附录）：序列化时先展开 `extra` 再覆盖已知键（`{...extra, ...known}`），
 * 未知键一个不丢；已知键按 JSON Canvas 1.0 的写入顺序排列（id, type, 类型字段, x/y/w/h, color），
 * 因此同一 `CanvasDoc` 序列化两次逐字节相等。
 */
import type { CanvasDoc, CanvasEdge, CanvasNode } from "./canvas-doc";

/** 类型专属字段的写出顺序，与 Obsidian 写 `.canvas` 的顺序一致。 */
const TYPE_ORDER: Record<string, readonly string[]> = {
  file: ["file", "subpath"],
  text: ["text"],
  link: ["url"],
  group: ["label", "background", "backgroundStyle"],
};

const NODE_TAIL_ORDER = ["x", "y", "width", "height", "color"] as const;
const EDGE_TAIL_ORDER = ["fromSide", "toSide", "fromEnd", "toEnd", "color", "label"] as const;

const read = (source: object, key: string): unknown => (source as Record<string, unknown>)[key];

function copyDefined(target: Record<string, unknown>, source: object, keys: readonly string[]): void {
  for (const key of keys) {
    const value = read(source, key);
    if (value !== undefined) {
      target[key] = value;
    }
  }
}

/** 单个节点 → 键序稳定的普通对象（未知键保留）。 */
export function serializeNode(node: CanvasNode): Record<string, unknown> {
  const known: Record<string, unknown> = { id: node.id, type: node.type };
  copyDefined(known, node, TYPE_ORDER[node.type] ?? []);
  copyDefined(known, node, NODE_TAIL_ORDER);
  return { ...node.extra, ...known };
}

/** 单条边 → 键序稳定的普通对象（未知键保留）。 */
export function serializeEdge(edge: CanvasEdge): Record<string, unknown> {
  const known: Record<string, unknown> = { id: edge.id, fromNode: edge.fromNode, toNode: edge.toNode };
  copyDefined(known, edge, EDGE_TAIL_ORDER);
  return { ...edge.extra, ...known };
}

/**
 * `CanvasDoc` → `.canvas` 文本（4 空格缩进 + 末尾换行）。
 *
 * 顶层同样遵守 `{...extra, version?, nodes, edges}`：`extra` 的键一个不丢，
 * `nodes`/`edges` 各自递归保留未知键。
 */
export function serializeCanvas(doc: CanvasDoc): string {
  const out: Record<string, unknown> = { ...doc.extra };
  if (doc.version !== undefined) {
    out["version"] = doc.version;
  }
  out["nodes"] = doc.nodes.map(serializeNode);
  out["edges"] = doc.edges.map(serializeEdge);
  return `${JSON.stringify(out, null, 4)}\n`;
}
