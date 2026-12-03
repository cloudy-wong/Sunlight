/**
 * P-59 · 剪藏去重窗口（`capture.dedupeWindowDays` 默认 30，C-03）
 *
 * 卡面动作 4 / A3 / 边界表第 4 行：
 *  - `dedupeKey` **直接调用** `capture/dedupe.ts` 的同一份实现（P-59 起唯一实现在
 *    `src/core/hash/url-key.ts`，`capture/dedupe.ts` 只做转发；本文件不写第二版归一化）；
 *  - 窗口判定：`abs(now - clipped_at) ≤ dedupeWindowDays × 86400s`，一次减法 + 一次比较 O(1)；
 *  - 窗口内命中 → 不建文件（`{deduped:true, path:<已有笔记>}`）；
 *  - 窗口外 → 新建一份（文件名加序数后缀，不覆盖旧文件）并写 `supersedes` 指针，旧文件不删、不改；
 *  - `dedupeWindowDays=0` 按 C-03「不去重」处理（只判同毫秒，实际等于永不命中）。
 *
 * 导入端零出网：本模块不接收也不调用 `requestUrl`；`DedupeWindowDeps.requestUrl` 只是
 * 给证据（A5）挂探针用，证明一次都没调。写盘走 `vault.create` 并按 C-04 发一条带 `mutationId`
 * 的 `sunlight:write`。
 *
 * P-61 增量：
 *  - 创建入口改走 `race.ts` 的 `resolveCreate`（同名 + 比 url 收敛，`reason:"race-same-url"`），
 *    不再直接 `vault.create`；`slugifyClip`/`clipNotePath` 原样从 `race.ts` re-export，旧 import 不变；
 *  - `knownClips` 允许注入「云同步尚未到达」的 Clips 快照（A4 双端证据），不传则实时扫描；
 *  - `ClipInput.source_hash` 让渲染路径（对 HTML 算哈希）与降级路径（对正文算哈希）共用同一构建器。
 */

import { toIsoTimestamp } from "../../core/event-bus/bus";
import { dedupeKey } from "../../core/hash/url-key";
import { nextMutationId } from "../../core/mutation/mutation-id";
import {
  buildClipFrontmatter,
  clipTimeMs,
  CLIP_TYPE,
  parseClipNote,
  renderClipFrontmatter,
  type ClipCaptureStatus,
  type ClipErrorCode,
  type ClipField,
} from "./schema";
import { clipNotePath, resolveCreate, slugifyClip } from "./race";

export { clipNotePath, slugifyClip };

/** 卡面前置/dev vault 的剪藏落点。 */
export const DEFAULT_CLIP_FOLDER = "Clips";
export const MS_PER_DAY = 86_400_000;

/** Obsidian `app.vault` 的最小适配面（Node 单测/证据用同一接口的内存或磁盘实现）。 */
export interface ClipVaultLike {
  create(path: string, data: string): Promise<unknown>;
  read(path: string): Promise<string>;
  exists(path: string): boolean;
  /** 剪藏目录下的 `.md` 路径（非递归）。 */
  listMarkdown(folder: string): string[];
}

/** C-04 §1 信封：一次 `vault.create` 恰好 1 条，`mutationId` 进程内唯一。 */
export interface ClipWriteEvent {
  name: "sunlight:write";
  mutationId: string;
  source: string;
  paths: string[];
  ts: string;
}

/** 设备端缓存的既有剪藏（A4 的 stale snapshot 与实时扫描同形）。 */
export interface ExistingClip {
  path: string;
  url: string;
  clippedAtMs: number;
}

export interface DedupeWindowDeps {
  vault: ClipVaultLike;
  /** C-03 `capture.dedupeWindowDays`（0 = 不去重）。 */
  dedupeWindowDays: number;
  /** 注入时钟（A3 不真等）。 */
  now: () => Date;
  folder?: string;
  /** 模板表 id（`buildClipFrontmatter` 校验 `site_template`）。 */
  templateIds?: readonly string[] | null;
  /** 仅作 A5 探针：本模块绝不调用它（导入端零出网）。 */
  requestUrl?: (url: string) => Promise<unknown>;
  /** P-61：云同步尚未送达的 Clips 快照；不传 = 实时扫描。 */
  knownClips?: readonly ExistingClip[];
  emit?: (event: ClipWriteEvent) => void;
}

export interface ClipInput {
  url: string;
  clipped_at: string;
  title?: string;
  body?: string;
  site_template?: string;
  capture_status?: ClipCaptureStatus;
  /** P-61：已有 `source_hash`（渲染路径对 HTML 算）；不传则由 `body` 计算。 */
  source_hash?: string;
  extra?: Record<string, unknown>;
}

export interface DedupeClipResult {
  ok: boolean;
  deduped: boolean;
  path: string;
  supersedes?: string;
  dedupeKey: string;
  code?: ClipErrorCode;
  field?: ClipField;
  /** P-61：同 URL 并发冲突收敛时带 `race-same-url`。 */
  reason?: "race-same-url";
  /** P-61：实际落盘的 capture_status（ok/degraded/failed）。 */
  capture_status?: ClipCaptureStatus;
}

/** `abs(now - clipped_at) ≤ windowDays × 86400s`；窗口 0 天 = C-03 的「不去重」。 */
export function withinDedupeWindow(nowMs: number, clippedAtMs: number, windowDays: number): boolean {
  if (!Number.isFinite(clippedAtMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (windowDays <= 0) {
    return nowMs === clippedAtMs;
  }
  return Math.abs(nowMs - clippedAtMs) <= windowDays * MS_PER_DAY;
}

async function listClips(vault: ClipVaultLike, folder: string): Promise<ExistingClip[]> {
  const out: ExistingClip[] = [];
  for (const path of vault.listMarkdown(folder)) {
    try {
      const parsed = parseClipNote(await vault.read(path));
      const url = parsed.frontmatter.url;
      if (parsed.frontmatter.type !== CLIP_TYPE || typeof url !== "string") {
        continue;
      }
      out.push({ path, url, clippedAtMs: clipTimeMs(parsed.frontmatter.clipped_at) });
    } catch {
      // 读不了的单文件跳过，不阻断其它剪藏
    }
  }
  return out;
}

function mostRecent(clips: readonly ExistingClip[]): ExistingClip {
  let best = clips[0];
  for (const clip of clips) {
    if (best === undefined || clip.clippedAtMs > best.clippedAtMs) {
      best = clip;
    }
  }
  // 调用方保证非空
  return best as ExistingClip;
}

/**
 * 剪藏入库：先 `buildClipFrontmatter` 校验（坏输入直接返回错误码、vault 一次都不碰），
 * 再按 `dedupeKey` + 窗口决定「命中已有 / 新建 + supersedes」；新建交给 `race.ts`
 * （同名同 URL → `deduped:true, reason:"race-same-url"`，不建副本）。
 */
export async function dedupeClip(deps: DedupeWindowDeps, input: ClipInput): Promise<DedupeClipResult> {
  const built = buildClipFrontmatter({
    url: input.url,
    clipped_at: input.clipped_at,
    title: input.title,
    body: input.body,
    source_hash: input.source_hash,
    site_template: input.site_template,
    capture_status: input.capture_status,
    templateIds: deps.templateIds ?? null,
    extra: input.extra,
  });
  if (!built.ok) {
    return {
      ok: false,
      deduped: false,
      path: "",
      dedupeKey: "",
      code: built.code,
      field: built.field,
    };
  }

  const key = dedupeKey(input.url);
  const folder = deps.folder ?? DEFAULT_CLIP_FOLDER;
  const nowMs = deps.now().getTime();
  const clips = deps.knownClips === undefined ? await listClips(deps.vault, folder) : [...deps.knownClips];
  const sameUrl = clips.filter((clip) => {
    try {
      return dedupeKey(clip.url) === key;
    } catch {
      return false;
    }
  });
  const inWindow = sameUrl.filter((clip) =>
    withinDedupeWindow(nowMs, clip.clippedAtMs, deps.dedupeWindowDays),
  );
  if (inWindow.length > 0) {
    const existing = mostRecent(inWindow);
    return {
      ok: true,
      deduped: true,
      path: existing.path,
      dedupeKey: key,
      capture_status: built.frontmatter.capture_status,
    };
  }

  const supersedes = sameUrl.length > 0 ? mostRecent(sameUrl).path : undefined;
  const frontmatter = {
    ...built.frontmatter,
    ...(supersedes === undefined ? {} : { supersedes }),
  };
  const written = await resolveCreate(
    { vault: deps.vault, folder },
    {
      title: built.frontmatter.title,
      url: built.frontmatter.url,
      text: renderClipFrontmatter(frontmatter) + (input.body ?? ""),
    },
    // 窗口外同 URL 是「另建一份 + supersedes」，不是并发冲突；必须跳过对旧文件的同 URL 收敛。
    { skipSameUrlAtExisting: supersedes !== undefined },
  );
  if (!written.ok) {
    throw new Error("webclip: 同名笔记超过上限（CLIP-RACE-EXHAUSTED）");
  }
  if (!written.deduped) {
    deps.emit?.({
      name: "sunlight:write",
      mutationId: nextMutationId(),
      source: "feature.webclip",
      paths: [written.path],
      ts: toIsoTimestamp(deps.now().getTime()),
    });
  }
  return {
    ok: true,
    deduped: written.deduped,
    path: written.path,
    dedupeKey: key,
    ...(written.reason === undefined ? {} : { reason: written.reason }),
    ...(supersedes === undefined || written.deduped ? {} : { supersedes }),
    capture_status: built.frontmatter.capture_status,
  };
}
