/**
 * P-69 · 悬空引用（F8/L7）：引用的目标不存在 → `dangling: true` + `dangling_refs`，**不删卡、不清字段**。
 *
 * 卡面口径（目标 + A2/A5 + 边界表第 3、5 行 + 被否方案②）：
 *  - 日记被删 / 订单号指向不存在的笔记 → 该客户标 `dangling: true` 与 `dangling_refs: [路径]`；
 *    **卡片文件仍在、`last_contact` 保留旧值**（被否方案②：悬空引用自动删卡片会让用户丢客户资料）；
 *  - `order_ids` 指向 PDF 等附件 → 允许，标 `kind: attachment`，不要求是 md；
 *  - 悬空引用 100 条 → 列表只显示前 5 条 + 计数，详情页看全部；
 *  - 任何输入都不抛异常（失败模式④：`find` 返回 undefined 未判 → 列表崩溃）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：引用清单由视图从 `metadataCache.unresolvedLinks` +
 * `order_ids` 组装后传入，存在性由调用方注入（生产 = `metadataCache.getFirstLinkpathDest`）。
 */
import { normalizeLinkPath, stripMarkdownExtension } from "./infer";
import { t } from "../../core/i18n/index";

/** 边界表第 5 行：列表只显示前 5 条（详情页看全部）。 */
export const DANGLING_LIST_LIMIT = 5;
/** 列表标记文案（人机交接②「标『引用已失效』但卡片还在算对」）。 */
export const DANGLING_LABEL = t("features.crm.107527ee");
/** 结构性保证（证据/审计可断言）：悬空判定不删卡、不清字段。 */
export const DANGLING_DELETES_CARD = false;
export const DANGLING_REMOVES_ORDER_IDS = false;

/** 引用类型：笔记（要求 `.md` 语义）/ 附件（PDF 等，允许非 md）/ 纯订单号（不是笔记引用）。 */
export type ReferenceKind = "note" | "attachment" | "order";

export interface ClassifiedReference {
  /** 原始值（frontmatter 里的写法，如 `[[订单 X-999]]`）。 */
  readonly raw: string;
  /** 链接目标（去 `[[ ]]` / `|别名` / `#标题` 后归一化）。 */
  readonly target: string;
  readonly kind: ReferenceKind;
  /** 目标是否在库里存在（附件按绝对路径存在性判定）。 */
  readonly exists: boolean;
  /** `kind !== "order" && !exists`。 */
  readonly dangling: boolean;
}

export interface DanglingSummary {
  readonly total: number;
  /** 列表里真正展示的那几条（≤ limit）。 */
  readonly shown: string[];
  readonly shown_count: number;
  /** 未展示的条数（total − shown_count）。 */
  readonly hidden_count: number;
  /** 展示文案：`引用已失效 100 条（显示前 5）`。 */
  readonly label: string;
}

export interface DanglingInput {
  readonly path: string;
  /**
   * 引用原文。字符串按后缀/形状判类型；`{raw, kind}` 用于携带来路（`metadataCache.unresolvedLinks`
   * 给的目标本身就是**笔记引用**，即使它长得像订单号，也要按 `note` 判悬空）。
   */
  readonly references: readonly ReferenceInput[];
  /** 目标是否存在（生产 = `metadataCache.getFirstLinkpathDest(target, path) !== null`）。 */
  readonly exists: (target: string) => boolean;
  /** 卡片文件当前是否还在（A2：卡片文件仍在）。 */
  readonly card_exists?: boolean;
  /** 一次最多展示几条（默认 5）。 */
  readonly limit?: number;
}

export type ReferenceInput = string | { readonly raw: string; readonly kind?: ReferenceKind };

export interface DanglingResult {
  readonly path: string;
  readonly card_exists: boolean;
  readonly dangling: boolean;
  /** 全部悬空目标路径（去重、保序；证据字段）。 */
  readonly dangling_refs: string[];
  /** 全部引用分类（含存在的那几条，便于审计「为什么没标 dangling」）。 */
  readonly refs: ClassifiedReference[];
  /** 列表口径：只给前 `limit` 条 + 计数。 */
  readonly summary: DanglingSummary;
  /** 结构性保证：永远保留卡片。 */
  readonly kept_card: true;
  /** 永远不会返回「删订单号」的写回 patch。 */
  readonly write_patch: Record<string, never>;
  /** 任何异常都收敛到这里（A2「无异常」），正常情况下为 null。 */
  readonly error: string | null;
}

const ATTACHMENT_EXTENSIONS = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "mp3",
  "wav",
  "mp4",
  "mov",
  "zip",
  "docx",
  "xlsx",
  "pptx",
]);

/** `[[目标|显示名#标题]]` → `目标`（与 `contexts.linkTarget` 同口径）。 */
export function referenceTarget(raw: string): string {
  let text = typeof raw === "string" ? raw.trim() : "";
  if (text.startsWith("[[") && text.endsWith("]]")) {
    text = text.slice(2, -2);
  }
  const pipe = text.indexOf("|");
  if (pipe >= 0) {
    text = text.slice(0, pipe);
  }
  const hash = text.indexOf("#");
  if (hash >= 0) {
    text = text.slice(0, hash);
  }
  return text.trim();
}

function extensionOf(target: string): string {
  const base = target.split("/").pop() ?? target;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/**
 * 判引用类型：
 *  - 扩展名在附件表 → `attachment`（边界表第 3 行：订单号指向 PDF 允许，不要求是 md）；
 *  - 带 `[[ ]]`、含 `/`、或带 `.md` → `note`；
 *  - 其余（`A-1024` 这类纯订单号）→ `order`（不是笔记引用，不参与悬空）。
 */
export function classifyReference(
  raw: string,
  exists: (target: string) => boolean,
  kindHint?: ReferenceKind,
): ClassifiedReference {
  const target = normalizeLinkPath(referenceTarget(raw));
  const extension = extensionOf(target);
  const looksLikeLink = typeof raw === "string" && raw.trim().startsWith("[[");
  let kind: ReferenceKind;
  if (kindHint !== undefined) {
    kind = kindHint;
  } else if (ATTACHMENT_EXTENSIONS.has(extension)) {
    kind = "attachment";
  } else if (extension === "md" || looksLikeLink || target.includes("/")) {
    kind = "note";
  } else {
    kind = "order";
  }
  let present = false;
  if (kind !== "order") {
    try {
      present = exists(target) === true;
    } catch {
      present = false;
    }
  }
  return { raw, target, kind, exists: present, dangling: kind !== "order" && !present };
}

/** 列表摘要：只展示前 `limit` 条 + 总数（边界表第 5 行）。 */
export function summarizeDangling(
  refs: readonly ClassifiedReference[],
  limit = DANGLING_LIST_LIMIT,
): DanglingSummary {
  const dangling = refs.filter((ref) => ref.dangling);
  const boundedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DANGLING_LIST_LIMIT;
  const shownPaths = dangling.slice(0, boundedLimit).map((ref) => ref.target);
  const hidden = Math.max(0, dangling.length - shownPaths.length);
  return {
    total: dangling.length,
    shown: shownPaths,
    shown_count: shownPaths.length,
    hidden_count: hidden,
    label:
      dangling.length === 0
        ? ""
        : hidden > 0
          ? `${DANGLING_LABEL} ${dangling.length} 条（显示前 ${shownPaths.length}）`
          : `${DANGLING_LABEL} ${dangling.length} 条`,
  };
}

/** 展示文案（列表单元格用）。 */
export function danglingLabel(summary: DanglingSummary): string {
  return summary.label;
}

/**
 * 悬空判定入口：**只标记，不写库**。任何异常 → `error` 字段（卡片仍保留）。
 */
export function danglingOf(input: DanglingInput): DanglingResult {
  const path = normalizeLinkPath(input.path);
  const cardExists = input.card_exists !== false;
  try {
    const seen = new Set<string>();
    const refs: ClassifiedReference[] = [];
    for (const item of input.references) {
      const raw = typeof item === "string" ? item : item?.raw;
      const kindHint = typeof item === "string" ? undefined : (item?.kind as ReferenceKind | undefined);
      if (typeof raw !== "string" || raw.trim() === "") {
        continue;
      }
      // 同一个目标只记一次（`[[X]]` 与 `X` 视为同一引用；先出现的分类优先）。
      const key = stripMarkdownExtension(normalizeLinkPath(referenceTarget(raw)));
      if (key === "" || seen.has(key)) {
        continue;
      }
      seen.add(key);
      refs.push(classifyReference(raw, input.exists, kindHint));
    }
    const danglingRefs = refs.filter((ref) => ref.dangling).map((ref) => ref.target);
    return {
      path,
      card_exists: cardExists,
      dangling: danglingRefs.length > 0,
      dangling_refs: danglingRefs,
      refs,
      summary: summarizeDangling(refs, input.limit),
      kept_card: true,
      write_patch: {},
      error: null,
    };
  } catch (error) {
    return {
      path,
      card_exists: cardExists,
      dangling: false,
      dangling_refs: [],
      refs: [],
      summary: { total: 0, shown: [], shown_count: 0, hidden_count: 0, label: "" },
      kept_card: true,
      write_patch: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
