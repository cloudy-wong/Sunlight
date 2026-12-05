/**
 * P-27 · 完成即滚动（`complete-recurring.ts`）。
 *
 * 卡面动作 4 / 数据流：`frontmatter repeat → parseRepeat → nextOccurrence → 复制笔记 → sunlight:write`。
 *
 * 顺序（失败模式②：绝不能先改状态再发现只读/建副本失败）：
 *  1) 读 frontmatter → 解析 `repeat`（坏规则在写库前就返回 `RR001`–`RR006`，`processFrontMatter` 调用 0 次）；
 *  2) 用原 `due` 求下一次日期（`nextOccurrenceDetailed`，`RR005` / `T-05` 同样零写库）；
 *  3) dry-run 探测可写（默认用平台 `Vault.process` 做**身份写**：平台保证 `fn` 抛错不提交，
 *     只读库在写前/写时抛 `EACCES/EPERM/EROFS` → 直接 `READONLY-VAULT`，原任务一个字都不动）；
 *  4) 原子写 #1：`status: done`；原子写 #2：`vault.create` 下一次实例；
 *  5) #2 失败 → 用同一 mutationId 把 `status` 写回原值（整笔回滚），并如实报告回滚结果。
 *
 * 复制口径（C-01 §2 + 卡面动作 4）：`type/schemaVersion/status/priority/due/start/owner/
 * depends_on/repeat/estimate_min/area` 与未知字段逐字保留，覆盖 `status=todo`、`due=下一次`、
 * `start` 按原 `due→下一次` 的天数平移；指向**原笔记自身**的 `depends_on` 改成指向副本（避免自依赖）。
 */
import type { EventBus } from "../../../core/event-bus/bus";
import { toIsoTimestamp } from "../../../core/event-bus/bus";
import { nextMutationId } from "../../../core/mutation/mutation-id";
import {
  writeFrontMatter,
  type FileRefLike,
  type MutationHost,
  type MutationVault,
} from "../../../core/mutation/process";
import { addDays, daysBetween, isValidIsoDate, parseIsoDate, type IsoDate } from "../../../core/time/dates";
import {
  nextOccurrenceDetailed,
  parseRepeat,
  type Rrule,
  type RruleErrorCode,
} from "../../../core/time/rrule";
import { normalizeDependencyRef } from "../deps/graph";
import { t } from "../../../core/i18n/index";

/** 平台 `vault` 的扩展能力（真实 Obsidian 有；测试替身可以只实现用到的部分）。 */
export interface RecurVault extends MutationVault {
  create?(path: string, data: string): Promise<unknown>;
  delete?(file: FileRefLike): Promise<void>;
  getMarkdownFiles?(): readonly FileRefLike[];
}

export interface RecurHost extends MutationHost {
  vault: RecurVault;
  bus?: EventBus;
  /** 注入时钟（纯函数口径；生产不传）。 */
  now?: () => number;
  /** `due` 空/非法时用哪一天起算（生产传设备本地日期）。 */
  today?: IsoDate;
  /** 覆盖 dry-run 可写探测（测试可注入）；默认走 `vault.process` 身份写。 */
  probeWritable?: (path: string) => Promise<boolean>;
  /** 覆盖副本路径生成。 */
  makeCopyPath?: (originalPath: string, due: IsoDate) => string;
}

export type RecurCode =
  | RruleErrorCode
  | "T-05"
  | "READONLY-VAULT"
  | "RECUR-NO-DUE"
  | "RECUR-READ-FAILED"
  | "RECUR-WRITE-FAILED"
  | "RECUR-ROLLBACK-FAILED";

export interface CompleteRecurringResult {
  ok: boolean;
  code?: RecurCode;
  originalPath: string;
  copyPath?: string;
  nextDue?: IsoDate;
  /** 成功提交的写次数（原笔记 + 副本）；回滚成功时为 0。 */
  written: number;
  /** 本事务内 `processFrontMatter` 的真实调用次数（A1：坏规则必须为 0）。 */
  processFrontMatterCalls: number;
  /** 自动重试次数：本实现不重试，恒为 0（A3）。 */
  retries: 0;
  rolledBack?: boolean;
  message?: string;
  rule?: Rrule;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/;

function clone(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function fileRef(host: RecurHost, path: string): FileRefLike {
  try {
    return host.vault.getAbstractFileByPath?.(path) ?? { path };
  } catch {
    return { path };
  }
}

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "") {
    return "";
  }
  if (text === "true") {
    return true;
  }
  if (text === "false") {
    return false;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text.replace(/'/g, '"')) as unknown;
    } catch {
      return text;
    }
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1);
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1);
  }
  return text;
}

/** 最小 YAML frontmatter 解析（只给 metadataCache 缺缓存时兜底；生产优先用平台解析结果）。 */
export function parseFrontmatterText(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = FRONTMATTER_RE.exec(text);
  if (match === null) {
    return { frontmatter: {}, body: text };
  }
  const frontmatter: Record<string, unknown> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    frontmatter[line.slice(0, separator).trim()] = parseScalar(line.slice(separator + 1));
  }
  return { frontmatter, body: text.slice(match[0].length) };
}

function serializeValue(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value === "" ? '""' : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

/** 生成整篇笔记文本；键序保持入参顺序（`status/due` 覆盖不重排）。 */
export function serializeNote(frontmatter: Record<string, unknown>, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    lines.push(`${key}: ${serializeValue(value)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n${body}`;
}

async function readNote(
  host: RecurHost,
  path: string,
): Promise<{ frontmatter: Record<string, unknown>; body: string } | null> {
  const file = fileRef(host, path);
  let text: string | null = null;
  try {
    text = await host.vault.read(file);
  } catch {
    text = null;
  }
  let cached: Record<string, unknown> | null = null;
  try {
    const fm = host.metadataCache?.getFileCache(file)?.frontmatter;
    if (fm !== undefined && fm !== null) {
      cached = clone(fm as Record<string, unknown>);
    }
  } catch {
    cached = null;
  }
  if (text === null) {
    return cached === null ? null : { frontmatter: cached, body: "" };
  }
  const parsed = parseFrontmatterText(text);
  return { frontmatter: cached ?? parsed.frontmatter, body: parsed.body };
}

function baseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}

/** 默认副本名：同目录 `原文件名 2026-12-07.md`；已存在则追加 `-2/-3…`。 */
export function defaultCopyPath(originalPath: string, due: IsoDate): string {
  const slash = originalPath.lastIndexOf("/");
  const dir = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
  const base = stripMd(slash >= 0 ? originalPath.slice(slash + 1) : originalPath);
  return `${dir}${base} ${due}.md`;
}

function pickCopyPath(host: RecurHost, originalPath: string, due: IsoDate): string {
  const make = host.makeCopyPath ?? defaultCopyPath;
  const base = make(originalPath, due);
  const exists = (path: string): boolean => {
    try {
      return host.vault.getAbstractFileByPath?.(path) !== null && host.vault.getAbstractFileByPath?.(path) !== undefined;
    } catch {
      return false;
    }
  };
  if (!exists(base)) {
    return base;
  }
  const stem = base.replace(/\.md$/i, "");
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${stem}-${index}.md`;
    if (!exists(candidate)) {
      return candidate;
    }
  }
  return `${stem}-100.md`;
}

/** `depends_on` 里指向原笔记自身的引用改成指向副本；其余原样保留（不静默丢链接）。 */
function remapSelfDependencies(
  dependsOn: readonly unknown[],
  originalPath: string,
  copyPath: string,
): string[] {
  const originalBase = stripMd(baseName(originalPath));
  const copyBase = stripMd(baseName(copyPath));
  const out: string[] = [];
  for (const raw of dependsOn) {
    if (typeof raw !== "string") {
      continue;
    }
    const ref = normalizeDependencyRef(raw);
    const refBase = stripMd(baseName(ref));
    if (ref === originalPath || stripMd(ref) === stripMd(originalPath) || refBase === originalBase) {
      out.push(`[[${copyBase}]]`);
    } else {
      out.push(raw);
    }
  }
  return out;
}

function buildCopy(
  frontmatter: Record<string, unknown>,
  body: string,
  originalPath: string,
  copyPath: string,
  repeat: string,
  nextDue: IsoDate,
): { frontmatter: Record<string, unknown>; text: string } {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    next[key] = value;
  }
  next["type"] = "task";
  next["schemaVersion"] = typeof next["schemaVersion"] === "number" ? next["schemaVersion"] : 2;
  next["status"] = "todo";
  const originalDue = typeof frontmatter["due"] === "string" ? frontmatter["due"] : "";
  const originalStart = typeof frontmatter["start"] === "string" ? frontmatter["start"] : "";
  if (isValidIsoDate(originalDue) && isValidIsoDate(originalStart)) {
    next["start"] = addDays(originalStart, daysBetween(originalDue, nextDue));
  }
  next["due"] = nextDue;
  next["repeat"] = repeat;
  const dependsOn = Array.isArray(frontmatter["depends_on"]) ? frontmatter["depends_on"] : [];
  next["depends_on"] = remapSelfDependencies(dependsOn, originalPath, copyPath);
  return { frontmatter: next, text: serializeNote(next, body) };
}

async function canWrite(host: RecurHost, path: string): Promise<boolean> {
  if (host.probeWritable !== undefined) {
    try {
      return await host.probeWritable(path);
    } catch {
      return false;
    }
  }
  try {
    // 身份写：内容不变；只读库会在这里抛 EACCES/EPERM/EROFS，平台保证 fn 抛错时不提交。
    await host.vault.process(fileRef(host, path), (data) => data);
    return true;
  } catch {
    return false;
  }
}

/**
 * 完成一条重复任务：原笔记 `status: done` + 生成下一次实例。
 *
 * 坏规则 / 空规则 / 只读库 / 无 `due` 都在写库前返回错误码，`processFrontMatterCalls === 0`。
 */
export async function completeRecurring(
  host: RecurHost,
  path: string,
  options: { today?: IsoDate; mutationId?: string } = {},
): Promise<CompleteRecurringResult> {
  const base = (code: RecurCode, message?: string): CompleteRecurringResult => ({
    ok: false,
    code,
    originalPath: path,
    written: 0,
    processFrontMatterCalls: 0,
    retries: 0,
    message,
  });

  const note = await readNote(host, path);
  if (note === null) {
    return base("RECUR-READ-FAILED", `读不到笔记：${path}`);
  }
  const repeatRaw = typeof note.frontmatter["repeat"] === "string" ? (note.frontmatter["repeat"] as string) : "";
  const parsed = parseRepeat(repeatRaw);
  if (!parsed.ok) {
    return { ...base(parsed.code, parsed.message) };
  }
  const rule = parsed.rule;
  const dueRaw = typeof note.frontmatter["due"] === "string" ? (note.frontmatter["due"] as string) : "";
  const from = isValidIsoDate(dueRaw) ? dueRaw : options.today ?? host.today;
  if (from === undefined || !isValidIsoDate(from)) {
    return { ...base("RECUR-NO-DUE", `due 为空/非法且没有注入 today：${dueRaw}`), rule };
  }
  const advanced = nextOccurrenceDetailed(rule, from);
  if (advanced.date === null) {
    return {
      ...base(advanced.code ?? "T-05", `从 ${from} 推进无解（attempts=${advanced.attempts}）`),
      rule,
    };
  }
  const nextDue = advanced.date;

  if (!(await canWrite(host, path))) {
    return { ...base("READONLY-VAULT", `库不可写：${path}`), rule, nextDue };
  }

  const mutationId = options.mutationId ?? nextMutationId();
  const beforeStatus = typeof note.frontmatter["status"] === "string" ? note.frontmatter["status"] : "todo";
  const copyPath = pickCopyPath(host, path, nextDue);
  const copy = buildCopy(note.frontmatter, note.body, path, copyPath, repeatRaw, nextDue);

  const first = await writeFrontMatter(host, path, { status: "done" }, mutationId, { now: host.now });
  if (!first.ok) {
    return {
      ...base(
        first.reason === "read-only" ? "READONLY-VAULT" : "RECUR-WRITE-FAILED",
        first.error ?? String(first.reason),
      ),
      rule,
      nextDue,
      processFrontMatterCalls: 1,
    };
  }

  let created = false;
  try {
    if (host.vault.create !== undefined) {
      await host.vault.create(copyPath, copy.text);
      created = true;
    }
  } catch {
    created = false;
  }
  if (!created) {
    const rollback = await writeFrontMatter(host, path, { status: beforeStatus }, mutationId, { now: host.now });
    return {
      ok: false,
      code: rollback.ok ? "RECUR-WRITE-FAILED" : "RECUR-ROLLBACK-FAILED",
      originalPath: path,
      nextDue,
      written: 0,
      processFrontMatterCalls: 2,
      retries: 0,
      rolledBack: rollback.ok,
      message: `创建副本失败：${copyPath}${rollback.ok ? "；已回滚 status" : "；回滚 status 也失败"}`,
      rule,
    };
  }

  if (host.bus !== undefined) {
    host.bus.emit(
      "sunlight:write",
      {
        mutationId,
        source: "feature.task-recur",
        paths: [path, copyPath],
        ts: toIsoTimestamp((host.now ?? Date.now)()),
      },
      { authorized: true },
    );
  }

  return {
    ok: true,
    originalPath: path,
    copyPath,
    nextDue,
    written: 2,
    processFrontMatterCalls: 1,
    retries: 0,
    rule,
  };
}

/** 空库重复任务入口的固定文案（A2）。 */
export const EMPTY_RECURRING_TEXT = t("features.tasks.d7cac64f");

export interface RecurringQueueRow {
  path: string;
  repeat?: string;
  due?: string;
  status?: string;
}

export interface RecurringEntryResult {
  empty: boolean;
  text: string;
  /** 每条重复任务的下一次日期（解析失败记错误码）。 */
  items: { path: string; nextDue?: IsoDate; code?: RruleErrorCode | "T-05" }[];
  /** 空态路径下写库调用固定 0 次（A2）。 */
  writes: 0;
  /** 空态路径下 `nextOccurrence` 调用固定 0 次（A2）。 */
  nextOccurrenceCalls: number;
  errors: number;
}

/**
 * 打开「重复任务入口」：0 条任务时只返回空态文案，不写库、不推进（A2）。
 * 非空时逐条解析并求下一次（纯计算，不写库；`writes` 恒为 0）。
 */
export function openRecurringEntry(
  rows: readonly RecurringQueueRow[],
  options: { today?: IsoDate } = {},
): RecurringEntryResult {
  const repeated = rows.filter((row) => typeof row.repeat === "string" && row.repeat.trim().length > 0);
  if (rows.length === 0 || repeated.length === 0) {
    return { empty: true, text: EMPTY_RECURRING_TEXT, items: [], writes: 0, nextOccurrenceCalls: 0, errors: 0 };
  }
  let calls = 0;
  let errors = 0;
  const items: RecurringEntryResult["items"] = [];
  for (const row of repeated) {
    const parsed = parseRepeat(row.repeat ?? "");
    if (!parsed.ok) {
      errors += 1;
      items.push({ path: row.path, code: parsed.code });
      continue;
    }
    const from = row.due !== undefined && isValidIsoDate(row.due) ? row.due : options.today;
    if (from === undefined || !isValidIsoDate(from)) {
      errors += 1;
      items.push({ path: row.path, code: "T-05" });
      continue;
    }
    calls += 1;
    const advanced = nextOccurrenceDetailed(parsed.rule, from);
    if (advanced.date === null) {
      errors += 1;
      items.push({ path: row.path, code: advanced.code ?? "T-05" });
    } else {
      items.push({ path: row.path, nextDue: advanced.date });
    }
  }
  return {
    empty: false,
    text: t("features.tasks.a8aa8cc9", { v0: items.length }),
    items,
    writes: 0,
    nextOccurrenceCalls: calls,
    errors,
  };
}

/** 供 UI 用：判断 `repeat` 是否值得走「完成即滚动」入口（缺失键 = 普通任务）。 */
export function isRecurringFrontmatter(frontmatter: Record<string, unknown> | undefined): boolean {
  return frontmatter !== undefined && Object.prototype.hasOwnProperty.call(frontmatter, "repeat");
}

/** 校验 `repeat` 是否可解析（UI 标红用；不写库）。 */
export function validateRepeat(text: string): { ok: true; rule: Rrule } | { ok: false; code: RruleErrorCode } {
  const parsed = parseRepeat(text);
  return parsed.ok ? { ok: true, rule: parsed.rule } : { ok: false, code: parsed.code };
}

/** `due` 是否存在且是真实日历日（A7 副本 due 的来源检查）。 */
export function hasValidDue(value: unknown): value is IsoDate {
  return typeof value === "string" && parseIsoDate(value) !== null;
}
