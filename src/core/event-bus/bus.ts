/**
 * P-11 / C-04 §1–§3 · 事件总线（信封校验 + 5 秒同 id / 次级回声丢弃 + 同步派发）。
 *
 * 事件只有三名：`sunlight:write` / `sunlight:index-updated` / `sunlight:settings-changed`（C-04 §1）。
 * 信封固定 `{name,mutationId,source,paths,ts}`：
 * - `mutationId`：`m-hex8-hex8`（或同批派生 `#i`），非法 → EV02 丢弃并计数；
 * - `source`：`<feature>.<part>` 小写形式，≤40 字符；
 * - `paths`：库内相对路径、`/` 分隔、≤200 项，含盘符/`..`/反斜杠 → EV03 整批拒绝；
 * - `ts`：ISO-8601 带偏移、毫秒精度；缺省由总线补。
 *
 * 派发顺序：先过 loop-guard（同 id → loop-guard；同 source+path → echo-guard），再进历史并同步回调订阅者。
 * `batchWrite` 自己的事件带 `{authorized:true}`（写已在 mutation 层放行），不重复过守卫。
 */
import { MUTATION_ID_RE } from "../mutation/mutation-id";
import { LoopGuard } from "./loop-guard";

export type SunlightEventName =
  | "sunlight:write"
  | "sunlight:index-updated"
  | "sunlight:settings-changed";

export const SUNLIGHT_EVENT_NAMES: readonly SunlightEventName[] = [
  "sunlight:write",
  "sunlight:index-updated",
  "sunlight:settings-changed",
];

export const EVENT_PATH_LIMIT = 200 as const;
export const EVENT_SOURCE_LIMIT = 40 as const;
export const EVENT_HISTORY_LIMIT = 1000 as const;

export interface SunlightEvent {
  name: SunlightEventName;
  mutationId: string;
  source: string;
  paths: string[];
  ts: string;
}

export interface SunlightEventInput {
  mutationId: string;
  source: string;
  paths?: string[];
  ts?: string;
}

export interface EmitOptions {
  /** mutation 层已放行的事件（batchWrite 自己发的 `sunlight:write`）。 */
  authorized?: boolean;
}

export type EmitDropReason = "loop-guard" | "echo-guard" | "invalid-envelope";
export type EmitErrorCode = "EV01" | "EV02" | "EV03";

export interface EmitReceipt {
  delivered: boolean;
  dropped?: true;
  reason?: EmitDropReason;
  code?: EmitErrorCode;
}

export type EventHandler = (event: SunlightEvent) => void;

export function isSunlightEventName(name: string): name is SunlightEventName {
  return (SUNLIGHT_EVENT_NAMES as readonly string[]).includes(name);
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;
const SOURCE_RE = /^[a-z][a-z0-9._-]*$/;

/** ISO-8601 带偏移、毫秒精度（C-04 §1）。 */
export function toIsoTimestamp(ms: number = Date.now()): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string =>
    String(Math.trunc(Math.abs(value))).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offset = `${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}${offset}`
  );
}

function invalidPaths(paths: unknown): boolean {
  if (!Array.isArray(paths) || paths.length > EVENT_PATH_LIMIT) {
    return true;
  }
  return paths.some((path) => {
    if (typeof path !== "string" || path.length === 0) {
      return true;
    }
    if (/^[A-Za-z]:/.test(path) || path.startsWith("/") || path.includes("\\")) {
      return true;
    }
    return path.split("/").some((segment) => segment === "..");
  });
}

export interface EventBusOptions {
  guard?: LoopGuard;
  now?: () => number;
  historyLimit?: number;
}

export class EventBus {
  readonly guard: LoopGuard;
  private readonly now: () => number;
  private readonly handlers = new Map<SunlightEventName, Set<EventHandler>>();
  private readonly history: SunlightEvent[] = [];
  private readonly historyLimit: number;
  private invalidCount = 0;
  private deliveredCount = 0;

  constructor(options: EventBusOptions = {}) {
    this.guard = options.guard ?? new LoopGuard();
    this.now = options.now ?? (() => Date.now());
    this.historyLimit = options.historyLimit ?? EVENT_HISTORY_LIMIT;
  }

  /** A2 的 droppedCount：同 id 窗口丢弃数。 */
  get droppedCount(): number {
    return this.guard.droppedCount;
  }

  get echoDroppedCount(): number {
    return this.guard.echoDroppedCount;
  }

  get delivered(): number {
    return this.deliveredCount;
  }

  get invalid(): number {
    return this.invalidCount;
  }

  get events(): readonly SunlightEvent[] {
    return this.history;
  }

  subscribe(name: SunlightEventName, handler: EventHandler): () => void {
    let set = this.handlers.get(name);
    if (set === undefined) {
      set = new Set<EventHandler>();
      this.handlers.set(name, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  /** C-02：视图卸载时清空全部订阅，防泄漏回调继续写库。 */
  dispose(): void {
    this.handlers.clear();
  }

  emit(name: SunlightEventName, input: SunlightEventInput, options: EmitOptions = {}): EmitReceipt {
    if (!isSunlightEventName(name)) {
      const error = new Error(`EV01: 非法事件名 ${String(name)}（合法值：${SUNLIGHT_EVENT_NAMES.join(" / ")}）`);
      (error as Error & { code?: string }).code = "EV01";
      throw error;
    }
    const built = this.build(name, input);
    if ("error" in built) {
      this.invalidCount += 1;
      return { delivered: false, dropped: true, reason: "invalid-envelope", code: built.error };
    }
    const event = built.event;
    if (options.authorized !== true) {
      if (this.guard.shouldDrop(event.mutationId, this.now())) {
        return { delivered: false, dropped: true, reason: "loop-guard" };
      }
      if (event.paths.length > 0 && this.guard.shouldDropEcho(event.source, event.paths, this.now())) {
        return { delivered: false, dropped: true, reason: "echo-guard" };
      }
    }
    this.history.push(event);
    if (this.history.length > this.historyLimit) {
      this.history.shift();
    }
    this.deliveredCount += 1;
    const set = this.handlers.get(name);
    if (set !== undefined) {
      for (const handler of [...set]) {
        handler(event);
      }
    }
    return { delivered: true };
  }

  private build(
    name: SunlightEventName,
    input: SunlightEventInput,
  ): { event: SunlightEvent } | { error: EmitErrorCode } {
    if (typeof input.mutationId !== "string" || !MUTATION_ID_RE.test(input.mutationId)) {
      return { error: "EV02" };
    }
    if (
      typeof input.source !== "string" ||
      input.source.length === 0 ||
      input.source.length > EVENT_SOURCE_LIMIT ||
      !SOURCE_RE.test(input.source)
    ) {
      return { error: "EV02" };
    }
    if (input.paths !== undefined && invalidPaths(input.paths)) {
      return { error: "EV03" };
    }
    const ts = input.ts ?? toIsoTimestamp(this.now());
    if (!ISO_WITH_OFFSET.test(ts)) {
      return { error: "EV02" };
    }
    return {
      event: {
        name,
        mutationId: input.mutationId,
        source: input.source,
        paths: [...(input.paths ?? [])],
        ts,
      },
    };
  }
}
