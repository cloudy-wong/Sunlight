// Sunlight · P-37 · 自动化规则守卫与启动风暴（C-08 §2.3 / §8、附录边界表）
//
// 设计口径：
// - 校验是纯函数（`validateRule`），不抛错：一条坏规则只禁用该条，其余映射照跑；
// - 结构非法（键尾斜杠/前导斜杠/.. 越界/值非字符串/自套）直接不进规则表；
// - 模板不存在属 AU01，但保留在规则表里，由引擎在命中时按 P-35 的既有口径报 AU01
//   （P-35 单测 ② 依赖这一行为），日志按 `(folder,template)` 去重，不重复刷屏；
// - 启动风暴：`StormGuard` 在 create 到达时（不是排队执行时）打时间戳，1 秒内第 11 个起
//   一律 skipped，不排队补做（AU05）。
export const MAX_RULES = 64;
export const STORM_WINDOW_MS = 1000;
export const STORM_CREATE_LIMIT = 10;
export const LOOP_WINDOW_MS = 5000;

/** 规则校验结果；`kind` 供引擎决定「丢弃」还是「保留待运行时报 AU01」。 */
export interface RuleValidation {
  ok: boolean;
  code: "AU01" | "";
  reason: string;
  kind: "" | "structural" | "missing-template" | "self-nesting";
}

export interface RuleValidationContext {
  /** 模板是否存在于库内；不传则跳过存在性校验（纯函数/干跑场景）。 */
  templateExists?: (template: string) => boolean;
}

export function normalizeRulePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/{2,}/gu, "/");
}

/** 键必须是「无前导 /、无 ..、无反斜杠、以 / 结尾」的文件夹路径。 */
export function isSafeFolderKey(folder: string): boolean {
  if (folder.length === 0 || folder === "/" || folder.length > 128) {
    return false;
  }
  if (!folder.endsWith("/") || folder.startsWith("/") || folder.includes("\\")) {
    return false;
  }
  const segments = folder.slice(0, -1).split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function isSafeTemplatePath(template: string): boolean {
  if (template.length === 0 || template.length > 256 || template.startsWith("/")) {
    return false;
  }
  if (template.includes("\\")) {
    return false;
  }
  return template.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** 模板位于自身规则命中的文件夹内（自我递归），或规则想管理 Templates/ 本身。 */
export function isSelfNesting(folder: string, template: string): boolean {
  if (folder === "Templates/") {
    return true;
  }
  return template.startsWith(folder);
}

/**
 * `validateRule(folder, template): {ok, code}`（卡片接口契约）。
 * 只做本卡列出的五项：键尾斜杠、值类型、模板存在、路径越界、自套。
 */
export function validateRule(
  folder: unknown,
  template: unknown,
  ctx: RuleValidationContext = {},
): RuleValidation {
  if (typeof folder !== "string") {
    return { ok: false, code: "AU01", reason: "规则键不是字符串", kind: "structural" };
  }
  const normalizedFolder = normalizeRulePath(folder);
  if (!normalizedFolder.endsWith("/")) {
    return { ok: false, code: "AU01", reason: "键必须以 / 结尾", kind: "structural" };
  }
  if (!isSafeFolderKey(normalizedFolder)) {
    return {
      ok: false,
      code: "AU01",
      reason: "键必须无前导 /、无 ..、无反斜杠，且每段非空",
      kind: "structural",
    };
  }
  if (typeof template !== "string" || template.trim().length === 0) {
    return { ok: false, code: "AU01", reason: "模板路径不是非空字符串", kind: "structural" };
  }
  const normalizedTemplate = normalizeRulePath(template.trim());
  if (!isSafeTemplatePath(normalizedTemplate)) {
    return { ok: false, code: "AU01", reason: "模板路径越界或含非法段", kind: "structural" };
  }
  if (isSelfNesting(normalizedFolder, normalizedTemplate)) {
    return {
      ok: false,
      code: "AU01",
      reason: "模板位于自身规则命中的文件夹内（自套）或 Templates/ 不可作为目标",
      kind: "self-nesting",
    };
  }
  if (ctx.templateExists !== undefined && !ctx.templateExists(normalizedTemplate)) {
    return {
      ok: false,
      code: "AU01",
      reason: `模板不存在：${normalizedTemplate}`,
      kind: "missing-template",
    };
  }
  return { ok: true, code: "", reason: "", kind: "" };
}

/** 规则去重键：同一条坏规则在一次会话里只写 1 行日志（A1「各写 1 条」）。 */
export function ruleLogKey(folder: string, template: unknown): string {
  return `${normalizeRulePath(folder)}\u001f${typeof template === "string" ? normalizeRulePath(template) : String(template)}`;
}

/**
 * 坏规则的「观测前缀」：只用于把一次真实 create 归因到对应坏规则，从而产出 1 条 AU01。
 * - 键缺尾斜杠：`Journal` → `Journal/`；
 * - 越界键：`../escape/` → `escape/`（去掉 . 与 .. 段）；
 * - 其余合法键原样。
 * 这不是放宽规则生效条件：命中的坏规则仍然被禁用（writes=0），只报 AU01。
 */
export function diagnosticFolderPrefix(folder: string): string {
  const normalized = normalizeRulePath(folder);
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  return segments.length === 0 ? "" : `${segments.join("/")}/`;
}

/**
 * `A3` 判读：writes=1 → pass；writes=2 且 span<5000 且 dropped≥1 → pass（第二次已丢弃）；
 * 否则 AU03（`C-08` §3.5）。
 */
export function evaluateWriteWindow(
  writes: number,
  spanMs: number,
  dropped: number,
  windowMs: number = LOOP_WINDOW_MS,
): { ok: boolean; code: "AU03" | ""; verdict: "pass" | "fail" } {
  if (writes === 1) {
    return { ok: true, code: "", verdict: "pass" };
  }
  if (writes === 2 && spanMs < windowMs && dropped >= 1) {
    return { ok: true, code: "", verdict: "pass" };
  }
  if (writes >= 2 && dropped === 0) {
    return { ok: false, code: "AU03", verdict: "fail" };
  }
  return { ok: false, code: "AU03", verdict: "fail" };
}

/**
 * 启动风暴计数：create 到达即打点；窗口内第 11 个起返回 true（AU05）。
 * 只统计 create，不统计 rename；被跳过的也打点，窗口内后续 create 继续跳过。
 */
export class StormGuard {
  private stamps: number[] = [];

  observe(now: number): boolean {
    while (this.stamps.length > 0 && now - (this.stamps[0] ?? now) > STORM_WINDOW_MS) {
      this.stamps.shift();
    }
    this.stamps.push(now);
    return this.stamps.length > STORM_CREATE_LIMIT;
  }

  /** 窗口内已观察到的 create 数（证据用）。 */
  get size(): number {
    return this.stamps.length;
  }

  reset(): void {
    this.stamps = [];
  }
}

/** 错误码说明的一行状态栏文案。 */
export function codeStatusLine(code: string, detail: string): string {
  return code.length > 0 ? `${code} ${detail}` : detail;
}
