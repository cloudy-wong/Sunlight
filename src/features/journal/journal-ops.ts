/**
 * P-39 / F2 · 日记的**生产命令路径**（`open-journal` / `writeback-journal` 的公共实现）。
 *
 * 拆成「纯编排 + 宿主接口」：本文件零 `obsidian` import，Obsidian 适配在 `commands.ts`。
 * 这样同一条产品路径既能被 Obsidian 命令调用，也能被 QA 的 DOM 级 harness 以真实磁盘 +
 * 最小 DOM 宿主跑通（无需 GUI、无需 CDP）。
 *
 * `open-journal`：
 *   本地日 → `<journal.folder>/YYYY-MM-DD.md`（默认 `Journal/`）→ 不存在则读
 *   `Templates/Daily.md`、填充 `{{date}}/{{title}}/{{weather}}`、写七字段（date 以文件名为准）
 *   → 已存在则只做 `N-06` 日期纠正 → 打开文件。
 *
 * `writeback-journal`：
 *   读当前日记 frontmatter → `readJournalFields` 校验 → 真实渲染七行（非法行 `data-invalid="true"`）
 *   → 越界值经 `applyJournalPatch` 拒绝、原值不落盘 → 状态栏 1 行提示。
 */

import type { JournalSettings, SunlightSettings } from "../../core/settings/schema";
import { dateFromFileName, isValidIsoDate, localDate, type IsoDate } from "./date";
import { t } from "../../core/i18n/index";
import {
  applyJournalPatch,
  buildJournalFrontmatter,
  invalidStatusMessage,
  isJournalField,
  readJournalFields,
  type JournalIssue,
  type JournalPatchResult,
  type JournalRejection,
} from "./fields";
import { fillJournalTemplate } from "./fill";
import { buildJournalRows, type JournalRow } from "./panel";
import { fetchWeather } from "./weather";
import { resolveWeatherLocation } from "./cities";

export const JOURNAL_COMMAND_IDS = {
  openToday: "open-journal",
  writeback: "writeback-journal",
} as const;

export const JOURNAL_COMMAND_NAMES = {
  openToday: "features.journal.504124eb",
  writeback: "features.journal.535ac8ca",
} as const;

export const DAILY_TEMPLATE_PATH = "Templates/Daily.md";
export const DEFAULT_JOURNAL_FOLDER = "Journal";

/** 模板缺失时的最小兜底（三占位各一处；A4 用真实模板，此处只防 vault 未建模板时命令不可用）。 */
export const FALLBACK_DAILY_TEMPLATE = ["# {{title}}", "", "日期：{{date}}", "天气：{{weather}}", ""].join("\n");

/** 命令编排需要的平台能力；Obsidian 适配与测试宿主都实现这 9 个方法。 */
export interface JournalHost {
  settings: SunlightSettings;
  now(): Date;
  /** 读文件正文；路径不存在返回 `null`。 */
  read(path: string): Promise<string | null>;
  /** 建文件（父目录保证已存在）。 */
  create(path: string, text: string): Promise<void>;
  /** 建目录（递归、已存在不抛错）。 */
  ensureFolder(path: string): Promise<void>;
  /** metadataCache 里的 frontmatter；未索引返回 `null`。 */
  frontmatter(path: string): Record<string, unknown> | null;
  /** `fileManager.processFrontMatter` 等价物：读→改→原子写。 */
  processFrontmatter(path: string, fn: (frontmatter: Record<string, unknown>) => void): Promise<void>;
  open(path: string): Promise<void>;
  /** 真实渲染面（生产 = Obsidian Modal；harness = 最小 DOM 容器）。 */
  render(rows: readonly JournalRow[]): void;
  /** 状态栏单行提示（生产 = `.sl-status`）。 */
  status(message: string): void;
}

/** 目录设置归一：空 / 绝对 / 含 `..` / 以 `.` 开头 一律回默认 `Journal`。 */
export function normalizedJournalFolder(settings: Pick<SunlightSettings, "journal">): string {
  const journal: JournalSettings | undefined = settings.journal;
  const raw = typeof journal?.folder === "string" ? journal.folder : DEFAULT_JOURNAL_FOLDER;
  const trimmed = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
  if (trimmed === "" || trimmed.startsWith(".") || trimmed.split("/").includes("..")) {
    return DEFAULT_JOURNAL_FOLDER;
  }
  return trimmed;
}

/** `<folder>/<date>.md`（Obsidian 统一用 `/`）。 */
export function journalPathFor(folder: string, date: IsoDate): string {
  return `${folder}/${date}.md`;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/;

function yamlValue(value: unknown): string {
  if (typeof value === "string") {
    if (value === "") {
      return '""';
    }
    return /[:#\[\]{},"\n\r]|^\s|\s$/.test(value) ? JSON.stringify(value) : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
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
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

/** 最小 frontmatter 拆分（模板只含标量；真实 Obsidian 用 YAML 解析，这里只做命令兜底）。 */
export function splitJournalNote(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = FRONTMATTER_RE.exec(text);
  if (match === null) {
    return { frontmatter: {}, body: text };
  }
  const frontmatter: Record<string, unknown> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    frontmatter[key] = parseScalar(line.slice(separator + 1));
  }
  return { frontmatter, body: text.slice(match[0].length) };
}

/** 七字段固定在前，模板里的未知键（如 `title`）逐字追加在后。 */
function mergeJournalFrontmatter(
  canonical: Record<string, unknown>,
  templateFrontmatter: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...canonical };
  for (const [key, value] of Object.entries(templateFrontmatter)) {
    if (!isJournalField(key)) {
      merged[key] = value;
    }
  }
  return merged;
}

export function serializeJournalNote(frontmatter: Record<string, unknown>, body: string): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    lines.push(`${key}: ${yamlValue(value)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n${body}`;
}

export interface OpenJournalResult {
  path: string;
  date: IsoDate;
  created: boolean;
  templatePath: string;
  templateUsed: boolean;
  weather: string;
  degraded: boolean;
  n06: boolean;
  fields: Record<string, unknown>;
}

/**
 * `open-journal` 的产品实现：按本地日生成/打开日记，返回可断言的路径与字段。
 * 新建时的顺序固定为：读模板 → 取天气（失败空串）→ 填三占位 → 七字段覆盖模板同名键 → 写盘 → 打开。
 */
export async function openJournal(host: JournalHost, options: { date?: IsoDate } = {}): Promise<OpenJournalResult> {
  const date = options.date ?? localDate(host.now());
  if (!isValidIsoDate(date)) {
    throw new RangeError(`openJournal: 非法日期 ${String(date)}`);
  }
  const folder = normalizedJournalFolder(host.settings);
  const path = journalPathFor(folder, date);

  const existing = await host.read(path);
  if (existing !== null) {
    const cached = host.frontmatter(path);
    const frontmatter = cached ?? splitJournalNote(existing).frontmatter;
    let n06 = false;
    if (frontmatter.date !== date) {
      await host.processFrontmatter(path, (current) => {
        applyJournalPatch(current, { date }, date);
      });
      n06 = true;
    }
    const parsed = readJournalFields(frontmatter, date);
    await host.open(path);
    return {
      path,
      date,
      created: false,
      templatePath: DAILY_TEMPLATE_PATH,
      templateUsed: false,
      weather: typeof parsed.fields.weather === "string" ? parsed.fields.weather : "",
      degraded: false,
      n06,
      fields: parsed.fields,
    };
  }

  await host.ensureFolder(folder);
  const template = await host.read(DAILY_TEMPLATE_PATH);
  const templateUsed = template !== null;
  const weather = await fetchWeather(date, {
    networkEnabled: host.settings.privacy.networkEnabled,
    location: resolveWeatherLocation(host.settings.privacy.weatherCity),
  });
  const filled = fillJournalTemplate(template ?? FALLBACK_DAILY_TEMPLATE, {
    date,
    title: date,
    weather: weather.weather,
  });
  const split = splitJournalNote(filled);
  const canonical = buildJournalFrontmatter(date, { weather: weather.weather });
  const merged = mergeJournalFrontmatter(canonical, split.frontmatter);
  const text = serializeJournalNote(merged, split.body);
  await host.create(path, text);
  await host.open(path);
  return {
    path,
    date,
    created: true,
    templatePath: DAILY_TEMPLATE_PATH,
    templateUsed,
    weather: weather.weather,
    degraded: weather.degraded,
    n06: false,
    fields: canonical,
  };
}

export interface WritebackJournalResult {
  path: string;
  date: IsoDate;
  existed: boolean;
  rows: JournalRow[];
  invalidKeys: string[];
  applied: Record<string, unknown>;
  rejected: JournalRejection[];
  corrected: JournalIssue[];
  patch: JournalPatchResult | null;
  statusMessage: string;
  changed: boolean;
}

/**
 * `writeback-journal` 的产品实现：读当前日记 → 校验 → 渲染七行 → 越界值拒绝写回 →
 * 状态栏 1 行提示。`path` 缺省时作用于今天的日记（不存在会先走 openJournal 新建）。
 */
export async function writebackJournal(host: JournalHost, path?: string): Promise<WritebackJournalResult> {
  const date = localDate(host.now());
  const folder = normalizedJournalFolder(host.settings);
  const target = path ?? journalPathFor(folder, date);
  let text = await host.read(target);
  let existed = true;
  if (text === null) {
    existed = false;
    await openJournal(host);
    text = await host.read(target);
    if (text === null) {
      throw new Error(`writebackJournal: ${target} 仍不存在`);
    }
  }
  const fileNameDate = dateFromFileName(target) ?? date;
  const cached = host.frontmatter(target);
  const frontmatter = cached ?? splitJournalNote(text).frontmatter;
  const read = readJournalFields(frontmatter, fileNameDate);
  const invalidKeys = [...read.dataInvalid];

  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(read.fields) as Array<keyof typeof read.fields>) {
    if (Object.prototype.hasOwnProperty.call(frontmatter, key)) {
      patch[key] = frontmatter[key];
    }
  }
  if (frontmatter.date !== fileNameDate) {
    patch.date = fileNameDate;
  }

  const patchResults: JournalPatchResult[] = [];
  await host.processFrontmatter(target, (current) => {
    patchResults.push(applyJournalPatch(current, patch, fileNameDate));
  });
  const patchResult: JournalPatchResult | null = patchResults[0] ?? null;

  const afterText = (await host.read(target)) ?? text;
  const afterFrontmatter = splitJournalNote(afterText).frontmatter;
  const afterRead = readJournalFields(afterFrontmatter, fileNameDate);
  const rows = buildJournalRows(afterRead.fields, afterRead.dataInvalid);
  const statusMessage =
    afterRead.dataInvalid.length > 0
      ? invalidStatusMessage(afterRead.dataInvalid)
      : t("features.journal.e90cd738");

  host.render(rows);
  host.status(statusMessage);

  return {
    path: target,
    date: fileNameDate,
    existed,
    rows,
    invalidKeys: afterRead.dataInvalid.length > 0 ? afterRead.dataInvalid : invalidKeys,
    applied: patchResult?.applied ?? {},
    rejected: patchResult?.rejected ?? [],
    corrected: patchResult?.corrected ?? [],
    patch: patchResult,
    statusMessage,
    changed: patchResult?.changed ?? false,
  };
}
