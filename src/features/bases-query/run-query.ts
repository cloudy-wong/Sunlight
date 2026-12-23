import { asTFile } from "../../core/util/tfile";
/**
 * `sunlight:run-query` 的装配目标（P-14 A1）。
 *
 * 读取当前笔记里的 ```sunlight-query 查询块 → `parseQuery` → `compileBase` →
 * `Bases/Tasks-done.base` 由 `vault.create` 落盘（已存在时用 `Vault.process` 原子替换）。
 * 本文件只做「笔记 → 文件」的胶水；解析/编译逻辑留在 core/query，视图渲染留在 view.ts。
 */
import { Notice, type App } from "obsidian";
import { compileBase } from "../../core/query/compile-base";
import { parseQuery } from "../../core/query/parser";
import { t } from "../../core/i18n/index";

export const BASE_OUTPUT_PATH = "Bases/Tasks-done.base";
export const BASE_OUTPUT_FOLDER = "Bases";
export const BASE_VIEW_NAME = "Done tasks";
const BLOCK_OPEN = /^```sunlight-query\s*$/;
const BLOCK_CLOSE = /^```\s*$/;

export interface QueryBlock {
  query: string;
  /** 块内第 1 行在笔记里的绝对行号（1-based）；``` 行占 1 行。 */
  startLine: number;
}

/** 取第一个 ```sunlight-query 块；块内行号按 C-05 §4 的 `blockStartLine + line` 口径。 */
export function extractQueryBlock(text: string): QueryBlock | null {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (!BLOCK_OPEN.test((lines[index] ?? "").trim())) {
      continue;
    }
    const body: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (BLOCK_CLOSE.test((lines[cursor] ?? "").trim())) {
        return { query: body.join("\n"), startLine: index + 1 };
      }
      body.push(lines[cursor] ?? "");
    }
    return null;
  }
  return null;
}

export interface RunQueryResult {
  ok: boolean;
  reason: string;
  code: string;
  path: string;
  yaml: string;
  created: boolean;
}

function result(partial: Partial<RunQueryResult>): RunQueryResult {
  return { ok: false, reason: "", code: "", path: BASE_OUTPUT_PATH, yaml: "", created: false, ...partial };
}

/** 执行一次编译 + 落盘；返回体同时挂到 `globalThis.__SL_LAST_RUN_QUERY__` 供证据读取。 */
export async function runQueryFromActiveFile(host: {
  app: App;
  /** 用户反馈出口；缺省时用 Obsidian Notice。测试注入 spy。 */
  notice?: (message: string) => void;
}): Promise<RunQueryResult> {
  const notice = host.notice ?? ((message: string) => new Notice(message));
  const file = host.app.workspace.getActiveFile();
  if (file === null) {
    notice(t("features.bases-query.4b6a2100"));
    return publish(result({ reason: "no-active-file" }));
  }
  const text = await host.app.vault.read(file);
  const block = extractQueryBlock(text);
  if (block === null) {
    notice(t("features.bases-query.9d08b427"));
    return publish(result({ reason: "no-query-block" }));
  }
  const parsed = parseQuery(block.query, block.startLine);
  if ("error" in parsed) {
    notice(t("features.bases-query.5bf757c6", { v0: parsed.error.code }));
    return publish(result({ reason: "parse-error", code: parsed.error.code }));
  }
  const compiled = compileBase(parsed.ast, BASE_VIEW_NAME);
  if (!compiled.ok) {
    notice(t("features.bases-query.5bf757c6", { v0: compiled.reason }));
    return publish(result({ reason: compiled.reason }));
  }
  if (!(await host.app.vault.adapter.exists(BASE_OUTPUT_FOLDER))) {
    await host.app.vault.createFolder(BASE_OUTPUT_FOLDER);
  }
  const existing = host.app.vault.getAbstractFileByPath(BASE_OUTPUT_PATH);
  const existingFile = asTFile(existing);
  if (existingFile === null) {
    await host.app.vault.create(BASE_OUTPUT_PATH, compiled.yaml);
  } else {
    await host.app.vault.process(existingFile, () => compiled.yaml);
  }
  await revealBaseFile(host.app);
  notice(t("features.bases-query.98e0a139", { v0: BASE_OUTPUT_PATH }));
  return publish(result({ ok: true, yaml: compiled.yaml, created: existing === null }));
}

/** 成功编译后把生成的 .base 打开给用户看（Windows 上文件锁不影响：写已完成后才打开）。 */
async function revealBaseFile(app: App): Promise<void> {
  try {
    const file = asTFile(app.vault.getAbstractFileByPath(BASE_OUTPUT_PATH));
    if (file === null) {
      return;
    }
    const leaf = app.workspace.getLeaf(true);
    await leaf.openFile(file, { active: true });
  } catch (error) {
    console.warn("[sunlight] run-query 打开结果视图失败", error);
  }
}

function publish(value: RunQueryResult): RunQueryResult {
  (window as unknown as Record<string, unknown>).__SL_LAST_RUN_QUERY__ = value;
  return value;
}
