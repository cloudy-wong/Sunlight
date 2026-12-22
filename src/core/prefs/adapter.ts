/**
 * T12 · 偏好读写适配器：保存→重载→读回、旧 schema 迁移、坏值/坏 JSON/未来版本回退、
 * 迁移失败不丢原始值、重置与恢复。
 *
 * 本模块只读写偏好存储的两个 key（`preferences` / `recovery`），从不打开或写入任务笔记；
 * 偏好损坏、重置或恢复失败至多影响偏好文件，任务数据完全隔离。
 */
import {
  PREFERENCE_SCHEMA_VERSION,
  createDefaultPreferences,
  type SunlightPreferences,
} from "./schema";
import {
  migratePreferences,
  type PreferenceIssue,
  type PreferenceMigrationResult,
} from "./migrate";
import type { PreferenceStorage } from "./storage";

export type PreferenceErrorCode =
  | "INVALID_PREFERENCES"
  | "CONFIRMATION_REQUIRED"
  | "PREFERENCE_READ_ONLY"
  | "STORAGE_READ_FAILED"
  | "STORAGE_WRITE_FAILED"
  | "RECOVERY_WRITE_FAILED"
  | "NO_RECOVERY"
  | "INVALID_RECOVERY";

export class PreferenceError extends Error {
  readonly code: PreferenceErrorCode;
  readonly issues: readonly PreferenceIssue[];

  constructor(code: PreferenceErrorCode, message: string, issues: readonly PreferenceIssue[] = []) {
    super(message);
    this.name = "PreferenceError";
    this.code = code;
    this.issues = issues;
  }
}

export type PreferenceLoadStatus = "defaults" | "ok" | "migrated" | "recovered";

export interface PreferenceLoadResult {
  readonly prefs: SunlightPreferences;
  readonly status: PreferenceLoadStatus;
  /** true = 原始内容为未来版本/无法识别的根或版本；不得自动覆盖，需用户确认重置。 */
  readonly readOnly: boolean;
  /** true = 本次读取后，主偏好存储中已是该（或语义等价的当前版）偏好。 */
  readonly persisted: boolean;
  readonly sourceVersion: number | null;
  readonly raw: string | null;
  readonly issues: readonly PreferenceIssue[];
  readonly recoveryArchived: boolean;
  readonly storageWarnings: readonly string[];
}

export interface PreferenceResetResult {
  readonly prefs: SunlightPreferences;
  readonly archived: boolean;
}

export interface PreferenceRestoreResult {
  readonly prefs: SunlightPreferences;
  readonly issues: readonly PreferenceIssue[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isFutureMigration(migration: PreferenceMigrationResult): boolean {
  return migration.issues.some((issue) => issue.code === "FUTURE_SCHEMA_VERSION");
}

function formatIssues(issues: readonly PreferenceIssue[]): string {
  return issues.map((issue) => `${issue.code}@${issue.path}`).join(", ");
}

function requireCurrentPreferences(input: unknown): SunlightPreferences {
  const migration = migratePreferences(input);
  if (
    migration.locked ||
    migration.migrated ||
    migration.sourceVersion !== PREFERENCE_SCHEMA_VERSION ||
    migration.issues.length > 0
  ) {
    const detail =
      migration.issues.length > 0
        ? formatIssues(migration.issues)
        : `仅接受当前 schemaVersion=${PREFERENCE_SCHEMA_VERSION} 的规范偏好文档`;
    throw new PreferenceError("INVALID_PREFERENCES", `偏好数据不符合当前 schema：${detail}`, migration.issues);
  }
  return migration.prefs;
}

function stringifyPreferences(preferences: SunlightPreferences): string {
  return `${JSON.stringify(preferences, null, 2)}\n`;
}

/** 序列化为确定性 JSON 文本；输入必须先满足当前 schema。 */
export function serializePreferences(preferences: SunlightPreferences): string {
  return stringifyPreferences(requireCurrentPreferences(preferences));
}

export class PreferenceAdapter {
  private readonly storage: PreferenceStorage;
  private tail: Promise<void> = Promise.resolve();

  constructor(storage: PreferenceStorage) {
    this.storage = storage;
  }

  load(): Promise<PreferenceLoadResult> {
    return this.enqueue(() => this.loadInternal());
  }

  save(preferences: SunlightPreferences): Promise<SunlightPreferences> {
    return this.enqueue(async () => {
      const next = requireCurrentPreferences(preferences);
      const existing = await this.readMain();
      if (existing !== null) {
        let existingMigration: PreferenceMigrationResult | null = null;
        try {
          existingMigration = migratePreferences(JSON.parse(existing));
        } catch {
          // 坏 JSON 允许通过显式保存恢复（保存前会先把原文本归档到 recovery）。
        }
        if (existingMigration !== null && existingMigration.locked) {
          throw new PreferenceError(
            "PREFERENCE_READ_ONLY",
            "现有偏好版本或结构不受支持；为防覆盖未来版本，请先确认重置",
            existingMigration.issues,
          );
        }
      }
      await this.writeNext(next, existing);
      return next;
    });
  }

  update(
    mutator: (current: SunlightPreferences) => SunlightPreferences | Promise<SunlightPreferences>,
  ): Promise<SunlightPreferences> {
    return this.enqueue(async () => {
      const loaded = await this.loadInternal();
      if (loaded.readOnly) {
        throw new PreferenceError(
          "PREFERENCE_READ_ONLY",
          "现有偏好版本或结构不受支持，无法直接修改；请先确认重置",
          loaded.issues,
        );
      }
      const draft = await mutator(loaded.prefs);
      const next = requireCurrentPreferences(draft);
      await this.writeNext(next, loaded.raw);
      return next;
    });
  }

  reset(options: { readonly confirm?: boolean } = {}): Promise<PreferenceResetResult> {
    return this.enqueue(async () => {
      if (options.confirm !== true) {
        throw new PreferenceError("CONFIRMATION_REQUIRED", "重置偏好必须显式传入 confirm: true");
      }
      const existing = await this.readMain();
      if (existing !== null) {
        // 先存档旧偏好，成功后才覆盖主存储；存档失败则主存储保持原样。
        await this.archiveStrict(existing);
      }
      const defaults = createDefaultPreferences();
      try {
        await this.storage.write("preferences", stringifyPreferences(defaults));
      } catch (error) {
        throw new PreferenceError("STORAGE_WRITE_FAILED", `重置偏好写入失败，原偏好保持不变：${describeError(error)}`);
      }
      return Object.freeze({ prefs: defaults, archived: existing !== null });
    });
  }

  restoreRecovery(): Promise<PreferenceRestoreResult> {
    return this.enqueue(async () => {
      const recovery = await this.readRecovery();
      if (recovery === null) {
        throw new PreferenceError("NO_RECOVERY", "没有可恢复的偏好备份");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(recovery);
      } catch {
        throw new PreferenceError("INVALID_RECOVERY", "偏好恢复备份不是合法 JSON，当前偏好未改动");
      }
      const migration = migratePreferences(parsed);
      if (migration.locked) {
        throw new PreferenceError(
          "INVALID_RECOVERY",
          "偏好恢复备份版本/结构不受支持，当前偏好未改动",
          migration.issues,
        );
      }
      try {
        await this.storage.write("preferences", stringifyPreferences(migration.prefs));
      } catch (error) {
        throw new PreferenceError("STORAGE_WRITE_FAILED", `恢复偏好写入失败，当前偏好未改动：${describeError(error)}`);
      }
      return Object.freeze({ prefs: migration.prefs, issues: migration.issues });
    });
  }

  async readRecovery(): Promise<string | null> {
    try {
      return await this.storage.read("recovery");
    } catch (error) {
      throw new PreferenceError("STORAGE_READ_FAILED", `无法读取偏好恢复备份：${describeError(error)}`);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readMain(): Promise<string | null> {
    try {
      return await this.storage.read("preferences");
    } catch (error) {
      throw new PreferenceError("STORAGE_READ_FAILED", `无法读取偏好：${describeError(error)}`);
    }
  }

  private async archiveStrict(raw: string): Promise<void> {
    let existing: string | null;
    try {
      existing = await this.storage.read("recovery");
    } catch (error) {
      throw new PreferenceError("RECOVERY_WRITE_FAILED", `无法读取偏好恢复备份，主偏好未覆盖：${describeError(error)}`);
    }
    if (existing === raw) {
      return;
    }
    try {
      await this.storage.write("recovery", raw);
    } catch (error) {
      throw new PreferenceError("RECOVERY_WRITE_FAILED", `无法写入偏好恢复备份，主偏好未覆盖：${describeError(error)}`);
    }
  }

  private async archiveSafely(raw: string): Promise<{ readonly ok: boolean; readonly warning?: string }> {
    try {
      await this.archiveStrict(raw);
      return { ok: true };
    } catch (error) {
      return { ok: false, warning: describeError(error) };
    }
  }

  private async writeNext(next: SunlightPreferences, existingRaw: string | null): Promise<void> {
    const serialized = stringifyPreferences(next);
    if (existingRaw === serialized) {
      return;
    }
    if (existingRaw !== null) {
      await this.archiveStrict(existingRaw);
    }
    try {
      await this.storage.write("preferences", serialized);
    } catch (error) {
      throw new PreferenceError(
        "STORAGE_WRITE_FAILED",
        `偏好写入失败，原偏好保持不变：${describeError(error)}`,
      );
    }
  }

  private async loadInternal(): Promise<PreferenceLoadResult> {
    const raw = await this.readMain();
    if (raw === null) {
      return Object.freeze({
        prefs: createDefaultPreferences(),
        status: "defaults",
        readOnly: false,
        persisted: false,
        sourceVersion: null,
        raw: null,
        issues: Object.freeze([]),
        recoveryArchived: false,
        storageWarnings: Object.freeze([]),
      });
    }

    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parseFailed = true;
    }
    if (parseFailed) {
      const warnings: string[] = [];
      const archive = await this.archiveSafely(raw);
      if (!archive.ok && archive.warning !== undefined) {
        warnings.push(archive.warning);
      }
      const issues: readonly PreferenceIssue[] = Object.freeze([
        Object.freeze({
          code: "INVALID_JSON",
          path: "preferences",
          message: "偏好内容不是合法 JSON，已回退为默认偏好并保留原文",
        }),
      ]);
      return Object.freeze({
        prefs: createDefaultPreferences(),
        status: "recovered",
        readOnly: false,
        persisted: false,
        sourceVersion: null,
        raw,
        issues,
        recoveryArchived: archive.ok,
        storageWarnings: Object.freeze(warnings),
      });
    }

    const migration = migratePreferences(parsed);
    const warnings: string[] = [];

    if (migration.locked) {
      let recoveryArchived = false;
      // 未来版本的主存储原样保留；仅对无法使用的损坏结构做归档。
      if (!isFutureMigration(migration)) {
        const archive = await this.archiveSafely(raw);
        recoveryArchived = archive.ok;
        if (!archive.ok && archive.warning !== undefined) {
          warnings.push(archive.warning);
        }
      }
      return Object.freeze({
        prefs: migration.prefs,
        status: "recovered",
        readOnly: true,
        persisted: false,
        sourceVersion: migration.sourceVersion,
        raw,
        issues: migration.issues,
        recoveryArchived,
        storageWarnings: Object.freeze(warnings),
      });
    }

    if (!migration.migrated && migration.issues.length === 0) {
      return Object.freeze({
        prefs: migration.prefs,
        status: "ok",
        readOnly: false,
        persisted: true,
        sourceVersion: migration.sourceVersion,
        raw,
        issues: migration.issues,
        recoveryArchived: false,
        storageWarnings: Object.freeze([]),
      });
    }

    const archive = await this.archiveSafely(raw);
    const recoveryArchived = archive.ok;
    if (!archive.ok && archive.warning !== undefined) {
      warnings.push(archive.warning);
    }
    let persisted = false;
    if (recoveryArchived) {
      try {
        await this.storage.write("preferences", stringifyPreferences(migration.prefs));
        persisted = true;
      } catch (error) {
        warnings.push(`偏好规范化写回失败，原始文本仍保留：${describeError(error)}`);
      }
    }
    return Object.freeze({
      prefs: migration.prefs,
      status: migration.migrated ? "migrated" : "recovered",
      readOnly: false,
      persisted,
      sourceVersion: migration.sourceVersion,
      raw,
      issues: migration.issues,
      recoveryArchived,
      storageWarnings: Object.freeze(warnings),
    });
  }
}
