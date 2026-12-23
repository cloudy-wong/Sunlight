import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-43 · C-01 §2/§5 · `type: source` 的 7 字段 schema（v2）与 v1→v2 迁移。
 *
 * 职责边界（卡面「接口契约」+ 深度附录映射表）：
 *  - `parseSourceNote(fm)`：类型强转 + `citekey` 归一（小写化后校验）。
 *    合法 → `{ok:true,note}`（note 是**新对象**，入参 fm 不被修改）；非法 → `{ok:false,code,field}`。
 *    错误码只两个（卡面 A4 的分布是 S001×9 / S002×3）：
 *      · `S001` = 值非法/缺失（citekey 数字开头、year "spring"、枚举外值、类型不符）；
 *      · `S002` = **未实现/不支持的请求**（边界表第 2 行：`style: "chicago"` 三样式之外的样式；
 *        以及 C-01 §5.3/N-01 的未来 `schemaVersion > 2`）。
 *    `style` 不是 C-01 §2 的 source 字段（未知字段，迁移/写回一律原样保留），这里只把它当
 *    「按指定样式引用」的请求参数：不支持的样式在进入 `formatCitation` 之前就被拒，正文里的
 *    `@citekey` 保持原样（边界表第 2 行「返回原文 @citekey 未替换」）。
 *  - `migrateSourceV1toV2(fm)`：按附录映射表逐字段搬；未知字段原位保留、不删不改；
 *    幂等（第二次 `changed.length === 0` 且输出逐字节相等）。写法是**黑名单**（只改映射表里的
 *    五个键），不是白名单拷贝——避免把用户自定义属性丢掉（卡面失败模式②/D8-04）。
 *  - `title` 不在 C-01 §2 的 source 字段表里，但 P-13/P-17 的捕获笔记会写它，引用格式化需要它；
 *    这里只作为**可选只读元数据**吸收（`title?: string`），不参与校验、不写盘、不迁移。
 *
 * 纯函数、不 import obsidian：Node 单测/`vitest` 与 Obsidian 渲染进程注入跑同一份代码。
 */

/** `schemaVersion: 2`（C-01 §1.2；A1 期望改 `authors` 后仍逐字为 2）。 */
export const SOURCE_SCHEMA_VERSION = 2 as const;
export const SOURCE_TYPE = "source" as const;

/** C-01 §2：source.source_kind 四值。 */
export const SOURCE_KIND_VALUES = ["paper", "book", "article", "web"] as const;
export type SourceKind = (typeof SOURCE_KIND_VALUES)[number];

/** C-01 §2：source.read_status 三值。 */
export const READ_STATUS_VALUES = ["unread", "read", "cited"] as const;
export type ReadStatus = (typeof READ_STATUS_VALUES)[number];

/** 卡面 A2/A5：三种引用样式；其余样式 = 未实现（S002）。 */
export const CITATION_STYLE_VALUES = ["apa", "mla", "gbt7714"] as const;
export type CitationStyle = (typeof CITATION_STYLE_VALUES)[number];

/** 卡面 `parseSourceNote(fm: Fm)` 的入参形态。 */
export type Fm = { [k: string]: unknown };

/** 归一后的 source 笔记（7 个契约字段 + 可选只读 title）。 */
export interface SourceNote {
  source_kind: SourceKind;
  authors: string[];
  year: number;
  doi?: string;
  url?: string;
  citekey: string;
  read_status: ReadStatus;
  schemaVersion: 2;
  /** 非 C-01 §2 字段；捕获笔记已有，只读，不参与写回。 */
  title?: string;
}

export type SourceErrorCode = "S001" | "S002";

export type ParseSourceResult =
  | { ok: true; note: SourceNote }
  | { ok: false; code: SourceErrorCode; field: string };

/** C-01 §2：`citekey` `[A-Za-z0-9:_-]{1,64}`；卡面边界表第 1 行额外要求不能数字开头。 */
const CITEKEY_RE = /^[a-z:_][a-z0-9:_-]{0,63}$/;

/** C-01 §2：`doi` 以 `10.` 开头，≤128 字符。 */
const DOI_MAX_LENGTH = 128;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: SourceErrorCode, field: string): ParseSourceResult {
  return { ok: false, code, field };
}

function isKnownStyle(value: string): value is CitationStyle {
  return (CITATION_STYLE_VALUES as readonly string[]).includes(value);
}

/** 类型强转：字符串数字 → number（边界表第 5 行 `year: "2024"` 强转成功）。 */
function coerceYear(raw: unknown): number | null {
  if (raw === undefined || raw === null) {
    return 0;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Number.isInteger(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return null;
    }
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

/**
 * 归一 source frontmatter（v2）。
 * 不变式：任意输入都不抛异常；不修改入参；失败时 `field` 可定位到第一个坏字段。
 */
export function parseSourceNote(fm: Fm): ParseSourceResult {
  if (!isPlainRecord(fm)) {
    return fail("S001", "frontmatter");
  }

  // `type` 必须逐字为 source（v1 的 `reference` 先过 migrateSourceV1toV2）。
  if (fm.type !== SOURCE_TYPE) {
    return fail("S001", "type");
  }

  // 边界表第 2 行：未实现的引用样式 → S002，不进入格式化。
  const style = fm.style;
  if (style !== undefined && (typeof style !== "string" || !isKnownStyle(style))) {
    return fail("S002", "style");
  }

  // C-01 §1.2 / §5.3：schemaVersion 必须为 2；>2 属未来版本，按 N-01 只读 → S002。
  const version = fm.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    return fail("S001", "schemaVersion");
  }
  if (version > SOURCE_SCHEMA_VERSION) {
    return fail("S002", "schemaVersion");
  }
  if (version < SOURCE_SCHEMA_VERSION) {
    return fail("S001", "schemaVersion");
  }

  // source_kind：缺失按 C-01 §2 默认 `web`；枚举外/类型不符 → S001。
  let sourceKind: SourceKind = "web";
  const rawKind = fm.source_kind;
  if (rawKind !== undefined && rawKind !== null) {
    if (typeof rawKind !== "string" || !(SOURCE_KIND_VALUES as readonly string[]).includes(rawKind)) {
      return fail("S001", "source_kind");
    }
    sourceKind = rawKind as SourceKind;
  }

  // authors：缺省 `[]`；字符串按「单作者」归一（卡面失败模式①：MetadataCache 读回单值），
  // 数组逐项必须是字符串，否则 S001。返回新数组，绝不与入参共享引用。
  let authors: string[] = [];
  const rawAuthors = fm.authors;
  if (typeof rawAuthors === "string") {
    authors = [rawAuthors];
  } else if (Array.isArray(rawAuthors)) {
    const list: unknown[] = rawAuthors;
    const validated: string[] = [];
    for (const item of list) {
      if (typeof item !== "string") {
        return fail("S001", "authors");
      }
      validated.push(item);
    }
    authors = validated;
  } else if (rawAuthors !== undefined && rawAuthors !== null) {
    return fail("S001", "authors");
  }

  // year：`string` 数字可强转；`"spring"`、越界、非整数 → S001（边界表第 5 行）。
  const year = coerceYear(fm.year);
  if (year === null || year < -3000 || year > 2100) {
    return fail("S001", "year");
  }

  // doi：非空必须 `10.` 开头且 ≤128；缺失 = undefined（未知）。
  let doi: string | undefined;
  const rawDoi = fm.doi;
  if (rawDoi !== undefined && rawDoi !== null && rawDoi !== "") {
    if (typeof rawDoi !== "string" || !rawDoi.startsWith("10.") || rawDoi.length > DOI_MAX_LENGTH) {
      return fail("S001", "doi");
    }
    doi = rawDoi;
  }

  // url：非空必须是 http(s) 绝对 URL。
  let url: string | undefined;
  const rawUrl = fm.url;
  if (rawUrl !== undefined && rawUrl !== null && rawUrl !== "") {
    if (typeof rawUrl !== "string" || !/^https?:\/\//i.test(rawUrl)) {
      return fail("S001", "url");
    }
    url = rawUrl;
  }

  // citekey：小写化后校验；数字开头/空/超长/非法字符 → S001（边界表第 1 行）。
  const rawCitekey = fm.citekey;
  if (typeof rawCitekey !== "string") {
    return fail("S001", "citekey");
  }
  const citekey = rawCitekey.trim().toLowerCase();
  if (!CITEKEY_RE.test(citekey)) {
    return fail("S001", "citekey");
  }

  // read_status：C-01 §2 默认 `unread`；枚举外 → S001。
  let readStatus: ReadStatus = "unread";
  const rawReadStatus = fm.read_status;
  if (rawReadStatus !== undefined && rawReadStatus !== null) {
    if (typeof rawReadStatus !== "string" || !(READ_STATUS_VALUES as readonly string[]).includes(rawReadStatus)) {
      return fail("S001", "read_status");
    }
    readStatus = rawReadStatus as ReadStatus;
  }

  const note: SourceNote = {
    source_kind: sourceKind,
    authors,
    year,
    citekey,
    read_status: readStatus,
    schemaVersion: SOURCE_SCHEMA_VERSION,
  };
  if (doi !== undefined) {
    note.doi = doi;
  }
  if (url !== undefined) {
    note.url = url;
  }
  if (typeof fm.title === "string") {
    note.title = fm.title;
  }
  return { ok: true, note };
}

/** v1 `kind` → v2 `source_kind`（附录映射表：`blog`/`web`→`web`，其余未识别→`article`）。 */
const KIND_MAP: Readonly<Record<string, SourceKind>> = {
  web: "web",
  blog: "web",
  paper: "paper",
  book: "book",
  article: "article",
};

function copyValue(value: unknown): unknown {
  return Array.isArray(value) ? value.slice() : value;
}

/**
 * v1 → v2 迁移（附录映射表）：
 * `type: reference`→`source`；`author`(string)→`authors`(按 `;` 切)；`key`→`citekey`(小写)；
 * `kind`→`source_kind`；缺 `schemaVersion`→补 2；其余字段原样保留、不删不改。
 *
 * 幂等：第二次调用 `changed.length === 0`，且 `JSON.stringify` 与第一次逐字节相等。
 * 实现是黑名单——先整体复制入参，再只动映射表里的键；不是白名单挑字段重建。
 */
export function migrateSourceV1toV2(fm: Fm): { fm: Fm; changed: string[] } {
  const source: Record<string, unknown> = isPlainRecord(fm) ? fm : {};
  const out: Fm = {};
  for (const [key, value] of Object.entries(source)) {
    out[key] = copyValue(value);
  }
  const changed: string[] = [];

  // type: reference → source
  if (out.type === "reference") {
    out.type = SOURCE_TYPE;
    changed.push("type");
  }

  // author (string，按 `;` 切) → authors (string[])
  if (out.author !== undefined) {
    const rawAuthor = out.author;
    delete out.author;
    if (out.authors === undefined) {
      if (typeof rawAuthor === "string") {
        out.authors = rawAuthor
          .split(";")
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
      } else if (Array.isArray(rawAuthor)) {
        out.authors = rawAuthor.slice();
      } else {
        out.authors = [];
      }
      changed.push("authors");
    }
  }

  // key → citekey（小写化；非字符串按 String 强转，空值也照搬）
  if (out.key !== undefined) {
    const rawKey = out.key;
    delete out.key;
    if (out.citekey === undefined) {
      out.citekey = stringifyUnknown(rawKey).trim().toLowerCase();
      changed.push("citekey");
    }
  }

  // kind → source_kind
  if (out.kind !== undefined) {
    const rawKind = out.kind;
    delete out.kind;
    if (out.source_kind === undefined) {
      const key = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
      out.source_kind = KIND_MAP[key] ?? "article";
      changed.push("source_kind");
    }
  }

  // 缺 schemaVersion（或还是 1）→ 补 2；>2 的未来版本不动（N-01 只读）。
  const version = out.schemaVersion;
  if (version === undefined || version === null) {
    out.schemaVersion = SOURCE_SCHEMA_VERSION;
    changed.push("schemaVersion");
  } else if (version === 1 || version === "1") {
    out.schemaVersion = SOURCE_SCHEMA_VERSION;
    changed.push("schemaVersion");
  }

  return { fm: out, changed };
}

/** 该 frontmatter 是不是 source 笔记（索引/视图入口用；坏 YAML 已由平台跳过）。 */
export function isSourceFrontmatter(frontmatter: unknown): frontmatter is Record<string, unknown> {
  return isPlainRecord(frontmatter) && frontmatter["type"] === SOURCE_TYPE;
}
