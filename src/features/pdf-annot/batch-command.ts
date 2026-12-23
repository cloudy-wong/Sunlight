/**
 * P1-pdf-batch（completeness 2026-12-05）· 批量文献笔记的生产入口。
 *
 * 背景：`batch-notes.ts`（P-53）已实现 `planBatchNotes()` / `applyBatchNotes()`，但没有用户入口
 * （P-53 人机交接第 ② 步「点批量生成」无承载体）。本文件把「当前文件夹的 PDF → dry-run 预览
 * → 确认 → 20 篇/批落盘」接成命令；不重写批量算法。
 *
 * 口径：
 *  - 作用域 = 当前笔记所在文件夹的**直接子层** PDF；批注按 `pdf_path` 归入同一批。
 *  - dry-run 恒零写；确认后才 `applyBatchNotes({dryRun:false})`（幂等键 `(pdf_path, citekey)`，
 *    已存在目标笔记只 skipped、不覆盖）。
 *  - `flags.pdfAnnot=false` 时命令不注册（C-03 §4.4）。
 */
import { t } from "../../core/i18n/index";
import type { EventBus } from "../../core/event-bus/bus";
import { normalizeVaultPath, type AnnotationFm } from "./anchor";
import { parseAnnotation } from "./annotation-schema";
import {
  applyBatchNotes,
  planBatchNotes,
  sourceNotePath,
  type ApplyResult,
  type BatchNotesHost,
} from "./batch-notes";

export const BATCH_NOTES_COMMAND_ID = "batch-source-notes";
export const BATCH_NOTES_COMMAND_NAME = t("features.pdf-annot.229862f5");

export interface BatchFileLike {
  path: string;
  extension?: string;
}

export interface BatchNotesApp {
  vault: {
    getFiles(): BatchFileLike[];
    getAbstractFileByPath(path: string): unknown;
    create?(path: string, data: string): Promise<unknown>;
    adapter: { write?(path: string, data: string): Promise<void> };
  };
  metadataCache: {
    getFileCache(file: BatchFileLike): { frontmatter?: Record<string, unknown> } | null;
  };
  workspace: { getActiveFile(): BatchFileLike | null };
}

export interface BatchScope {
  folder: string;
  pdfs: string[];
  annotations: AnnotationFm[];
  existing: Set<string>;
}

function extensionOf(file: BatchFileLike): string {
  if (file.extension !== undefined) {
    return file.extension.toLowerCase();
  }
  const dot = file.path.lastIndexOf(".");
  return dot < 0 ? "" : file.path.slice(dot + 1).toLowerCase();
}

/** 文件夹路径（`Papers/a.pdf` → `Papers`；根目录 → ""）。 */
export function folderOf(path: string): string {
  const normalized = normalizeVaultPath(path);
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "" : normalized.slice(0, slash);
}

/** 是否为目标文件夹的直接子层（不递归）。 */
export function isDirectChild(path: string, folder: string): boolean {
  const normalized = normalizeVaultPath(path);
  if (folder === "") {
    return !normalized.includes("/");
  }
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  if (!normalized.startsWith(prefix)) {
    return false;
  }
  const rest = normalized.slice(prefix.length);
  return rest.length > 0 && !rest.includes("/");
}

/** 收集作用域：PDF、合法批注、已存在的目标笔记。纯读，不写盘。 */
export function collectBatchScope(app: BatchNotesApp, folder?: string): BatchScope {
  const active = app.workspace.getActiveFile();
  const target = folder ?? (active === null ? "" : folderOf(active.path));
  const files = app.vault.getFiles();
  const pdfs: string[] = [];
  for (const file of files) {
    if (extensionOf(file) === "pdf" && isDirectChild(file.path, target)) {
      pdfs.push(normalizeVaultPath(file.path));
    }
  }
  const pdfSet = new Set(pdfs);
  const annotations: AnnotationFm[] = [];
  for (const file of files) {
    if (extensionOf(file) !== "md") {
      continue;
    }
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
    if (frontmatter === undefined || frontmatter["type"] !== "annotation") {
      continue;
    }
    const parsed = parseAnnotation(frontmatter);
    if (parsed.ok && pdfSet.has(normalizeVaultPath(parsed.fm.pdf_path))) {
      annotations.push(parsed.fm);
    }
  }
  const existing = new Set<string>();
  for (const pdf of pdfs) {
    const notePath = sourceNotePath(pdf);
    if (app.vault.getAbstractFileByPath(notePath) !== null) {
      existing.add(notePath);
    }
  }
  return { folder: target, pdfs, annotations, existing };
}

export interface RunBatchNotesOptions {
  folder?: string;
  /** dry-run 后询问是否执行；缺省不执行（命令层会注入 Modal）。 */
  confirm?: (preview: ApplyResult) => boolean | Promise<boolean>;
  /** true = 只做 dry-run（测试/排障用）。 */
  dryRunOnly?: boolean;
  bus?: EventBus;
}

export interface BatchNotesOutcome {
  scope: BatchScope;
  preview: ApplyResult;
  applied: ApplyResult | null;
  confirmed: boolean;
}

/** 收集 → dry-run →（可选）确认 → apply。dry-run 分支保证零写。 */
export async function runBatchNotes(
  app: BatchNotesApp,
  options: RunBatchNotesOptions = {},
): Promise<BatchNotesOutcome> {
  const scope = collectBatchScope(app, options.folder);
  const plan = planBatchNotes(scope.pdfs, scope.existing, { annotations: scope.annotations });
  const preview = await applyBatchNotes(plan, { dryRun: true });
  if (options.dryRunOnly === true || scope.pdfs.length === 0) {
    return { scope, preview, applied: null, confirmed: false };
  }
  const confirmed = options.confirm === undefined ? false : await options.confirm(preview);
  if (!confirmed) {
    return { scope, preview, applied: null, confirmed: false };
  }
  const host: BatchNotesHost = { vault: app.vault };
  const applied = await applyBatchNotes(plan, {
    dryRun: false,
    host,
    ...(options.bus === undefined ? {} : { bus: options.bus }),
  });
  return { scope, preview, applied, confirmed: true };
}

export interface BatchNotesCommandHost {
  app: BatchNotesApp;
  settings: { flags: Record<string, boolean> };
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
  confirm?(preview: ApplyResult): Promise<boolean>;
  notice?(message: string): void;
  bus?: EventBus;
}

/** 生产装配：pdfAnnot flag 关闭时不注册命令。 */
export function registerBatchNotesCommand(host: BatchNotesCommandHost): { registered: boolean } {
  if (host.settings.flags["pdfAnnot"] !== true || host.addCommand === undefined) {
    return { registered: false };
  }
  host.addCommand({
    id: BATCH_NOTES_COMMAND_ID,
    name: BATCH_NOTES_COMMAND_NAME,
    callback: () => {
      void runBatchNotesCommand(host);
    },
  });
  return { registered: true };
}

/** 命令回调：空文件夹 / 取消 / 成功 / 失败都给 Notice。 */
export async function runBatchNotesCommand(
  host: BatchNotesCommandHost,
): Promise<BatchNotesOutcome | null> {
  const notice = (message: string): void => {
    host.notice?.(message);
  };
  const outcome = await runBatchNotes(host.app, {
    ...(host.confirm === undefined ? {} : { confirm: (prompt) => host.confirm?.(prompt) ?? false }),
    ...(host.bus === undefined ? {} : { bus: host.bus }),
  });
  if (outcome.scope.pdfs.length === 0) {
    notice(t("features.pdf-annot.bcc783c9"));
    return null;
  }
  if (!outcome.confirmed || outcome.applied === null) {
    notice(t("features.pdf-annot.342e23d0"));
    return outcome;
  }
  if (outcome.applied.failed.length > 0) {
    notice(t("features.pdf-annot.728bd229", { v0: String(outcome.applied.failed.length) }));
  } else {
    notice(
      t("features.pdf-annot.e69c8659", {
        v0: String(outcome.applied.written),
        v1: String(outcome.applied.skipped),
      }),
    );
  }
  return outcome;
}

/** 预览文案（Modal 与测试共用）。 */
export function previewText(preview: ApplyResult): string {
  return t("features.pdf-annot.de455088", {
    v0: String(preview.matched),
    v1: String(preview.items.length),
    v2: String(preview.skipped),
    v3: String(preview.dangling),
  });
}
