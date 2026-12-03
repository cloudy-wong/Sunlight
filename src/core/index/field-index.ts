/**
 * 字段倒排（P-10 / C-01 §2）。
 *
 * 结构：`field → 值序列化键 → path 集合`（三层，卡片「算法与数据流」）。
 * 序列化：`` `${typeof value}:${String(value).toLowerCase()}` ``；多值属性（数组）逐个元素展开，
 * 同一个 path 对同一个键只保留 1 次（`tags: "x"` 与 `tags: [x]` 归一为同一个键，命中数=1）。
 *
 * 查询侧 `get(field, value)` 额外做「跨类型同串」回退：`get("rating", "9")` 与 `get("rating", 9)`
 * 命中同一集合（A2），但主键仍是带 `typeof` 前缀的序列化键，不会把 `9`(number) 与 `"9"`(string)
 * 在存储层混成一个键（失败模式②：查询结果与线性扫描不一致）。
 */

/** 空集合常量：调用方只读，避免每次查询分配。 */
const EMPTY: ReadonlySet<string> = new Set<string>();

/** 卡片口径：`typeof(value):String(value).toLowerCase()`。对象值用 JSON 文本，避免 `[object Object]` 撞键。 */
export function serializeValue(value: unknown): string {
  const text = value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
  return `${typeof value}:${text.toLowerCase()}`;
}

/** 跨类型回退键：只用于 `get()` 的查找，不参与存储。 */
function alternateKeys(value: unknown): string[] {
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    const keys: string[] = [];
    if (/^-?\d+(?:\.\d+)?$/.test(lower)) {
      keys.push(`number:${lower}`);
    }
    if (lower === "true" || lower === "false") {
      keys.push(`boolean:${lower}`);
    }
    return keys;
  }
  if (typeof value === "number") {
    return [`string:${String(value).toLowerCase()}`];
  }
  if (typeof value === "boolean") {
    return [`string:${String(value).toLowerCase()}`];
  }
  return [];
}

/** 多值属性逐个展开；`undefined` 视为字段缺失，不进倒排。 */
function expandValues(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      out.push(...expandValues(item));
    }
    return out;
  }
  return [value];
}

export interface FieldIndexEntry {
  readonly field: string;
  readonly key: string;
}

/**
 * 双层 Map 倒排。一个 `path` 的字段键可被整体移除（增量重建只重算变更文件）。
 */
export class FieldIndex {
  private readonly byField = new Map<string, Map<string, Set<string>>>();
  private readonly keysByPath = new Map<string, Array<readonly [string, string]>>();

  /** 为一个文件登记全部字段值（数组逐元素展开）。重复登记同一 path 会先移除旧键。 */
  add(path: string, fields: Record<string, unknown>): void {
    if (this.keysByPath.has(path)) {
      this.remove(path);
    }
    const keys: Array<readonly [string, string]> = [];
    for (const [field, raw] of Object.entries(fields)) {
      for (const value of expandValues(raw)) {
        const key = serializeValue(value);
        let byKey = this.byField.get(field);
        if (byKey === undefined) {
          byKey = new Map<string, Set<string>>();
          this.byField.set(field, byKey);
        }
        let paths = byKey.get(key);
        if (paths === undefined) {
          paths = new Set<string>();
          byKey.set(key, paths);
        }
        paths.add(path);
        keys.push([field, key] as const);
      }
    }
    this.keysByPath.set(path, keys);
  }

  /** 移除一个文件的全部字段键；空桶回收，避免长会话内存只增不减。 */
  remove(path: string): void {
    const keys = this.keysByPath.get(path);
    if (keys === undefined) {
      return;
    }
    for (const [field, key] of keys) {
      const byKey = this.byField.get(field);
      const paths = byKey?.get(key);
      if (byKey === undefined || paths === undefined) {
        continue;
      }
      paths.delete(path);
      if (paths.size === 0) {
        byKey.delete(key);
      }
      if (byKey.size === 0) {
        this.byField.delete(field);
      }
    }
    this.keysByPath.delete(path);
  }

  clear(): void {
    this.byField.clear();
    this.keysByPath.clear();
  }

  /**
   * 只读命中集。找不到返回空集（不是 `undefined`，调用方可直接 `.size`）。
   * 值为字符串/数字/布尔时做一次跨类型同串回退（A2）。
   */
  get(field: string, value: unknown): ReadonlySet<string> {
    const byKey = this.byField.get(field);
    if (byKey === undefined) {
      return EMPTY;
    }
    const primary = byKey.get(serializeValue(value));
    const alternates = alternateKeys(value);
    if (alternates.length === 0) {
      return primary ?? EMPTY;
    }
    const merged = new Set<string>(primary ?? []);
    for (const key of alternates) {
      const extra = byKey.get(key);
      if (extra !== undefined) {
        for (const path of extra) {
          merged.add(path);
        }
      }
    }
    return merged;
  }

  has(field: string, value: unknown): boolean {
    return this.get(field, value).size > 0;
  }

  /** 字段 → 值键的只读视图（诊断/证据用）。 */
  keysOf(field: string): ReadonlyMap<string, ReadonlySet<string>> | undefined {
    return this.byField.get(field);
  }

  fieldNames(): string[] {
    return [...this.byField.keys()].sort();
  }

  /** 有倒排条目的 path 数（坏 frontmatter 不进倒排，故可能 < 索引文件数）。 */
  pathCount(): number {
    return this.keysByPath.size;
  }

  /** 单测/证据用：列出某个 path 登记的所有 [field, key]。 */
  entriesOf(path: string): FieldIndexEntry[] {
    return (this.keysByPath.get(path) ?? []).map(([field, key]) => ({ field, key }));
  }
}
