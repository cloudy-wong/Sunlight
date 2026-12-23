/**
 * N4-export（用户 2026-12-05 拍板 G6-03 A）· 文档静态导出到 vault `Exports/<文档>/`。
 *
 * 口径：
 *  - deck 由 `splitSlides(body, true)` 得出；`exportStatic()` 仍用内存 host（保持纯拼装，不改 P-48 算法）；
 *  - 写出阶段用 `vault.adapter.write`（桌面/移动都可用，不依赖 Node `fs`）；
 *  - 只写 vault 内相对路径 `Exports/<basename>/{index.html,assets/*,manifest.json}`；不联网。
 */
import { Notice, type App } from "obsidian";
import { t } from "../../core/i18n/index";
import { splitSlides } from "./doc-schema";
import { exportStatic, type StaticExportHost } from "./export-static";

export const EXPORT_COMMAND_ID = "export-static-doc";
export const EXPORT_COMMAND_NAME = t("features.docs.f6ac92c4");
export const DEFAULT_EXPORT_FOLDER = "Exports";

class MemoryHost implements StaticExportHost {
  readonly files = new Map<string, string>();

  existsSync(path: string): boolean {
    return this.files.has(path);
  }

  mkdirSync(): void {
    // 内存 host 无目录概念。
  }

  writeFileSync(path: string, data: string): void {
    this.files.set(path, data);
  }

  renameSync(from: string, to: string): void {
    const value = this.files.get(from);
    if (value !== undefined) {
      this.files.delete(from);
      this.files.set(to, value);
    }
  }
}

export interface ExportApp {
  vault: {
    adapter: {
      read(path: string): Promise<string>;
      write(path: string, data: string): Promise<void>;
      mkdir(path: string): Promise<void>;
      exists?(path: string): Promise<boolean>;
      rename?(from: string, to: string): Promise<void>;
    };
  };
  workspace: { getActiveFile(): { path: string; extension?: string; basename?: string } | null };
}

export interface ExportOutcome {
  ok: boolean;
  targetDir?: string;
  files?: number;
  code?: string;
}

function dirName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

async function ensureDirs(app: ExportApp, paths: readonly string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const path of paths) {
    let dir = dirName(path);
    while (dir.length > 0) {
      dirs.add(dir);
      dir = dirName(dir);
    }
  }
  for (const dir of [...dirs].sort((a, b) => a.length - b.length)) {
    try {
      await app.vault.adapter.mkdir(dir);
    } catch {
      // 已存在即忽略。
    }
  }
}

/** 导出当前笔记到 `Exports/<basename>/`；返回写出的文件数。 */
export async function exportDocToVault(app: ExportApp, path: string): Promise<ExportOutcome> {
  const body = await app.vault.adapter.read(path);
  const deck = splitSlides(body, true);
  const base = path.split("/").pop() ?? "document";
  const name = base.replace(/\.md$/i, "");
  const targetDir = `${DEFAULT_EXPORT_FOLDER}/${name}`;
  const memory = new MemoryHost();
  const result = exportStatic(deck, targetDir, {
    body,
    title: name,
    host: memory,
  });
  if (!result.ok) {
    return { ok: false, code: result.code };
  }
  await ensureDirs(app, [...memory.files.keys()]);
  for (const [filePath, data] of memory.files) {
    const adapter = app.vault.adapter;
    if (adapter.exists !== undefined && adapter.rename !== undefined && (await adapter.exists(filePath))) {
      await adapter.rename(filePath, filePath + ".bak");
    }
    await adapter.write(filePath, data);
  }
  return { ok: true, targetDir, files: memory.files.size };
}

export interface ExportCommandHost {
  app: App;
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
  notice?(message: string): void;
}

export function registerExportCommand(host: ExportCommandHost): { registered: boolean } {
  if (host.addCommand === undefined) {
    return { registered: false };
  }
  host.addCommand({
    id: EXPORT_COMMAND_ID,
    name: EXPORT_COMMAND_NAME,
    callback: () => {
      void runExportCommand(host);
    },
  });
  return { registered: true };
}

export async function runExportCommand(host: ExportCommandHost): Promise<ExportOutcome | null> {
  const notice = (message: string): void => {
    if (host.notice === undefined) {
      new Notice(message);
    } else {
      host.notice(message);
    }
  };
  const file = host.app.workspace.getActiveFile();
  if (file === null) {
    notice(t("features.docs.ad2664f1"));
    return null;
  }
  if (file.extension !== undefined && file.extension !== "md") {
    notice(t("features.docs.31f6a847"));
    return null;
  }
  try {
    const outcome = await exportDocToVault(host.app, file.path);
    if (!outcome.ok) {
      notice(t("features.docs.32f7eb69", { v0: outcome.code ?? "D006" }));
    } else {
      notice(t("features.docs.3383687f", { v0: outcome.targetDir ?? DEFAULT_EXPORT_FOLDER }));
    }
    return outcome;
  } catch (error) {
    notice(t("features.docs.32f7eb69", { v0: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}
