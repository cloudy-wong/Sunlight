// Sunlight · capture 设置适配（v1.1-completeness P1a）
//
// 目的：让 C-03 的 `capture.defaultFolder` / `capture.dedupeWindowDays` 真的作用到采集命令。
// 设置页写入的是库内相对路径；这里统一做安全校验，非法值回退到命令层默认目录。

import type { SunlightSettings } from "../../core/settings/schema";

/** 命令层默认落点（与 `commands.ts` 的历史值一致，避免老库换目录）。 */
export const CAPTURE_FALLBACK_FOLDER = "inbox" as const;

/** 库内相对路径：非空、无前导 `/`、无 `..` 段、无反斜杠；否则视为非法。 */
export function isSafeCaptureFolder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("/") || trimmed.includes("\\")) {
    return false;
  }
  return !trimmed.split("/").some((segment) => segment === ".." || segment === ".");
}

/** 采集落点：设置值合法就用它（去掉尾部斜杠），否则回退 `inbox`。 */
export function captureFolderOf(settings: SunlightSettings | null | undefined): string {
  const configured = settings?.capture?.defaultFolder;
  if (typeof configured !== "string" || !isSafeCaptureFolder(configured)) {
    return CAPTURE_FALLBACK_FOLDER;
  }
  const normalized = configured.trim().replace(/\/+$/, "");
  return normalized.length === 0 ? CAPTURE_FALLBACK_FOLDER : normalized;
}

/** 去重窗口（天）：只接受 0…365 的整数；非法值按 0（不做窗口过滤）。 */
export function captureDedupeWindowDays(settings: SunlightSettings | null | undefined): number {
  const value = settings?.capture?.dedupeWindowDays;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  const days = Math.trunc(value);
  return days >= 0 && days <= 365 ? days : 0;
}
