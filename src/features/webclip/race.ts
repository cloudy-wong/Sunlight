/**
 * P-61 · 并发落盘收敛（复用 P-18 `create-path.ts` 的「同名 + 比 url」规则，不新写锁文件）
 *
 * 卡面动作 5 / A4 / 边界表第 5 行：
 *  - 两设备在云同步尚未把新文件送到对方时，会各自算出**同一路径**；
 *  - 目标路径已存在（或 `vault.create` 抛 `EEXIST`）→ 读旧文件 frontmatter 的 `url` 与本次比：
 *    - 相同 → `{deduped:true, reason:"race-same-url"}`，不建 `-1` 副本，旧文件 sha256 不变；
 *    - 不同 → 按 P-13 既有规则加序数后缀（`clip.md` → `clip-1.md`），继续找空位；
 *  - 收敛在 O(1) 内完成：一次 `exists` + 一次 `read`（或一次 create 失败 + 一次 read），
 *    无锁文件、无租约（被否方案④：云同步无租约语义，锁残留会让采集 30 分钟不可写）；
 *  - URL 比较与 P-18 同口径：先比原文，再比 `canonicalUrl`（去 utm/hash、host 小写、去尾斜杠）。
 */

import { canonicalUrl } from "../../core/hash/url-key";
import { parseClipNote } from "./schema";

export const MAX_CLIP_PATH_ATTEMPTS = 1000;

/** `app.vault` 的最小适配面（Node 单测/证据与 Obsidian 注入同一接口）。 */
export interface RaceVault {
  create(path: string, data: string): Promise<unknown>;
  read(path: string): Promise<string>;
  exists(path: string): boolean;
  listMarkdown(folder: string): string[];
}

export interface RaceCreateApp {
  vault: RaceVault;
  folder?: string;
}

export interface RaceNote {
  title: string;
  url: string;
  /** 完整笔记文本（frontmatter + 正文）；调用方保证写盘前已算好。 */
  text: string;
}

export interface RaceCreateResult {
  ok: boolean;
  path: string;
  deduped: boolean;
  reason?: "race-same-url";
  code?: "CLIP-RACE-EXHAUSTED";
}

export interface RaceCreateOptions {
  /**
   * 窗口外「同 URL 另建一份」场景：已有同名文件即使 url 相同也不收敛，直接跳到下一个序数后缀。
   * 默认 false（并发冲突语义：同 URL → `race-same-url`）。
   */
  skipSameUrlAtExisting?: boolean;
}

/** 文件名 slug（与采集端/`dedupe-window` 原口径一致：小写、非法字符转 `-`、≤80；中文原样保留）。 */
export function slugifyClip(title: string): string {
  const slug = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[<>:"/\\|?*#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-]+/, "")
    .replace(/[.\-]+$/, "")
    .slice(0, 80);
  return slug.length > 0 ? slug : "clip";
}

/** 候选路径：`clip.md`、`clip-1.md`、…（只在同名不同页时用；同 URL 不会走到这里）。 */
export function clipNotePath(folder: string, title: string, exists: (path: string) => boolean): string {
  const base = slugifyClip(title);
  const root = folder.replace(/\/+$/, "");
  for (let index = 0; index < MAX_CLIP_PATH_ATTEMPTS; index += 1) {
    const name = index === 0 ? base : `${base}-${index}`;
    const candidate = `${root}/${name}.md`;
    if (!exists(candidate)) {
      return candidate;
    }
  }
  throw new Error(`webclip: 同名笔记超过上限（${base}）`);
}

/** 与 P-18 `sameUrl` 同口径：原文相等或 canonicalUrl 相等。 */
export function sameClipUrl(left: string, right: string): boolean {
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

async function readExistingUrl(app: RaceCreateApp, path: string): Promise<string | null> {
  try {
    const parsed = parseClipNote(await app.vault.read(path));
    const url = parsed.frontmatter.url;
    return typeof url === "string" ? url : null;
  } catch {
    return null;
  }
}

/**
 * 创建冲突收敛。返回 `{ok, path, deduped, reason?}`；路径耗尽返回
 * `{ok:false, code:"CLIP-RACE-EXHAUSTED"}`（调用方不写半条）。
 */
export async function resolveCreate(
  app: RaceCreateApp,
  note: RaceNote,
  options: RaceCreateOptions = {},
): Promise<RaceCreateResult> {
  const folder = (app.folder ?? "Clips").replace(/\/+$/, "");
  const skipSameUrl = options.skipSameUrlAtExisting === true;
  for (let attempt = 0; ; attempt += 1) {
    let path: string;
    try {
      path = clipNotePathAt(folder, note.title, attempt);
    } catch {
      return { ok: false, path: "", deduped: false, code: "CLIP-RACE-EXHAUSTED" };
    }
    if (app.vault.exists(path)) {
      const existingUrl = await readExistingUrl(app, path);
      if (!skipSameUrl && existingUrl !== null && sameClipUrl(note.url, existingUrl)) {
        return { ok: true, path, deduped: true, reason: "race-same-url" };
      }
      continue;
    }
    try {
      await app.vault.create(path, note.text);
      return { ok: true, path, deduped: false };
    } catch (error) {
      if (!isAlreadyExists(error)) {
        throw error;
      }
      const existingUrl = await readExistingUrl(app, path);
      if (!skipSameUrl && existingUrl !== null && sameClipUrl(note.url, existingUrl)) {
        return { ok: true, path, deduped: true, reason: "race-same-url" };
      }
      // 同名不同页：继续下一个 `-n` 后缀（P-13 既有规则）。
    }
  }
}

function clipNotePathAt(folder: string, title: string, attempt: number): string {
  const base = slugifyClip(title);
  if (attempt >= MAX_CLIP_PATH_ATTEMPTS) {
    throw new Error(`webclip: 同名笔记超过上限（${base}）`);
  }
  const name = attempt === 0 ? base : `${base}-${attempt}`;
  return `${folder}/${name}.md`;
}

/** 别名：卡面接口契约把创建入口写作 `resolveCreate(app, note)`。 */
export const createClipNote = resolveCreate;
