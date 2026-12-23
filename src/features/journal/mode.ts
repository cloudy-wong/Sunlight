/**
 * P-41 / F4 · 与 Periodic Notes（下称 PN）同写的**只读判定**（`handoff` / `takeover`）。
 *
 * 口径（卡面深度附录「让位 / 接管判定」+ 边界表第 1/2 行）：
 *  - 只读 PN 的 `daily.enabled`、`daily.folder`、`daily.format` 三键，**全程不写** `data.json`
 *    （跨插件改配置属越权：升级 PN 后设置会被覆盖；被否方案②）；
 *  - `enabled=true` 且 PN 推出的当日路径与本插件路径**不一致** → `handoff`
 *    （只读打开、不写模板与 `last-updated`、命令名加「（只读）」）；
 *  - `enabled=true` 且路径相同 → `takeover`（本插件写；写前记 PN 文件 mtime，
 *    1 秒内被 PN 改过则 `suppressed_conflict` 跳过本次写）；
 *  - `enabled=false` → `takeover`；文件缺失或 JSON 损坏 → `takeover` 并计 `pn_unreadable`；
 *  - 复杂度 O(1)：只拼一次路径 + 一次 `normalizePath` 字符串比较。
 *
 * 本文件零 I/O、零 `obsidian` import：路径归一由调用方注入 `normalizePath` 等价物
 * （生产 = `ANCHORS#normalizePath`，单测 = 等价纯函数），保证同一份判定代码三处复用。
 */

import type { IsoDate } from "./date";
import { t } from "../../core/i18n/index";

/** 两种模式（卡面原文）。 */
export type JournalMode = "handoff" | "takeover";

/** PN `data.json` 的库内路径（只读；`configDir` 来自 `Vault#configDir`）。 */
export function periodicNotesDataPath(configDir: string): string {
  return `${configDir}/plugins/periodic-notes/data.json`;
}

/** PN 配置里本判定用到的三键（其余键忽略，不参与判定、不写回）。 */
export interface PeriodicNotesDailyConfig {
  enabled: boolean;
  folder: string;
  format: string;
}

/** 解析结果：`status` 区分「可读 / 缺失 / 损坏」，只读不写。 */
export interface ParsedPeriodicNotes {
  status: "ok" | "missing" | "corrupt";
  config: PeriodicNotesDailyConfig | null;
  /** 单行说明（证据与状态栏用，不含换行）。 */
  detail: string;
}

/** 判定结果（A5 的 `mode-matrix.json` 与命令/状态栏共用同一形状）。 */
export interface ModeDecision {
  mode: JournalMode;
  /** 非空：设置页与状态栏展示的原因（卡面要求 `reason` 非空）。 */
  reason: string;
  /** PN 推出的当日路径；配置不可读时为 `null`。 */
  pn_path: string | null;
  /** 本插件当日路径（`normalizePath` 后）。 */
  self_path: string;
  /** 配置缺失/损坏（边界表第 1 行）。 */
  pn_unreadable: boolean;
}

/** `\r\n` / 反斜杠 / 重复斜杠 / 首尾斜杠统一成 Obsidian 的库内路径。 */
export function normalizeJournalPath(path: string): string {
  const unified = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return unified.replace(/^\/+|\/+$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 只读解析 PN 的 `data.json` 文本（`raw === null` = 文件不存在）。
 *
 * 三键逐字读取：`daily.enabled` 只认布尔；`daily.folder` / `daily.format` 只认非空字符串。
 * 任一键缺失/类型不符 → 记 `corrupt`（判 `takeover` + `pn_unreadable`，不改写文件）。
 */
export function parsePeriodicNotesConfig(
  raw: string | null,
  dataPath: string = "periodic-notes/data.json",
): ParsedPeriodicNotes {
  if (raw === null) {
    return {
      status: "missing",
      config: null,
      detail: `Periodic Notes 配置缺失：${dataPath}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      status: "corrupt",
      config: null,
      detail: `Periodic Notes 配置 JSON 损坏：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { status: "corrupt", config: null, detail: "Periodic Notes 配置顶层不是对象" };
  }
  const daily = isRecord(parsed.daily) ? parsed.daily : null;
  if (daily === null) {
    return { status: "corrupt", config: null, detail: "Periodic Notes 配置缺 daily 段" };
  }
  const enabled = daily.enabled;
  const folder = daily.folder;
  const format = daily.format;
  if (typeof enabled !== "boolean" || typeof folder !== "string" || typeof format !== "string") {
    return {
      status: "corrupt",
      config: null,
      detail: "Periodic Notes 的 daily.enabled/folder/format 三键缺失或类型不符",
    };
  }
  return {
    status: "ok",
    config: { enabled, folder, format },
    detail: "Periodic Notes 三键可读",
  };
}

/** Moment 风格占位里本判定支持的两个日期 token（PN 默认格式即 `YYYY-MM-DD`）。 */
function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * 按 PN 的 `format` 把本地日期渲染成文件名（只支持 `YYYY`/`MM`/`DD`/`M`/`D`/`YY`）。
 *
 * 未识别的 token 原样保留——判定路径时宁可不同（→ `handoff`，只读）也不误判成同路径。
 */
export function formatToDate(format: string, date: Date): string {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return format
    .replace(/YYYY/g, String(year))
    .replace(/YY/g, pad2(year % 100))
    .replace(/MM/g, pad2(month))
    .replace(/DD/g, pad2(day))
    .replace(/M/g, String(month))
    .replace(/D/g, String(day));
}

/** PN 的当日路径：`normalizePath(folder + "/" + formatToDate(now) + ".md")`。 */
export function periodicNotePath(config: PeriodicNotesDailyConfig, now: Date): string {
  return normalizeJournalPath(`${config.folder}/${formatToDate(config.format, now)}.md`);
}

/**
 * `detectMode(pn, self)`（卡面「算法」段）：返回 `handoff` 或 `takeover` + 非空 `reason`。
 *
 * `selfPath` 由调用方用自身设置（`journal.folder`）拼好；本函数不读设置、不读文件。
 */
export function detectMode(
  pn: ParsedPeriodicNotes,
  selfPath: string,
  now: Date,
): ModeDecision {
  const normalizedSelf = normalizeJournalPath(selfPath);
  if (pn.status !== "ok" || pn.config === null) {
    return {
      mode: "takeover",
      reason: `${pn.detail}（pn_unreadable）→ 本插件接管，不改写 PN 配置`,
      pn_path: null,
      self_path: normalizedSelf,
      pn_unreadable: true,
    };
  }
  if (!pn.config.enabled) {
    return {
      mode: "takeover",
      reason: "Periodic Notes 未启用（daily.enabled=false）→ 本插件接管",
      pn_path: periodicNotePath(pn.config, now),
      self_path: normalizedSelf,
      pn_unreadable: false,
    };
  }
  const pnPath = periodicNotePath(pn.config, now);
  if (pnPath === normalizedSelf) {
    return {
      mode: "takeover",
      reason: `Periodic Notes 已启用且当日路径相同（${pnPath}）→ 本插件接管，写前检查 PN 文件 mtime`,
      pn_path: pnPath,
      self_path: normalizedSelf,
      pn_unreadable: false,
    };
  }
  return {
    mode: "handoff",
    reason: `Periodic Notes 已启用且当日路径不一致（PN=${pnPath}，本插件=${normalizedSelf}）→ 让位：只读打开、不写模板与 last-updated`,
    pn_path: pnPath,
    self_path: normalizedSelf,
    pn_unreadable: false,
  };
}

/** 命令面板显示名：`handoff` 时加「（只读）」（A6）。 */
export function journalCommandName(mode: JournalMode, base = "打开今日日记"): string {
  return mode === "handoff" ? `${base}（只读）` : base;
}

/** 同秒冲突窗口：PN 文件在本插件写前 1 秒内被改过 → 跳过并计 `suppressed_conflict`。 */
export const CONFLICT_WINDOW_MS = 1000;

/**
 * `suppressed_conflict` 判定（边界表第 3 行）：以 mtime 较新者为准。
 *
 * - `pnMtimeMs === null` = 读不到 PN 文件时间 → 不抑制（本插件按 takeover 正常写）；
 * - `nowMs - pnMtimeMs < 1000` → 抑制本次写（PN 刚写过，后写者整段替换会半写/覆盖）。
 */
export function shouldSuppressConflict(pnMtimeMs: number | null, nowMs: number): boolean {
  if (pnMtimeMs === null || !Number.isFinite(pnMtimeMs)) {
    return false;
  }
  const delta = nowMs - pnMtimeMs;
  return delta >= 0 && delta < CONFLICT_WINDOW_MS;
}

/** 证据/状态栏用的单行摘要（不含换行，`A6` 的 `pn-mode.json` 直接落盘）。 */
export function describeMode(decision: ModeDecision): string {
  return `${decision.mode}：${decision.reason}`.replace(/\s*[\r\n]+\s*/g, " ");
}

/** 让位模式的状态栏文案（边界表第 2 行 / A6）。 */
export const HANDOFF_STATUS = t("features.journal.ec2c4223");

/** 本插件当日路径（与 `journal-ops.journalPathFor` 同形；此处再导一份避免循环依赖）。 */
export function selfJournalPath(folder: string, date: IsoDate): string {
  return normalizeJournalPath(`${folder}/${date}.md`);
}
