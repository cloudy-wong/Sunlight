/**
 * P1-research（completeness 2026-12-05）· 参考文献重建的生产入口。
 *
 * 背景：`reference-block.ts` 的 `rebuildReferenceBlock()` 与 `write-guard.ts` 的
 * `applyGuardedReferenceBlock()` 只有测试入口（OPEN-131）。本文件把「正文 @citekey →
 * 库内 type: source 笔记 → 重建 `## 参考文献`」接成一条命令，供用户触达。
 *
 * 口径（C-01 / C-04）：
 *  - 条目按正文首次出现顺序编号；重复引用只列一条（`scanCitations` 单遍扫描）。
 *  - source 笔记解析失败（S001/S002）直接跳过，不阻塞其他条目；未解析的 citekey 仍以
 *    `[n] @key` 占位列出，并在返回值 `missing` 中计数。
 *  - 写盘走 `applyGuardedReferenceBlock()`：只读探测、冲突指纹、no-op 零写、写后 1 条
 *    `sunlight:write`（C-04 §2）。
 *  - `flags.research=false` 时命令不注册（C-03 §4.4）。
 */
import { t } from "../../core/i18n/index";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { scanCitations } from "./cite-resolve";
import type { Entry } from "./reference-block";
import { parseSourceNote, type SourceNote } from "./source-schema";
import {
  applyGuardedReferenceBlock,
  type GuardDeps,
  type GuardEventSink,
} from "./write-guard";

export const REFERENCE_COMMAND_ID = "update-reference-block";
export const REFERENCE_COMMAND_NAME = t("features.research.7e13ca08");
/** 未提供设置项时的默认样式（P-43 三样式之一）。 */
export const DEFAULT_REFERENCE_STYLE = "gbt7714";

export interface ReferenceAdapter {
  stat(path: string): Promise<{ mtime: number; size: number; writable?: boolean } | null>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
}

export interface ReferenceVault {
  getMarkdownFiles(): Array<{ path: string }>;
  adapter: ReferenceAdapter;
  /** 原子读改写（`Vault.process` 的路径包装；主树装配层负责把 path 解析成 TFile）。 */
  processPath(path: string, fn: (data: string) => string): Promise<string>;
}

export interface ReferenceMetadataCache {
  getFileCache(file: { path: string }): { frontmatter?: Record<string, unknown> } | null;
}

export interface ReferenceApp {
  vault: ReferenceVault;
  metadataCache: ReferenceMetadataCache;
  workspace: { getActiveFile(): { path: string; extension?: string } | null };
}

export interface CollectReferenceResult {
  entries: Entry[];
  missing: string[];
}

/** 按正文首次出现顺序收集条目；重复 citekey 只保留一次。 */
export function collectReferenceEntries(
  body: string,
  notes: readonly SourceNote[],
): CollectReferenceResult {
  const byKey = new Map<string, SourceNote>();
  for (const note of notes) {
    byKey.set(note.citekey.toLowerCase(), note);
  }
  const seen = new Set<string>();
  const entries: Entry[] = [];
  const missing: string[] = [];
  for (const ref of scanCitations(body)) {
    const key = ref.citekey.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const note = byKey.get(key);
    if (note !== undefined) {
      entries.push({ citekey: note.citekey, note });
    } else {
      entries.push({ citekey: key });
      missing.push(key);
    }
  }
  return { entries, missing };
}

/** 收集库内合法 source 笔记；坏 frontmatter 静默跳过（不阻塞重建）。 */
export function collectSourceNotes(app: ReferenceApp): SourceNote[] {
  const notes: SourceNote[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
    if (frontmatter === undefined || frontmatter["type"] !== "source") {
      continue;
    }
    const parsed = parseSourceNote(frontmatter);
    if (parsed.ok) {
      notes.push(parsed.note);
    }
  }
  return notes;
}

export interface UpdateReferenceOptions {
  style?: string;
  mutationId?: string;
  events?: GuardEventSink;
}

export interface UpdateReferenceOutcome {
  ok: boolean;
  code?: string;
  changed: boolean;
  entries: number;
  duplicates: number;
  missing: string[];
  wrote: boolean;
}

/** 对单个 Markdown 文件执行「读 → 重建 → 守卫写」。不抛异常，失败走 `ok:false`。 */
export async function updateReferenceBlockForFile(
  app: ReferenceApp,
  path: string,
  options: UpdateReferenceOptions = {},
): Promise<UpdateReferenceOutcome> {
  const body = await app.vault.adapter.read(path);
  const notes = collectSourceNotes(app);
  const collected = collectReferenceEntries(body, notes);
  const deps: GuardDeps = {
    adapter: app.vault.adapter,
    vault: { process: (target, fn) => app.vault.processPath(target, fn) },
    ...(options.events === undefined ? {} : { events: options.events }),
  };
  const guarded = await applyGuardedReferenceBlock(
    deps,
    path,
    collected.entries,
    options.style ?? DEFAULT_REFERENCE_STYLE,
    options.mutationId ?? nextMutationId(),
  );
  const outcome: UpdateReferenceOutcome = {
    ok: guarded.result.ok,
    changed: guarded.rebuild.changed,
    entries: guarded.rebuild.entries,
    duplicates: guarded.rebuild.duplicates,
    missing: collected.missing,
    wrote: guarded.result.ok ? guarded.result.wrote : false,
  };
  if (!guarded.result.ok) {
    outcome.code = guarded.result.code;
  }
  return outcome;
}

export interface ReferenceCommandHost {
  app: ReferenceApp;
  settings: { flags: Record<string, boolean> };
  addCommand?(command: { id: string; name: string; callback: () => void }): unknown;
  notice?(message: string): void;
  events?: GuardEventSink;
}

/** 生产装配：只在 research flag 开启时注册命令（返回是否注册，供测试断言）。 */
export function registerReferenceCommand(host: ReferenceCommandHost): { registered: boolean } {
  if (host.settings.flags["research"] !== true || host.addCommand === undefined) {
    return { registered: false };
  }
  host.addCommand({
    id: REFERENCE_COMMAND_ID,
    name: REFERENCE_COMMAND_NAME,
    callback: () => {
      void runReferenceCommand(host);
    },
  });
  return { registered: true };
}

/** 命令回调：取当前笔记 → 重建 → Notice 报数（no-op / 失败也明确提示）。 */
export async function runReferenceCommand(host: ReferenceCommandHost): Promise<UpdateReferenceOutcome | null> {
  const notice = (message: string): void => {
    host.notice?.(message);
  };
  const file = host.app.workspace.getActiveFile();
  if (file === null) {
    notice(t("features.research.ad2664f1"));
    return null;
  }
  if (file.extension !== undefined && file.extension !== "md") {
    notice(t("features.research.31f6a847"));
    return null;
  }
  const body = await host.app.vault.adapter.read(file.path);
  if (scanCitations(body).length === 0) {
    notice(t("features.research.19810070"));
    return null;
  }
  const outcome = await updateReferenceBlockForFile(host.app, file.path, {
    ...(host.events === undefined ? {} : { events: host.events }),
  });
  if (!outcome.ok) {
    notice(t("features.research.d79b53be", { v0: outcome.code ?? "S000" }));
    return outcome;
  }
  if (!outcome.changed) {
    notice(t("features.research.203b8ac3"));
  } else {
    notice(t("features.research.d8c4bf7d", { v0: String(outcome.entries) }));
  }
  if (outcome.missing.length > 0) {
    notice(t("features.research.d1287be6", { v0: String(outcome.missing.length) }));
  }
  return outcome;
}
