/**
 * P-29 · 收藏库底部筛选面板（`media_kind` / `status` / `rating_min`）。
 *
 * 为什么不用原生 `select`：移动端弹全屏选择器，关闭后视图状态容易丢（卡面「被否方案 ②」）。
 * 这里用自绘底部面板，筛选状态存在视图内存 + `getViewState()` 序列化：
 *  - 点击选项 = 立即生效（`onChange`），面板重开按当前状态回显；
 *  - 面板高度 `max-height: min(60vh, 400px)`（667 视口下 ≤400px）；
 *  - 关闭按钮与选项统一 `.touch-target`（min 44×44），由 `styles.css` 兜底、渲染时也写内联尺寸。
 *
 * 纯逻辑（`normalizeFilterState` / `filterStateToFilters` / `filterChipLabel`）不碰 DOM，Node 单测直跑；
 * DOM 构造接受宿主元素（Obsidian 的 `createDiv/createEl` 扩展在 HTMLElement 上），单测用 FakeEl 替身。
 */
import { matchesFilter, type LibraryFilter, type LibraryRow } from "./sort-filter";
import { t } from "../../core/i18n/index";

/** C-02 §3 `filters` 的三种键（`rating_min` 与卡面深附录逐字一致）。 */
export interface FilterState {
  media_kind?: string;
  status?: string;
  rating_min?: number;
}

export const MEDIA_KIND_OPTIONS = ["book", "film", "game", "paper", "report"] as const;
export const MEDIA_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  book: "features.library.8a88070c",
  film: "features.library.4c83e11c",
  game: "features.library.2305ee3c",
  paper: "features.library.236c3bdf",
  report: "features.library.93e6f95f",
});
export const STATUS_OPTIONS = ["backlog", "reading", "done", "dropped"] as const;
export const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  backlog: "features.library.4748fc39",
  reading: "features.library.4359051d",
  done: "features.library.642ec8b5",
  dropped: "features.library.f5f7939e",
});
export const RATING_MIN_OPTIONS = [6, 8] as const;
/** 卡面：面板高度 ≤400px（视口 60%）。`min()` 取两者较小值，避免 667×60%=400.2 越界。 */
export const FILTER_PANEL_MAX_HEIGHT = "min(60vh, 400px)";
export const FILTER_PANEL_MAX_PX = 400;

export const FILTER_KEYS = ["media_kind", "status", "rating_min"] as const;
const STATUS_SET: ReadonlySet<string> = new Set(STATUS_OPTIONS);
const KIND_SET: ReadonlySet<string> = new Set(MEDIA_KIND_OPTIONS);

/** 空筛选（面板默认「全部」）。 */
export function emptyFilterState(): FilterState {
  return {};
}

/** `了解` 系列：标签 → 中文；未知值原样返回（不丢信息）。 */
export function mediaKindLabel(kind: string | undefined): string {
  if (kind === undefined || kind === "") {
    return "全部";
  }
  const label = MEDIA_KIND_LABELS[kind];
  return label === undefined ? kind : t(label);
}

/** 筛选 chip 文案：只显示已选条件，`media_kind=paper` → 「论文」。 */
export function filterChipLabel(state: FilterState): string {
  const parts: string[] = [];
  if (state.media_kind !== undefined && state.media_kind !== "") {
    parts.push(mediaKindLabel(state.media_kind));
  }
  if (state.status !== undefined && state.status !== "") {
    const label = STATUS_LABELS[state.status];
    parts.push(label === undefined ? state.status : t(label));
  }
  if (typeof state.rating_min === "number" && Number.isFinite(state.rating_min)) {
    parts.push(`≥${state.rating_min}`);
  }
  return parts.join(" · ");
}

/**
 * 反序列化：缺字段补默认、未知字段丢弃、非法值丢弃并计数（C-02 §2.5 VW02 口径）。
 * 输入可能是 `getViewState().filters`（`string | string[]` 值）或直接的状态对象。
 */
export function normalizeFilterState(raw: unknown): { state: FilterState; dropped: number } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { state: {}, dropped: 0 };
  }
  const record = raw as Record<string, unknown>;
  const state: FilterState = {};
  let dropped = 0;
  for (const key of Object.keys(record)) {
    if (!(FILTER_KEYS as readonly string[]).includes(key)) {
      dropped += 1;
    }
  }
  const kind = record["media_kind"];
  if (typeof kind === "string" && KIND_SET.has(kind)) {
    state.media_kind = kind;
  } else if (kind !== undefined && kind !== null && kind !== "") {
    dropped += 1;
  }
  const status = record["status"];
  if (typeof status === "string" && STATUS_SET.has(status)) {
    state.status = status;
  } else if (status !== undefined && status !== null && status !== "") {
    dropped += 1;
  }
  const rating = record["rating_min"];
  const ratingNumber = typeof rating === "number" ? rating : typeof rating === "string" && rating.trim() !== "" ? Number(rating) : Number.NaN;
  if (Number.isFinite(ratingNumber) && Number.isInteger(ratingNumber) && ratingNumber >= 0 && ratingNumber <= 10) {
    state.rating_min = ratingNumber;
  } else if (rating !== undefined && rating !== null && rating !== "") {
    dropped += 1;
  }
  return { state, dropped };
}

/** 筛选状态 → C-02 §3 `filters`（值只允许 `string | string[]`，数值转字符串）。 */
export function filterStateToFilters(state: FilterState): Record<string, string | string[]> {
  const filters: Record<string, string | string[]> = {};
  if (state.media_kind !== undefined && state.media_kind !== "") {
    filters["media_kind"] = state.media_kind;
  }
  if (state.status !== undefined && state.status !== "") {
    filters["status"] = state.status;
  }
  if (typeof state.rating_min === "number" && Number.isFinite(state.rating_min)) {
    filters["rating_min"] = String(state.rating_min);
  }
  return filters;
}

/** 面板状态 → `sort-filter` 的谓词键（`media_kind→mediaKind`、`rating_min→minRating`）。 */
export function libraryFilterOf(state: FilterState): LibraryFilter {
  const filter: LibraryFilter = {};
  if (state.status !== undefined) {
    filter.status = state.status;
  }
  if (state.media_kind !== undefined) {
    filter.mediaKind = state.media_kind;
  }
  if (typeof state.rating_min === "number" && Number.isFinite(state.rating_min)) {
    filter.minRating = state.rating_min;
  }
  return filter;
}

/** 筛选命中：委托 `sort-filter.matchesFilter`，保证面板与表格筛选同一谓词。 */
export function matchesFilterState(row: LibraryRow, state: FilterState): boolean {
  return matchesFilter(row, libraryFilterOf(state));
}

/** 面板筛选后的行数（A4 的「50 → 12」用同一谓词复算）。 */
export function countFilteredRows(rows: readonly LibraryRow[], state: FilterState): number {
  let count = 0;
  for (const row of rows) {
    if (matchesFilterState(row, state)) {
      count += 1;
    }
  }
  return count;
}

export interface FilterSheetHandle {
  /** 面板根节点（已挂到宿主上）。 */
  readonly el: HTMLElement;
  /** 当前筛选状态（拷贝；调用方不得改内部对象）。 */
  apply(): FilterState;
  /** 用户改过筛选后为 true。 */
  readonly dirty: boolean;
  /** 关闭面板（只摘 DOM，不改筛选状态）。 */
  close(): void;
}

export interface FilterSheetOptions {
  /** 宿主节点；默认用 `document.createElement("div")`（Obsidian 的 createDiv 扩展挂在其上）。 */
  host?: HTMLElement;
  onChange?: (state: FilterState) => void;
  onClose?: () => void;
}

function defaultHost(): HTMLElement {
  const doc = (globalThis as { document?: Document }).document;
  if (doc === undefined) {
    throw new Error("buildFilterSheet 需要 DOM（Node 单测请传 options.host）");
  }
  return doc.createElement("div");
}

/**
 * 构建底部筛选面板。契约形状：`buildFilterSheet(initial) → {el, apply(), dirty}`；
 * 额外 `options.onChange/onClose` 供视图接线（不改变返回值形状）。
 */
export function buildFilterSheet(initial: FilterState, options: FilterSheetOptions = {}): FilterSheetHandle {
  const host = options.host ?? defaultHost();
  let state: FilterState = { ...initial };
  let dirty = false;

  const root = host.createDiv({ cls: "sl-filter-sheet" });
  root.setAttribute("data-filter-sheet", "1");
  root.style.position = "absolute";
  root.style.left = "0";
  root.style.right = "0";
  root.style.bottom = "0";
  root.style.maxHeight = FILTER_PANEL_MAX_HEIGHT;
  root.style.overflowY = "auto";
  root.style.boxSizing = "border-box";
  root.style.zIndex = "30";

  const header = root.createDiv({ cls: "sl-filter-header" });
  header.createDiv({ cls: "sl-filter-title", text: t("features.library.dcce9a14") });
  const closeButton = header.createEl("button", { cls: "sl-filter-close touch-target", text: t("features.library.6c14bd7f") });
  closeButton.setAttribute("data-action", "filter-close");
  closeButton.setAttribute("aria-label", t("features.library.19934ea7"));
  closeButton.addEventListener("click", () => {
    options.onClose?.();
  });

  const body = root.createDiv({ cls: "sl-filter-body" });

  const kindSection = body.createDiv({ cls: "sl-filter-section" });
  kindSection.createDiv({ cls: "sl-filter-label", text: t("features.library.e4e46c72") });
  const kindRow = kindSection.createDiv({ cls: "sl-filter-options" });
  const kindButtons: HTMLElement[] = [];
  const allKinds = kindRow.createEl("button", { cls: "sl-filter-option touch-target", text: t("features.library.778fc8f9") });
  allKinds.setAttribute("data-filter-kind", "all");
  kindButtons.push(allKinds);
  for (const kind of MEDIA_KIND_OPTIONS) {
    const button = kindRow.createEl("button", { cls: "sl-filter-option touch-target", text: mediaKindLabel(kind) });
    button.setAttribute("data-filter-kind", kind);
    kindButtons.push(button);
  }
  for (const button of kindButtons) {
    button.addEventListener("click", () => {
      const kind = button.getAttribute("data-filter-kind");
      state = { ...state };
      if (kind === null || kind === "all") {
        delete state.media_kind;
      } else {
        state.media_kind = kind;
      }
      dirty = true;
      paintActive();
      options.onChange?.({ ...state });
    });
  }

  const statusSection = body.createDiv({ cls: "sl-filter-section" });
  statusSection.createDiv({ cls: "sl-filter-label", text: t("features.library.62e951a6") });
  const statusRow = statusSection.createDiv({ cls: "sl-filter-options" });
  const statusButtons: HTMLElement[] = [];
  const allStatus = statusRow.createEl("button", { cls: "sl-filter-option touch-target", text: t("features.library.778fc8f9") });
  allStatus.setAttribute("data-filter-status", "all");
  statusButtons.push(allStatus);
  for (const status of STATUS_OPTIONS) {
    const label = STATUS_LABELS[status];
    const button = statusRow.createEl("button", { cls: "sl-filter-option touch-target", text: label === undefined ? status : t(label) });
    button.setAttribute("data-filter-status", status);
    statusButtons.push(button);
  }
  for (const button of statusButtons) {
    button.addEventListener("click", () => {
      const status = button.getAttribute("data-filter-status");
      state = { ...state };
      if (status === null || status === "all") {
        delete state.status;
      } else {
        state.status = status;
      }
      dirty = true;
      paintActive();
      options.onChange?.({ ...state });
    });
  }

  const ratingSection = body.createDiv({ cls: "sl-filter-section" });
  ratingSection.createDiv({ cls: "sl-filter-label", text: t("features.library.2f58566c") });
  const ratingRow = ratingSection.createDiv({ cls: "sl-filter-options" });
  const ratingButtons: HTMLElement[] = [];
  const allRatings = ratingRow.createEl("button", { cls: "sl-filter-option touch-target", text: t("features.library.778fc8f9") });
  allRatings.setAttribute("data-filter-rating", "all");
  ratingButtons.push(allRatings);
  for (const rating of RATING_MIN_OPTIONS) {
    const button = ratingRow.createEl("button", { cls: "sl-filter-option touch-target", text: `≥${rating}` });
    button.setAttribute("data-filter-rating", String(rating));
    ratingButtons.push(button);
  }
  for (const button of ratingButtons) {
    button.addEventListener("click", () => {
      const value = button.getAttribute("data-filter-rating");
      state = { ...state };
      if (value === null || value === "all") {
        delete state.rating_min;
      } else {
        state.rating_min = Number(value);
      }
      dirty = true;
      paintActive();
      options.onChange?.({ ...state });
    });
  }

  function setPressed(button: HTMLElement, pressed: boolean): void {
    if (pressed) {
      button.addClass("is-active");
      button.setAttribute("aria-pressed", "true");
    } else {
      button.removeClass("is-active");
      button.setAttribute("aria-pressed", "false");
    }
  }

  function paintActive(): void {
    for (const button of kindButtons) {
      const kind = button.getAttribute("data-filter-kind");
      setPressed(button, kind === undefined || kind === "all" ? state.media_kind === undefined : state.media_kind === kind);
    }
    for (const button of statusButtons) {
      const status = button.getAttribute("data-filter-status");
      setPressed(button, status === undefined || status === "all" ? state.status === undefined : state.status === status);
    }
    for (const button of ratingButtons) {
      const rating = button.getAttribute("data-filter-rating");
      setPressed(button, rating === undefined || rating === "all" ? state.rating_min === undefined : state.rating_min === Number(rating));
    }
  }

  paintActive();

  return {
    el: root,
    apply: () => ({ ...state }),
    get dirty() {
      return dirty;
    },
    close: () => {
      root.remove();
    },
  };
}
