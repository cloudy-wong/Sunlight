/**
 * P-55 · `file` 节点 → 库内笔记路径解析。
 *
 * 规则（卡面动作序列 4 + 边界表）：
 * - 只有 `type: "file"` 的节点走解析；`text` / `link` / `group` 节点原样不动（结果里**没有** `file`/`path` 字段）。
 * - 路径先过 `normalizePath`（`ANCHORS#normalizePath`，`obsidian.d.ts` L4130），再交给注入的 `resolvePath`
 *   （生产适配 = `app.vault.getAbstractFileByPath` + `instanceof TFile`；单测用等价 stub）。
 * - 解析失败 → `status: "unresolved"`，**不抛异常**（C-01 §1.5 的 `broken` 口径）。
 * - 非 `.md` 附件（如 `Attachments/x.pdf`）也允许解析，标 `kind: "attachment"`（跳转用系统默认程序）。
 */
import { normalizePath } from "obsidian";
import type { TFile } from "obsidian";
import type { CanvasDoc, CanvasNode } from "./canvas-doc";

export interface CanvasResolveDeps {
  /** 按库内路径取文件；不存在返回 `null`（生产实现不得抛异常）。 */
  resolvePath(path: string): TFile | null;
}

export type CanvasNodeResolution =
  | {
      status: "resolved";
      nodeId: string;
      type: "file";
      kind: "note" | "attachment";
      path: string;
      file: TFile;
      subpath?: string;
    }
  | {
      status: "unresolved";
      nodeId: string;
      type: "file";
      path: string;
      reason: "missing";
      subpath?: string;
    }
  | {
      status: "not-file";
      nodeId: string;
      type: string;
    };

const NOTE_EXTENSION = /\.md$/i;

/** `.md` = 笔记；其余扩展名 = 附件（卡面边界表：`Attachments/x.pdf` 允许且标 attachment）。 */
export function isNotePath(path: string): boolean {
  return NOTE_EXTENSION.test(path);
}

/**
 * 解析单个节点。`file` 字段缺失/空串也按 `unresolved` 处理，不抛异常。
 */
export function resolveCanvasNode(node: CanvasNode, deps: CanvasResolveDeps): CanvasNodeResolution {
  if (node.type !== "file") {
    return { status: "not-file", nodeId: node.id, type: node.type };
  }

  const rawPath = node.file;
  const path = typeof rawPath === "string" ? normalizePath(rawPath) : "";
  const subpath = node.subpath;

  if (path.length === 0) {
    const unresolved: CanvasNodeResolution = {
      status: "unresolved",
      nodeId: node.id,
      type: "file",
      path,
      reason: "missing",
    };
    if (subpath !== undefined) {
      unresolved.subpath = subpath;
    }
    return unresolved;
  }

  const file = deps.resolvePath(path);
  if (file === null) {
    const unresolved: CanvasNodeResolution = {
      status: "unresolved",
      nodeId: node.id,
      type: "file",
      path,
      reason: "missing",
    };
    if (subpath !== undefined) {
      unresolved.subpath = subpath;
    }
    return unresolved;
  }

  const resolved: CanvasNodeResolution = {
    status: "resolved",
    nodeId: node.id,
    type: "file",
    kind: isNotePath(path) ? "note" : "attachment",
    path,
    file,
  };
  if (subpath !== undefined) {
    resolved.subpath = subpath;
  }
  return resolved;
}

/** 文档级批量解析：保持节点顺序，`text/link/group` 也在结果里（标 `not-file`）。 */
export function resolveCanvasNodes(doc: CanvasDoc, deps: CanvasResolveDeps): CanvasNodeResolution[] {
  return doc.nodes.map((node) => resolveCanvasNode(node, deps));
}
