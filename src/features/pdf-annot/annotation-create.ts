import { stringifyUnknown } from "../../core/util/stringify";
/**
 * v1.1 · 从 PDF 选区创建库内批注笔记（生产写路径，不写 PDF 本体）。
 *
 * 与 P-51 的关系：
 *  - frontmatter 完全走 C-06 schema：`makeAnchorId()` 生成稳定 id、`annotationNote()` 生成整篇文本；
 *  - `note_path` 与真实写入路径逐字一致；`pdf_path` 只来自 active PDF 的 `view.file.path`；
 *  - 同 `annotation_id` 的笔记已存在时只 Notice、不重复写（幂等，A6）。
 *
 * 与 PDF 本体的关系：
 *  - 本文件只调 `vault.create()` 写 `.md`；不 import PDF.js、不碰 `.pdf` 字节。
 *
 * 对 `obsidian` 运行时零依赖：宿主注入 `vault` 与 `notice`，Node 单测可直接驱动。
 */
import {
  annotationNote,
  isVaultPdfPath,
  makeAnchorId,
  normalizeColor,
  normalizeQuote,
  normalizeRect,
  normalizeVaultPath,
  toIsoWithOffset,
  type AnnotationFm,
  type Rect,
} from "./annotation-schema";
import { t } from "../../core/i18n/index";
import type { PdfSelection } from "./selection";

export type AnnotationCreateCode = "AN01" | "AN04" | "E-ANN-COLOR" | "E-ANN-EXISTS" | "E-ANN-IO";

/** C-06 §1 的默认颜色（黄）。 */
export const DEFAULT_ANNOTATION_COLOR = "ffff00";

export interface AnnotationCreateVault {
  getAbstractFileByPath?(path: string): unknown;
  create(path: string, data: string): Promise<unknown>;
  createFolder?(path: string): Promise<unknown>;
  getFiles?(): Array<{ path: string; extension?: string }>;
}

export interface AnnotationCreateHost {
  vault: AnnotationCreateVault;
  /** 生产 = `new Notice(message)`；单测注入数组。失败/重复也必须调用。 */
  notice?: (message: string) => void;
  /** 注入时钟（单测/证据）；默认 `Date.now()`。 */
  now?: () => number;
}

export interface CreateAnnotationInput {
  pdfPath: string;
  /** 1 基页号（C-06 §1）。 */
  page: number;
  rect: Rect;
  quote: string;
  /** 缺省 `ffff00`；非法值回落默认色，不阻断创建。 */
  color?: string;
}

export interface CreateAnnotationResult {
  ok: boolean;
  /** 是否真的调用了 `vault.create()`。 */
  wrote: boolean;
  code?: AnnotationCreateCode;
  path?: string;
  folder?: string;
  annotation?: AnnotationFm;
  /** 面向用户的一行文案（调用方直接 `new Notice(message)`）。 */
  message: string;
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

/** `Papers/Meta_Prompting.pdf` → `Papers/Meta_Prompting 批注`。 */
export function annotationFolderFor(pdfPath: string): string {
  const normalized = normalizeVaultPath(pdfPath);
  const folder = dirname(normalized);
  const base = basename(normalized).replace(/\.pdf$/i, "");
  return folder.length === 0 ? `${base} 批注` : `${folder}/${base} 批注`;
}

/** 写入路径：`<pdf 所在目录>/<pdfBase> 批注/<annotation_id>.md`。 */
export function annotationNotePathFor(pdfPath: string, annotationId: string): string {
  return `${annotationFolderFor(pdfPath)}/${annotationId}.md`;
}

function exists(vault: AnnotationCreateVault, path: string): boolean {
  const found = vault.getAbstractFileByPath?.(path);
  return found !== undefined && found !== null;
}

function pdfInVault(vault: AnnotationCreateVault, pdfPath: string): boolean {
  if (exists(vault, pdfPath)) {
    return true;
  }
  return (vault.getFiles?.() ?? []).some((file) => normalizeVaultPath(file.path) === pdfPath);
}

function notify(host: AnnotationCreateHost, message: string): void {
  host.notice?.(message);
}

function failure(
  code: AnnotationCreateCode,
  message: string,
  extra: { path?: string; folder?: string } = {},
): CreateAnnotationResult {
  return { ok: false, wrote: false, code, message, ...extra };
}

async function ensureFolder(vault: AnnotationCreateVault, folder: string): Promise<void> {
  if (folder.length === 0) {
    return;
  }
  let current = "";
  for (const part of folder.split("/")) {
    if (part.length === 0) {
      continue;
    }
    current = current.length === 0 ? part : `${current}/${part}`;
    if (exists(vault, current)) {
      continue;
    }
    await vault.createFolder?.(current);
  }
}

function isPositiveRect(rect: Rect): boolean {
  return rect[2] > 0 && rect[3] > 0;
}

/**
 * 校验并创建。错误路径统一返回 `{ok:false,wrote:false,message}` 并调用 `notice`，不抛异常。
 *
 * 判定顺序：PDF 路径（AN01）→ PDF 在库内（AN01）→ page/rect（AN04）→ 重复 id（E-ANN-EXISTS）→ 写盘。
 */
export async function createAnnotation(
  host: AnnotationCreateHost,
  input: CreateAnnotationInput,
): Promise<CreateAnnotationResult> {
  if (!isVaultPdfPath(input.pdfPath)) {
    const message = t("features.pdf-annot.c8ce18d2");
    notify(host, message);
    return failure("AN01", message);
  }
  const pdfPath = normalizeVaultPath(input.pdfPath);
  if (!pdfInVault(host.vault, pdfPath)) {
    const message = t("features.pdf-annot.489703c8");
    notify(host, message);
    return failure("AN01", message);
  }

  const page = input.page;
  if (!Number.isInteger(page) || page < 1 || page > 9999) {
    const message = t("features.pdf-annot.31951f7e");
    notify(host, message);
    return failure("AN04", message);
  }

  const rawRect = Array.isArray(input.rect) ? input.rect : null;
  if (rawRect === null || rawRect.length !== 4) {
    const message = t("features.pdf-annot.31951f7e");
    notify(host, message);
    return failure("AN04", message);
  }
  const rect = normalizeRect(rawRect);
  if (!isPositiveRect(rect)) {
    const allZero = rect[0] === 0 && rect[1] === 0 && rect[2] === 0 && rect[3] === 0;
    const message = allZero ? t("features.pdf-annot.af996fdb") : t("features.pdf-annot.31951f7e");
    notify(host, message);
    return failure("AN04", message);
  }

  const color = normalizeColor(input.color ?? DEFAULT_ANNOTATION_COLOR) ?? DEFAULT_ANNOTATION_COLOR;
  const quote = normalizeQuote(input.quote);
  const annotationId = makeAnchorId({ pdf_path: pdfPath, page, rect, color, quote });
  const notePath = annotationNotePathFor(pdfPath, annotationId);
  const folder = annotationFolderFor(pdfPath);
  if (exists(host.vault, notePath)) {
    const message = t("features.pdf-annot.da459a9d");
    notify(host, message);
    return failure("E-ANN-EXISTS", message, { path: notePath, folder });
  }

  const now = host.now !== undefined ? host.now() : Date.now();
  const stamp = toIsoWithOffset(now);
  const annotation: AnnotationFm = {
    type: "annotation",
    schemaVersion: 2,
    annotation_id: annotationId,
    pdf_path: pdfPath,
    page,
    rect,
    color,
    quote,
    note_path: notePath,
    created: stamp,
    updated: stamp,
  };

  try {
    await ensureFolder(host.vault, folder);
    await host.vault.create(notePath, annotationNote(annotation));
  } catch (error) {
    const code = stringifyUnknown((error as { code?: unknown } | null)?.code ?? "");
    if (code === "EEXIST" || exists(host.vault, notePath)) {
      const message = t("features.pdf-annot.da459a9d");
      notify(host, message);
      return failure("E-ANN-EXISTS", message, { path: notePath, folder });
    }
    const detail = error instanceof Error ? error.message : String(error);
    const message = t("features.pdf-annot.b2cced94", { v0: detail });
    notify(host, message);
    return failure("E-ANN-IO", message, { path: notePath, folder });
  }

  const message = t("features.pdf-annot.863ec10f", { v0: notePath });
  notify(host, message);
  return {
    ok: true,
    wrote: true,
    path: notePath,
    folder,
    annotation,
    message,
  };
}

/** 选区入口：把 `findPdfSelection()` 的返回原样接到写路径。 */
export function createAnnotationFromSelection(
  host: AnnotationCreateHost,
  selection: Pick<PdfSelection, "pdfPath" | "page" | "rect" | "quote">,
  color?: string,
): Promise<CreateAnnotationResult> {
  return createAnnotation(host, {
    pdfPath: selection.pdfPath,
    page: selection.page,
    rect: selection.rect,
    quote: selection.quote,
    color,
  });
}
