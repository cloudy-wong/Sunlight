/**
 * P-40 / F3 · 当日日记的「不存在则创建并填模板」单次写入实现。
 *
 * 口径（卡面动作 3、A3、A6、边界表 6 行）：
 *  - 新建 = **一次写**：七字段 frontmatter（`C-01` §2）与「标记段 + 模板正文」一起落盘，
 *    不先 `modify` 再写正文（被否方案②：两次写事件会让 P-36 的 5 秒断言误报）；
 *  - 已存在但 0 字节：视为缺内容，用一次原子 `process` 写补模板（边界表第 1 行），
 *    不追加第二份模板、不重复写 frontmatter；
 *  - 已有 `%% sunlight:journal-fill` 标记：**标记优先**，计 `skipped_marker`、写 0 次
 *    （边界表第 2 行，用户把标记后的正文删空也一样）；
 *  - 模板路径不存在：仍建「七字段 frontmatter + 空正文」的日记，正文不写标记，
 *    状态栏按 `AU01` 口径记 1 条模板缺失提示（边界表第 3 行 / `C-08` §6 `AU01`）；
 *  - 目标路径被同名目录占用：不创建文件、状态栏 1 行提示、返回 `folder-conflict`，不抛异常
 *    （边界表第 5 行）；
 *  - 移动端（`openBeforeFill` 注入）：先建空日记并打开，再单次补写模板，标记段仍只 1 个
 *    （边界表第 6 行）。
 *
 * 纯编排 + 宿主接口（`JournalFileSystem`）：本文件零 `obsidian` import，Obsidian 适配在
 * `commands.ts`，磁盘证据脚本与单测共用同一份实现。
 */

import { dateFromFileName, type IsoDate } from "./date";
import { buildJournalFrontmatter, isJournalField } from "./fields";
import { fillJournalTemplate } from "./fill";
import { DAILY_TEMPLATE_PATH, serializeJournalNote, splitJournalNote } from "./journal-ops";
import { computeFillId, countMarkers, hasMarker, markerLine } from "./marker";

/** 写入宿主：与 `ANCHORS#VaultProcess` / `ANCHORS#processFrontMatter` 等价的 6 个能力。 */
export interface JournalFileSystem {
  /** `getAbstractFileByPath` 等价物：文件 / 目录 / 不存在（边界表第 5 行的判据）。 */
  kind(path: string): "file" | "folder" | null;
  /** 读正文；不存在返回 `null`（不抛 ENOENT）。 */
  read(path: string): Promise<string | null>;
  /** `vault.create`：一次创建写入。 */
  create(path: string, text: string): Promise<void>;
  /** `vault.process`：一次原子读改写（用于「已存在但 0 字节」）。 */
  write(path: string, text: string): Promise<void>;
  /**
   * `fileManager.processFrontMatter`：一次 frontmatter 读改写（`ANCHORS#processFrontMatter`）。
   * 只给 `open.ts` 的 `N-06` 日期写回用；正文与未知字段由平台序列化器保留。
   */
  processFrontmatter(path: string, fn: (frontmatter: Record<string, unknown>) => void): Promise<void>;
  /** 递归建目录（已存在不抛错）。 */
  ensureFolder(path: string): Promise<void>;
  /** 状态栏单行提示（生产 = `.sl-status`）。 */
  status(message: string): void;
}

/** 新建/补齐的结果；`writes` 是**写事件**条数（A3=1，A1/A4=0）。 */
export interface EnsureJournalResult {
  path: string;
  date: IsoDate;
  /** `fnv1a64(path + U+001F + template + U+001F + date)` 前 12 位。 */
  fillId: string;
  created: boolean;
  writes: 0 | 1 | 2;
  skipped: "none" | "marker" | "content" | "folder-conflict";
  templateUsed: boolean;
  templateMissing: boolean;
  markerCount: number;
  /** 移动端：先打开空日记再补写（边界表第 6 行）。 */
  openedBeforeFill: boolean;
  /** 最终正文（模板缺失时为空串；用于证据自检）。 */
  body: string;
}

export interface EnsureJournalOptions {
  fs: JournalFileSystem;
  /** 日记日期；缺省从文件名解析（`Journal/2026-11-30.md` → `2026-11-30`）。 */
  date?: IsoDate;
  /** 新建时的天气串（生产由 P-39 的 `fetchWeather` 注入；离线为 `""`）。 */
  weather?: string;
  /** 模板路径（幂等键与 AU01 提示用）；缺省 `Templates/Daily.md`。 */
  templatePath?: string;
  /** 移动端开口：建完空日记立刻打开，再补写模板（边界表第 6 行）。 */
  openBeforeFill?: () => Promise<void>;
}

/** `AU01` 口径的模板缺失提示（单行；`C-08` §6：该条不生效并标红，其余照常）。 */
export function templateMissingMessage(templatePath: string): string {
  return `模板缺失：${templatePath}（AU01），已创建空正文日记`;
}

/** 目标路径被同名目录占用时的单行提示（边界表第 5 行）。 */
export function folderConflictMessage(path: string): string {
  return `目标路径被同名目录占用：${path}（normalizePath 冲突）`;
}

/** 父目录（`Journal/2026-11-30.md` → `Journal`；无 `/` 时为空串）。 */
export function journalFolderOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "" : path.slice(0, index);
}

/** 模板 frontmatter 里不属于 journal 七字段的键（如 `title`）逐字保留。 */
function templateExtras(templateFrontmatter: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(templateFrontmatter)) {
    if (!isJournalField(key)) {
      extras[key] = value;
    }
  }
  return extras;
}

interface ComposedNote {
  text: string;
  body: string;
  markerCount: number;
  templateUsed: boolean;
  templateMissing: boolean;
}

/**
 * 组一篇日记的完整文本（frontmatter + 标记段 + 模板正文）。
 *
 * `template === null` = 模板缺失：正文为空、不写标记（A6「正文为空」），并记 1 条 AU01 提示。
 */
function composeJournalNote(
  fs: JournalFileSystem,
  date: IsoDate,
  template: string | null,
  weather: string,
  fillId: string,
  templatePath: string,
): ComposedNote {
  const templateUsed = template !== null;
  if (!templateUsed) {
    fs.status(templateMissingMessage(templatePath));
  }
  const filled = template === null ? "" : fillJournalTemplate(template, { date, title: date, weather });
  const split = splitJournalNote(filled);
  const frontmatter = { ...buildJournalFrontmatter(date, { weather }), ...templateExtras(split.frontmatter) };
  const body = templateUsed ? `${markerLine(fillId)}\n${split.body}` : "";
  return {
    text: serializeJournalNote(frontmatter, body),
    body,
    markerCount: templateUsed ? 1 : 0,
    templateUsed,
    templateMissing: !templateUsed,
  };
}

/**
 * `ensureJournal(path, template)`（卡面「接口契约」）：保证当日日记存在且模板只填一次。
 *
 * 返回 `{fillId, created}` 的超集（卡面只要求这两个键，其余键供证据与命令编排使用）。
 */
export async function ensureJournal(
  path: string,
  template: string | null,
  options: EnsureJournalOptions,
): Promise<EnsureJournalResult> {
  const fs = options.fs;
  const date = options.date ?? dateFromFileName(path);
  if (date === null) {
    throw new RangeError(`ensureJournal: 路径不含合法日期 ${path}`);
  }
  const templatePath = options.templatePath ?? DAILY_TEMPLATE_PATH;
  const weather = options.weather ?? "";
  const fillId = computeFillId(path, templatePath, date);
  const kind = fs.kind(path);

  if (kind === "folder") {
    fs.status(folderConflictMessage(path));
    return {
      path,
      date,
      fillId,
      created: false,
      writes: 0,
      skipped: "folder-conflict",
      templateUsed: false,
      templateMissing: false,
      markerCount: 0,
      openedBeforeFill: false,
      body: "",
    };
  }

  if (kind === "file") {
    const existing = (await fs.read(path)) ?? "";
    const markers = countMarkers(existing);
    if (hasMarker(existing)) {
      // 边界表第 2 行：标记优先（即使用户把标记后的内容删空也不再插入）。
      return {
        path,
        date,
        fillId,
        created: false,
        writes: 0,
        skipped: "marker",
        templateUsed: false,
        templateMissing: false,
        markerCount: markers,
        openedBeforeFill: false,
        body: "",
      };
    }
    if (existing.trim() === "") {
      // 边界表第 1 行：0 字节视为缺内容，填模板 1 次（一次 process 写，不重复 frontmatter）。
      const composed = composeJournalNote(fs, date, template, weather, fillId, templatePath);
      await fs.write(path, composed.text);
      return {
        path,
        date,
        fillId,
        created: false,
        writes: 1,
        skipped: "none",
        templateUsed: composed.templateUsed,
        templateMissing: composed.templateMissing,
        markerCount: composed.markerCount,
        openedBeforeFill: false,
        body: composed.body,
      };
    }
    return {
      path,
      date,
      fillId,
      created: false,
      writes: 0,
      skipped: "content",
      templateUsed: false,
      templateMissing: false,
      markerCount: markers,
      openedBeforeFill: false,
      body: "",
    };
  }

  const composed = composeJournalNote(fs, date, template, weather, fillId, templatePath);
  await fs.ensureFolder(journalFolderOf(path));

  if (options.openBeforeFill !== undefined) {
    // 边界表第 6 行：移动端先打开「只有七字段」的空日记，再一次 process 补模板（标记仍 1 个）。
    await fs.create(path, serializeJournalNote(buildJournalFrontmatter(date, { weather }), ""));
    await options.openBeforeFill();
    await fs.write(path, composed.text);
    return {
      path,
      date,
      fillId,
      created: true,
      writes: 2,
      skipped: "none",
      templateUsed: composed.templateUsed,
      templateMissing: composed.templateMissing,
      markerCount: composed.markerCount,
      openedBeforeFill: true,
      body: composed.body,
    };
  }

  await fs.create(path, composed.text);
  return {
    path,
    date,
    fillId,
    created: true,
    writes: 1,
    skipped: "none",
    templateUsed: composed.templateUsed,
    templateMissing: composed.templateMissing,
    markerCount: composed.markerCount,
    openedBeforeFill: false,
    body: composed.body,
  };
}
