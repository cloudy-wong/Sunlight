/**
 * N3-journal（用户 2026-12-05 拍板：做年/月/日）· 年/月日记的打开与创建。
 *
 * 口径（用户拍板，非 C-01 既有字段；契约债记 OPEN）：
 *  - 年：`Journal/2026.md`，frontmatter `type: journal-period` + `period: year` + `year: 2026` + `schemaVersion: 2`；
 *  - 月：`Journal/2026-12.md`，frontmatter `type: journal-period` + `period: month` + `month: "2026-12"` + `schemaVersion: 2`；
 *  - 日：沿用 `open-journal`（P-40），本文件不改。
 *  - 已存在 → 只打开、0 写；同名目录占用 → 状态栏提示、不建文件。
 */
import type { JournalFileSystem } from "./create";
import { serializeJournalNote } from "./journal-ops";
import { t } from "../../core/i18n/index";

export type JournalPeriod = "year" | "month";

export interface JournalPeriodDeps {
  folder: string;
  now(): Date;
  fs: JournalFileSystem;
  open(path: string): Promise<void>;
}

export interface JournalPeriodOutcome {
  path: string;
  period: JournalPeriod;
  key: string;
  created: boolean;
  writes: 0 | 1;
  blocked: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 年/月 key：`2026` 或 `2026-12`。 */
export function periodKey(kind: JournalPeriod, now: Date): string {
  const year = now.getFullYear();
  return kind === "year" ? String(year) : `${year}-${pad2(now.getMonth() + 1)}`;
}

/** 年/月笔记路径（folder 已归一）。 */
export function periodPath(folder: string, kind: JournalPeriod, now: Date): string {
  return `${folder}/${periodKey(kind, now)}.md`;
}

/** 打开或创建年/月笔记；返回写事件条数。 */
export async function openJournalPeriod(
  deps: JournalPeriodDeps,
  kind: JournalPeriod,
): Promise<JournalPeriodOutcome> {
  const now = deps.now();
  const key = periodKey(kind, now);
  const path = periodPath(deps.folder, kind, now);
  const existing = deps.fs.kind(path);
  if (existing === "folder") {
    deps.fs.status(t("features.journal.e224a0db"));
    return { path, period: kind, key, created: false, writes: 0, blocked: true };
  }
  if (existing === "file") {
    await deps.open(path);
    return { path, period: kind, key, created: false, writes: 0, blocked: false };
  }
  await deps.fs.ensureFolder(deps.folder);
  const frontmatter: Record<string, unknown> = {
    type: "journal-period",
    period: kind,
    schemaVersion: 2,
    ...(kind === "year" ? { year: now.getFullYear() } : { month: key }),
  };
  const body = `# ${key}\n`;
  await deps.fs.create(path, serializeJournalNote(frontmatter, body));
  await deps.open(path);
  return { path, period: kind, key, created: true, writes: 1, blocked: false };
}

/** 证据/测试用：当前日期无关的 key 校验。 */
export function isJournalPeriod(value: unknown): value is JournalPeriod {
  return value === "year" || value === "month";
}
