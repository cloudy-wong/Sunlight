/**
 * P-11 / A5 / C-03 §1 · 撤销栈（容量 50，存 frontmatter 差量，不存全文）。
 * P-15 / A3 · 在同一份栈上补卡片要求的「800ms 合并窗口」与卡面接口的两处别名：
 * - `size` / `undoEntry()`：卡面接口契约写 `undoStack.undo()` 返回 `UndoEntry | undefined`、`undoStack.size:number`；
 *   P-11 已冻结的 `undo()`（返回 `UndoResult = {ok,reverted,reason}`）不能改——`tests/unit/undo-stack.spec.ts`
 *   的 P-11 段落是必须回归的既有断言。故 `undo()` 原样保留，另给 `undoEntry()`（卡片形态）与 `size`（=depth 别名），
 *   并在 `UndoResult.entry` 里回传被弹出的那条记录，两种口径都能拿到同一个 `UndoEntry`。
 * - 合并窗口 800ms（`UNDO_MERGE_WINDOW_MS`）：新条目的 (path, field) 集合与栈顶**完全一致**且
 *   `ts − 栈顶.ts ≤ 800` → 只改栈顶 `after`，`before` 保留最早值。边界表第 3 行：同一格 800ms 内
 *   todo→doing→done 合并成 1 条，一次 Ctrl+Z 回到 `todo`（而不是回到 doing）。
 *
 * 每次 `batchWrite` 只入栈 1 条记录（即使它内部切成 3 批 300 行），所以 `undo()` 一次就把整次批量写全部回退；
 * `depth` 上限默认 50（C-03 `tasks.undoDepth` 同值），溢出丢最早的整批。
 *
 * 差量形态：`{path, before: fm 差量对象, after: fm 差量对象}`，
 * `before`/`after` 只含本次 patch 改到的键（被否方案：存整篇全文，300 行 × 2KB = 600KB/批）。
 */
export interface UndoItem {
  path: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/** 谁改的：单元格就地编辑 / 批量写（甘特回滚与看板共用同一栈，靠它区分）。 */
export type UndoSource = "cell" | "batch";

export interface UndoEntry {
  /** 通常是一次 batchWrite 的基 mutationId（撤销写回时复用它发信封）。 */
  id: string;
  at: number;
  items: UndoItem[];
  source: UndoSource;
}

export type UndoApply = (item: UndoItem, entry: UndoEntry) => Promise<void> | void;

export interface UndoStackOptions {
  capacity?: number;
  /** 800ms 合并窗口；≤0 关闭合并（P-11 段落不传，默认开启但键集不同故不合并）。 */
  mergeWindowMs?: number;
  apply?: UndoApply;
  now?: () => number;
}

export interface UndoPushInput {
  id: string;
  at?: number;
  items: UndoItem[];
  source?: UndoSource;
  /** 显式关闭本次合并（调用方明确要求「每次一手」时用）。 */
  merge?: boolean;
}

export interface UndoPushResult {
  ok: boolean;
  depth: number;
  /** 本次入栈挤掉的旧记录数（溢出时才 >0）。 */
  dropped: number;
  /** 本次是否并进了栈顶（800ms 窗口内同 (path, field)）。 */
  merged: boolean;
}

export type UndoFailureReason = "empty" | "apply-failed";

export interface UndoResult {
  ok: boolean;
  reverted: number;
  reason?: UndoFailureReason;
  /** 被弹出的记录（成功/写回失败都有；空栈为 undefined）。 */
  entry?: UndoEntry;
}

export const DEFAULT_UNDO_CAPACITY = 50 as const;
/** 卡片「同字段 800ms 内合并为 1 条」。 */
export const UNDO_MERGE_WINDOW_MS = 800 as const;

/** `(path, field)` 集合签名：排序后拼接，用于「与栈顶完全一致」的判定。 */
function fieldSignature(items: readonly UndoItem[]): string {
  const keys: string[] = [];
  for (const item of items) {
    const fields = new Set<string>([...Object.keys(item.before), ...Object.keys(item.after)]);
    for (const field of fields) {
      keys.push(`${item.path}\u0000${field}`);
    }
  }
  return keys.sort().join("\u0001");
}

function cloneItem(item: UndoItem): UndoItem {
  return { path: item.path, before: { ...item.before }, after: { ...item.after } };
}

/** 只改栈顶 after（保留最早 before），见卡片「合并窗口 800ms」。 */
function mergeInto(top: UndoEntry, items: readonly UndoItem[]): void {
  const byPath = new Map<string, UndoItem>();
  for (const item of top.items) {
    byPath.set(item.path, item);
  }
  for (const item of items) {
    const target = byPath.get(item.path);
    if (target === undefined) {
      continue;
    }
    for (const [field, value] of Object.entries(item.after)) {
      target.after[field] = value;
    }
    for (const [field, value] of Object.entries(item.before)) {
      if (!(field in target.before)) {
        target.before[field] = value;
      }
    }
  }
}

export class UndoStack {
  private readonly stack: UndoEntry[] = [];
  private readonly maxDepth: number;
  private readonly mergeWindowMs: number;
  private readonly apply: UndoApply | undefined;
  private readonly now: () => number;
  private mergeCount = 0;

  constructor(options: UndoStackOptions = {}) {
    this.maxDepth = Math.max(1, Math.floor(options.capacity ?? DEFAULT_UNDO_CAPACITY));
    this.mergeWindowMs = options.mergeWindowMs ?? UNDO_MERGE_WINDOW_MS;
    this.apply = options.apply;
    this.now = options.now ?? (() => Date.now());
  }

  get depth(): number {
    return this.stack.length;
  }

  /** 卡片接口契约的 `undoStack.size:number`（= depth，环形缓冲当前长度）。 */
  get size(): number {
    return this.stack.length;
  }

  get capacity(): number {
    return this.maxDepth;
  }

  /** 800ms 窗口内被合并进栈顶的次数（A3 证据用）。 */
  get mergedCount(): number {
    return this.mergeCount;
  }

  /** 只读快照（证据用）。 */
  entries(): readonly UndoEntry[] {
    return [...this.stack];
  }

  push(input: UndoPushInput): UndoPushResult {
    if (input.items.length === 0) {
      return { ok: true, depth: this.stack.length, dropped: 0, merged: false };
    }
    const at = input.at ?? this.now();
    const source = input.source ?? "batch";
    const items = input.items.map(cloneItem);
    const top = this.stack[this.stack.length - 1];
    if (
      input.merge !== false &&
      this.mergeWindowMs > 0 &&
      top !== undefined &&
      at >= top.at &&
      at - top.at <= this.mergeWindowMs &&
      fieldSignature(top.items) === fieldSignature(items)
    ) {
      mergeInto(top, items);
      top.at = at;
      top.source = source;
      this.mergeCount += 1;
      return { ok: true, depth: this.stack.length, dropped: 0, merged: true };
    }
    this.stack.push({ id: input.id, at, items, source });
    let dropped = 0;
    while (this.stack.length > this.maxDepth) {
      this.stack.shift();
      dropped += 1;
    }
    return { ok: true, depth: this.stack.length, dropped, merged: false };
  }

  /** 回退最近一条整批记录；空栈返回 `{ok:false,reason:"empty"}`，不抛异常。 */
  async undo(): Promise<UndoResult> {
    const entry = this.stack.pop();
    if (entry === undefined) {
      return { ok: false, reverted: 0, reason: "empty" };
    }
    if (this.apply === undefined) {
      this.stack.push(entry);
      return { ok: false, reverted: 0, reason: "apply-failed", entry };
    }
    let reverted = 0;
    for (const item of entry.items) {
      try {
        await this.apply(item, entry);
        reverted += 1;
      } catch {
        // 已回退的保持已回退，不回滚撤销本身；记录失败原因。
        return { ok: false, reverted, reason: "apply-failed", entry };
      }
    }
    return { ok: true, reverted, entry };
  }

  /** 卡片接口契约形态：`undo()` 一次并返回被撤销的 `UndoEntry`（空栈/失败 → `undefined`）。 */
  async undoEntry(): Promise<UndoEntry | undefined> {
    const result = await this.undo();
    return result.ok ? result.entry : undefined;
  }

  clear(): void {
    this.stack.length = 0;
  }
}
