/**
 * P-48 · Publish 本地静态导出（覆盖 F6/L6 A5 的导出清单）。
 *
 * 范围（`DEFERRED-06`）：Obsidian `publish.d.ts` 无任何部署函数，本卡**不做真实发布**，
 * 只把 100 页 deck 写成可离线打开的本地产物 `QA/P-48/export/`：
 *  - `index.html`：100 个 `section[data-slide-index]`（序号 1..100 连续），翻到末页可见；
 *  - `assets/deck.css` / `assets/deck.js`：相对路径（`assets/...`，无前导 `/`、无 scheme）；
 *  - `manifest.json`：文件清单（bytes + fnv1a32）+ `relative_paths_only` + `network:false`。
 *
 * 失败码：`D002` = 入参非法（deck 序号非 1..n 连续 / targetDir 空）；`D006` = 写盘失败
 * （已存在同名文件先写 `.bak`，写失败回滚 `.bak`）。纯字符串拼装，不 import node:fs；
 * 文件系统由注入的 `StaticExportHost` 提供（单测/证据用 node:fs，插件运行时可换 adapter）。
 */
import { extractSlidePages, type SlidePage } from "./slides-view";
import type { SlideBlock } from "./doc-schema";

export interface StaticExportHost {
  existsSync(path: string): boolean;
  mkdirSync(path: string): void;
  writeFileSync(path: string, data: string): void;
  renameSync(from: string, to: string): void;
}

export interface ExportStaticOptions {
  /** 原文（用于取每页标题/正文）；缺省写入空页（只保证 100 个 section）。 */
  body?: string;
  title?: string;
  host?: StaticExportHost;
  /** 默认 true；manifest 由本文件写，A4 的浏览器校验会在 Node 侧追加字段。 */
  writeManifest?: boolean;
}

export type ExportStaticResult =
  | { ok: true; indexPath: string; bytes: number }
  | { ok: false; code: "D002" | "D006" };

export const EXPORT_INDEX_NAME = "index.html";
export const EXPORT_MANIFEST_NAME = "manifest.json";
export const EXPORT_ASSET_DIR = "assets";
export const EXPORT_CSS_NAME = "deck.css";
export const EXPORT_JS_NAME = "deck.js";

/* ------------------------------------------------------------------------- */
/* 校验与内容拼装                                                             */
/* ------------------------------------------------------------------------- */

/** deck 序号必须恰为 1..n（重复/跳号/0 起始 → D002）。 */
export function validateDeck(deck: readonly SlideBlock[]): boolean {
  for (let index = 0; index < deck.length; index += 1) {
    const block = deck[index];
    if (block === undefined || block.index !== index + 1) {
      return false;
    }
  }
  return true;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 空页（无原文时）：只有页码，不抛异常（边界表第 2 行的导出分支）。 */
export function emptyPage(index: number): SlidePage {
  return { index, heading: `第 ${index} 页`, paragraphs: [], lines: 0 };
}

export function buildStaticIndexHtml(
  deck: readonly SlideBlock[],
  body: string | undefined,
  title: string,
): string {
  const pages =
    body === undefined
      ? deck.map((block) => emptyPage(block.index))
      : extractSlidePages(body, deck);
  const sections = pages
    .map((page) => {
      const heading = page.heading.length > 0 ? `<h2>${escapeHtml(page.heading)}</h2>` : "";
      const paragraphs = page.paragraphs
        .map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`)
        .join("");
      return `<section class="sl-deck-slide" data-slide-index="${page.index}" id="slide-${page.index}">${heading}${paragraphs}</section>`;
    })
    .join("\n");
  const empty = pages.length === 0 ? `<p class="sl-deck-empty">0 页</p>` : "";
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<link rel="stylesheet" href="assets/deck.css">',
    "</head>",
    "<body>",
    `<main class="sl-deck" data-deck-total="${pages.length}">`,
    sections,
    empty,
    "</main>",
    '<div class="sl-deck-pager" data-deck-pager>1 / ' + `${pages.length}` + "</div>",
    '<script src="assets/deck.js"></script>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function buildDeckCss(): string {
  return [
    ":root { color-scheme: light dark; }",
    "html, body { margin: 0; padding: 0; height: 100%; font-family: system-ui, sans-serif; }",
    "body { background: #fff; color: #1b1b1f; }",
    ".sl-deck { height: 100vh; overflow-y: auto; scroll-snap-type: y mandatory; scroll-behavior: auto; }",
    ".sl-deck-slide {",
    "  box-sizing: border-box;",
    "  min-height: 100vh;",
    "  width: 100%;",
    "  padding: 6vh 8vw;",
    "  scroll-snap-align: start;",
    "  border-bottom: 1px solid #e5e5ec;",
    "}",
    ".sl-deck-slide h2 { margin: 0 0 1.2em; font-size: clamp(22px, 3.4vw, 40px); }",
    ".sl-deck-slide p { margin: 0 0 0.9em; font-size: clamp(15px, 1.6vw, 20px); line-height: 1.7; }",
    ".sl-deck-pager {",
    "  position: fixed; top: 12px; right: 16px; padding: 6px 10px; border-radius: 10px;",
    "  background: rgba(0, 0, 0, 0.55); color: #fff; font-size: 13px; font-variant-numeric: tabular-nums;",
    "}",
    ".sl-deck-empty { padding: 40vh 8vw; font-size: 20px; }",
    "@media (max-width: 480px) { .sl-deck-slide { padding: 5vh 6vw; } }",
    "",
  ].join("\n");
}

/** 离线脚本：页码跟随滚动；键盘 Home/End/ArrowUp/ArrowDown/PageUp/PageDown 翻到首/末/相邻页。 */
export function buildDeckJs(): string {
  return [
    "/* Sunlight P-48 本地静态导出：无网络、无 eval、无 innerHTML */",
    "(function () {",
    '  "use strict";',
    '  var deck = document.querySelector(".sl-deck");',
    '  var pager = document.querySelector("[data-deck-pager]");',
    '  var slides = document.querySelectorAll("section[data-slide-index]");',
    "  var total = slides.length;",
    "  function currentIndex() {",
    "    if (total === 0) { return 0; }",
    "    var height = deck ? deck.clientHeight : 0;",
    "    if (height <= 0) { return 1; }",
    "    var page = Math.round((deck.scrollTop || 0) / height) + 1;",
    "    return Math.min(Math.max(1, page), total);",
    "  }",
    "  function paint() {",
    '    var page = currentIndex();',
    '    if (pager) { pager.textContent = page + " / " + total; }',
    '    window.__SL_DECK_PAGE__ = page;',
    "  }",
    "  function go(page) {",
    "    if (!deck || total === 0) { return; }",
    "    var target = Math.min(Math.max(1, page), total);",
    "    deck.scrollTop = (target - 1) * deck.clientHeight;",
    "    paint();",
    "  }",
    "  if (deck) { deck.addEventListener(\"scroll\", paint, { passive: true }); }",
    "  document.addEventListener(\"keydown\", function (event) {",
    "    var key = event.key;",
    "    if (key === \"End\") { event.preventDefault(); go(total); }",
    "    else if (key === \"Home\") { event.preventDefault(); go(1); }",
    "    else if (key === \"ArrowDown\" || key === \"PageDown\" || key === \" \") { event.preventDefault(); go(currentIndex() + 1); }",
    "    else if (key === \"ArrowUp\" || key === \"PageUp\") { event.preventDefault(); go(currentIndex() - 1); }",
    "  });",
    "  paint();",
    "  window.__SL_DECK_READY__ = true;",
    "  window.__SL_DECK__ = { total: total, go: go, current: currentIndex };",
    "})();",
    "",
  ].join("\n");
}

export interface ManifestFile {
  path: string;
  bytes: number;
  hash: string;
}

export function buildExportManifest(
  indexHtml: string,
  assets: readonly ManifestFile[],
  total: number,
  title: string,
): string {
  const files: ManifestFile[] = [
    { path: EXPORT_INDEX_NAME, bytes: BufferByteLength(indexHtml), hash: fnv1a32(indexHtml) },
    ...assets,
  ];
  const manifest = {
    card: "P-48",
    generator: "src/features/docs/export-static.ts",
    title,
    total_sections: total,
    entry: EXPORT_INDEX_NAME,
    relative_paths_only: true,
    network: false,
    absolute_refs: [],
    files,
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** 不依赖 `Buffer`（浏览器运行时没有）：UTF-8 字节数。 */
function BufferByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/* ------------------------------------------------------------------------- */
/* 写盘                                                                       */
/* ------------------------------------------------------------------------- */

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

/**
 * 覆盖前先写 `.bak`；写失败 → 回滚 `.bak` → `D006`。
 * 所有路径由调用方给出（证据侧用 `QA/P-48/export`），本文件不拼盘符、不联网。
 */
export function exportStatic(
  deck: SlideBlock[],
  targetDir: string,
  options: ExportStaticOptions = {},
): ExportStaticResult {
  if (targetDir.trim().length === 0 || !validateDeck(deck)) {
    return { ok: false, code: "D002" };
  }
  const host = options.host;
  if (host === undefined) {
    return { ok: false, code: "D006" };
  }
  const title = options.title ?? "Sunlight 幻灯片";
  const indexHtml = buildStaticIndexHtml(deck, options.body, title);
  const css = buildDeckCss();
  const js = buildDeckJs();
  const assetDir = joinPath(targetDir, EXPORT_ASSET_DIR);
  const indexPath = joinPath(targetDir, EXPORT_INDEX_NAME);
  const assetFiles: ManifestFile[] = [
    { path: `${EXPORT_ASSET_DIR}/${EXPORT_CSS_NAME}`, bytes: BufferByteLength(css), hash: fnv1a32(css) },
    { path: `${EXPORT_ASSET_DIR}/${EXPORT_JS_NAME}`, bytes: BufferByteLength(js), hash: fnv1a32(js) },
  ];
  const manifest = buildExportManifest(indexHtml, assetFiles, deck.length, title);
  const write = (path: string, data: string): boolean => {
    try {
      if (host.existsSync(path)) {
        host.renameSync(path, `${path}.bak`);
      }
      host.writeFileSync(path, data);
      return true;
    } catch {
      // 写失败 → 若本次已备份，回滚 `.bak`（D006）。
      try {
        if (host.existsSync(`${path}.bak`)) {
          host.renameSync(`${path}.bak`, path);
        }
      } catch {
        // 回滚也失败时仍按 D006 返回；原始错误由调用方日志记录。
      }
      return false;
    }
  };
  try {
    host.mkdirSync(targetDir);
    host.mkdirSync(assetDir);
  } catch {
    // 目录已存在（EEXIST）不算失败；真正的写失败由下面的 write 判定。
  }
  const writes = [
    write(indexPath, indexHtml),
    write(joinPath(assetDir, EXPORT_CSS_NAME), css),
    write(joinPath(assetDir, EXPORT_JS_NAME), js),
  ];
  if (options.writeManifest !== false) {
    writes.push(write(joinPath(targetDir, EXPORT_MANIFEST_NAME), manifest));
  }
  if (writes.some((ok) => !ok)) {
    return { ok: false, code: "D006" };
  }
  return { ok: true, indexPath, bytes: BufferByteLength(indexHtml) };
}
