/**
 * P-53 · C-06 §7（AN06 分页）/ §1 字段表 · 全库批注倒排检索。
 *
 * 设计口径（卡面「动作序列 2」逐字）：
 *  - 一次扫描建 `Map<folder, Map<color, annId[]>>` 倒排，构建 O(n)（n = 批注数）；
 *  - 查询 O(k)（k = 命中数），分页固定 50/页，翻页 O(1)（按页切片，不重扫）；
 *  - `folder` 取**批注笔记自身所在文件夹**（`note_path` 的目录段）——20k 语料里 12 个文件夹
 *    指的是批注笔记的归属，不是 PDF 的归属（同一 PDF 的批注可能散在多个文件夹）；
 *  - `folder` 过滤在 `normalizePath` 之后按「全路径相等 / 前缀目录 / 末段名」三种写法匹配，
 *    所以 `research`、`bench/annot-20k/research`、含中文或空格的文件夹都命中同一批；
 *  - `color` 走 `normalizeColor`：`#FFD400` 归一后命中；`yellow` 这类命名色 → `E-ANN-COLOR`，
 *    查询**不执行**（返回 0 条 + 错误码，不抛异常）；
 *  - 索引里的已删除批注：调用方传 `isNoteResolved` 时按 `ANCHORS#resolvedLinks` 口径剔除，
 *    未传时不动（默认条数 = 全库条数，A1 ④ 的 19997 就靠这个口径）；
 *  - 本文件对 obsidian 运行时零依赖：Node 单测、QA 证据脚本与 Obsidian 渲染进程跑同一份代码。
 */
import { normalizeColor, normalizeVaultPath, type AnnotationFm } from "./anchor";
import { parseAnnotation, type ParseErr } from "./annotation-schema";
import { t } from "../../core/i18n/index";

/** 卡面：分页固定 50/页（「分页 50/页」与边界表「同页同色 200 条 → 4 页」）。 */
export const SEARCH_PAGE_SIZE = 50 as const;

/** A1 ② / A2 的空态文案（查询 0 命中时原样返回给调用方渲染）。 */
export const EMPTY_RESULT_TEXT = t("features.pdf-annot.127342c9");

/** 卡面错误码：命名色等非法颜色值。 */
export const SEARCH_ERROR_COLOR = "E-ANN-COLOR" as const;

/** 卡面接口契约：`type Filter = { folder?: string; color?: string }`。 */
export type Filter = { folder?: string; color?: string };

export interface AnnotIndexStats {
  /** 索引里的批注条数（= 可检索条数）。 */
  total: number;
  /** 索引里出现的文件夹数（= 12 时与卡面语料一致）。 */
  folders: number;
  /** 索引里出现的颜色数（= 2 时与卡面语料一致）。 */
  colors: number;
}

/** 倒排索引（对外只读视图；`buildIndex` 是唯一构造入口）。 */
export interface AnnotIndex {
  readonly folders: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** 末段名 → 全路径列表（`research` 这类短文件夹名也能 O(1) 找到候选目录）。 */
  readonly folderAliases: ReadonlyMap<string, readonly string[]>;
  readonly anns: ReadonlyMap<string, AnnotationFm>;
  /** 插入顺序（= 稳定分页顺序；不重排，避免同页两次查询顺序漂移）。 */
  readonly order: readonly string[];
  /** 构建时已知的 frontmatter 解析失败条数（`E-ANN-FM`），A1 ④ 直接读它。 */
  readonly eAnnFm: number;
  /** `pdfExists` 判定为缺失的批注 id（`AN05`，A1 ①）。 */
  readonly dangling: ReadonlySet<string>;
  /** 缺失的 PDF 路径集合（去重；批量生成据此 0 篇空笔记）。 */
  readonly missingPdfs: ReadonlySet<string>;
  readonly buildMs: number;
  readonly stats: AnnotIndexStats;
}

export interface BuildIndexOptions {
  /** 构建前的解析失败条数（`collectAnnotations().errors.length`）。 */
  eAnnFm?: number;
  /** 目标 PDF 是否存在于库内；不传 = 不做 AN05 判定。 */
  pdfExists?: (pdfPath: string) => boolean;
  /** 注入时钟（测试/证据用）。 */
  now?: () => number;
}

/** 批注笔记所在目录（`note_path` 的目录段；根目录为 `""`）。 */
export function folderOf(notePath: string): string {
  const normalized = normalizeVaultPath(notePath);
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "" : normalized.slice(0, index);
}

/** 末段目录名（`bench/annot-20k/research` → `research`）。 */
export function folderBasename(folder: string): string {
  const index = folder.lastIndexOf("/");
  return index < 0 ? folder : folder.slice(index + 1);
}

/**
 * 文件夹过滤：归一路径后，
 *  - 查询串不含 `/`：末段名相等（`research` 命中 `bench/annot-20k/research`）；
 *  - 查询串含 `/`：全路径相等或前缀目录（`bench/annot-20k` 命中其下全部子目录）。
 */
export function folderMatches(noteFolder: string, filterFolder: string): boolean {
  const query = normalizeVaultPath(filterFolder);
  if (query.length === 0) {
    return false;
  }
  if (noteFolder === query) {
    return true;
  }
  if (query.includes("/")) {
    return noteFolder.startsWith(`${query}/`);
  }
  return folderBasename(noteFolder) === query;
}

/** 归一化后的筛选条件（`color` 已去 `#` 转小写；非法颜色为 `null`）。 */
export interface NormalizedFilter {
  folder: string | null;
  color: string | null;
}

/** 把外部 `Filter` 归一；`color` 非法时返回 `error`（查询不执行）。 */
export function normalizeFilter(
  filter: Filter,
): { ok: true; filter: NormalizedFilter } | { ok: false; code: typeof SEARCH_ERROR_COLOR } {
  const folder =
    filter.folder === undefined || filter.folder === null ? null : normalizeVaultPath(filter.folder);
  let color: string | null = null;
  if (filter.color !== undefined && filter.color !== null) {
    color = normalizeColor(filter.color);
    if (color === null) {
      return { ok: false, code: SEARCH_ERROR_COLOR };
    }
  }
  return { ok: true, filter: { folder: folder === "" ? null : folder, color } };
}

/** 逐条遍历与倒排共用同一个谓词，保证「查询条数 = 逐条遍历条数」（A2 差集=0）。 */
export function matchesFilter(ann: AnnotationFm, filter: NormalizedFilter): boolean {
  if (filter.color !== null && ann.color !== filter.color) {
    return false;
  }
  if (filter.folder !== null && !folderMatches(folderOf(ann.note_path), filter.folder)) {
    return false;
  }
  return true;
}

/** 批量解析：解析失败计入 `errors`（`E-ANN-FM`/`AN01`/`AN04`/`E-ANN-COLOR`），不抛异常。 */
export function collectAnnotations(records: readonly unknown[]): {
  ok: AnnotationFm[];
  errors: ParseErr[];
} {
  const ok: AnnotationFm[] = [];
  const errors: ParseErr[] = [];
  for (const record of records) {
    const parsed = parseAnnotation(record);
    if (parsed.ok) {
      ok.push(parsed.fm);
    } else {
      errors.push(parsed);
    }
  }
  return { ok, errors };
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** 卡面契约：`buildIndex(anns: AnnotationFm[]): AnnotIndex`，一次扫描建两级倒排。 */
export function buildIndex(
  anns: readonly AnnotationFm[],
  options: BuildIndexOptions = {},
): AnnotIndex {
  const now = options.now ?? monotonicNow;
  const started = now();
  const folders = new Map<string, Map<string, string[]>>();
  const folderAliases = new Map<string, string[]>();
  const byId = new Map<string, AnnotationFm>();
  const order: string[] = [];
  const dangling = new Set<string>();
  const missingPdfs = new Set<string>();
  const colors = new Set<string>();

  for (const ann of anns) {
    const folder = folderOf(ann.note_path);
    let byColor = folders.get(folder);
    if (byColor === undefined) {
      byColor = new Map<string, string[]>();
      folders.set(folder, byColor);
      const alias = folderBasename(folder);
      const list = folderAliases.get(alias);
      if (list === undefined) {
        folderAliases.set(alias, [folder]);
      } else if (!list.includes(folder)) {
        list.push(folder);
      }
    }
    let ids = byColor.get(ann.color);
    if (ids === undefined) {
      ids = [];
      byColor.set(ann.color, ids);
      colors.add(ann.color);
    }
    ids.push(ann.annotation_id);
    byId.set(ann.annotation_id, ann);
    order.push(ann.annotation_id);
    if (options.pdfExists !== undefined && !options.pdfExists(ann.pdf_path)) {
      dangling.add(ann.annotation_id);
      missingPdfs.add(ann.pdf_path);
    }
  }

  return {
    folders,
    folderAliases,
    anns: byId,
    order,
    eAnnFm: options.eAnnFm ?? 0,
    dangling,
    missingPdfs,
    buildMs: Math.round((now() - started) * 1000) / 1000,
    stats: { total: order.length, folders: folders.size, colors: colors.size },
  };
}

export interface SearchOptions {
  /**
   * 索引里可能留有已删除的批注笔记：传此谓词时按 `ANCHORS#resolvedLinks` 口径剔除
   * （返回 false = 笔记已不存在，不计入条数）。
   */
  isNoteResolved?: (notePath: string) => boolean;
}

export interface SearchResult {
  /** 命中总条数（不是本页条数）。 */
  total: number;
  /** 本页条目（≤50）。 */
  items: AnnotationFm[];
  /** 1-based 页码（规整后）。 */
  page: number;
  /** 总页数。 */
  pages: number;
  /** 0 命中时的空态文案（A1 ② / A2「无匹配」）；非空查询不写。 */
  message: string;
  /** 非法颜色时 `E-ANN-COLOR`，此时 `total=0`、查询未执行。 */
  error?: typeof SEARCH_ERROR_COLOR;
}

/** 内部：按筛选条件取命中的 annId 列表（O(k)，无排序、无切片）。 */
export function matchIds(
  idx: AnnotIndex,
  filter: NormalizedFilter,
  options: SearchOptions = {},
): string[] {
  const ids: string[] = [];
  const push = (batch: readonly string[] | undefined): void => {
    if (batch !== undefined) {
      for (const id of batch) {
        ids.push(id);
      }
    }
  };

  if (filter.folder !== null) {
    // 短名（不含 `/`）走末段别名表；全路径走「相等或前缀目录」，目录数很少，遍历 O(#folders)。
    const candidates: Iterable<string> = filter.folder.includes("/")
      ? [...idx.folders.keys()].filter((folder) => folderMatches(folder, filter.folder as string))
      : (idx.folderAliases.get(filter.folder) ?? (idx.folders.has(filter.folder) ? [filter.folder] : []));
    for (const folder of candidates) {
      const byColor = idx.folders.get(folder);
      if (byColor === undefined) {
        continue;
      }
      if (filter.color !== null) {
        push(byColor.get(filter.color));
      } else {
        for (const batch of byColor.values()) {
          push(batch);
        }
      }
    }
  } else if (filter.color !== null) {
    for (const byColor of idx.folders.values()) {
      push(byColor.get(filter.color));
    }
  } else {
    for (const id of idx.order) {
      ids.push(id);
    }
  }

  if (options.isNoteResolved === undefined) {
    return ids;
  }
  const isResolved = options.isNoteResolved;
  return ids.filter((id) => {
    const ann = idx.anns.get(id);
    return ann !== undefined && isResolved(ann.note_path);
  });
}

/**
 * 卡面契约：`searchAnnotations(idx, f, page): { total, items }`。
 * 分页 O(1)：只对命中 id 列表做一次 `slice`。
 */
export function searchAnnotations(
  idx: AnnotIndex,
  filter: Filter,
  page: number = 1,
  options: SearchOptions = {},
): SearchResult {
  const normalized = normalizeFilter(filter);
  if (!normalized.ok) {
    return {
      total: 0,
      items: [],
      page: 1,
      pages: 0,
      message: EMPTY_RESULT_TEXT,
      error: normalized.code,
    };
  }
  const ids = matchIds(idx, normalized.filter, options);
  const total = ids.length;
  const pages = Math.ceil(total / SEARCH_PAGE_SIZE);
  const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const start = (safePage - 1) * SEARCH_PAGE_SIZE;
  const items: AnnotationFm[] = [];
  for (let offset = start; offset < Math.min(start + SEARCH_PAGE_SIZE, total); offset += 1) {
    const id = ids[offset];
    const ann = id === undefined ? undefined : idx.anns.get(id);
    if (ann !== undefined) {
      items.push(ann);
    }
  }
  return {
    total,
    items,
    page: safePage,
    pages,
    message: total === 0 ? EMPTY_RESULT_TEXT : "",
  };
}

/** 证据/视图用：同色计数（不建索引也可跑，逐条遍历的唯一来源）。 */
export function countByFilter(idx: AnnotIndex, filter: NormalizedFilter): number {
  let count = 0;
  for (const id of idx.order) {
    const ann = idx.anns.get(id);
    if (ann !== undefined && matchesFilter(ann, filter)) {
      count += 1;
    }
  }
  return count;
}
