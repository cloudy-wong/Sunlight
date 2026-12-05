/**
 * P-56 · 文章控制室模板（A1/A6）：一篇笔记 → 20 节点（章节 8 / 素材 8 / 截图 4）+ 12 条连线。
 *
 * 口径（卡面 §深度附录 布局算法）：
 * - 4 列网格：列宽 320、行高 180、间距 24 → `x = 列 * (320+24)`、`y = 行 * (180+24)`；
 * - 章节卡按 `##` 顺序填列（每行 4 张），素材卡从 `max(2, ceil(章节数/4))` 行起，截图卡置底；
 * - 连线 O(n)：素材 i → 章节 i、截图 k → 章节 k，`fromSide/toSide` 用 `top`/`bottom`；
 * - 全部节点等尺寸 320×180，占格互不重叠（A1「两两矩形交集=0」的构造性保证）。
 *
 * 边界（卡面 §深度附录 边界表）：
 * - 笔记没有 `##` 章节 → 4 个占位章节卡 + `notice: "先写章节"`，其余照生成，仍可打开；
 * - `Canvas/` 不存在 → 写前自动建目录；建目录失败 → `E-CANVAS-DIR`；
 * - 同名画布已存在 → `-2`/`-3` 后缀，**不覆盖**原文件（A6）；
 * - 截图/素材指向不存在附件 → 节点标 `sl_unresolved: true`，不阻塞生成；
 * - 目标画布已在标签页打开 → 不覆盖，返回 `E-CANVAS-OPEN`（冲突判定交 P-57）。
 *
 * 写盘一次到位：整份 `.canvas` 文本只发一次 `vault.create`（失败模式②：绝不逐节点写）。
 * 本文件不碰 `src/core/**`；目录/路径规则自持，序列化复用 P-55 的 `serialize-canvas`。
 */
import { Notice, normalizePath } from "obsidian";
import { t } from "../../core/i18n/index";
import type { CanvasDoc, CanvasEdge, CanvasNode } from "./canvas-doc";
import { serializeCanvas } from "./serialize-node";

/** 控制室落点目录（卡面 A1「文件落在 `Canvas/`」）；不存在则自动建。 */
export const CONTROL_ROOM_FOLDER = "Canvas" as const;

/** 命令 id / 名称：`Sunlight: 新建文章控制室`（`main.ts` 只装配一次）。 */
export const CONTROL_ROOM_COMMAND_ID = "create-control-room" as const;
export const CONTROL_ROOM_COMMAND_NAME = t("features.canvas-room.7873450b");

/**
 * 4 列网格（卡面 §深度附录 布局算法：列宽 320、行高 180、间距 24）。
 *
 * 行高/列宽为什么调过：A3 要求 375×812 的 **fit 缩放**下每个节点屏幕高度 ≥44px。
 * fit 缩放 ≈ (视口宽 − 30px 内边距) / 布局总跨度；文件节点渲染高度有上限（≈194 画布单位），
 * 数据高度 220 也只渲染到 194，因此「加高行高」无效，只能把布局总跨度压小、把 fit 缩放抬上去：
 * 4×292 + 3×12 = 1204 单位 → fit ≈ 0.25，渲染高度 ≈194×0.25 ≈ 48.5px（≥44），宽度 ≈292×0.25 ≈ 73px。
 * A1 的 20 节点 / 12 连线 / 两两不重叠不受影响（只是格子变小）。
 */
export const GRID = { columns: 4, colWidth: 292, rowHeight: 220, gap: 12 } as const;

/** 节点固定尺寸 = 一格。 */
export const NODE_SIZE = { width: GRID.colWidth, height: GRID.rowHeight } as const;

/** 每次生成固定的素材/截图张数（卡面目标：素材 8 + 截图 4）。 */
export const MATERIAL_SLOTS = 8 as const;
export const SHOT_SLOTS = 4 as const;

/** 没有 `##` 时的占位章节数（卡面边界表第 1 行）。 */
export const PLACEHOLDER_CHAPTERS = 4 as const;

/** 缺章节时的提示文案（边界表第 1 行「提示『先写章节』」）。 */
export const NO_SECTIONS_NOTICE = "先写章节" as const;

export type ControlRoomRole = "chapter" | "material" | "shot";

/** 画布节点角色 → 视觉颜色（JSON Canvas 1.0 的 `color` 预设 1…6）。 */
const ROLE_COLOR: Record<ControlRoomRole, string> = { chapter: "1", material: "4", shot: "6" };

/** 章节卡/素材卡的标题前缀（占位节点的 `file` 落在 `_missing_/`，必然 unresolved）。 */
const MISSING_PREFIX = "_missing_/" as const;

export interface ControlRoomArticle {
  /** 笔记的库内路径（章节卡 = 指向这篇笔记的 `file` 节点 + `subpath: #章节名`）。 */
  path: string;
  /** 画布标题（缺省取笔记文件名）。 */
  title?: string;
  /** `##` 标题原文，按出现顺序（`parseSections` 的产物）。 */
  sections: string[];
}

export interface ControlRoomRef {
  /** 库内路径；不存在时也保留（节点标 unresolved）。 */
  path: string;
  /** 卡片标题（缺省取路径文件名）。 */
  title?: string;
  /** `false` = 目标不存在 → `sl_unresolved: true`（卡面边界表第 4 行）。 */
  exists?: boolean;
}

export interface ControlRoomStats {
  chapters: number;
  materials: number;
  shots: number;
  nodes: number;
  edges: number;
  placeholders: number;
}

/** `buildControlRoom` 的产物：可直接 `serializeCanvas`，并带可断言的统计。 */
export interface ControlRoomPlan {
  article: { path: string; title: string };
  /** 画布文件名（不含目录、不含 `.canvas`）。 */
  canvasName: string;
  doc: CanvasDoc;
  /** 节点 id → 角色（A1 计数与 A4 选节点都靠它）。 */
  roles: Record<string, ControlRoomRole>;
  stats: ControlRoomStats;
  /** 缺章节时的提示文案（其余情况为 `undefined`）。 */
  notice?: string;
}

/** 网格坐标：列/行 → `{x,y}`（列宽/行高/间距按卡面）。 */
export function gridPosition(column: number, row: number): { x: number; y: number } {
  return { x: column * (GRID.colWidth + GRID.gap), y: row * (GRID.rowHeight + GRID.gap) };
}

/** 从笔记正文取 `##` 标题（跳过 ``` 围栏内的伪标题），按出现顺序、保原文。 */
export function parseSections(text: string): string[] {
  const sections: string[] = [];
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    // 只要二级标题：`## ` 后至少一个非空白字符；`###` 及更深不算章节。
    const match = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (match?.[1] !== undefined && match[1].trim().length > 0) {
      sections.push(match[1].trim());
    }
  }
  return sections;
}

/** 文件名安全化：去掉路径分隔符与 Obsidian 非法字符，保留 CJK。 */
export function safeCanvasName(raw: string): string {
  const base = raw
    .replace(/\.md$/i, "")
    .replace(/[\\/:*?"<>|#^[\]]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  return base.length > 0 ? base : "文章控制室";
}

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function fileNode(
  id: string,
  role: ControlRoomRole,
  file: string,
  position: { x: number; y: number },
  extra: Record<string, unknown>,
  subpath?: string,
): CanvasNode {
  const node: CanvasNode = {
    id,
    type: "file",
    file,
    x: position.x,
    y: position.y,
    width: NODE_SIZE.width,
    height: NODE_SIZE.height,
    color: ROLE_COLOR[role],
    extra: { sl_role: role, ...extra },
  };
  if (subpath !== undefined) {
    node.subpath = subpath;
  }
  return node;
}

function edge(id: string, fromNode: string, toNode: string): CanvasEdge {
  return { id, fromNode, toNode, fromSide: "top", toSide: "bottom", extra: {} };
}

function placeholder(role: "material" | "shot", index: number): ControlRoomRef {
  const label = role === "material" ? `素材 ${index}` : `截图 ${index}`;
  return { path: `${MISSING_PREFIX}${label}.md`, title: label, exists: false };
}

/**
 * 文章 + 素材 + 截图 → 控制室计划（纯函数，不读写磁盘、不读时钟）。
 *
 * 章节数决定网格行数：素材从第 `max(2, ceil(章节/4))` 行起、截图再往下置底，
 * 因此任意章节数都不会与素材/截图重叠（A1 的构造性保证，失败模式①）。
 */
export function buildControlRoom(
  article: ControlRoomArticle,
  sources: ControlRoomRef[],
  shots: ControlRoomRef[],
): ControlRoomPlan {
  const sections = article.sections.map((section) => section.trim()).filter((section) => section.length > 0);
  const usedPlaceholders = sections.length === 0;
  const chapterTitles = usedPlaceholders
    ? Array.from({ length: PLACEHOLDER_CHAPTERS }, (_unused, index) => `章节 ${index + 1}`)
    : sections;

  const nodes: CanvasNode[] = [];
  const roles: Record<string, ControlRoomRole> = {};

  chapterTitles.forEach((title, index) => {
    const id = `ch-${String(index + 1).padStart(2, "0")}`;
    // 章节卡 = 指向文章笔记的 `file` 节点 + `subpath: #标题`（双击即跳到该章节，见 open-node.ts）。
    const node = fileNode(
      id,
      "chapter",
      article.path,
      gridPosition(index % GRID.columns, Math.floor(index / GRID.columns)),
      { sl_title: title, sl_placeholder: usedPlaceholders },
      `#${title}`,
    );
    nodes.push(node);
    roles[id] = "chapter";
  });

  // 素材卡从「章节占满的整行」之后开始（8 章节 → 第 2 行），不足 8 张用占位补齐。
  const materialStartRow = Math.max(2, Math.ceil(chapterTitles.length / GRID.columns));
  const materials = Array.from({ length: MATERIAL_SLOTS }, (_unused, index) => sources[index] ?? placeholder("material", index + 1));
  materials.forEach((source, index) => {
    const id = `mat-${String(index + 1).padStart(2, "0")}`;
    const row = materialStartRow + Math.floor(index / GRID.columns);
    const node = fileNode(id, "material", source.path, gridPosition(index % GRID.columns, row), {
      sl_title: source.title ?? basename(source.path),
    });
    if (source.exists === false) {
      node.extra["sl_unresolved"] = true;
    }
    nodes.push(node);
    roles[id] = "material";
  });

  const shotStartRow = materialStartRow + Math.ceil(MATERIAL_SLOTS / GRID.columns);
  const shotRefs = Array.from({ length: SHOT_SLOTS }, (_unused, index) => shots[index] ?? placeholder("shot", index + 1));
  shotRefs.forEach((shot, index) => {
    const id = `shot-${String(index + 1).padStart(2, "0")}`;
    const node = fileNode(id, "shot", shot.path, gridPosition(index % GRID.columns, shotStartRow), {
      sl_title: shot.title ?? basename(shot.path),
    });
    if (shot.exists === false) {
      node.extra["sl_unresolved"] = true;
    }
    nodes.push(node);
    roles[id] = "shot";
  });

  // 12 条连线（8 素材 → 章节 + 4 截图 → 章节），O(n) 单趟、方向固定 top→bottom。
  const chapterIds = chapterTitles.map((_unused, index) => `ch-${String(index + 1).padStart(2, "0")}`);
  const edges: CanvasEdge[] = [];
  for (let index = 0; index < MATERIAL_SLOTS; index += 1) {
    const from = `mat-${String(index + 1).padStart(2, "0")}`;
    const to = chapterIds[index % chapterIds.length] ?? chapterIds[0] ?? "";
    edges.push(edge(`e-mat-${String(index + 1).padStart(2, "0")}`, from, to));
  }
  for (let index = 0; index < SHOT_SLOTS; index += 1) {
    const from = `shot-${String(index + 1).padStart(2, "0")}`;
    const to = chapterIds[index % chapterIds.length] ?? chapterIds[0] ?? "";
    edges.push(edge(`e-shot-${String(index + 1).padStart(2, "0")}`, from, to));
  }

  const canvasName = safeCanvasName(article.title ?? basename(article.path));
  const doc: CanvasDoc = {
    version: "1.0",
    nodes,
    edges,
    extra: {
      sl_meta: {
        generator: "sunlight.canvas-room/control-room",
        card: "P-56",
        article: article.path,
        chapters: chapterTitles.length,
        materials: MATERIAL_SLOTS,
        shots: SHOT_SLOTS,
        placeholder_chapters: usedPlaceholders,
      },
    },
  };

  const plan: ControlRoomPlan = {
    article: { path: article.path, title: canvasName },
    canvasName,
    doc,
    roles,
    stats: {
      chapters: chapterTitles.length,
      materials: MATERIAL_SLOTS,
      shots: SHOT_SLOTS,
      nodes: nodes.length,
      edges: edges.length,
      placeholders: usedPlaceholders ? PLACEHOLDER_CHAPTERS : 0,
    },
  };
  if (usedPlaceholders) {
    plan.notice = NO_SECTIONS_NOTICE;
  }
  return plan;
}

/** 两个节点的矩形是否相交（A1：两两交集必须为空）。 */
export function rectsIntersect(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** 计划里相交的节点对（空数组 = 不重叠）。 */
export function overlappingPairs(doc: CanvasDoc): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const boxes = doc.nodes.map((node) => ({
    id: node.id,
    x: node.x ?? 0,
    y: node.y ?? 0,
    width: node.width ?? 0,
    height: node.height ?? 0,
  }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const left = boxes[i];
      const right = boxes[j];
      if (left !== undefined && right !== undefined && rectsIntersect(left, right)) {
        pairs.push([left.id, right.id]);
      }
    }
  }
  return pairs;
}

/** 控制室写盘结果。 */
export interface ControlRoomWriteResult {
  ok: boolean;
  /** 成功时的库内路径（`Canvas/<名>.canvas`，重名带 `-2`）。 */
  path: string;
  /** 失败码：`E-CANVAS-DIR`（建目录失败）/ `E-CANVAS-OPEN`（画布正开着）/ `E-CANVAS-WRITE` /
   *  `E-NO-ARTICLE`（命令层：没有打开的笔记）。 */
  code?: "E-CANVAS-DIR" | "E-CANVAS-OPEN" | "E-CANVAS-WRITE" | "E-NO-ARTICLE";
  /** 本次实际写入的字节数。 */
  bytes: number;
  /** 去重后缀序号（1 = 原名，2 = `-2`，…）。 */
  suffix: number;
  error?: string;
}

/** 写盘需要的库能力（结构化接口，Node 单测用等价替身）。 */
export interface ControlRoomVault {
  getAbstractFileByPath(path: string): { path: string } | null;
  /** 全库路径清单（去重后缀用）；真实 Obsidian 是 `Vault.getFiles()`。 */
  getFiles(): Array<{ path: string }>;
  create(path: string, data: string): Promise<unknown>;
  createFolder(path: string): Promise<unknown>;
}

/** 判断「这个画布是否正开在某个标签页」。 */
export interface ControlRoomWorkspace {
  /** `Workspace.getLeavesOfType` 的原样签名（返回 `WorkspaceLeaf[]`，叶子形状由本文件收窄）。 */
  getLeavesOfType(viewType: string): unknown[];
}

export interface ControlRoomHost {
  vault: ControlRoomVault;
  workspace?: ControlRoomWorkspace;
}

function existingPaths(vault: ControlRoomVault): Set<string> {
  const paths = new Set<string>();
  try {
    for (const file of vault.getFiles()) {
      paths.add(normalizePath(file.path));
    }
  } catch {
    // 拿不到清单就逐个 getAbstractFileByPath 探（下面仍然会查一次）。
  }
  return paths;
}

function openCanvasPaths(workspace: ControlRoomWorkspace | undefined): Set<string> {
  const paths = new Set<string>();
  if (workspace === undefined) {
    return paths;
  }
  try {
    for (const leaf of workspace.getLeavesOfType("canvas")) {
      const view = (leaf as { view?: { file?: { path?: unknown } | null } | null } | null)?.view;
      const path = view?.file?.path;
      if (typeof path === "string" && path.length > 0) {
        paths.add(normalizePath(path));
      }
    }
  } catch {
    // 视图查询失败视为「没开着」，不阻塞生成（冲突判定是 P-57 的活）。
  }
  return paths;
}

/**
 * 把计划写成一份 `.canvas`：建目录 → 选不冲突的文件名 → 一次 `create` 写整份文本。
 *
 * 顺序刻意如此：先确认目录（`E-CANVAS-DIR`），再确认重名后缀（A6），最后才写盘；
 * 写盘只发一次调用（失败模式②），失败归一到 `E-CANVAS-WRITE`。
 */
export async function writeControlRoom(host: ControlRoomHost, plan: ControlRoomPlan, folder: string = CONTROL_ROOM_FOLDER): Promise<ControlRoomWriteResult> {
  const targetFolder = normalizePath(folder);
  if (host.vault.getAbstractFileByPath(targetFolder) === null) {
    try {
      await host.vault.createFolder(targetFolder);
    } catch (error) {
      return {
        ok: false,
        path: "",
        code: "E-CANVAS-DIR",
        bytes: 0,
        suffix: 1,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const taken = existingPaths(host.vault);
  const open = openCanvasPaths(host.workspace);
  let suffix = 1;
  let path = `${targetFolder}/${plan.canvasName}.canvas`;
  while (taken.has(path) || host.vault.getAbstractFileByPath(path) !== null) {
    suffix += 1;
    path = `${targetFolder}/${plan.canvasName}-${suffix}.canvas`;
  }
  if (open.has(path)) {
    return { ok: false, path, code: "E-CANVAS-OPEN", bytes: 0, suffix };
  }

  const text = serializeCanvas(plan.doc);
  try {
    await host.vault.create(path, text);
  } catch (error) {
    return {
      ok: false,
      path,
      code: "E-CANVAS-WRITE",
      bytes: 0,
      suffix,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return { ok: true, path, bytes: new TextEncoder().encode(text).length, suffix };
}

/** 一次生成的完整结果（命令层与证据脚本共用）。 */
export interface ControlRoomRunResult extends ControlRoomWriteResult {
  plan?: ControlRoomPlan;
  stats?: ControlRoomStats;
  notice?: string;
  /** 命令层给用户的提示（Notice 文案）。 */
  message?: string;
}

/**
 * 生成 + 落盘（命令层唯一入口）。
 *
 * 素材/截图由调用方从笔记的 `[[...]]` 解析得到；这里只负责「计划 → 文件」。
 */
export async function createControlRoom(
  host: ControlRoomHost,
  article: ControlRoomArticle,
  sources: ControlRoomRef[],
  shots: ControlRoomRef[],
  options: { folder?: string } = {},
): Promise<ControlRoomRunResult> {
  const plan = buildControlRoom(article, sources, shots);
  const written = await writeControlRoom(host, plan, options.folder ?? CONTROL_ROOM_FOLDER);
  const result: ControlRoomRunResult = { ...written, plan, stats: plan.stats };
  if (plan.notice !== undefined) {
    result.notice = plan.notice;
  }
  if (written.ok) {
    result.message = `${plan.canvasName}：${plan.stats.nodes} 节点 / ${plan.stats.edges} 连线`;
    if (plan.notice !== undefined) {
      result.message = `${result.message}（${plan.notice}）`;
    }
  } else if (written.code === "E-CANVAS-OPEN") {
    result.message = "画布已在标签页打开，请先关闭再生成";
  } else {
    result.message = `生成失败：${written.code ?? "E-CANVAS-WRITE"}`;
  }
  return result;
}

/* ------------------------------------------------------------------------- */
/* 命令层：`Sunlight: 新建文章控制室`（打开中的笔记 → 章节/素材/截图 → 控制室）。 */
/* ------------------------------------------------------------------------- */

/** 笔记里的 `[[链接]]`（C-01 §1.5 的 `[[...]]` 口径）：`linkpath` + `#subpath`。 */
export interface WikilinkRef {
  linkpath: string;
  subpath?: string;
}

/** 图片/PDF 扩展名：未解析的链接按扩展名判「截图」还是「素材」。 */
const ATTACHMENT_EXT = /\.(png|jpe?g|gif|webp|svg|pdf)$/i;

/** 从正文抽 `[[...]]`（去重保序，忽略 `![[...]]` 的嵌入前缀与 `|别名`）。 */
export function extractWikilinks(text: string): WikilinkRef[] {
  const out: WikilinkRef[] = [];
  const seen = new Set<string>();
  const re = /!?\[\[([^\]\n]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = match[1];
    if (raw === undefined) {
      continue;
    }
    const withoutAlias = raw.split("|")[0] ?? "";
    const hash = withoutAlias.indexOf("#");
    const linkpath = (hash === -1 ? withoutAlias : withoutAlias.slice(0, hash)).trim();
    const subpath = hash === -1 ? undefined : withoutAlias.slice(hash).trim();
    if (linkpath.length === 0 || seen.has(linkpath)) {
      continue;
    }
    seen.add(linkpath);
    out.push(subpath === undefined || subpath.length === 0 ? { linkpath } : { linkpath, subpath });
  }
  return out;
}

/** 解析一个链接目标（生产实现 = `vault.getFirstLinkpathDest`）。 */
export interface ControlRoomLinkResolver {
  resolve(linkpath: string, sourcePath: string): { path: string; extension?: string } | null;
}

/** 笔记正文 + 解析器 → 控制室输入（章节/素材/截图）。 */
export interface ControlRoomInputs {
  sections: string[];
  sources: ControlRoomRef[];
  shots: ControlRoomRef[];
  missing: number;
}

/**
 * 把一篇笔记的正文拆成控制室输入：
 * - 章节 = `##` 标题（顺序）；
 * - 素材 = 解析到 `.md` 的链接（最多 8 条）；
 * - 截图 = 解析到附件（非 `.md`）的链接 + 未解析但扩展名像图片/PDF 的链接（最多 4 条）；
 * - 未解析且不像附件的链接算素材候选，节点标 `exists: false`（`sl_unresolved`）。
 * 余下的槽位由 `buildControlRoom` 补占位节点（始终 8 素材 + 4 截图）。
 */
export function collectControlRoomInputs(text: string, articlePath: string, resolver: ControlRoomLinkResolver): ControlRoomInputs {
  const sections = parseSections(text);
  const sources: ControlRoomRef[] = [];
  const shots: ControlRoomRef[] = [];
  let missing = 0;

  for (const link of extractWikilinks(text)) {
    const resolved = resolver.resolve(link.linkpath, articlePath);
    if (resolved !== null) {
      const isNote = /\.md$/i.test(resolved.path);
      const ref: ControlRoomRef = { path: resolved.path, title: link.linkpath, exists: true };
      if (isNote) {
        if (sources.length < MATERIAL_SLOTS) {
          sources.push(ref);
        }
      } else if (shots.length < SHOT_SLOTS) {
        shots.push(ref);
      }
      continue;
    }

    // 未解析：按扩展名分流，节点标 unresolved（边界表第 4 行：不阻塞生成）。
    const looksLikeAttachment = ATTACHMENT_EXT.test(link.linkpath);
    const unresolvedRef: ControlRoomRef = { path: `${MISSING_PREFIX}${link.linkpath}`, title: link.linkpath, exists: false };
    if (looksLikeAttachment) {
      if (shots.length < SHOT_SLOTS) {
        shots.push(unresolvedRef);
        missing += 1;
      }
    } else if (sources.length < MATERIAL_SLOTS) {
      sources.push(unresolvedRef);
      missing += 1;
    }
  }
  return { sections, sources, shots, missing };
}

/** 命令层宿主：只用到 active file 的读、链接解析、写盘与 `addCommand`。 */
export interface ControlRoomCommandHost {
  app: {
    workspace: ControlRoomWorkspaceLike;
    vault: ControlRoomVault & {
      read(file: { path: string }): Promise<string>;
      /** 1.15.1 的解析入口在 `metadataCache`；这里保留同名可选口子给替身。 */
      getFirstLinkpathDest?(linkpath: string, sourcePath: string): { path: string; extension?: string } | null;
    };
    /** 解析入口在 `metadataCache`（1.15.1）；形状由 `linkpathResolver` 收窄，避免绑死替身类型。 */
    metadataCache?: object;
  };
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
}

export interface ControlRoomWorkspaceLike extends ControlRoomWorkspace {
  getActiveFile(): { path: string } | null;
}

/** 链接解析入口：1.15.1 是 `app.metadataCache.getFirstLinkpathDest`（public API）。 */
function linkpathResolver(host: ControlRoomCommandHost): ControlRoomLinkResolver {
  const cache = host.app.metadataCache as
    | { getFirstLinkpathDest?(linkpath: string, sourcePath: string): { path: string; extension?: string } | null }
    | undefined;
  return {
    resolve: (linkpath, sourcePath) => {
      const viaCache = cache?.getFirstLinkpathDest?.(linkpath, sourcePath);
      if (viaCache !== undefined && viaCache !== null) {
        return viaCache;
      }
      return host.app.vault.getFirstLinkpathDest?.(linkpath, sourcePath) ?? null;
    },
  };
}

/** 命令主体：读活动笔记 → 拆章节/素材/截图 → 生成并落盘。 */
export async function runControlRoomCommand(host: ControlRoomCommandHost): Promise<ControlRoomRunResult> {
  const file = host.app.workspace.getActiveFile();
  if (file === null || !/\.md$/i.test(file.path)) {
    return { ok: false, path: "", code: "E-NO-ARTICLE", bytes: 0, suffix: 1, message: "请先打开一篇笔记" };
  }

  const text = await host.app.vault.read(file);
  const inputs = collectControlRoomInputs(text, file.path, linkpathResolver(host));
  const article: ControlRoomArticle = { path: file.path, sections: inputs.sections };
  const title = file.path.split("/").pop()?.replace(/\.md$/i, "");
  if (title !== undefined && title.length > 0) {
    article.title = title;
  }
  const result = await createControlRoom({ vault: host.app.vault, workspace: host.app.workspace }, article, inputs.sources, inputs.shots);
  if (result.ok && inputs.missing > 0 && result.message !== undefined) {
    result.message = `${result.message}，${inputs.missing} 个素材/截图未解析`;
  }
  return result;
}

/**
 * 注册命令 `Sunlight: 新建文章控制室`（卡面目标段第一条）。
 *
 * `callback` 不 await：Obsidian 命令回调是同步签名，落盘/提示都在异步链里，
 * 失败只走 `Notice`，不向主线程抛（C-02 §2.7 的错误边界口径）。
 */
export function registerControlRoomCommand(host: ControlRoomCommandHost): void {
  if (typeof host.addCommand !== "function") {
    return;
  }
  host.addCommand({
    id: CONTROL_ROOM_COMMAND_ID,
    name: CONTROL_ROOM_COMMAND_NAME,
    callback: () => {
      void runControlRoomCommand(host).then((result) => {
        if (result.message !== undefined && result.message.length > 0) {
          new Notice(result.message);
        }
      });
    },
  });
}
