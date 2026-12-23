/**
 * T12 · 偏好存储抽象。
 *
 * `preferences` 存放当前偏好 JSON，`recovery` 存放最近一次被替换/损坏的原始文本。
 * 两个 key 与任务笔记无关；实际接入 Obsidian 时由调用方提供 `Vault.adapter` 适配器。
 */
export type PreferenceStorageKey = "preferences" | "recovery";

export interface PreferenceStorage {
  read(key: PreferenceStorageKey): Promise<string | null>;
  write(key: PreferenceStorageKey, value: string): Promise<void>;
  remove(key: PreferenceStorageKey): Promise<void>;
}

/** 由 `Vault#configDir` 派生偏好文件路径（不同用户的配置目录未必是 `.obsidian`）。 */
export function preferenceFilePaths(configDir: string): { preferences: string; recovery: string } {
  const base = `${configDir}/plugins/sunlight`;
  return {
    preferences: `${base}/preferences.json`,
    recovery: `${base}/preferences.recovery.txt`,
  };
}

/** `Vault.adapter` 满足该结构；测试可为任意文件系统/内存实现。 */
export interface PreferenceFileAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export interface PreferenceFileStorageOptions {
  /** 必须来自 `Vault#configDir`；缺省路径按它派生。 */
  readonly configDir?: string;
  readonly preferencesPath?: string;
  readonly recoveryPath?: string;
}

export function createFilePreferenceStorage(
  adapter: PreferenceFileAdapter,
  options: PreferenceFileStorageOptions = {},
): PreferenceStorage {
  const defaults = preferenceFilePaths(options.configDir ?? "");
  const paths: Record<PreferenceStorageKey, string> = {
    preferences: options.preferencesPath ?? defaults.preferences,
    recovery: options.recoveryPath ?? defaults.recovery,
  };
  return {
    async read(key) {
      const path = paths[key];
      return (await adapter.exists(path)) ? adapter.read(path) : null;
    },
    async write(key, value) {
      await adapter.write(paths[key], value);
    },
    async remove(key) {
      const path = paths[key];
      if (await adapter.exists(path)) {
        await adapter.remove(path);
      }
    },
  };
}

export type MemoryPreferenceStorage = PreferenceStorage & {
  snapshot(): Record<PreferenceStorageKey, string | null>;
};

/** 纯内存存储，供单元测试与只读演示使用；不接触任何文件。 */
export function createMemoryPreferenceStorage(
  initial: Partial<Record<PreferenceStorageKey, string | null>> = {},
): MemoryPreferenceStorage {
  const data: Record<PreferenceStorageKey, string | null> = {
    preferences: initial.preferences ?? null,
    recovery: initial.recovery ?? null,
  };
  return {
    async read(key) {
      return data[key];
    },
    async write(key, value) {
      data[key] = value;
    },
    async remove(key) {
      data[key] = null;
    },
    snapshot() {
      return { preferences: data.preferences, recovery: data.recovery };
    },
  };
}
