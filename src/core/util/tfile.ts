import { TFile } from "obsidian";

/**
 * 运行时把 `TAbstractFile` / `unknown` 收窄为 `TFile`。
 *
 * 真实 Obsidian 走 `instanceof TFile`；单测与旧宿主替身可能只提供最小结构（`path` 字符串），
 * 因此在 instanceof 失败时用结构兜底，避免直接类型断言绕过运行时检查。
 */
export function isTFile(value: unknown): value is TFile {
  if (value instanceof TFile) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { path?: unknown };
  return typeof candidate.path === "string";
}

export function asTFile(value: unknown): TFile | null {
  return isTFile(value) ? value : null;
}
