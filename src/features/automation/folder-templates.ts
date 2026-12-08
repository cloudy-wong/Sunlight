// Sunlight · P-35 · 文件夹级模板触发（C-08 §2 触发时机 / §3 幂等键 / §6 DryRunReport）
//
// 触发链：`vault.on("create"|"rename")` → 过滤 `.md` 与自套路径 → 规则表二分最长前缀（O(log R)）
// → 算 `automation_id` 查 `lastApplied` → 命中且 <24 小时丢弃 → `cachedRead` 模板 → 单遍替换（O(T)）
// → `vault.process` 原子写 1 次 → 写 `lastApplied`（LRU 500）与事件。
//
// 平台约束：只用 `vault.on` / `vault.cachedRead` / `vault.process`，不碰 Node `fs`、不用 chokidar，
// `isDesktopOnly=false` 下移动端同样可跑（事件日志的 fs 写入在 events.ts 里做可缺省降级）。
import type { App, EventRef } from "obsidian";
import { toIsoTimestamp } from "../../core/event-bus/bus";
import { nextMutationId } from "../../core/mutation/mutation-id";
import { t } from "../../core/i18n/index";
import {
  dedupeState,
  makeAutomationId,
  recordApplied,
  type DedupeState,
  type LastApplied,
} from "./apply-log";
import { appendEvent, eventsSnapshot, type AutomationEventLine } from "./events";
import {
  appendCodeLog,
  classify,
  codeLogSnapshot,
  describeError,
  isPermissionError,
  type AutomationLogLine,
} from "./errors";
import {
  StormGuard,
  diagnosticFolderPrefix,
  ruleLogKey,
  validateRule,
  type RuleValidationContext,
} from "./guards";

export const AUTOMATION_SOURCE = "feature.automation";
export const FOLDER_TEMPLATE_EVENT = "sunlight:folder-template-applied";
export const FOLDER_TEMPLATE_SKIP_EVENT = "sunlight:folder-template-skipped";

const TEMPLATE_ROOT = "Templates/";
const DATE_NAME_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------- 类型

export interface AutomationSettingsLike {
  folderTemplates: Record<string, string>;
  lastApplied?: LastApplied;
  formatOnSave?: boolean;
  updateLastModified?: boolean;
}

export type AutomationTrigger = "create" | "rename";

export interface DryRunAction {
  kind: "apply-template" | "format" | "last-updated" | "skip";
  would_write: boolean;
}

/** C-08 §5：键固定为 `mode/trigger/path/template/automation_id/actions/writes/deduped`。 */
export interface DryRunReport {
  mode: "dry-run" | "apply";
  trigger: AutomationTrigger;
  path: string;
  template: string;
  automation_id: string;
  actions: DryRunAction[];
  writes: number;
  deduped: number;
}

export interface FileLike {
  path: string;
}

/** 只声明本卡用到的 Vault 面；单测用内存假库实现同一形状。 */
export interface VaultLike {
  cachedRead(file: FileLike): Promise<string>;
  process(file: FileLike, fn: (data: string) => string): Promise<string>;
  getAbstractFileByPath(path: string): FileLike | null;
  /**
   * 可选：平台适配层若能在写前判定只读，就提前报 AU02（不尝试写）。
   * 真实 Obsidian 的 Vault 没有此方法，A2 的真实只读由 `vault.process` 抛 EACCES 触发。
   */
  isReadOnly?(path: string): boolean;
}

export interface AutomationClock {
  now(): number;
  today(): string;
  iso(ms?: number): string;
}

export function localDateString(ms: number = Date.now()): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const systemClock: AutomationClock = {
  now: () => Date.now(),
  today: () => localDateString(),
  iso: (ms?: number) => toIsoTimestamp(ms ?? Date.now()),
};

export interface TemplateRule {
  folder: string;
  template: string;
}

export interface InvalidRule {
  folder: string;
  template: unknown;
  code: "AU01";
  reason: string;
  /** `structural`/`self-nesting` 不进规则表；`missing-template` 保留到命中时按 P-35 口径报 AU01。 */
  kind: "structural" | "missing-template" | "self-nesting";
}

export interface RuleTable {
  /** 规则按文件夹路径长度降序（同长按字典序），供展示与最长前缀回退。 */
  rules: TemplateRule[];
  /** 二分查找用的字典序升序文件夹列表。 */
  folders: string[];
  byFolder: Map<string, TemplateRule>;
  invalid: InvalidRule[];
  templates: Set<string>;
  templateBasenames: Set<string>;
}

export interface AutomationStats {
  writes: number;
  deduped: number;
  skipped: number;
  denied: number;
  warnings: number;
  errors: number;
  notices: number;
  codes: Record<string, number>;
  applied: Array<{
    trigger: string;
    path: string;
    template: string;
    automation_id: string;
    writes: number;
    deduped: number;
    ts: string;
  }>;
  lastStatusLine: string;
}

export interface ApplyOutcome {
  trigger: AutomationTrigger | "skip";
  path: string;
  template: string;
  automation_id: string;
  writes: number;
  deduped: number;
  actions: DryRunAction[];
  code?: string;
  warnings: string[];
  statusLine: string;
  changed: boolean;
}

export interface FolderTemplateEngineDeps {
  vault: VaultLike;
  settings: () => AutomationSettingsLike;
  save: () => Promise<void>;
  cal?: AutomationClock;
  emit?: (line: AutomationEventLine) => void;
  onStatus?: (line: string) => void;
  /**
   * B4：`{{weather}}` 的真实取值（可选异步）。只在模板确实含该占位时调用；
   * 未注入 / 抛错 / 返回空串都按空串渲染，不阻断模板套用、不改 AU 错误码语义。
   */
  weather?: () => Promise<string>;
}

export interface FolderTemplateEngine {
  /**
   * `arrivedAt` 是 create/rename 事件到达时刻（启动风暴按到达时刻算，不按排队执行时刻）。
   * 不传时取本函数同步调用时刻（单测直接连调 apply 也是同一口径）。
   */
  apply(
    trigger: AutomationTrigger,
    path: string,
    oldPath?: string,
    file?: FileLike,
    arrivedAt?: number,
  ): Promise<ApplyOutcome>;
  rebuild(): void;
  rules(): RuleTable;
  snapshot(): AutomationStats;
  recordFailure(error: unknown): void;
  flush(): Promise<void>;
}

// ---------------------------------------------------------------- 规则表

function normalizeFolderPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * 规则表：坏条目单独进 `invalid`（AU01），其余照常生效，不整表禁用。
 * `missing-template` 仍留在 `rules` 里，命中时由引擎报 AU01（P-35 口径）；
 * 结构非法与自套规则直接不进表——自套会被最长前缀匹配到，跳过才不会再递归。
 */
export function buildRuleTable(
  folderTemplates: Record<string, unknown>,
  ctx: RuleValidationContext = {},
): RuleTable {
  const rules: TemplateRule[] = [];
  const invalid: InvalidRule[] = [];
  const byFolder = new Map<string, TemplateRule>();
  const templates = new Set<string>();
  const templateBasenames = new Set<string>();
  let count = 0;

  for (const [rawFolder, rawTemplate] of Object.entries(folderTemplates)) {
    const folder = normalizeFolderPath(rawFolder);
    if (count >= 64) {
      invalid.push({
        folder,
        template: rawTemplate,
        code: "AU01",
        reason: "规则数超过 64 条上限",
        kind: "structural",
      });
      continue;
    }
    const verdict = validateRule(rawFolder, rawTemplate, ctx);
    if (!verdict.ok) {
      invalid.push({
        folder,
        template: rawTemplate,
        code: "AU01",
        reason: verdict.reason,
        kind: verdict.kind === "" ? "structural" : verdict.kind,
      });
      if (verdict.kind !== "missing-template") {
        continue;
      }
    }
    const template = normalizeFolderPath(String(rawTemplate).trim());
    const rule: TemplateRule = { folder, template };
    rules.push(rule);
    byFolder.set(folder, rule);
    templates.add(template);
    const basename = template.split("/").pop();
    if (basename !== undefined) {
      templateBasenames.add(basename);
    }
    count += 1;
  }

  rules.sort((left, right) => right.folder.length - left.folder.length || left.folder.localeCompare(right.folder));
  const folders = [...byFolder.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { rules, folders, byFolder, invalid, templates, templateBasenames };
}

/**
 * 最长前缀匹配：二分插入点（O(log R)）+ 向后回溯（被匹配前缀在字典序上紧邻 path 之前）。
 * R ≤ 64（C-08 §1），回溯不会成为热点。
 */
export function matchRule(table: RuleTable, path: string): TemplateRule | null {
  const normalized = normalizeFolderPath(path);
  let low = 0;
  let high = table.folders.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const candidate = table.folders[mid];
    if (candidate === undefined) {
      break;
    }
    if (candidate <= normalized) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  for (let index = low - 1; index >= 0; index -= 1) {
    const folder = table.folders[index];
    if (folder === undefined) {
      continue;
    }
    if (normalized.startsWith(folder)) {
      return table.byFolder.get(folder) ?? null;
    }
  }
  return null;
}

/**
 * 把一次真实 create 归因到一条坏规则（A1 的 4 条 AU01 各自对应 1 次 create）。
 * 只做观测：命中的规则仍被禁用（writes=0），不会因为「宽松前缀」而套模板。
 * `missing-template` 已在 `rules` 里，由正常命中后的模板存在性检查报 AU01，这里跳过。
 */
export function matchInvalidRule(table: RuleTable, path: string): InvalidRule | null {
  const normalized = normalizeFolderPath(path);
  for (const invalid of table.invalid) {
    if (invalid.kind === "missing-template") {
      continue;
    }
    const prefix = diagnosticFolderPrefix(invalid.folder);
    if (prefix.length > 0 && normalized.startsWith(prefix)) {
      return invalid;
    }
  }
  return null;
}

/** `Templates/` 下的文件、以及模板自身（按路径或文件名判定）永不作为目标（防自套循环）。 */
export function isExcludedPath(table: RuleTable, path: string): boolean {
  const normalized = normalizeFolderPath(path);
  if (normalized.startsWith(TEMPLATE_ROOT)) {
    return true;
  }
  if (table.templates.has(normalized)) {
    return true;
  }
  const basename = normalized.split("/").pop();
  return basename !== undefined && table.templateBasenames.has(basename);
}

// ---------------------------------------------------------------- 变量替换

function isValidDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(year, month - 1, day);
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day;
}

/** 日文件名（`2026-11-30.md`）优先取文件名日期；其余取触发当天（C-08 §1 `date`）。 */
export function noteDate(path: string, today: string): string {
  const basename = path.split("/").pop() ?? "";
  const stem = basename.replace(/\.md$/i, "");
  if (DATE_NAME_RE.test(stem)) {
    const [year, month, day] = stem.split("-").map((part) => Number.parseInt(part, 10));
    if (year !== undefined && month !== undefined && day !== undefined && isValidDateParts(year, month, day)) {
      return stem;
    }
  }
  return today;
}

export function noteTitle(path: string): string {
  const basename = path.split("/").pop() ?? path;
  return basename.replace(/\.md$/i, "");
}

export const KNOWN_PLACEHOLDERS = ["date", "title", "weather"] as const;

/**
 * `{{date}}`/`{{title}}` 有来源；`{{weather}}` 默认空串，引擎在注入 `deps.weather` 且模板含
 * `{{weather}}` 时用真实值覆盖；其余原样保留并计 AU04。
 */
export function templateVariables(path: string, today: string): Record<string, string> {
  return { date: noteDate(path, today), title: noteTitle(path), weather: "" };
}

export function renderTemplate(template: string, vars: Record<string, string>): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  const text = template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (raw: string, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      return vars[name] ?? "";
    }
    warnings.push(`AU04 未识别占位 ${raw}，原样保留`);
    return raw;
  });
  return { text, warnings };
}

// ---------------------------------------------------------------- 计划（纯函数）

export function plan(
  path: string,
  trigger: AutomationTrigger,
  settings: AutomationSettingsLike,
  cal: AutomationClock,
): DryRunReport {
  const table = buildRuleTable(settings.folderTemplates);
  const skip = (template: string, automationId: string, deduped: number): DryRunReport => ({
    mode: "dry-run",
    trigger,
    path,
    template,
    automation_id: automationId,
    actions: [{ kind: "skip", would_write: false }],
    writes: 0,
    deduped,
  });

  const rule = matchRule(table, path);
  if (rule === null || !path.toLowerCase().endsWith(".md") || isExcludedPath(table, path)) {
    return skip("", "", 0);
  }
  const automationId = makeAutomationId(path, rule.template, cal.today());
  const state = dedupeState(settings.lastApplied, automationId, cal.now());
  if (state === "hit") {
    return skip(rule.template, automationId, 1);
  }
  return {
    mode: "dry-run",
    trigger,
    path,
    template: rule.template,
    automation_id: automationId,
    actions: [
      { kind: "apply-template", would_write: true },
      { kind: "format", would_write: false },
      { kind: "last-updated", would_write: settings.updateLastModified !== false },
    ],
    writes: 0,
    deduped: 0,
  };
}

// ---------------------------------------------------------------- 引擎

function emptyStats(): AutomationStats {
  return {
    writes: 0,
    deduped: 0,
    skipped: 0,
    denied: 0,
    warnings: 0,
    errors: 0,
    notices: 0,
    codes: {},
    applied: [],
    lastStatusLine: "",
  };
}

export function createFolderTemplateEngine(deps: FolderTemplateEngineDeps): FolderTemplateEngine {
  const cal = deps.cal ?? systemClock;
  const settings = deps.settings;
  const save = deps.save;
  const emit = deps.emit ?? appendEvent;
  const onStatus = deps.onStatus;
  const stats = emptyStats();
  const notified = new Set<string>();
  const loggedCodes = new Set<string>();
  const storm = new StormGuard();
  let chain: Promise<void> = Promise.resolve();
  let cachedRef: Record<string, string> | null = null;
  let cachedTable: RuleTable = buildRuleTable({});

  /** 证据行 `{ts,code,path,template,detail}`；`onceKey` 保证同一规则/同一路径只写 1 行。 */
  const codeLog = (code: string, path: string, template: string, detail: string, onceKey?: string): void => {
    if (onceKey !== undefined) {
      if (loggedCodes.has(onceKey)) {
        return;
      }
      loggedCodes.add(onceKey);
    }
    const line: AutomationLogLine = { ts: cal.iso(), code, path, template, detail };
    try {
      appendCodeLog(line);
    } catch {
      // 证据日志失败不影响业务。
    }
  };

  const tableFor = (): RuleTable => {
    const current = settings().folderTemplates;
    if (cachedRef !== current) {
      cachedRef = current;
      // 不在建表时用 vault 索引做「模板存在」判定：重载瞬间索引可能尚未就绪，
      // 模板是否存在留到真实命中时由 applyNow 的 getAbstractFileByPath 判定（同样是 AU01）。
      cachedTable = buildRuleTable(current);
    }
    return cachedTable;
  };

  const record = (code: string): void => {
    stats.codes[code] = (stats.codes[code] ?? 0) + 1;
  };

  const status = (line: string): void => {
    stats.lastStatusLine = line;
    onStatus?.(line);
  };

  const noticeOnce = (code: string, line: string): void => {
    status(line);
    if (!notified.has(code)) {
      notified.add(code);
      stats.notices += 1;
    }
  };

  const log = (line: AutomationEventLine): void => {
    try {
      emit(line);
    } catch {
      // 事件日志是证据侧能力，失败不影响套用结果。
    }
  };

  const baseOutcome = (path: string, trigger: AutomationTrigger | "skip"): ApplyOutcome => ({
    trigger,
    path,
    template: "",
    automation_id: "",
    writes: 0,
    deduped: 0,
    actions: [{ kind: "skip", would_write: false }],
    warnings: [],
    statusLine: "",
    changed: false,
  });

  const skipOutcome = (path: string, reason: string): ApplyOutcome => {
    stats.skipped += 1;
    const outcome = baseOutcome(path, "skip");
    outcome.statusLine = `skip ${reason}`;
    return outcome;
  };

  const errorOutcome = (
    path: string,
    template: string,
    code: string,
    detail: string,
    warnings: string[] = [],
    onceKey?: string,
  ): ApplyOutcome => {
    if (code.length > 0) {
      record(code);
    }
    if (code === "AU02") {
      stats.denied += 1;
    } else {
      stats.errors += 1;
    }
    const statusLine = code.length > 0 ? `${code} ${detail}` : detail;
    noticeOnce(code.length > 0 ? code : "write-failed", statusLine);
    const outcome = baseOutcome(path, "skip");
    outcome.template = template;
    outcome.code = code;
    outcome.warnings = warnings;
    outcome.statusLine = statusLine;
    if (code.length > 0) {
      codeLog(code, path, template, detail, onceKey ?? `apply|${code}|${path}|${template}`);
    }
    log({
      name: FOLDER_TEMPLATE_SKIP_EVENT,
      mutationId: nextMutationId(),
      source: AUTOMATION_SOURCE,
      path,
      ts: cal.iso(),
      dropped: 0,
      template,
      code,
      detail,
    });
    return outcome;
  };

  const stormSkipOutcome = (path: string): ApplyOutcome => {
    stats.skipped += 1;
    record("AU05");
    const outcome = baseOutcome(path, "skip");
    outcome.code = "AU05";
    outcome.statusLine = "AU05 启动风暴：1 秒内 create 超过 10 个，本条 skipped 不补做";
    codeLog("AU05", path, "", "启动风暴：只处理前 10 个，本条 skipped 不补做", `AU05|${path}`);
    log({
      name: FOLDER_TEMPLATE_SKIP_EVENT,
      mutationId: nextMutationId(),
      source: AUTOMATION_SOURCE,
      path,
      ts: cal.iso(),
      dropped: 0,
      code: "AU05",
      detail: "storm-skipped",
    });
    return outcome;
  };

  /** 一次真实 create 命中一条坏规则：该条禁用（writes=0），只写 1 条 AU01。 */
  const invalidRuleOutcome = (path: string, invalid: InvalidRule): ApplyOutcome => {
    stats.skipped += 1;
    record("AU01");
    stats.errors += 1;
    const template = typeof invalid.template === "string" ? invalid.template : "";
    const detail = `规则已禁用：${invalid.reason}`;
    const outcome = baseOutcome(path, "skip");
    outcome.template = template;
    outcome.code = "AU01";
    outcome.statusLine = `AU01 ${detail}`;
    noticeOnce("AU01", outcome.statusLine);
    codeLog("AU01", path, template, detail, `AU01|rule|${ruleLogKey(invalid.folder, invalid.template)}`);
    log({
      name: FOLDER_TEMPLATE_SKIP_EVENT,
      mutationId: nextMutationId(),
      source: AUTOMATION_SOURCE,
      path,
      ts: cal.iso(),
      dropped: 0,
      template,
      code: "AU01",
      detail,
    });
    return outcome;
  };

  const applyNow = async (
    trigger: AutomationTrigger,
    path: string,
    oldPath?: string,
    file?: FileLike,
  ): Promise<ApplyOutcome> => {
    const table = tableFor();
    if (!path.toLowerCase().endsWith(".md")) {
      return skipOutcome(path, "not-markdown");
    }
    const rule = matchRule(table, path);
    if (rule === null) {
      const invalid = matchInvalidRule(table, path);
      if (invalid !== null) {
        return invalidRuleOutcome(path, invalid);
      }
      return skipOutcome(path, "no-rule");
    }
    if (isExcludedPath(table, path)) {
      return skipOutcome(path, "template-self");
    }
    if (trigger === "rename" && oldPath !== undefined) {
      const oldRule = matchRule(table, oldPath);
      if (oldRule !== null && oldRule.folder === rule.folder) {
        return skipOutcome(path, "same-folder-rename");
      }
    }

    const template = rule.template;
    // 只读库与模板缺失同时命中时 AU02 优先（附录边界表第 1 行）：平台能提前判只读就不试写。
    if (deps.vault.isReadOnly?.(path) === true) {
      return errorOutcome(path, template, "AU02", "目标只读/无写权限，不写不重试", []);
    }
    // 命中时再走一次 guards 校验：模板存在性以当前 vault 为准（重载瞬间索引可能未就绪）。
    const verdict = validateRule(rule.folder, template, {
      templateExists: (candidate) => deps.vault.getAbstractFileByPath(candidate) !== null,
    });
    if (!verdict.ok) {
      if (verdict.kind === "missing-template") {
        return errorOutcome(path, template, "AU01", verdict.reason, [], `AU01|rule|${ruleLogKey(rule.folder, template)}`);
      }
      return invalidRuleOutcome(path, {
        folder: rule.folder,
        template,
        code: "AU01",
        reason: verdict.reason,
        kind: verdict.kind === "" ? "structural" : verdict.kind,
      });
    }
    const templateFile = deps.vault.getAbstractFileByPath(template);
    if (templateFile === null) {
      return errorOutcome(
        path,
        template,
        "AU01",
        `模板不存在：${template}`,
        [],
        `AU01|rule|${ruleLogKey(rule.folder, template)}`,
      );
    }

    const automationId = makeAutomationId(path, rule.template, cal.today());
    const state: DedupeState = dedupeState(settings().lastApplied, automationId, cal.now());
    if (state === "hit") {
      stats.deduped += 1;
      const outcome: ApplyOutcome = {
        trigger,
        path,
        template,
        automation_id: automationId,
        writes: 0,
        deduped: 1,
        actions: [{ kind: "skip", would_write: false }],
        warnings: [],
        statusLine: "deduped",
        changed: false,
      };
      log({
        name: FOLDER_TEMPLATE_EVENT,
        mutationId: nextMutationId(),
        source: AUTOMATION_SOURCE,
        path,
        ts: cal.iso(),
        dropped: 0,
        template,
        automation_id: automationId,
        deduped: 1,
        writes: 0,
      });
      return outcome;
    }

    let templateText: string;
    try {
      templateText = await deps.vault.cachedRead(templateFile);
    } catch (error) {
      return errorOutcome(path, template, "AU01", `模板读取失败：${String(error)}`);
    }
    const vars = templateVariables(path, cal.today());
    // B4：只在模板真的含 `{{weather}}` 时求值；未开网/城市为空由 provider 自身返回空串（0 请求）。
    if (deps.weather !== undefined && /\{\{\s*weather\s*\}\}/.test(templateText)) {
      try {
        const weather = await deps.weather();
        vars.weather = typeof weather === "string" ? weather : "";
      } catch (error) {
        vars.weather = "";
        console.warn(
          `[sunlight] 天气获取失败，{{weather}} 按空串渲染：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const rendered = renderTemplate(templateText, vars);
    if (rendered.warnings.length > 0) {
      stats.warnings += rendered.warnings.length;
      for (const warning of rendered.warnings) {
        codeLog("AU04", path, template, warning, `AU04|${path}|${warning}`);
      }
      status(rendered.warnings[0] ?? "AU04");
    }

    const target = file ?? deps.vault.getAbstractFileByPath(path);
    if (target === null) {
      return skipOutcome(path, "no-target");
    }

    let beforeText: string;
    try {
      beforeText = await deps.vault.cachedRead(target);
    } catch {
      beforeText = "";
    }

    // 首次 create 时若用户已经输入内容，不覆盖（被否方案①的替代保护）；
    // rename 进规则文件夹同样走这条保护（用户可能先写正文再移动）；
    // 跨天重放按契约允许再套 1 次，不走保护。
    const guardContent = trigger === "rename" || (trigger === "create" && state !== "cross-day");
    if (guardContent && beforeText.trim().length > 0) {
      return skipOutcome(path, "non-empty");
    }

    let wrote = false;
    try {
      await deps.vault.process(target, (data) => {
        if (guardContent && data.trim().length > 0) {
          return data;
        }
        wrote = true;
        return rendered.text;
      });
    } catch (error) {
      // 边界表第 5 行：写盘抛 ENOSPC/EACCES → 原内容回滚、writes=0、不留半写文件。
      let rolledBack = false;
      try {
        const current = await deps.vault.cachedRead(target);
        if (current !== beforeText) {
          await deps.vault.process(target, () => beforeText);
          rolledBack = true;
        }
      } catch {
        // 回滚也失败：只记录，不重试原写。
      }
      const code = classify(error, { readOnly: isPermissionError(error) });
      const detail = `${rolledBack ? "原内容已回滚；" : ""}写库失败：${describeError(error)}`;
      return errorOutcome(path, template, code, detail, rendered.warnings);
    }
    if (!wrote) {
      return skipOutcome(path, "non-empty");
    }

    const ts = cal.iso();
    const currentSettings = settings();
    currentSettings.lastApplied = recordApplied(currentSettings.lastApplied ?? {}, automationId, ts, 1);
    let persisted = true;
    try {
      await save();
    } catch (error) {
      persisted = false;
      stats.warnings += 1;
      status(t("features.automation.e042b4e6", { v0: String(error) }));
    }

    stats.writes += 1;
    stats.applied.push({
      trigger,
      path,
      template,
      automation_id: automationId,
      writes: 1,
      deduped: 0,
      ts,
    });
    const mutationId = nextMutationId();
    log({
      name: "sunlight:write",
      mutationId,
      source: AUTOMATION_SOURCE,
      path,
      ts,
      dropped: 0,
      echo_dropped: 0,
      template,
      automation_id: automationId,
      writes: 1,
    });
    log({
      name: FOLDER_TEMPLATE_EVENT,
      mutationId,
      source: AUTOMATION_SOURCE,
      path,
      ts,
      dropped: 0,
      template,
      automation_id: automationId,
      deduped: 0,
      writes: 1,
    });
    codeLog("", path, template, `applied writes=1 bytes=${rendered.text.length}`);

    return {
      trigger,
      path,
      template,
      automation_id: automationId,
      writes: 1,
      deduped: 0,
      actions: [
        { kind: "apply-template", would_write: true },
        { kind: "format", would_write: false },
        { kind: "last-updated", would_write: false },
      ],
      warnings: rendered.warnings,
      statusLine: persisted ? "applied" : "applied (lastApplied 未落盘)",
      changed: true,
    };
  };

  return {
    apply(trigger, path, oldPath, file, arrivedAt): Promise<ApplyOutcome> {
      // 风暴按事件「到达时刻」打点：排队执行慢不影响窗口判定（C-08 §2.3）。
      const at = arrivedAt ?? cal.now();
      const overflow = trigger === "create" ? storm.observe(at) : false;
      const run = chain.then(() => (overflow ? stormSkipOutcome(path) : applyNow(trigger, path, oldPath, file)));
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    rebuild(): void {
      cachedRef = null;
      // 规则表重建 = 重新逐条校验：清空日志去重键，保证「每条坏规则 1 条 AU01」（A1）、
      // 「每次会话/每轮只读只 1 条 AU02」（A2）都能在新一轮写入证据。
      loggedCodes.clear();
    },
    rules(): RuleTable {
      return tableFor();
    },
    snapshot(): AutomationStats {
      return {
        ...stats,
        codes: { ...stats.codes },
        applied: stats.applied.map((row) => ({ ...row })),
      };
    },
    recordFailure(error: unknown): void {
      stats.errors += 1;
      status(t("features.automation.e8aaa596", { v0: String(error) }));
      log({
        name: FOLDER_TEMPLATE_SKIP_EVENT,
        mutationId: nextMutationId(),
        source: AUTOMATION_SOURCE,
        path: "",
        ts: cal.iso(),
        dropped: 0,
        code: "AU03",
        detail: String(error),
      });
    },
    flush(): Promise<void> {
      return chain;
    },
  };
}

// ---------------------------------------------------------------- 装配

export interface AutomationPluginHost {
  app: App;
  settings: { automation: AutomationSettingsLike };
  /**
   * B4：`{{weather}}` 的真实取值来源，由 main.ts（装配层）跨域注入。
   * 缺省 / 抛错 / 返回空串都按空串渲染，不阻断模板套用、不改 AU 错误码语义；
   * 只在模板确实含 `{{weather}}` 时调用。
   */
  weatherProvider?: () => Promise<string>;
  saveSettings(): Promise<void>;
  registerEvent(eventRef: EventRef): void;
}

/** 只声明本卡订阅的 workspace 事件面（`sunlight:settings-changed` 不在 Obsidian 内置重载里）。 */
interface WorkspaceEventLike {
  on(name: string, callback: () => void): EventRef;
}

export interface FolderTemplatesAttachment {
  engine: FolderTemplateEngine;
  flush(): Promise<void>;
}

/** main.ts 只调这一处：监听 create/rename、设置变更，其余业务都在本模块。 */
export function attachFolderTemplates(host: AutomationPluginHost): FolderTemplatesAttachment {
  const engine = createFolderTemplateEngine({
    vault: host.app.vault as unknown as VaultLike,
    settings: () => host.settings.automation,
    save: () => host.saveSettings(),
    ...(host.weatherProvider === undefined ? {} : { weather: host.weatherProvider }),
  });

  let chain: Promise<unknown> = Promise.resolve();
  const schedule = (trigger: AutomationTrigger, file: FileLike, oldPath?: string): void => {
    if (typeof file?.path !== "string") {
      return;
    }
    // 到达时刻在事件回调里取，风暴判定不等待串行链。
    const arrivedAt = Date.now();
    chain = chain
      .then(() => engine.apply(trigger, file.path, oldPath, file, arrivedAt))
      .catch((error: unknown) => engine.recordFailure(error));
  };

  host.registerEvent(host.app.vault.on("create", (file) => schedule("create", file)));
  host.registerEvent(
    host.app.vault.on("rename", (file, oldPath) => schedule("rename", file, oldPath)),
  );
  host.registerEvent(
    (host.app.workspace as unknown as WorkspaceEventLike).on("sunlight:settings-changed", () =>
      engine.rebuild(),
    ),
  );

  // QA 探针（与 main.ts 的 `__SL_SETTINGS__` 同口径）：只读快照 + 手动触发，不参与业务。
  (globalThis as Record<string, unknown>)["__SL_AUTOMATION__"] = {
    engine,
    snapshot: () => engine.snapshot(),
    rules: () => engine.rules(),
    events: () => eventsSnapshot(),
    codes: () => codeLogSnapshot(),
    settings: () => host.settings.automation,
    makeAutomationId: (path: string, template: string, date: string) =>
      makeAutomationId(path, template, date),
    flush: () => chain.then(() => undefined),
    apply: (trigger: AutomationTrigger, path: string, oldPath?: string) =>
      engine.apply(trigger, path, oldPath),
    /** 把最近一次真实套用写成 `QA/P-37/dry-run.json`（dry-run.ts 负责形状与落盘）。 */
    writeDryRun: async (path: string) => {
      const mod = await import("./dry-run");
      const row = engine
        .snapshot()
        .applied.filter((entry) => entry.path === path)
        .at(-1);
      if (row === undefined) {
        return null;
      }
      const warnings = codeLogSnapshot()
        .filter((line) => line.code === "AU04" && line.path === path)
        .map((line) => line.detail);
      // F3：actions 取真实 plan()（含 last-updated），writes/deduped 用本次实际 applied 行。
      // 本次 create 已经写了 lastApplied，plan 要按「新鲜 create」的口径算，故清空副本里的 dedupe 表。
      const planned = mod.planReport(
        path,
        "create",
        { ...host.settings.automation, lastApplied: {} },
        systemClock,
      );
      return mod.writeDryRunReport({
        ...planned,
        mode: "apply",
        writes: row.writes,
        deduped: row.deduped,
        warnings,
      });
    },
  };

  return { engine, flush: () => chain.then(() => undefined) };
}
