// Sunlight · P-35 · 自动化事件日志（C-08 §3.4 机检口径 / C-04 §1 信封字段）
//
// 逐行 JSON 追加到 `SUNLIGHT_EVENT_LOG` 指定的文件：
//   {name, mutationId, source, path, ts, dropped}
// P-36 的保存钩子与 P-37 的边界日志复用同一个写入器；`dropped`/`echo_dropped`
// 由消费方统计（P-35 只发写事件，恒为 0）。
//
// 日志文件是 QA 证据，不是插件状态：进程里没有 Node `fs`（移动端）时不写盘、不报错，
// 仍保留内存环形缓冲（`eventsSnapshot()`），插件功能不受影响。

export const EVENT_LOG_LIMIT = 2000;

export interface AutomationEventLine {
  name: string;
  mutationId: string;
  source: string;
  path: string;
  ts: string;
  dropped: number;
  echo_dropped?: number;
  template?: string;
  automation_id?: string;
  deduped?: number;
  writes?: number;
  code?: string;
  detail?: string;
}

export interface NodeFsLike {
  appendFileSync(path: string, data: string, encoding?: string): void;
}

const memory: AutomationEventLine[] = [];
let overridePath: string | null = null;
let warnedFsFailure = false;

function envLogPath(): string | null {
  if (typeof process === "undefined" || process.env === undefined) {
    return null;
  }
  const value = process.env["SUNLIGHT_EVENT_LOG"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** QA/测试用：显式指定日志路径（优先级高于环境变量）；传 null 清除。 */
export function setEventLogPath(path: string | null): void {
  overridePath = path;
}

/** 当前生效的日志路径；无 Node `fs` 时仍返回路径（由写盘处自行降级）。 */
export function eventLogPath(): string | null {
  return overridePath ?? envLogPath();
}

function nodeFs(): NodeFsLike | null {
  const globals = globalThis as unknown as {
    require?: (id: string) => unknown;
    process?: { getBuiltinModule?: (id: string) => unknown };
  };
  const getBuiltin = globals.process?.getBuiltinModule;
  if (typeof getBuiltin === "function") {
    try {
      return getBuiltin("fs") as NodeFsLike;
    } catch {
      return null;
    }
  }
  if (typeof globals.require === "function") {
    try {
      return globals.require("fs") as NodeFsLike;
    } catch {
      return null;
    }
  }
  return null;
}

/** 追加一行事件；返回是否成功落盘（内存缓冲总是追加）。 */
export function appendEvent(line: AutomationEventLine): boolean {
  memory.push(line);
  if (memory.length > EVENT_LOG_LIMIT) {
    memory.splice(0, memory.length - EVENT_LOG_LIMIT);
  }
  const path = eventLogPath();
  const fs = nodeFs();
  if (path === null || fs === null) {
    return false;
  }
  try {
    fs.appendFileSync(path, `${JSON.stringify(line)}\n`, "utf8");
    return true;
  } catch (error) {
    if (!warnedFsFailure) {
      warnedFsFailure = true;
      console.warn(`[sunlight] 事件日志写入失败（继续运行）：${String(error)}`);
    }
    return false;
  }
}

export function eventsSnapshot(): AutomationEventLine[] {
  return memory.map((line) => ({ ...line }));
}

export function resetEventLog(): void {
  memory.length = 0;
}
