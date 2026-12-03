/**
 * P-53 · C-06 §4.3 / §7 `AN05` · 悬空批注（目标 PDF 缺失）的只读标记。
 *
 * 口径（卡面 A1 ①、A6）：
 *  - `pdf_path` 在库内不存在 → 该批注标 `AN05`（「PDF 已移动」），**不自动猜测同名文件**；
 *  - 悬空批注**不建空文献笔记**（前置判断在 `planBatchNotes()` 里，写之前就分流）；
 *  - `AN05` 计数来自索引构建期（`buildIndex(..., { pdfExists })`），执行 `markDangling()` 只汇总，
 *    不再扫盘 → 视图/证据两侧读数同源；
 *  - `E-ANN-FM` 计数同样来自索引构建期（`parseAnnotation` 的失败条数），A1 ④ 直接比对。
 */
import type { AnnotIndex } from "./search";

/** 视图/状态行文案（与 P-52 的 `DANGLE_TEXT` 同值，C-06 §4.3）。 */
export const DANGLE_TEXT = "PDF 已移动" as const;

export interface DanglingReport {
  /** `AN05` 条数（= 索引里 pdf_path 不存在的批注数）。 */
  an05: number;
  /** `E-ANN-FM` 条数（= 构建索引时解析失败的批注数）。 */
  eAnnFm: number;
  /** 缺失的 PDF 路径（去重、稳定顺序）。 */
  missingPdfs: string[];
  /** 悬空批注 id。 */
  danglingIds: string[];
  /** 悬空批注指向的 `note_path`（去重；批量生成绝不写这些路径）。 */
  notePaths: string[];
}

/**
 * 卡面契约：`markDangling(idx: AnnotIndex): { an05, eAnnFm }`。
 * 纯汇总，不读写磁盘、不抛异常。
 */
export function markDangling(idx: AnnotIndex): DanglingReport {
  const danglingIds = [...idx.dangling];
  const notePaths: string[] = [];
  const seenNotes = new Set<string>();
  for (const id of danglingIds) {
    const ann = idx.anns.get(id);
    if (ann === undefined) {
      continue;
    }
    if (!seenNotes.has(ann.note_path)) {
      seenNotes.add(ann.note_path);
      notePaths.push(ann.note_path);
    }
  }
  return {
    an05: danglingIds.length,
    eAnnFm: idx.eAnnFm,
    missingPdfs: [...idx.missingPdfs],
    danglingIds,
    notePaths,
  };
}

/** 恢复后判定：仍悬空的 PDF 数（A6 的 `dangling=0` 另一路读数）。 */
export function countMissingPdfs(idx: AnnotIndex): number {
  return idx.missingPdfs.size;
}
