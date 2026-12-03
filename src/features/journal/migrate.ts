/**
 * P-41 / F4 · `migrateNote()`：v1 日记 → v2 的**幂等**迁移（`C-01` §5.1 / §5.2 / §5.3）。
 *
 * 口径（卡面动作 4 / A4 / 边界表第 4/5/6 行）：
 *  - 对象级 `migrateNote(raw)` 实现 `C-01` §3 的签名：`sv` → `schemaVersion`、
 *    `depends` → `depends_on`、`estimate` → `estimate_min`、`repeat_rule` → `repeat`、
 *    任务 `status: open/closed` → `todo/done`；`type` 缺失按 journal 补；
 *  - 文本级只换「版本键」与补缺失键，**正文一个字都不动、不重排**（被否方案③：
 *    按行重排会把 git diff 从 1 行变 12 行；正文重排交给 P-36 的保存钩子）；
 *  - 幂等判据（`C-01` §5.2）：`schemaVersion === 2` 时直接返回**原对象/原文本**（引用相等），
 *    因此跑第二次 `changed=false` 且文件 sha256 与第一次相同；
 *  - `schemaVersion > 2` = 未来版本（`N-01`）：只读、零改动、`future=true`；
 *  - 崩溃（边界表第 6 行）：`migrateJournalFile()` 捕获异常返回 `applied:false`，
 *    不写半截；连续 3 次失败由 `createMigrationRunner()` 记 `stopped=true`（交 `OPEN.md`）。
 *
 * 纯函数 + 最小 I/O 接口，零 `obsidian` import。
 */

import { countLines, frontmatterKeys, splitRawNote } from "./append";

/** 当前 frontmatter 版本（与 `C-01` §3 `NOTE_SCHEMA_VERSION` 同值）。 */
export const NOTE_SCHEMA_VERSION = 2 as const;
/** v1 的遗留版本键（`C-01` §5.1）。 */
export const LEGACY_VERSION_KEY = "sv";
/** 迁移函数识别的 journal 类型值。 */
export const JOURNAL_TYPE_VALUE = "journal";

/** `C-01` §3 的 `migrateNote()` 返回形状（`fm` 为迁移后的完整 frontmatter）。 */
export interface NoteMigration {
  fm: Record<string, unknown>;
  changed: boolean;
  unknown: Record<string, unknown>;
  /** `schemaVersion > 2`：未来版本，只读、零改动（`N-01`）。 */
  future: boolean;
  /** 逐条映射记录（证据用：`sv→schemaVersion` 等）。 */
  mapping: string[];
}

/** v1 的版本号（`sv` 优先，缺失按 1，见 `C-01` §1.2「缺失按 1 迁移」）。 */
export function schemaVersionOf(raw: Record<string, unknown>): number {
  const version = raw.schemaVersion ?? raw[LEGACY_VERSION_KEY];
  return typeof version === "number" && Number.isFinite(version) ? version : 1;
}

/**
 * `migrateNote(raw)`（`C-01` §3）：v1 → v2 的纯函数迁移。
 *
 * - 已是 v2：`fm` 直接返回**同一引用**（幂等的结构性保证）；
 * - 未来版本：`future=true`，逐字返回、不改一个键；
 * - v1：只补/改版本与缺失的 `type`，其余键（含未知字段、已有 `weather` 等）逐字保留。
 */
export function migrateNote(raw: Record<string, unknown>): NoteMigration {
  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "type" && key !== "schemaVersion" && key !== LEGACY_VERSION_KEY) {
      unknown[key] = value;
    }
  }
  const version = schemaVersionOf(raw);
  if (version > NOTE_SCHEMA_VERSION) {
    return { fm: raw, changed: false, unknown, future: true, mapping: [] };
  }
  if (version === NOTE_SCHEMA_VERSION && Object.prototype.hasOwnProperty.call(raw, "type")) {
    return { fm: raw, changed: false, unknown, future: false, mapping: [] };
  }

  const fm: Record<string, unknown> = { ...raw };
  const mapping: string[] = [];

  if (Object.prototype.hasOwnProperty.call(fm, LEGACY_VERSION_KEY)) {
    delete fm[LEGACY_VERSION_KEY];
    mapping.push(`${LEGACY_VERSION_KEY}→schemaVersion`);
  }
  if (fm.schemaVersion !== NOTE_SCHEMA_VERSION) {
    fm.schemaVersion = NOTE_SCHEMA_VERSION;
    mapping.push(`schemaVersion→${NOTE_SCHEMA_VERSION}`);
  }
  if (!Object.prototype.hasOwnProperty.call(fm, "type") || fm.type === "" || fm.type === undefined) {
    fm.type = JOURNAL_TYPE_VALUE;
    mapping.push(`type→${JOURNAL_TYPE_VALUE}`);
  }
  // `C-01` §5.1 的其余 v1 映射：只在该键存在且目标键缺失时生效（不覆盖已有值）。
  if (Object.prototype.hasOwnProperty.call(fm, "depends") && !("depends_on" in fm)) {
    const depends = fm.depends;
    fm.depends_on = Array.isArray(depends)
      ? depends
      : String(depends)
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
    delete fm.depends;
    mapping.push("depends→depends_on");
  }
  if (Object.prototype.hasOwnProperty.call(fm, "estimate") && !("estimate_min" in fm)) {
    const estimate = Number(fm.estimate);
    if (Number.isFinite(estimate)) {
      fm.estimate_min = Math.round(estimate);
      delete fm.estimate;
      mapping.push("estimate→estimate_min");
    }
  }
  if (Object.prototype.hasOwnProperty.call(fm, "repeat_rule") && !("repeat" in fm)) {
    fm.repeat = fm.repeat_rule;
    delete fm.repeat_rule;
    mapping.push("repeat_rule→repeat");
  }
  if (fm.type === "task") {
    if (fm.status === "open") {
      fm.status = "todo";
      mapping.push("status:open→todo");
    } else if (fm.status === "closed") {
      fm.status = "done";
      mapping.push("status:closed→done");
    }
  }

  const changed =
    mapping.length > 0 ||
    fm.schemaVersion !== raw.schemaVersion ||
    fm.type !== raw.type ||
    Object.prototype.hasOwnProperty.call(raw, LEGACY_VERSION_KEY);
  return { fm, changed, unknown, future: false, mapping };
}

/** 单个 frontmatter 行的 `key: value` 切分（保留原始缩进与行尾）。 */
function splitKeyLine(line: string): { key: string; separator: number } | null {
  const trimmedStart = line.length - line.trimStart().length;
  const separator = line.indexOf(":", trimmedStart);
  if (separator <= trimmedStart) {
    return null;
  }
  return { key: line.slice(trimmedStart, separator).trim(), separator };
}

/** 文本级迁移结果（`A4` 的 `migrate.json` 直接落盘）。 */
export interface JournalTextMigration {
  changed: boolean;
  text: string;
  future: boolean;
  applied: boolean;
  mapping: string[];
  version_before: number;
  version_after: number;
  body_lines: number;
  body_sha?: string;
}

/**
 * `migrateJournalText(text)`：只改版本键与缺失键，正文逐字保留。
 *
 * 已 v2（含 `type`）或未来版本时返回**原字符串**（`changed=false`，第二次迁移字节必等）。
 */
export function migrateJournalText(text: string): JournalTextMigration {
  const note = splitRawNote(text);
  const keys = frontmatterKeys(note.frontmatterText);
  const rawValues: Record<string, unknown> = {};
  for (const line of note.frontmatterText.split(/\r?\n/)) {
    const split = splitKeyLine(line);
    if (split === null) {
      continue;
    }
    rawValues[split.key] = line.slice(split.separator + 1).trim();
  }
  const numericVersion = (() => {
    const candidate = rawValues.schemaVersion ?? rawValues[LEGACY_VERSION_KEY];
    const parsed = typeof candidate === "string" ? Number(candidate.replace(/^["']|["']$/g, "")) : Number(candidate);
    return Number.isFinite(parsed) ? parsed : 1;
  })();
  const hasType = keys.includes("type");
  const bodyLines = countLines(note.body);
  const base = {
    future: false,
    mapping: [] as string[],
    version_before: numericVersion,
    version_after: numericVersion,
    body_lines: bodyLines,
  };

  if (numericVersion > NOTE_SCHEMA_VERSION) {
    return { ...base, changed: false, text, future: true, applied: true };
  }
  if (numericVersion === NOTE_SCHEMA_VERSION && hasType) {
    return { ...base, changed: false, text, applied: true };
  }

  const eol = note.eol;
  const lines = note.frontmatterText.split(/\r?\n/);
  const output: string[] = [];
  const mapping: string[] = [];
  let wroteSchemaVersion = false;
  let insertedType = false;

  for (const line of lines) {
    const split = splitKeyLine(line);
    if (split === null) {
      output.push(line);
      continue;
    }
    if (split.key === LEGACY_VERSION_KEY) {
      // v1 的 `sv: 1` 原位换成 v2 的版本键（保持行位置，正文行号不变）。
      output.push(`schemaVersion: ${NOTE_SCHEMA_VERSION}`);
      wroteSchemaVersion = true;
      mapping.push(`${LEGACY_VERSION_KEY}→schemaVersion`);
      continue;
    }
    if (split.key === "schemaVersion") {
      output.push(line);
      wroteSchemaVersion = true;
      if (rawValues.schemaVersion !== String(NOTE_SCHEMA_VERSION)) {
        mapping.push(`schemaVersion→${NOTE_SCHEMA_VERSION}`);
      }
      continue;
    }
    if (split.key === "type") {
      output.push(line);
      insertedType = true;
      continue;
    }
    output.push(line);
  }

  if (!insertedType) {
    // `type` 置顶（`C-08` §4.1）；只插一行，其余键顺序不变。
    output.unshift(`type: ${JOURNAL_TYPE_VALUE}`);
    mapping.push(`type→${JOURNAL_TYPE_VALUE}`);
  }
  if (!wroteSchemaVersion) {
    const index = output.findIndex((line) => splitKeyLine(line)?.key === "type");
    const insertAt = index === -1 ? 0 : index + 1;
    output.splice(insertAt, 0, `schemaVersion: ${NOTE_SCHEMA_VERSION}`);
    mapping.push(`schemaVersion→${NOTE_SCHEMA_VERSION}`);
  }

  const nextFrontmatter = output.join(eol);
  const nextText = `${"---"}${eol}${nextFrontmatter}${eol}---${eol}${note.body}`;
  const changed = nextText !== text;
  return {
    ...base,
    changed,
    text: changed ? nextText : text,
    applied: true,
    mapping,
    version_after: NOTE_SCHEMA_VERSION,
  };
}

/** 迁移写盘用的最小文件系统（与 `JournalFileSystem` 的 read/write 兼容）。 */
export interface MigrationFileSystem {
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
}

/** 单文件迁移结果（`A4` / 边界表第 6 行）。 */
export interface JournalFileMigration {
  path: string;
  applied: boolean;
  changed: boolean;
  future: boolean;
  error: string | null;
  attempts: number;
  version_before: number | null;
  version_after: number | null;
}

/**
 * `migrateJournalFile(fs, path)`：读 → 迁移 → 仅 `changed` 时一次写。
 *
 * 崩溃语义（边界表第 6 行）：任何异常都被捕成 `applied:false`（不重试、不写半截），
 * 下次启动重跑由调用方决定；连续 3 次失败见 `createMigrationRunner()`。
 */
export async function migrateJournalFile(
  fs: MigrationFileSystem,
  path: string,
): Promise<JournalFileMigration> {
  try {
    const before = await fs.read(path);
    if (before === null) {
      return {
        path,
        applied: false,
        changed: false,
        future: false,
        error: `ENOENT: ${path}`,
        attempts: 1,
        version_before: null,
        version_after: null,
      };
    }
    const migration = migrateJournalText(before);
    if (migration.changed) {
      await fs.write(path, migration.text);
    }
    return {
      path,
      applied: true,
      changed: migration.changed,
      future: migration.future,
      error: null,
      attempts: 1,
      version_before: migration.version_before,
      version_after: migration.version_after,
    };
  } catch (error) {
    return {
      path,
      applied: false,
      changed: false,
      future: false,
      error: error instanceof Error ? error.message : String(error),
      attempts: 1,
      version_before: null,
      version_after: null,
    };
  }
}

/** 连续失败 3 次即停（边界表第 6 行：写 `OPEN.md` 的判据）。 */
export const MIGRATION_FAILURE_LIMIT = 3;

/** 迁移运行器：把「连跑 3 次都失败就停」做成可断言的小状态机。 */
export function createMigrationRunner(fs: MigrationFileSystem) {
  let consecutiveFailures = 0;
  return {
    get consecutiveFailures(): number {
      return consecutiveFailures;
    },
    get stopped(): boolean {
      return consecutiveFailures >= MIGRATION_FAILURE_LIMIT;
    },
    async run(path: string): Promise<JournalFileMigration & { stopped: boolean }> {
      if (consecutiveFailures >= MIGRATION_FAILURE_LIMIT) {
        return {
          path,
          applied: false,
          changed: false,
          future: false,
          error: "stopped: 连续 3 次迁移失败，已停（写 OPEN.md）",
          attempts: consecutiveFailures,
          version_before: null,
          version_after: null,
          stopped: true,
        };
      }
      const result = await migrateJournalFile(fs, path);
      consecutiveFailures = result.applied ? 0 : consecutiveFailures + 1;
      return { ...result, attempts: consecutiveFailures, stopped: consecutiveFailures >= MIGRATION_FAILURE_LIMIT };
    },
  };
}
