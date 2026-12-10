/**
 * R2-V7 · 视图页头：把「页面标题」这一层的写法收成一处。
 *
 * 只做一行标题（可选一行说明），不引入导航/面包屑/工具栏——
 * 各视图仍负责自己的工具条与内容。标题字号/间距/分割线全部走
 * `docs/UI-DESIGN-SYSTEM.md` 的页面层 token。
 *
 * 用法：在视图根容器（已带 padding 的那个）里最先调用，
 * 再把工具条/内容挂到同一容器后面。
 */
export function mountViewHeader(container: HTMLElement, title: string, hint?: string): HTMLElement {
  const header = container.createDiv({ cls: "sl-view-header" });
  header.createEl("h2", { cls: "sl-view-title", text: title });
  if (hint !== undefined && hint !== "") {
    header.createDiv({ cls: "sl-view-hint", text: hint });
  }
  return header;
}
