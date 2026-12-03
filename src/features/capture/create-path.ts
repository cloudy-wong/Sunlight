/**
 * P-18 · 采集写路径（卡片动作 3 / 边界表第 4 行 / 失败模式①）
 *
 * 并发收敛不靠锁文件、不靠租约（被否方案②），只靠「同一 URL → 同一文件名 + 写入前比对 url」：
 *  1. 先查 P-10 `FieldIndex` 的 `url` 倒排，命中即视为已采集（30 天窗口内的普通去重）；
 *  2. 未命中则按 P-13 既有规则算文件名 `slug(title).md`；
 *  3. 目标路径已存在：读已有笔记 frontmatter 的 `url` 与本次比
 *     - 相同 → `{deduped:true, reason:"race-same-url"}`，**不建 `-1` 副本**（另一设备先写了同名文件但本设备索引未同步）；
 *     - 不同 → 按 P-13 规则加 `-1` 后缀（同名不同页），继续找空位；
 *  4. `create` 抛 already-exists（两进程真正同时写）→ 同样先比 `url` 再决定：收敛或加后缀重试。
 *
 * 纯逻辑 + 注入 `vault` / `fieldIndex`：Node 单测、真实磁盘并发脚本、Obsidian 注入同一份实现。
 * 平台符号口径：`Folder`/`exists`/`create` 走 `app.vault`；路径规范化用
 * `ANCHORS#normalizePath` 的等价纯函数 `normalizeIndexPath`（P-13 同口径，不 import obsidian）。
 */
import { normalizeIndexPath } from "../../core/index/vault-index";
import type { FieldIndex } from "../../core/index/field-index";
import { canonicalUrl } from "./dedupe";
import { parseCaptureNote, slugify } from "./templates";

/** 采集落点目录（卡面前置：`dev-vault/Inbox`；P-13 实测平台路径为小写 `inbox`）。 */
export const DEFAULT_CREATE_FOLDER = "Inbox";

/** `app.vault` 的最小结构化接口（Node 侧由磁盘替身实现）。 */
export interface CreatePathVault {
  create(path: string, data: string): Promise<unknown>;
  read(path: string): Promise<string>;
  exists(path: string): boolean;
  /** 采集目录下 `.md` 路径；用于装配层的索引重建，本模块不直接扫。 */
  listMarkdown(folder: string): string[];
}

/** 写路径需要的最小宿主能力：vault + 已建好的 `url` 倒排。 */
export interface CreatePathApp {
  readonly vault: CreatePathVault;
  readonly fieldIndex: FieldIndex;
  /** 采集落点；缺省 `Inbox`。 */
  readonly folder?: string;
}

/** 待落盘笔记：只读 `url` / `title` 两个 frontmatter 键，其余原样交给 `text`。 */
export interface CreatePathNote {
  readonly frontmatter: { readonly url?: unknown; readonly title?: unknown };
  readonly text: string;
}

export interface CreatePathResult {
  readonly path: string;
  readonly deduped: boolean;
  /** 仅并发收敛分支带 `race-same-url`；索引命中的普通去重不带。 */
  readonly reason?: "race-same-url";
}

const MAX_SUFFIX_ATTEMPTS = 1000;

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 比较两个 URL 是否同一页：能规范化就按规范化后比（去 utm / 去尾斜杠 / host 小写），否则退回原文。 */
export function sameUrl(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  if (left === right) {
    return true;
  }
  try {
    return canonicalUrl(left) === canonicalUrl(right);
  } catch {
    return false;
  }
}

function isAlreadyExists(error: unknown): boolean {
  const shaped = error as { code?: unknown; message?: unknown } | null;
  if (shaped?.code === "EEXIST") {
    return true;
  }
  const message = typeof shaped?.message === "string" ? shaped.message : String(error);
  return /EEXIST|already exists|已存在/i.test(message);
}

async function readExistingUrl(app: CreatePathApp, path: string): Promise<string | null> {
  try {
    const parsed = parseCaptureNote(await app.vault.read(path));
    const url = parsed.frontmatter.url;
    return typeof url === "string" ? url : null;
  } catch {
    return null;
  }
}

function candidatePath(folder: string, title: string, attempt: number): string {
  const slug = slugify(title.length > 0 ? title : "untitled");
  const name = attempt === 0 ? slug : `${slug}-${attempt}`;
  return normalizeIndexPath(`${folder}/${name}.md`);
}

/** 命中的既有笔记路径（多命中取字典序最小，保证确定性）。 */
function firstHit(index: FieldIndex, url: string): string | undefined {
  const hits = index.get("url", url);
  if (hits.size === 0) {
    return undefined;
  }
  return [...hits].sort()[0];
}

/**
 * 解析（并在需要时执行）采集笔记的落盘路径。兑现值：
 * `{path, deduped}`；并发收敛时 `{path, deduped:true, reason:"race-same-url"}`。
 */
export async function resolveCreatePath(app: CreatePathApp, note: CreatePathNote): Promise<CreatePathResult> {
  const folder = normalizeIndexPath(app.folder ?? DEFAULT_CREATE_FOLDER);
  const url = stringField(note.frontmatter.url);
  const title = stringField(note.frontmatter.title);

  // 1) url 倒排命中 = 已采集（C-01 `source.url`）。
  if (url.length > 0) {
    const hit = firstHit(app.fieldIndex, url);
    if (hit !== undefined) {
      return { path: hit, deduped: true };
    }
  }

  // 2-4) 找空位 + 同名比对 url；create 冲突先比 url 再加后缀。
  for (let attempt = 0; attempt < MAX_SUFFIX_ATTEMPTS; attempt += 1) {
    const path = candidatePath(folder, title, attempt);
    if (app.vault.exists(path)) {
      const existingUrl = await readExistingUrl(app, path);
      if (existingUrl !== null && sameUrl(url, existingUrl)) {
        return { path, deduped: true, reason: "race-same-url" };
      }
      continue;
    }
    try {
      await app.vault.create(path, note.text);
      app.fieldIndex.add(path, note.frontmatter as Record<string, unknown>);
      return { path, deduped: false };
    } catch (error) {
      if (!isAlreadyExists(error)) {
        throw error;
      }
      const existingUrl = await readExistingUrl(app, path);
      if (existingUrl !== null && sameUrl(url, existingUrl)) {
        return { path, deduped: true, reason: "race-same-url" };
      }
      // 同名不同页：继续下一个 `-n` 后缀（P-13 既有规则）。
    }
  }
  throw new Error(`capture: 同名笔记超过上限（${slugify(title.length > 0 ? title : "untitled")}）`);
}
