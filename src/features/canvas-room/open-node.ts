/**
 * P-56 · `file` 节点双击 → 打开对应笔记并留下反链（A4，动作序列 4）。
 *
 * 口径（卡面 §深度附录 反链写入 + 失败模式④）：
 * - 双击 `file` 节点：先 `normalizePath` 再查库（失败模式④：路径必须是库内相对路径，
 *   否则 `openLinkText` 只开一个空标签）；
 * - 打开用 `workspace.openLinkText(linktext, canvasPath, "tab")`（`ANCHORS#openLinkText`），
 *   新标签页打开，画布不被顶掉；
 * - 反链只写一条：`related: ["[[画布名]]"]`，已存在则**不写**（去重，重复双击不叠加）；
 * - 写库只经 `core/mutation/process.ts#writeFrontMatter`（C-04 的 `mutationId` 由
 *   `nextMutationId()` 现分配，5 秒同 id 窗口抑制自身回环）；
 * - 目标不存在（`unresolved` 节点）→ 返回 `E-NODE-MISSING`，不抛异常、不写任何文件；
 * - 非 `file` 节点（text/link/group）一律不拦，交回 Obsidian 原生行为。
 *
 * `related` 不在 `C-01` §2 字段字典里：按 C-01 §1.1「未出现的键读时忽略、写时原样保留」
 * 以**新增键**处理，只追加本键，不动被打开笔记的其它字段（C-04 的差量写）。

 * 本文件只做「节点 → 打开 + 反链」，不碰画布文件本身（A4：原画布 sha256 不变）。
 */
import { Notice, normalizePath } from "obsidian";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { writeFrontMatter, type FrontmatterCacheLike, type MutationFileManager, type MutationVault } from "../../core/mutation/process";
import { t } from "../../core/i18n/index";

/** 反链字段名（卡面原文 `related`）。 */
export const RELATED_FIELD = "related" as const;

/** 双击命中用的 DOM 选择器（Obsidian 1.15.1 的 canvas 节点类名）。 */
export const CANVAS_NODE_SELECTOR = ".canvas-node" as const;

/** 打开用的新标签页策略：固定 `"tab"`，画布保持在前台之外不被覆盖。 */
export const OPEN_IN_NEW_TAB = "tab" as const;

export interface CanvasVaultLike extends MutationVault {
  getAbstractFileByPath(path: string): { path: string; extension?: string } | null;
}

export interface CanvasLeafLike {
  view?: {
    file?: { path?: string } | null;
    containerEl?: { contains?(node: unknown): boolean } | null;
    canvas?: {
      nodes?: Map<string, CanvasNodeLike> | null;
    } | null;
  } | null;
}

export interface CanvasNodeLike {
  nodeEl?: unknown;
  getData?: () => { type?: string; file?: string; subpath?: string };
}

export interface CanvasWorkspaceLike {
  openLinkText(linktext: string, sourcePath: string, newLeaf?: string | boolean, openViewState?: unknown): Promise<void> | void;
  /** `Workspace.getLeavesOfType` 的原样签名；叶子形状在 `resolveNodeData` 里收窄。 */
  getLeavesOfType(viewType: string): unknown[];
  containerEl?: { ownerDocument?: Document } | null;
}

/** 打开节点所需的宿主（结构化接口，单测用等价替身）。 */
export interface CanvasNodeOpenHost {
  app: {
    workspace: CanvasWorkspaceLike;
    vault: CanvasVaultLike;
    fileManager: MutationFileManager;
    metadataCache?: FrontmatterCacheLike;
  };
  /** 装配层是 `Plugin.registerDomEvent`；不传时退回原生 `addEventListener`。 */
  registerDomEvent?(el: unknown, type: string, callback: (event: MouseEvent) => void, options?: unknown): void;
}

/** 节点数据（`CanvasNode.getData()` 的最小形状 = JSON Canvas 1.0 节点）。 */
export interface CanvasNodeDataLike {
  type: string;
  file?: string;
  subpath?: string;
}

/** 反链写入结果（null = 没写，例如目标不是笔记或已存在同一条）。 */
export interface RelatedWriteResult {
  added: boolean;
  path: string;
  value: string;
  mutationId?: string;
  error?: string;
}

export interface OpenCanvasNodeResult {
  ok: boolean;
  code?: "E-NODE-NOT-FILE" | "E-NODE-MISSING";
  /** 节点指向的库内路径（归一后）。 */
  path: string;
  /** 实际传给 `openLinkText` 的链接文本。 */
  linktext: string;
  opened: boolean;
  related?: RelatedWriteResult;
  error?: string;
}

function isNotePath(path: string): boolean {
  return /\.md$/i.test(path);
}

/** `[[画布名]]` 的写法（卡面原文）。 */
export function relatedLink(canvasName: string): string {
  return `[[${canvasName}]]`;
}

/** 把 frontmatter 里的 `related` 归一成字符串数组（兼容缺省/单值/坏类型）。 */
export function normalizeRelated(current: unknown): string[] {
  if (Array.isArray(current)) {
    return current.filter((item): item is string => typeof item === "string");
  }
  if (typeof current === "string" && current.trim().length > 0) {
    return [current];
  }
  return [];
}

/** 去重判据：`[[X]]`、`X`、`X.md` 都算同一条（C-01 §1.5 的 `[[...]]` 写法）。 */
function sameLink(entry: string, canvasName: string): boolean {
  const strip = (value: string): string =>
    value
      .trim()
      .replace(/^\[\[/, "")
      .replace(/\]\]$/, "")
      .replace(/\.md$/i, "")
      .replace(/#.*$/, "")
      .trim();
  return strip(entry) === strip(canvasName);
}

/**
 * 追加一条 `related`（纯函数）：已存在同一条则原样返回 `added:false`。
 *
 * 返回值里的 `next` 只在 `added:true` 时才是「新数组」；未加时是原数组的同值副本。
 */
export function relatedAfterWrite(current: unknown, canvasName: string): { next: string[]; added: boolean; value: string } {
  const existing = normalizeRelated(current);
  const value = relatedLink(canvasName);
  if (existing.some((entry) => sameLink(entry, canvasName))) {
    return { next: existing, added: false, value };
  }
  return { next: [...existing, value], added: true, value };
}

/** `linktext`：笔记去掉 `.md` 再拼 `#subpath`（Obsidian 的链接写法），附件用原路径。 */
export function linkTextFor(path: string, subpath?: string): string {
  if (isNotePath(path)) {
    const base = path.replace(/\.md$/i, "");
    return subpath !== undefined && subpath.length > 0 ? `${base}${subpath.startsWith("#") ? subpath : `#${subpath}`}` : base;
  }
  return path;
}

/**
 * 双击一个 `file` 节点：归一 → 查库 → 新标签页打开 →（笔记则）追加一条反链。
 *
 * 所有失败路径都返回结果对象，**不抛异常**；调用方（DOM 监听）只负责 `void`。
 */
export async function openCanvasFileNode(
  host: CanvasNodeOpenHost,
  input: { canvasPath: string; canvasName: string; data: CanvasNodeDataLike },
): Promise<OpenCanvasNodeResult> {
  const { data } = input;
  if (data.type !== "file") {
    return { ok: false, code: "E-NODE-NOT-FILE", path: "", linktext: "", opened: false };
  }

  const rawPath = typeof data.file === "string" ? data.file : "";
  const path = rawPath.length > 0 ? normalizePath(rawPath) : "";
  if (path.length === 0) {
    return { ok: false, code: "E-NODE-MISSING", path: "", linktext: "", opened: false };
  }

  const target = host.app.vault.getAbstractFileByPath(path);
  if (target === null) {
    return { ok: false, code: "E-NODE-MISSING", path, linktext: "", opened: false };
  }

  const linktext = linkTextFor(path, data.subpath);
  const result: OpenCanvasNodeResult = { ok: true, path, linktext, opened: false };

  try {
    await host.app.workspace.openLinkText(linktext, input.canvasPath, OPEN_IN_NEW_TAB);
    result.opened = true;
  } catch (error) {
    result.ok = false;
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }

  if (!isNotePath(path)) {
    // 附件（截图/PDF）没有 frontmatter，反链无从写起：只打开，不写库（卡面只要求笔记）。
    return result;
  }

  try {
    const current = host.app.metadataCache?.getFileCache({ path })?.frontmatter?.[RELATED_FIELD];
    const related = relatedAfterWrite(current, input.canvasName);
    if (!related.added) {
      result.related = { added: false, path, value: related.value };
      return result;
    }
    const mutationId = nextMutationId();
    const writeHost = {
      vault: host.app.vault,
      fileManager: host.app.fileManager,
      ...(host.app.metadataCache === undefined ? {} : { metadataCache: host.app.metadataCache }),
    };
    const written = await writeFrontMatter(writeHost, path, { [RELATED_FIELD]: related.next }, mutationId);
    result.related = {
      added: written.ok,
      path,
      value: related.value,
      mutationId,
      ...(written.ok ? {} : { error: written.error ?? written.reason ?? "write failed" }),
    };
  } catch (error) {
    result.related = { added: false, path, value: relatedLink(input.canvasName), error: error instanceof Error ? error.message : String(error) };
  }
  return result;
}

/** 反链写完后的提示（成功才提示，失败/去重保持安静，避免打断阅读）。 */
function notifyResult(result: OpenCanvasNodeResult): void {
  if (result.ok && result.related?.added === true) {
    new Notice(t("features.canvas-room.c3e1f285", { v0: result.related.value }));
  } else if (result.code === "E-NODE-MISSING") {
    new Notice(t("features.canvas-room.26c2c763"));
  }
}

/** DOM 元素 → 该元素所属画布视图里的节点数据（找不到返回 `null`）。 */
export function resolveNodeData(
  workspace: CanvasWorkspaceLike,
  canvasNodeEl: unknown,
): { canvasPath: string; canvasName: string; data: CanvasNodeDataLike } | null {
  if (canvasNodeEl === null || canvasNodeEl === undefined) {
    return null;
  }
  for (const leaf of workspace.getLeavesOfType("canvas")) {
    const view = (leaf as CanvasLeafLike | null)?.view;
    const container = view?.containerEl;
    if (view === null || view === undefined || container === null || container === undefined) {
      continue;
    }
    if (typeof container.contains === "function" && !container.contains(canvasNodeEl)) {
      continue;
    }
    const nodes = view.canvas?.nodes;
    if (nodes === null || nodes === undefined) {
      continue;
    }
    for (const node of nodes.values()) {
      if (node.nodeEl !== canvasNodeEl) {
        continue;
      }
      const data = node.getData?.();
      if (data === undefined) {
        continue;
      }
      const canvasPath = view.file?.path ?? "";
      const canvasName = canvasPath.replace(/^.*\//, "").replace(/\.canvas$/i, "");
      return { canvasPath, canvasName, data: { type: data.type ?? "", ...(data.file === undefined ? {} : { file: data.file }), ...(data.subpath === undefined ? {} : { subpath: data.subpath }) } };
    }
  }
  return null;
}

/**
 * 装配：在 `document` 上挂**捕获阶段**的 `dblclick`。
 *
 * 捕获阶段拦下 `file` 节点后 `preventDefault + stopPropagation`，避免 Obsidian 原生
 * 双击再开一次（同一笔记被开两次 + 反链写两遍的竞态）；非 `file` 节点直接放行。
 * 返回 `detach`（`Plugin.registerDomEvent` 已能自动清理，这里再给一个显式口子）。
 */
export function attachCanvasNodeOpen(host: CanvasNodeOpenHost): () => void {
  const doc = host.app.workspace.containerEl?.ownerDocument ?? (typeof document === "undefined" ? null : document);
  if (doc === null) {
    return () => undefined;
  }

  const handler = (event: MouseEvent): void => {
    const target = event.target as { closest?(selector: string): unknown } | null;
    if (target === null || typeof target.closest !== "function") {
      return;
    }
    const nodeEl = target.closest(CANVAS_NODE_SELECTOR);
    if (nodeEl === null || nodeEl === undefined) {
      return;
    }
    const resolved = resolveNodeData(host.app.workspace, nodeEl);
    if (resolved === null || resolved.data.type !== "file") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void openCanvasFileNode(host, { canvasPath: resolved.canvasPath, canvasName: resolved.canvasName, data: resolved.data }).then(notifyResult);
  };

  if (typeof host.registerDomEvent === "function") {
    host.registerDomEvent(doc, "dblclick", handler, { capture: true });
  } else {
    doc.addEventListener("dblclick", handler, { capture: true });
  }
  return () => {
    doc.removeEventListener("dblclick", handler, { capture: true });
  };
}
