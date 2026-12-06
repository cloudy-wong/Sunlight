/**
 * DEFERRED-11 · 写 PDF 副本（用户 2026-12-06 拍板：允许写副本 + 备份；永不改原 PDF）。
 *
 * 口径：
 *  - 读原 PDF → 备份到 `<pdf>.bak`（唯一化）→ 在 `<base>.annotated.pdf` 上画高亮矩形；
 *  - 原 PDF 只读，不调用任何写接口；
 *  - 失败时已写出的文件保留，原文件与备份不动；命令层负责提示。
 */
import { PDFDocument, rgb } from "pdf-lib";

export interface PdfWriteAdapter {
  exists(path: string): boolean | Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
}

export interface WritebackAnnotation {
  page: number;
  rect: [number, number, number, number];
  color?: string;
  quote?: string;
}

export interface WritebackResult {
  annotatedPath: string;
  backupPath: string;
  annotations: number;
  bytes: number;
}

const DEFAULT_COLOR = "ffff00";

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function hexToRgb(hex: string | undefined): { r: number; g: number; b: number } {
  const value = (hex ?? DEFAULT_COLOR).replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(value)) {
    return { r: 1, g: 1, b: 0 };
  }
  return {
    r: parseInt(value.slice(0, 2), 16) / 255,
    g: parseInt(value.slice(2, 4), 16) / 255,
    b: parseInt(value.slice(4, 6), 16) / 255,
  };
}

async function uniquePath(adapter: PdfWriteAdapter, base: string, suffix: string): Promise<string> {
  let candidate = `${base}${suffix}`;
  let index = 2;
  while (await adapter.exists(candidate)) {
    candidate = `${base}-${index}${suffix}`;
    index += 1;
  }
  return candidate;
}

/** 读原 PDF、备份、生成带高亮矩形的副本；返回两个新路径。 */
export async function writeAnnotatedCopy(
  adapter: PdfWriteAdapter,
  pdfPath: string,
  annotations: readonly WritebackAnnotation[],
): Promise<WritebackResult> {
  const original = await adapter.readBinary(pdfPath);
  const doc = await PDFDocument.load(original);
  const pages = doc.getPages();
  for (const annotation of annotations) {
    const page = pages[annotation.page - 1];
    if (page === undefined) {
      continue;
    }
    const [x, y, w, h] = annotation.rect;
    if (![x, y, w, h].every((value) => Number.isFinite(value)) || w <= 0 || h <= 0) {
      continue;
    }
    const { width, height } = page.getSize();
    const color = hexToRgb(annotation.color);
    page.drawRectangle({
      x: x * width,
      y: height - (y + h) * height,
      width: w * width,
      height: h * height,
      color: rgb(color.r, color.g, color.b),
      opacity: 0.35,
      borderWidth: 0,
    });
  }
  const annotatedBytes = await doc.save();
  const backupPath = await uniquePath(adapter, pdfPath, ".bak");
  const annotatedPath = await uniquePath(adapter, pdfPath.replace(/\.pdf$/i, ""), ".annotated.pdf");
  await adapter.writeBinary(backupPath, original);
  await adapter.writeBinary(annotatedPath, toArrayBuffer(annotatedBytes));
  return { annotatedPath, backupPath, annotations: annotations.length, bytes: annotatedBytes.byteLength };
}
