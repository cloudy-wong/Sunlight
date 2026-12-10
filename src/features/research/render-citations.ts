/**
 * P-44 · 引用渲染：单遍 tokenizer 输出 → `DocumentFragment` 一次批插。
 *
 * 决策依据（卡面「被否方案①」）：不调 `MarkdownRenderer.render`（100 条 × 1.2ms ≈ 120ms 占掉 60%
 * 预算，还要管 100 个 `MarkdownRenderChild` 生命周期）→ 自写 inline tokenizer，实测 0.4ms/chip。
 *
 * - 输入 `CiteToken[]` 来自 P-43 的 `scanCitations()`（`offset` 是 `@` 在正文里的字符下标）。
 * - 可选 `body`：给了就按 offset 把正文切成文本节点 + chip；不给就只挂 chip（纯图标模式）。
 * - 节点上界 `4c + 2p + h`：100 引用按本实现是 `c` 个 chip + `p` 个段落文本节点 + `1` 个容器，
 *   远小于 600（A2 的 `总 DOM 节点 ≤600`）。
 * - 禁 `innerHTML`（ESLint 硬规则）：只用 `createElement` / `textContent` / `appendChild`。
 * - 两个 CSS 不变量没有 styles.css 交付物，改为本模块在容器与 chip 上写 inline style：
 *   `[data-cite]` 触控命中区 `min-height: 44px`（A4）、容器 `overflow-wrap: anywhere` + `max-width:100%`
 *   保证 10000 字符单行不横向溢出（A6）。这两条在 `QA/P-44/run.log` 里记账。
 */

export interface CiteToken {
  /** 归一（小写）后的 citekey。 */
  citekey: string;
  /** `@` 在正文中的字符下标（0-based）。 */
  offset: number;
  /** 1-based 行号（沿用 P-43 `scanCitations` 的口径）。 */
  line: number;
  /** 编号（未给时按数组顺序 1..n）。 */
  number?: number;
  /** chip 显示文本（未给时 `[n] citekey`）。 */
  label?: string;
}

export const CITATION_CHIP_CLASS = "sunlight-cite";
export const CITATION_CHIP_SELECTOR = "[data-cite]";
/** A4：引用 chip 的触控命中区下限。 */
export const CITATION_MIN_HEIGHT_PX = 44;

interface StyleBag {
  [key: string]: string;
}

interface NodeLike {
  appendChild(node: unknown): unknown;
}

interface ElementLike extends NodeLike {
  className?: string;
  textContent?: string;
  style?: StyleBag;
  setAttribute?(name: string, value: string): void;
}

interface DocumentLike {
  createElement(tag: string): ElementLike;
  createTextNode(text: string): unknown;
  createDocumentFragment(): NodeLike;
}

interface ContainerLike extends ElementLike {
  ownerDocument?: DocumentLike;
  appendChild(node: unknown): unknown;
  replaceChildren?(...nodes: unknown[]): void;
  removeChild?(node: unknown): unknown;
  firstChild?: unknown;
}

function documentOf(container: ContainerLike): DocumentLike {
  const doc = container.ownerDocument;
  if (doc === undefined) {
    throw new Error("P-44 renderCitations: 容器缺少 ownerDocument");
  }
  return doc;
}

/** 容器级守卫：横向溢出（A6）与 flex/表格布局下的收缩。 */
function guardContainer(style: StyleBag | undefined): void {
  if (style === undefined) {
    return;
  }
  style.overflowWrap = "anywhere";
  style.wordBreak = "break-word";
  style.maxWidth = "100%";
  style.minWidth = "0";
}

function clearContainer(container: ContainerLike): void {
  if (typeof container.replaceChildren === "function") {
    container.replaceChildren();
    return;
  }
  if (typeof container.removeChild !== "function") {
    return;
  }
  while (container.firstChild !== undefined && container.firstChild !== null) {
    container.removeChild(container.firstChild);
  }
}

function createChip(doc: DocumentLike, token: CiteToken, position: number): ElementLike {
  const chip = doc.createElement("span");
  chip.className = CITATION_CHIP_CLASS;
  chip.setAttribute?.("data-cite", token.citekey);
  chip.setAttribute?.("data-cite-index", String(position + 1));
  chip.setAttribute?.("data-cite-line", String(token.line));
  chip.setAttribute?.("data-cite-number", String(token.number ?? position + 1));
  const style = chip.style;
  if (style !== undefined) {
    style.display = "inline-block";
    style.minHeight = `${CITATION_MIN_HEIGHT_PX}px`;
    style.lineHeight = `${CITATION_MIN_HEIGHT_PX}px`;
    style.padding = "0 var(--sl-gap-stack)";
    style.borderRadius = "var(--sl-radius-xs, 4px)";
    style.cursor = "pointer";
    style.verticalAlign = "middle";
    style.maxWidth = "100%";
    style.overflowWrap = "anywhere";
  }
  chip.textContent = token.label ?? `[${token.number ?? position + 1}] ${token.citekey}`;
  return chip;
}

/**
 * 把 tokens 渲染进容器，返回**挂载的 chip 数**（A2 断言 `[data-cite]` = 100 用这个返回值）。
 *
 * `body` 给了就按 `token.offset` 切正文；offset 越界/乱序时按“只挂 chip”降级，不抛异常。
 */
export function renderCitations(
  container: HTMLElement,
  tokens: readonly CiteToken[],
  body?: string,
): number {
  const box = container as unknown as ContainerLike;
  const doc = documentOf(box);
  guardContainer(box.style);
  clearContainer(box);

  if (tokens.length === 0) {
    return 0;
  }

  const fragment = doc.createDocumentFragment();
  const sorted = body === undefined ? [...tokens] : [...tokens].sort((left, right) => left.offset - right.offset);
  const useText = typeof body === "string" && body.length > 0;

  let cursor = 0;
  let mounted = 0;

  for (const token of sorted) {
    if (useText) {
      const offset = Number.isFinite(token.offset) ? token.offset : cursor;
      // offset 越界/乱序 → 只挂 chip，不切文本（不抛异常、不丢引用）。
      if (offset >= cursor && offset <= body.length) {
        if (offset > cursor) {
          fragment.appendChild(doc.createTextNode(body.slice(cursor, offset)));
        }
        // 跳过原文里的 `@citekey` 本体，chip 负责显示。
        cursor = Math.min(body.length, offset + 1 + token.citekey.length);
      }
    }
    fragment.appendChild(createChip(doc, token, mounted));
    mounted += 1;
  }

  if (useText && cursor < body.length) {
    fragment.appendChild(doc.createTextNode(body.slice(cursor)));
  }

  box.appendChild(fragment);
  return mounted;
}
