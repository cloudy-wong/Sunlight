/**
 * T32/I-013 · 收藏库行与评分控件的共享交互。
 *
 * 桌面虚拟行与窄屏单列共用同一份键盘/触控语义，避免「桌面补 click、窄屏另写一套」：
 *  - 行：可 Tab 聚焦（role=button），Enter/Space 打开笔记；点击空白/DOM 处打开；
 *  - 评分：提升（★）与降低（−）两个可见按钮，均有可访问名称、≥44px 触控目标；
 *    提升按钮用 `aria-pressed` 暴露「已评分」状态（rating > 0）。
 *  - 内部按钮 stopPropagation，避免打开笔记与评分互相误触。
 */
import { t } from "../../core/i18n/index";

export interface LibraryRowOpenOptions {
  readonly path: string;
  readonly title: string;
  readonly onOpen: (path: string) => void;
}

export interface LibraryRatingOptions {
  readonly path: string;
  readonly title: string;
  readonly rating: number;
  readonly ratingLabel: string;
  readonly nextRatingValue: number;
  readonly previousRatingValue: number;
  readonly onRate?: (path: string, next: number) => void;
}

/** 给行容器挂上键盘可达的打开动作；调用方负责行内按钮 stopPropagation。 */
export function attachLibraryRowOpen(el: HTMLElement, options: LibraryRowOpenOptions): void {
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.setAttribute("aria-label", t("features.library.row-open-aria", { v0: options.title }));
  el.addEventListener("click", (event) => {
    if (event.defaultPrevented) {
      return;
    }
    options.onOpen(options.path);
  });
  el.addEventListener("keydown", (event) => {
    if (event.target !== el) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      options.onOpen(options.path);
    }
  });
}

/** 创建「提升 / 降低」评分控件并挂到容器；返回按钮引用（证据/测试用）。 */
export function createLibraryRatingControls(
  el: HTMLElement,
  options: LibraryRatingOptions,
): { increase: HTMLButtonElement; decrease: HTMLButtonElement } {
  const group = el.createDiv({ cls: "sl-library-rating" });
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", t("features.library.rating-group-aria", { v0: options.title }));

  const increase = group.createEl("button", { cls: "sl-library-star touch-target" });
  increase.setAttribute("type", "button");
  increase.setAttribute("data-action", "rate");
  increase.setAttribute("data-path", options.path);
  increase.setAttribute("data-value", String(options.nextRatingValue));
  increase.setAttribute("data-rating", String(options.rating));
  increase.setAttribute("aria-pressed", options.rating > 0 ? "true" : "false");
  increase.setAttribute(
    "aria-label",
    t("features.library.rate-increase-aria", {
      v0: options.title,
      v1: options.ratingLabel,
      v2: options.nextRatingValue,
    }),
  );
  increase.setText(`★ ${options.ratingLabel}`);
  increase.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    options.onRate?.(options.path, options.nextRatingValue);
  });
  // 桌面右键 = 减分（保留 P1d 旧操作），键盘/触控走下面的显式减分按钮。
  increase.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    options.onRate?.(options.path, options.previousRatingValue);
  });

  const decrease = group.createEl("button", { cls: "sl-library-star sl-library-rate-decrease touch-target" });
  decrease.setAttribute("type", "button");
  decrease.setAttribute("data-action", "rate-decrease");
  decrease.setAttribute("data-path", options.path);
  decrease.setAttribute("data-value", String(options.previousRatingValue));
  decrease.setAttribute("data-rating", String(options.rating));
  decrease.setAttribute(
    "aria-label",
    t("features.library.rate-decrease-aria", {
      v0: options.title,
      v1: options.ratingLabel,
      v2: options.previousRatingValue,
    }),
  );
  decrease.setText("−");
  decrease.disabled = options.rating <= 0;
  decrease.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    options.onRate?.(options.path, options.previousRatingValue);
  });

  return { increase, decrease };
}
