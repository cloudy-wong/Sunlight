/**
 * N3-journal + 周日记（用户 2026-12-05 拍板年/月/日；2026-12-07 拍板补周）· 周期笔记的打开与创建。
 *
 * 口径：
 *  - 年：`Journal/2026.md`，frontmatter `type: journal-period` + `period: year` + `year: 2026` + `schemaVersion: 2`；
 *  - 月：`Journal/2026-12.md`，frontmatter `period: month` + `month: "2026-12"` + `schemaVersion: 2`；
 *  - 周：`Journal/2026-W49.md`，frontmatter `period: week` + `week: "2026-W49"` + `year`（ISO 周-年）+ `schemaVersion: 2`（ISO-8601，周一起始，见 `iso-week.ts`）；
 *  - 日：沿用 `open-journal`（P-40），本文件不改。
 *  - 已存在 → 只打开、0 写；同名目录占用 → 状态栏提示、不建文件。
 */import type { JournalFileSystem } from "./create";
import { isoWeekOf } from "./iso-week";
import { serializeJournalNote } from "./journal-ops";
import { t } from "../../core/i18n/index";

export type JournalPeriod = "year" | "month" | "week";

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

/** 年/月/周 key：`2026`、`2026-12` 或 ISO 周 `2026-W49`（用户 2026-12-07 拍板）。 */
export function periodKey(kind: JournalPeriod, now: Date): string {
  if (kind === "week") {
    return isoWeekOf(now).key;
  }
  const year = now.getFullYear();
  return kind === "year" ? String(year) : `${year}-${pad2(now.getMonth() + 1)}`;
}

/** 年/月/周笔记路径（folder 已归一）。 */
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
  const frontmatter: Record<string, unknown> =
    kind === "year"
      ? { type: "journal-period", period: "year", schemaVersion: 2, year: now.getFullYear() }
      : kind === "month"
        ? { type: "journal-period", period: "month", schemaVersion: 2, month: key }
        : { type: "journal-period", period: "week", schemaVersion: 2, week: key, year: isoWeekOf(now).year };
  const body = `# ${key}\n`;
  await deps.fs.create(path, serializeJournalNote(frontmatter, body));
  await deps.open(path);
  return { path, period: kind, key, created: true, writes: 1, blocked: false };
}

/** 证据/测试用：当前日期无关的 key 校验。 */
export function isJournalPeriod(value: unknown): value is JournalPeriod {
  return value === "year" || value === "month" || value === "week";
}
