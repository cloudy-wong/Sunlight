/**
 * P-11 / A6 · 表格外壳：把虚拟窗口的行挂到宿主容器上。
 *
 * 本文件只做「窗口 → 行元素」的编排，不 import DOM、也不 import obsidian：
 * 宿主注入 `mount.replace(rows)`（真实 DOM 用 `container.replaceChildren(...rows)`，
 * 单测/证据用数组），`createRow(index, top, rowH)` 负责建元素并写 `data-row`。
 * 这样 A6 既能在 Obsidian 的真实 DOM 里读 `[data-row]`，也能在 Node 单测里断言行数。
 */
import { windowRange, type WindowRange } from "./virtual-list";

export interface ShellElement {
  setAttribute(name: string, value: string): void;
  setText?(text: string): void;
  textContent?: string | null;
  style?: { position?: string; top?: string; height?: string };
}

export interface ShellMount {
  /** 只替换窗口内的行（不整表挂载）。 */
  replace(rows: ShellElement[]): void;
}

export interface TableShellOptions {
  total: number;
  /** 行高（A6 为 44）。 */
  rowHeight?: number;
  /** 容器可见高度（A6 为 800）。 */
  viewportHeight?: number;
  /** 建行元素：必须写 `data-row`，位置由调用方按 top/rowHeight 决定。 */
  createRow: (index: number, top: number, rowHeight: number) => ShellElement;
  /** 行文本（默认 `row <index>`）。 */
  label?: (index: number) => string;
}

export class TableShell {
  private readonly mount: ShellMount;
  private readonly total: number;
  private readonly createRow: TableShellOptions["createRow"];
  private readonly label: (index: number) => string;
  readonly rowHeight: number;
  readonly viewportHeight: number;
  private rangeValue: WindowRange = { start: 0, end: 0, rows: 0 };
  private mounted = 0;

  constructor(mount: ShellMount, options: TableShellOptions) {
    this.mount = mount;
    this.total = Math.max(0, Math.floor(options.total));
    this.rowHeight = options.rowHeight ?? 44;
    this.viewportHeight = options.viewportHeight ?? 800;
    this.createRow = options.createRow;
    this.label = options.label ?? ((index) => `row ${index}`);
  }

  get range(): WindowRange {
    return this.rangeValue;
  }

  /** 当前挂载的行数（A6 断言 35，10k 行不整表挂载）。 */
  get mountedRows(): number {
    return this.mounted;
  }

  /** 按 scrollTop 重算窗口并只挂窗口内的行；返回本次窗口。 */
  render(scrollTop: number): WindowRange {
    const range = windowRange(scrollTop, this.viewportHeight, this.rowHeight, this.total);
    this.rangeValue = range;
    const rows: ShellElement[] = [];
    for (let index = range.start; index < range.end; index += 1) {
      const node = this.createRow(index, index * this.rowHeight, this.rowHeight);
      node.setAttribute("data-row", String(index));
      if (typeof node.setText === "function") {
        node.setText(this.label(index));
      } else {
        node.textContent = this.label(index);
      }
      rows.push(node);
    }
    this.mount.replace(rows);
    this.mounted = rows.length;
    return range;
  }

  /** 滚动回调入口：隐藏 leaf（容器高 0）或 rowH<=0 时提前返回，不重建 DOM。 */
  handleScroll(scrollTop: number): WindowRange {
    if (this.viewportHeight <= 0 || this.rowHeight <= 0) {
      return this.rangeValue;
    }
    return this.render(scrollTop);
  }
}
