/**
 * DEFERRED-11 · 命令层：导出当前 PDF 的批注副本。
 *
 * 用户口径（2026-12-06）：允许写副本 + 备份；永不改原 PDF。命令只在 `flags.pdfAnnot` 打开时注册。
 */
import { Notice, type App } from "obsidian";
import { t } from "../../core/i18n/index";
import { parseAnnotation } from "./annotation-schema";
import { writeAnnotatedCopy, type PdfWriteAdapter, type WritebackAnnotation } from "./writeback";

export const PDF_WRITEBACK_COMMAND_ID = "export-pdf-annotated-copy";

export function pdfWritebackCommandName(): string {
  return t("features.pdf-annot.9f3c1a2b");
}

export interface PdfWritebackHost {
  app: App;
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
}

export interface PdfWritebackRun {
  ok: boolean;
  annotatedPath?: string;
  backupPath?: string;
  annotations?: number;
  reason?: "no-pdf" | "no-annotations" | "failed";
}

/** 扫描库内 `type: annotation` 且 `pdf_path` 匹配的批注。 */
export function collectWritebackAnnotations(app: App, pdfPath: string): WritebackAnnotation[] {
  const out: WritebackAnnotation[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
    if (frontmatter === undefined || frontmatter["type"] !== "annotation") {
      continue;
    }
    const parsed = parseAnnotation(frontmatter);
    if (!parsed.ok || parsed.fm.pdf_path !== pdfPath) {
      continue;
    }
    out.push({
      page: parsed.fm.page,
      rect: parsed.fm.rect,
      color: parsed.fm.color,
      quote: parsed.fm.quote,
    });
  }
  return out;
}

export async function runPdfWriteback(app: App): Promise<PdfWritebackRun> {
  const active = app.workspace.getActiveFile();
  if (active === null || active.extension !== "pdf") {
    new Notice(t("features.pdf-annot.7d4e2f10"));
    return { ok: false, reason: "no-pdf" };
  }
  const annotations = collectWritebackAnnotations(app, active.path);
  if (annotations.length === 0) {
    new Notice(t("features.pdf-annot.5b8a0c91"));
    return { ok: false, reason: "no-annotations" };
  }
  try {
    const adapter = app.vault.adapter as unknown as PdfWriteAdapter;
    const result = await writeAnnotatedCopy(adapter, active.path, annotations);
    new Notice(t("features.pdf-annot.3c6d9e42", { v0: result.annotatedPath, v1: result.backupPath }));
    return { ok: true, annotatedPath: result.annotatedPath, backupPath: result.backupPath, annotations: result.annotations };
  } catch (error) {
    new Notice(t("features.pdf-annot.1a2b3c4d", { v0: error instanceof Error ? error.message : String(error) }));
    return { ok: false, reason: "failed" };
  }
}

export function registerPdfWritebackCommand(host: PdfWritebackHost): void {
  host.addCommand?.({
    id: PDF_WRITEBACK_COMMAND_ID,
    name: pdfWritebackCommandName(),
    callback: () => {
      void runPdfWriteback(host.app);
    },
  });
}
