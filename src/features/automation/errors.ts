// Sunlight · P-37 · 自动化错误码、优先级与证据日志（C-08 §8 / 附录边界表）
//
// 错误码优先级（附录「算法」）：`AU02 > AU03 > AU01 > AU04 > AU05`。
// `classify(err, ctx)` 永远返回首个命中的码；调用方据此决定「禁用该条 / 不写 / 只警告 / 跳过」。
//
// 日志行固定 `{ts, code, path, template, detail}`（卡片「接口契约」），既写状态栏
// （`AutomationStats.lastStatusLine`，见 folder-templates.ts），也写 `QA/P-37/*.log`：
// 进程里没有 Node `fs`（移动端）时不写盘、不报错，仍保留内存环形缓冲（供 CDP 探针读取）。
export type AutomationCode = "AU01" | "AU02" | "AU03" | "AU04" | "AU05" | "AU06";

/** 附录算法给出的优先级；AU06 是保存钩子的独立分支，不参与本次排序。 */
export const CODE_PRIORITY = ["AU02", "AU03", "AU01", "AU04", "AU05"] as const;
export type ClassifiableCode = (typeof CODE_PRIORITY)[number];

export interface AutomationErrorDef {
  code: AutomationCode;
  condition: string;
  behavior: string;
  /** 数值越小越优先；AU06 不在 §8 的五码排序里。 */
  priority: number;
}

/** `C-08` §8 的逐码映射表（guards / 单测 / 证据共用同一份）。 */
export const ERROR_TABLE: Readonly<Record<AutomationCode, AutomationErrorDef>> = {
  AU01: {
    code: "AU01",
    condition: "folderTemplates 键不以 / 结尾、值为非字符串、模板不存在、路径越界或自套",
    behavior: "该条禁用并报错，其余映射照常，不整表禁用",
    priority: 3,
  },
  AU02: {
    code: "AU02",
    condition: "目标是只读库/无写权限（EACCES/EPERM/EROFS）",
    behavior: "不写、不重试，计 denied，每次会话最多提示一次；与 AU01 同时命中时只报 AU02",
    priority: 1,
  },
  AU03: {
    code: "AU03",
    condition: "5 秒内同 automation_id 出现第 2 次实际写且未被 loop-guard 丢弃",
    behavior: "立即停写并回滚第二次的 frontmatter 变更（保留第一次）",
    priority: 2,
  },
  AU04: {
    code: "AU04",
    condition: "模板内含未识别占位（{{oura}} 等）",
    behavior: "保留原文不替换并记 warning，不失败",
    priority: 4,
  },
  AU05: {
    code: "AU05",
    condition: "1 秒内 create > 10（启动风暴）",
    behavior: "只处理前 10 个，其余 skipped，不排队补做",
    priority: 5,
  },
  AU06: {
    code: "AU06",
    condition: "last-updated 写入导致 60 秒内二次 modify",
    behavior: "跳过本次 last-updated 写，计 suppressed",
    priority: 6,
  },
};

/** 供纯函数/单测使用的上下文；调用方只需给出「已知命中的条件」。 */
export interface ErrorContext {
  /** 目标文件/库只读（AU02）。 */
  readOnly?: boolean;
  /** 5 秒窗口内第 2 次实际写且未被丢弃（AU03）。 */
  secondWrite?: boolean;
  /** 规则本身非法（AU01）。 */
  ruleInvalid?: boolean;
  /** 模板含未识别占位（AU04）。 */
  unknownPlaceholder?: boolean;
  /** 1 秒内第 11 个 create（AU05）。 */
  stormOverflow?: boolean;
}

const PERMISSION_RE = /EACCES|EPERM|EROFS|read-?only|permission denied|权限/iu;

/** 只读/权限类错误的唯一判定点（AU02）；ENOSPC 不在此列。 */
export function isPermissionError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^(EACCES|EPERM|EROFS)$/u.test(code)) {
    return true;
  }
  return PERMISSION_RE.test(text);
}

function contextHits(error: unknown, ctx: ErrorContext): Record<ClassifiableCode, boolean> {
  return {
    AU02: ctx.readOnly === true || isPermissionError(error),
    AU03: ctx.secondWrite === true,
    AU01: ctx.ruleInvalid === true,
    AU04: ctx.unknownPlaceholder === true,
    AU05: ctx.stormOverflow === true,
  };
}

/**
 * 按 `AU02 > AU03 > AU01 > AU04 > AU05` 返回首个命中码；无一命中返回 `""`。
 * 例：只读库与模板缺失同时命中 → AU02（只报一条，不做两次尝试）。
 */
export function classify(error: unknown = undefined, ctx: ErrorContext = {}): ClassifiableCode | "" {
  const hits = contextHits(error, ctx);
  for (const code of CODE_PRIORITY) {
    if (hits[code]) {
      return code;
    }
  }
  return "";
}

// ---------------------------------------------------------------- 证据日志

/** 卡片「接口契约」的日志行：`{ts, code, path, template, detail}`。 */
export interface AutomationLogLine {
  ts: string;
  code: string;
  path: string;
  template: string;
  detail: string;
}

export const CODE_LOG_LIMIT = 2000;

export interface NodeFsLike {
  appendFileSync(path: string, data: string, encoding?: string): void;
}

const memory: AutomationLogLine[] = [];
let overridePath: string | null = null;
let warnedFsFailure = false;

function envLogPath(): string | null {
  if (typeof process === "undefined" || process.env === undefined) {
    return null;
  }
  const value = process.env["SUNLIGHT_CODE_LOG"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** QA/测试用：显式指定日志路径（优先级高于环境变量）；传 null 清除。 */
export function setCodeLogPath(path: string | null): void {
  overridePath = path;
}

export function codeLogPath(): string | null {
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

/** 追加一行错误码日志；返回是否落盘（内存缓冲总是追加）。 */
export function appendCodeLog(line: AutomationLogLine): boolean {
  memory.push(line);
  if (memory.length > CODE_LOG_LIMIT) {
    memory.splice(0, memory.length - CODE_LOG_LIMIT);
  }
  const path = codeLogPath();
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
      console.warn(`[sunlight] 错误码日志写入失败（继续运行）：${String(error)}`);
    }
    return false;
  }
}

export function codeLogSnapshot(): AutomationLogLine[] {
  return memory.map((line) => ({ ...line }));
}

export function resetCodeLog(): void {
  memory.length = 0;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}
