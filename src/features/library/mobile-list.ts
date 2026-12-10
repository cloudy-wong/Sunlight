/**
 * P-29 · 收藏库窄屏单列列表（375px / 320px 最窄档）。
 *
 * 目标（卡面 A1/A2/A4）：50 行一次全量渲染（O(50)，行高固定，不做虚拟列表），
 *  - 每行 `[data-row]` 高 56px、标题 2 行截断（`-webkit-line-clamp`）、封面 40×40 占位；
 *  - 每行右侧一个 `.touch-target` 星标（min 44×44）：rating 4 + 2 = 6（A5）；
 *  - DOM 一律 `createEl/createDiv`（eslint 禁 innerHTML）。
 *
 * 离线（A3）：封面只读本地缓存键 `library-cover:<path>`，offline 时缺失渲染灰占位并标
 * `E_COVER_OFFLINE`；库 schema 六字段里没有封面 URL，所以本模块**不存在** `requestUrl`
 * 调用路径（`CoverLoader.stats().requests` 恒为 0，CDP 侧另有 `requestUrl` 计数）。
 *
 * 写回（A5）：`applyRating()` 走 `core/mutation/process.ts#writeFrontMatter`（`processFrontMatter`
 * + `mutationId`），只 set `rating` / `updated`，`schemaVersion` 与未知字段原样保留。
 */
import { toIsoTimestamp } from "../../core/event-bus/bus";
import { writeFrontMatter, type MutationHost } from "../../core/mutation/process";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { formatRating, issueBadges, mediaKindGroup } from "./schema";
import type { LibraryRow } from "./sort-filter";
import { matchesFilterState, type FilterState } from "./filter-sheet";
import { t } from "../../core/i18n/index";

export const MOBILE_ROW_HEIGHT = 56;
/** P1d：10k 全量 DOM 的修复 —— 超过该行数只挂窗口（±10 行缓冲 + 上下 spacer）。 */
export const MOBILE_WINDOW_LIMIT = 120;
export const TOUCH_TARGET_SIZE = 44;
export const MOBILE_BREAKPOINT = 600;
export const MOBILE_TITLE_CLAMP = 2;
export const MOBILE_COVER_SIZE = 40;
export const RATING_STEP = 2;
export const RATING_MAX = 10;
export const COVER_CACHE_PREFIX = "library-cover:";
export const COVER_OFFLINE_CODE = "E_COVER_OFFLINE";
export const MOBILE_EMPTY_TEXT = t("features.library.7bee27f2");
export const MOBILE_EMPTY_CODE = "FILTER_EMPTY";

/** 本地封面缓存（`window.localStorage` 满足该形状；单测传 Map 替身）。 */
export interface CoverStore {
  getItem(key: string): string | null;
}

export interface CoverStats {
  total: number;
  cached: number;
  placeholders: number;
  /** 本卡不实现远端封面（schema 无 URL 字段），恒为 0；CDP 侧另有 requestUrl 计数。 */
  requests: number;
}

export interface CoverResult {
  state: "cached" | "placeholder";
  src?: string;
  code?: string;
}

export interface CoverLoader {
  load(path: string): CoverResult;
  stats(): CoverStats;
}

/** 窄屏判定：真机按 `Platform.isMobile`，桌面/模拟按容器宽度 ≤600px。 */
export function isNarrowViewport(width: number, isMobile = false): boolean {
  return isMobile || (Number.isFinite(width) && width > 0 && width <= MOBILE_BREAKPOINT);
}

export function clampRating(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(RATING_MAX, Math.round(value)));
}

/** 星标点击后的下一个评分：4 → 6（A5 的 4→6 口径），已到 10 则保持 10。 */
export function nextRating(rating: number): number {
  return Math.min(RATING_MAX, clampRating(rating) + RATING_STEP);
}

/** P1d：反向步进（右键/减分）—— 4 → 2，已到 0 保持 0。 */
export function previousRating(rating: number): number {
  return Math.max(0, clampRating(rating) - RATING_STEP);
}

/** 封面缓存键（卡面逐字：`library-cover:` 前缀）。 */
export function coverCacheKey(path: string): string {
  return `${COVER_CACHE_PREFIX}${path}`;
}

/**
 * 只读本地缓存键：值是 `data:image/...` 才认为命中；`http(s)://` 一律当缺失，
 * 这样离线/在线都不会因为封面触发网络（A3 的 requestUrl=0 在结构上成立）。
 */
export function resolveCover(store: CoverStore | null | undefined, path: string, networkEnabled: boolean): CoverResult {
  let raw: string | null = null;
  try {
    raw = store?.getItem(coverCacheKey(path)) ?? null;
  } catch {
    raw = null;
  }
  if (typeof raw === "string" && raw.startsWith("data:image/")) {
    return { state: "cached", src: raw };
  }
  return networkEnabled ? { state: "placeholder" } : { state: "placeholder", code: COVER_OFFLINE_CODE };
}

export function createCoverLoader(store: CoverStore | null | undefined, networkEnabled: boolean): CoverLoader {
  const stats: CoverStats = { total: 0, cached: 0, placeholders: 0, requests: 0 };
  return {
    load: (path: string): CoverResult => {
      const result = resolveCover(store, path, networkEnabled);
      stats.total += 1;
      if (result.state === "cached") {
        stats.cached += 1;
      } else {
        stats.placeholders += 1;
      }
      return result;
    },
    stats: () => ({ ...stats }),
  };
}

/** 一行 → 窄屏卡片模型（渲染与单测共用；筛选谓词与桌面视图同源）。 */
export interface MobileRowModel {
  readonly index: number;
  readonly dataRow: number;
  readonly path: string;
  readonly title: string;
  readonly rating: number;
  readonly ratingLabel: string;
  readonly status: string;
  readonly kindLabel: string;
  readonly group: string;
  readonly flagged: boolean;
  readonly issueCodes: string[];
  readonly nextRatingValue: number;
}

export function buildMobileRowModels(rows: readonly LibraryRow[], filter: FilterState = {}): MobileRowModel[] {
  const models: MobileRowModel[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined || !matchesFilterState(row, filter)) {
      continue;
    }
    models.push({
      index,
      dataRow: models.length + 1,
      path: row.path,
      title: row.title,
      rating: row.fields.rating,
      ratingLabel: formatRating(row.fields),
      status: row.fields.status,
      kindLabel: mediaKindGroup(row.fields),
      group: mediaKindGroup(row.fields),
      flagged: row.flagged,
      issueCodes: issueBadges(row.issues),
      nextRatingValue: nextRating(row.fields.rating),
    });
  }
  return models;
}

/* ------------------------------ 写回（A5） ------------------------------ */

export interface RatingHost {
  readonly app: MutationHost;
  /** C-04 `sunlight:write` 信封；单测可省略。 */
  readonly workspace?: { trigger?(name: string, ...args: unknown[]): unknown };
  /** 证据用注入时钟。 */
  readonly now?: () => Date;
}

export interface RatingWrite {
  ok: boolean;
  path: string;
  rating: number;
  updated: string;
  mutationId: string;
  written: number;
  reason: string | null;
  at: string;
}

interface WritableGlobal {
  __SL_LIBRARY_WRITES__?: RatingWrite[];
  __SL_LIBRARY_LAST_WRITE__?: RatingWrite;
}

/** 本进程内的写回记录（CDP/单测证据读它；不在视图卸载时清）。 */
export function libraryWrites(): readonly RatingWrite[] {
  const global = globalThis as WritableGlobal;
  return [...(global.__SL_LIBRARY_WRITES__ ?? [])];
}

export function resetLibraryWrites(): void {
  const global = globalThis as WritableGlobal;
  global.__SL_LIBRARY_WRITES__ = [];
  delete global.__SL_LIBRARY_LAST_WRITE__;
}

function recordWrite(write: RatingWrite): void {
  const global = globalThis as WritableGlobal;
  const list = global.__SL_LIBRARY_WRITES__ ?? [];
  list.push(write);
  global.__SL_LIBRARY_WRITES__ = list;
  global.__SL_LIBRARY_LAST_WRITE__ = write;
}

/**
 * 点星写回：`rating` + `updated` 一次写入（`schemaVersion` 不在 patch 里，因此不变）。
 * 返回真实写结果；`ok=false` 时不改 UI（调用方自行决定提示）。
 */
export async function applyRating(host: RatingHost, path: string, next: number): Promise<RatingWrite> {
  const rating = clampRating(next);
  const now = host.now?.() ?? new Date();
  const updated = toIsoTimestamp(now.getTime());
  const mutationId = nextMutationId();
  const written = await writeFrontMatter(host.app, path, { rating, updated }, mutationId, { now: () => now.getTime() });
  const record: RatingWrite = {
    ok: written.ok,
    path,
    rating,
    updated,
    mutationId,
    written: written.written,
    reason: written.reason ?? null,
    at: new Date().toISOString(),
  };
  recordWrite(record);
  if (written.ok) {
    host.workspace?.trigger?.("sunlight:write", {
      name: "sunlight:write",
      mutationId,
      source: "feature.library",
      paths: [path],
      ts: updated,
    });
  }
  return record;
}

/* ------------------------------ DOM 渲染 ------------------------------ */

export interface MobileListState {
  readonly rows: readonly LibraryRow[];
  readonly filter?: FilterState;
  /** C-03 `privacy.networkEnabled`；false 时占位标 `E_COVER_OFFLINE`。 */
  readonly networkEnabled?: boolean;
  readonly coverStore?: CoverStore | null;
  readonly onRate?: (path: string, next: number) => void;
  /** P1d：移动端虚拟窗口输入（视口高 / 滚动位置）；缺省按 600px 视口全量判定。 */
  readonly viewportH?: number;
  readonly scrollTop?: number;
  readonly windowLimit?: number;
}

export interface MobileListStats {
  rows: number;
  covers: CoverStats;
  rateButtons: number;
  empty: boolean;
  /** P1d：窗口化后的总数与窗口边界（证据用）。 */
  total?: number;
  windowStart?: number;
  windowEnd?: number;
}

/** 审计 p1d F2：移动端统计必须用真实 total/window 边界，不能把窗口行数当总数。 */
export function mobileWindowBounds(
  stats: MobileListStats | null,
  fallbackTotal: number,
): { total: number; windowStart: number; windowEnd: number; totalHeight: number } {
  const total = stats?.total ?? fallbackTotal;
  return {
    total,
    windowStart: stats?.windowStart ?? 0,
    windowEnd: stats?.windowEnd ?? total,
    totalHeight: total * MOBILE_ROW_HEIGHT,
  };
}

function createRoot(): HTMLElement {
  const doc = (globalThis as { document?: Document }).document;
  if (doc === undefined) {
    throw new Error("renderMobileList 需要 DOM（Node 单测请调 mountMobileList 并传容器替身）");
  }
  return doc.createElement("div");
}

/**
 * 卡面接口契约：`renderMobileList(state): HTMLElement`（返回已渲染的根节点）。
 * 视图里用 `mountMobileList(container, state)` 以便拿到封面统计。
 */
export function renderMobileList(state: MobileListState): HTMLElement {
  const root = createRoot();
  mountMobileList(root, state);
  return root;
}

export function mountMobileList(container: HTMLElement, state: MobileListState): MobileListStats {
  const root = container;
  if (root === null) {
    throw new Error("mountMobileList: 缺少容器");
  }
  root.classList.add("sl-library-mobile");
  root.style.width = "100%";
  root.style.maxWidth = "100%";
  root.style.boxSizing = "border-box";
  root.style.minWidth = "0";
  root.style.display = "flex";
  root.style.flexDirection = "column";

  const models = buildMobileRowModels(state.rows, state.filter ?? {});
  const coverLoader = createCoverLoader(state.coverStore ?? null, state.networkEnabled ?? true);
  let rateButtons = 0;

  if (models.length === 0) {
    const empty = root.createDiv({ cls: "sl-library-empty", text: MOBILE_EMPTY_TEXT });
    empty.setAttribute("data-empty", MOBILE_EMPTY_CODE);
    empty.style.padding = "var(--sl-pad-panel) var(--sl-gap-inline)";
    empty.style.textAlign = "center";
    return { rows: 0, covers: coverLoader.stats(), rateButtons: 0, empty: true, total: 0, windowStart: 0, windowEnd: 0 };
  }

  // P1d：>120 行只渲染窗口；spacer 撑出总高度，滚动时由视图重渲染窗口。
  const total = models.length;
  const limit = state.windowLimit ?? MOBILE_WINDOW_LIMIT;
  let windowStart = 0;
  let windowEnd = total;
  if (total > limit) {
    const viewport = state.viewportH ?? 600;
    const scroll = Math.max(0, state.scrollTop ?? 0);
    const visible = Math.ceil(viewport / MOBILE_ROW_HEIGHT);
    const windowSize = Math.min(total, Math.max(visible + 40, limit));
    windowStart = Math.min(Math.max(0, Math.floor(scroll / MOBILE_ROW_HEIGHT) - 10), Math.max(0, total - windowSize));
    windowEnd = Math.min(total, windowStart + windowSize);
    if (windowStart > 0) {
      const spacerTop = root.createDiv({ cls: "sl-library-spacer sl-library-spacer-top" });
      spacerTop.style.height = `${windowStart * MOBILE_ROW_HEIGHT}px`;
      spacerTop.style.flex = "0 0 auto";
    }
  }

  for (const model of models.slice(windowStart, windowEnd)) {
    const rowEl = root.createDiv({ cls: "sl-library-row" });
    rowEl.setAttribute("data-row", String(model.dataRow));
    rowEl.setAttribute("data-path", model.path);
    rowEl.setAttribute("data-rating", String(model.rating));
    rowEl.style.height = `${MOBILE_ROW_HEIGHT}px`;
    rowEl.style.minHeight = `${MOBILE_ROW_HEIGHT}px`;
    rowEl.style.width = "100%";
    rowEl.style.maxWidth = "100%";
    rowEl.style.boxSizing = "border-box";
    rowEl.style.display = "flex";
    rowEl.style.alignItems = "center";
    rowEl.style.gap = "var(--sl-gap-inline)";
    rowEl.style.overflow = "hidden";
    if (model.flagged) {
      rowEl.addClass("is-flagged");
    }

    const cover = rowEl.createDiv({ cls: "sl-library-cover" });
    cover.style.flex = `0 0 ${MOBILE_COVER_SIZE}px`;
    cover.style.width = `${MOBILE_COVER_SIZE}px`;
    cover.style.height = `${MOBILE_COVER_SIZE}px`;
    cover.style.boxSizing = "border-box";
    cover.style.borderRadius = "var(--sl-radius-xs, 4px)";
    cover.style.overflow = "hidden";
    const coverResult = coverLoader.load(model.path);
    if (coverResult.state === "cached" && coverResult.src !== undefined) {
      cover.setAttribute("data-cover-state", "cached");
      cover.style.backgroundImage = `url("${coverResult.src}")`;
      cover.style.backgroundSize = "cover";
      cover.style.backgroundPosition = "center";
    } else {
      cover.addClass("is-placeholder");
      cover.setAttribute("data-cover-state", "placeholder");
      cover.setAttribute("data-error", coverResult.code ?? COVER_OFFLINE_CODE);
      cover.style.backgroundColor = "rgba(128, 128, 128, 0.35)";
    }

    const main = rowEl.createDiv({ cls: "sl-library-main" });
    main.style.flex = "1 1 auto";
    main.style.minWidth = "0";
    main.style.overflow = "hidden";
    const title = main.createDiv({ cls: "sl-library-title" });
    title.setText(model.title);
    title.style.display = "-webkit-box";
    title.style.setProperty("-webkit-line-clamp", String(MOBILE_TITLE_CLAMP));
    title.style.setProperty("-webkit-box-orient", "vertical");
    title.style.overflow = "hidden";
    title.style.overflowWrap = "anywhere";
    const meta = main.createDiv({ cls: "sl-library-meta" });
    meta.setText(`rating ${model.ratingLabel} · ${model.status} · ${model.kindLabel}`);

    const star = rowEl.createEl("button", { cls: "sl-library-star touch-target" });
    star.setAttribute("data-action", "rate");
    star.setAttribute("data-path", model.path);
    star.setAttribute("data-value", String(model.nextRatingValue));
    star.setAttribute("data-rating", String(model.rating));
    star.setAttribute("aria-label", t("features.library.5d08222d", { v0: model.ratingLabel, v1: model.nextRatingValue }));
    star.setText(`★ ${model.ratingLabel}`);
    star.style.flex = `0 0 ${TOUCH_TARGET_SIZE}px`;
    star.style.width = `${TOUCH_TARGET_SIZE}px`;
    star.style.height = `${TOUCH_TARGET_SIZE}px`;
    star.style.minWidth = `${TOUCH_TARGET_SIZE}px`;
    star.style.minHeight = `${TOUCH_TARGET_SIZE}px`;
    star.style.padding = "0";
    star.style.boxSizing = "border-box";
    star.addEventListener("click", () => {
      state.onRate?.(model.path, model.nextRatingValue);
    });
    // P1d：右键/长按等价操作 = −2（不再只能 +2）。
    star.addEventListener("contextmenu", (event: Event) => {
      event.preventDefault();
      state.onRate?.(model.path, previousRating(model.rating));
    });
    rateButtons += 1;
  }

  if (windowEnd < total) {
    const spacerBottom = root.createDiv({ cls: "sl-library-spacer sl-library-spacer-bottom" });
    spacerBottom.style.height = `${(total - windowEnd) * MOBILE_ROW_HEIGHT}px`;
    spacerBottom.style.flex = "0 0 auto";
  }

  return {
    rows: windowEnd - windowStart,
    covers: coverLoader.stats(),
    rateButtons,
    empty: false,
    total,
    windowStart,
    windowEnd,
  };
}
