/**
 * P-40 / F2 · 「打开今日日记」的产品编排（`sunlight:open-journal` 的唯一实现）。
 *
 * 口径（卡面「算法」段 / A1 / A2 / A3 / A4 / P-39 `N-06`）：
 *  1. `localDate(now)` 取**本地**日历日（`C-07` §1），再用 `normalizePath(folder + "/" + date + ".md")`
 *     算当日路径——不扫库、不重建索引（被否方案③：等 `metadataCache` 200ms 会让 p95 顶到 620ms）；
 *  2. 路径已存在且是文件：
 *     - frontmatter `date` 已等于文件名日期 → 直接 `leaf.openFile` **一次**，写 0 次（A1）；
 *     - `date` 与文件名不同日（含缺失）→ 按 `C-01` §6 `N-06` 以文件名日期写回**一次**（P-39 口径：
 *       `applyJournalPatch` + `processFrontMatter`），再打开；正文与未知字段逐字保留；
 *  3. 路径不存在 → `ensureJournal` 一次写入建好（七字段 + 标记段 + 模板正文，A3/A4）；
 *  4. 路径被同名目录占用 → 不创建、状态栏 1 行提示、不抛异常（边界表第 5 行）；
 *  5. 移动端（`isMobile`）→ 先打开空日记，再异步补写模板（边界表第 6 行）。
 *
 * 纯编排 + 宿主注入：本文件零 `obsidian` import（`normalizePath` 由 Obsidian 适配层按
 * `ANCHORS#normalizePath` 注入），因此同一份产品代码可被单测、磁盘证据脚本与 Obsidian 共用。
 */

import { isValidIsoDate, localDate, type IsoDate } from "./date";
import { t } from "../../core/i18n/index";
import { ensureJournal, type EnsureJournalResult, type JournalFileSystem } from "./create";
import { applyJournalPatch } from "./fields";
import { fillJournalTemplate } from "./fill";
import { appendJournalSegment } from "./append";
import { DAILY_TEMPLATE_PATH, splitJournalNote } from "./journal-ops";
import { computeFillId, countMarkers, findMarkerFillIds, markerLine } from "./marker";
import { HANDOFF_STATUS, shouldSuppressConflict, type JournalMode } from "./mode";
import { NOTE_SCHEMA_VERSION, schemaVersionOf } from "./migrate";

/** 打开命令需要的宿主能力（生产在 `commands.ts` 适配 `app.vault` / `workspace` 等）。 */
export interface JournalOpenDeps {
  now(): Date;
  /** `journal.folder`（已按 `normalizedJournalFolder` 归一）。 */
  folder: string;
  /** `ANCHORS#normalizePath`：Obsidian 适配层注入真实实现，单测注入等价纯函数。 */
  normalizePath(path: string): string;
  fs: JournalFileSystem;
  /** 模板路径；缺省 `Templates/Daily.md`。 */
  templatePath?: string;
  /** 新建时写进 `weather` 的值（离线为 `""`）；函数形态只在需要新建时才求值。 */
  weather?: string | (() => Promise<string>);
  /** `Platform.isMobile`（边界表第 6 行）。 */
  isMobile?: boolean;
  /** P-41：与 Periodic Notes 的判定结果（缺省 `takeover`，即 P-40 行为不变）。 */
  mode?: JournalMode;
  /** P-41：PN 当日文件可读时的 `{enabled, mtimeMs}`；`mtimeMs=null` = 读不到时间。 */
  pn?: { enabled: boolean; mtimeMs: number | null };
  /** P-41：本次执行的「现在」（毫秒）；缺省取 `deps.now()`。 */
  nowMs?: number;
  /** 打开文件（`workspace.getLeaf(false).openFile`）。 */
  open(path: string): Promise<void>;
}

/** 一次执行的可断言结果（A1–A4 的证据字段都从这里取）。 */
export interface OpenJournalOutcome {
  path: string;
  date: IsoDate;
  created: boolean;
  /** 本次执行的**写事件**条数：已存在=0（A1），N-06 日期纠正=1（P-39 边界表第 1 行），
   *  新建=1（A3），移动端先开后补=2。 */
  writes: 0 | 1 | 2;
  fillId: string;
  skipped: EnsureJournalResult["skipped"];
  /** P-39 / `C-01` §6 `N-06`：已存在日记的 frontmatter `date` ≠ 文件名日期，已按文件名日期写回。 */
  n06: boolean;
  markerCount: number;
  templateUsed: boolean;
  templateMissing: boolean;
  openedBeforeFill: boolean;
  /** `open(path)` 调用次数（A1：必须恰好 1 次，无二次跳转）。 */
  openCalls: number;
  /** P-41：本次执行采用的模式（`handoff` 时只读）。 */
  mode: JournalMode;
  /** P-41：只读打开（`handoff` 或 `schemaVersion > 2` 的 `N-01`），写 0 次。 */
  readOnly: boolean;
  /** P-41：v1 遗留日记（无 `type`、无标记）末尾补了 1 段模板正文（A1）。 */
  appended: boolean;
  /** P-41：检测到 PN 在 1 秒内写过 → 跳过本次写（边界表第 3 行）。 */
  suppressedConflict: boolean;
}

/**
 * 新建时才求值的天气串：`deps.weather` 可以是固定值（离线 `""`）或异步解析器
 * （生产 = P-39 的 `fetchWeather`，`networkEnabled=false` 时立即返回 `""`，不拖慢 400ms 预算）。
 */
async function resolveWeather(deps: JournalOpenDeps): Promise<string> {
  if (typeof deps.weather === "function") {
    return deps.weather();
  }
  return deps.weather ?? "";
}

/**
 * 同一路径的在途执行表（边界表第 4 行：同一毫秒双击，第二次命中 `(path,date,fillId)`）。
 *
 * 键 = 归一后的当日路径；第一次执行 settle 即删除，避免跨测试/跨天残留。
 */
const inFlight = new Map<string, Promise<OpenJournalOutcome>>();

/**
 * `openJournal(date)`（卡面「接口契约」）：`date` 缺省 = 本地今日。
 *
 * 已存在分支只读一次正文（判 0 字节）后直接打开；新建分支一次写入后打开。
 * 同 tick 的第二次调用共享第一次的在途执行，写 0 次并返回同一路径。
 */
export async function openJournal(
  date: IsoDate | null | undefined,
  deps: JournalOpenDeps,
): Promise<OpenJournalOutcome> {
  const day = date ?? localDate(deps.now());
  if (!isValidIsoDate(day)) {
    throw new RangeError(`openJournal: 非法日期 ${String(day)}`);
  }
  const templatePath = deps.templatePath ?? DAILY_TEMPLATE_PATH;
  const path = deps.normalizePath(`${deps.folder}/${day}.md`);

  const running = inFlight.get(path);
  if (running !== undefined) {
    const shared = await running;
    return { ...shared, writes: 0, created: false };
  }

  const task = runOpenJournal(day, path, templatePath, deps);
  inFlight.set(path, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(path) === task) {
      inFlight.delete(path);
    }
  }
}

/** 单次执行的实体（`openJournal` 负责日期/路径归一与在途去重）。 */
async function runOpenJournal(
  day: IsoDate,
  path: string,
  templatePath: string,
  deps: JournalOpenDeps,
): Promise<OpenJournalOutcome> {
  const kind = deps.fs.kind(path);
  const mode: JournalMode = deps.mode ?? "takeover";
  const nowMs = deps.nowMs ?? deps.now().getTime();
  const makeOutcome = (
    partial: Partial<OpenJournalOutcome> & Pick<OpenJournalOutcome, "path" | "date">,
  ): OpenJournalOutcome => ({
    created: false,
    writes: 0,
    fillId: computeFillId(path, templatePath, day),
    skipped: "none",
    markerCount: 0,
    templateUsed: false,
    templateMissing: false,
    openedBeforeFill: false,
    openCalls: 1,
    n06: false,
    mode,
    readOnly: mode === "handoff",
    appended: false,
    suppressedConflict: false,
    ...partial,
  });

  if (kind === "folder") {
    // 边界表第 5 行：不动文件、不抛异常，交给状态栏 1 行提示（ensureJournal 内的同款文案）。
    const outcome = await ensureJournal(path, null, {
      fs: deps.fs,
      date: day,
      templatePath,
      weather: await resolveWeather(deps),
    });
    return makeOutcome({
      path,
      date: day,
      created: false,
      writes: 0,
      fillId: outcome.fillId,
      skipped: "folder-conflict",
      markerCount: 0,
      templateUsed: false,
      templateMissing: false,
      openedBeforeFill: false,
      openCalls: 0,
      n06: false,
    });
  }

  if (kind === null && mode === "handoff") {
    // 让位模式：当日文件不存在也不创建（写 0 次），只给状态栏 1 行说明（边界表第 2 行）。
    deps.fs.status(HANDOFF_STATUS);
    return makeOutcome({
      path,
      date: day,
      created: false,
      writes: 0,
      openCalls: 0,
      readOnly: true,
      skipped: "none",
    });
  }

  if (kind === "file") {
    const text = (await deps.fs.read(path)) ?? "";

    // P-41 / 边界表第 2 行：`handoff` 分支在 return 前不调用任何写函数（只读打开）。
    if (mode === "handoff") {
      deps.fs.status(HANDOFF_STATUS);
      await deps.open(path);
      return makeOutcome({
        path,
        date: day,
        created: false,
        writes: 0,
        fillId: findMarkerFillIds(text)[0] ?? computeFillId(path, templatePath, day),
        skipped: "content",
        markerCount: countMarkers(text),
        openCalls: 1,
        readOnly: true,
      });
    }

    // P-41 / C-01 §6 N-01：`schemaVersion > 2` = 未来版本 → 只读打开、文件零改动。
    const version = schemaVersionOf(splitJournalNote(text).frontmatter);
    if (version > NOTE_SCHEMA_VERSION) {
      deps.fs.status(t("features.journal.4c9a2d3d", { v0: version, v1: NOTE_SCHEMA_VERSION }));
      await deps.open(path);
      return makeOutcome({
        path,
        date: day,
        created: false,
        writes: 0,
        fillId: findMarkerFillIds(text)[0] ?? computeFillId(path, templatePath, day),
        skipped: "content",
        markerCount: countMarkers(text),
        openCalls: 1,
        readOnly: true,
      });
    }

    // P-41 / 边界表第 3 行：`takeover` 且 PN 已启用、本插件写前 1 秒内被 PN 改过 → 跳过本次写。
    if (deps.pn?.enabled === true && shouldSuppressConflict(deps.pn.mtimeMs, nowMs)) {
      deps.fs.status(t("features.journal.8f8f4017"));
      await deps.open(path);
      return makeOutcome({
        path,
        date: day,
        created: false,
        writes: 0,
        fillId: findMarkerFillIds(text)[0] ?? computeFillId(path, templatePath, day),
        skipped: "content",
        markerCount: countMarkers(text),
        openCalls: 1,
        suppressedConflict: true,
      });
    }

    if (text.trim() === "") {
      // 边界表第 1 行：文件在但 0 字节 → 视为缺内容，走一次 process 补模板，再打开。
      const template = await deps.fs.read(templatePath);
      const filled = await ensureJournal(path, template, {
        fs: deps.fs,
        date: day,
        templatePath,
        weather: await resolveWeather(deps),
      });
      await deps.open(path);
      return makeOutcome({
        path,
        date: day,
        created: false,
        writes: filled.writes,
        fillId: filled.fillId,
        skipped: filled.skipped,
        markerCount: filled.markerCount,
        templateUsed: filled.templateUsed,
        templateMissing: filled.templateMissing,
        openedBeforeFill: false,
        openCalls: 1,
        n06: false,
      });
    }

    // P-39 / C-01 §6 N-06：date 与文件名不同日（含缺失）→ 以文件名日期写回 1 次再打开。
    // 与 P-39 `journal-ops.openJournal` 同一口径：`applyJournalPatch(current, { date }, day)`，
    // 只走 `processFrontMatter` 一次，正文与未知字段逐字保留。
    const n06 = await correctDateIfNeeded(deps.fs, path, day, text);
    const current = n06 ? ((await deps.fs.read(path)) ?? text) : text;

    // P-41 / A1：v1 遗留日记（无 `type`、无标记）→ 末尾只追加 1 段模板正文，前 12 行逐字保留。
    // 已有 `type` 的日记（P-40 A1）走 `planJournalAppend` 的 `typed` 分支，保持 0 写。
    const delta = await appendLegacySegment(deps, path, day, templatePath, current);
    const after = delta.text;
    const writes = (n06 ? 1 : 0) + (delta.plan.action === "append" ? 1 : 0);
    if (delta.plan.action === "append") {
      await deps.fs.write(path, after);
    }
    await deps.open(path);
    const markerIds = findMarkerFillIds(after);
    const fillId = markerIds[0] ?? computeFillId(path, templatePath, day);
    return makeOutcome({
      path,
      date: day,
      created: false,
      writes: writes as 0 | 1 | 2,
      fillId,
      skipped: markerIds.length > 0 ? "marker" : "content",
      markerCount: countMarkers(after),
      templateUsed: delta.plan.action === "append",
      openCalls: 1,
      n06,
      appended: delta.plan.action === "append",
    });
  }

  const template = await deps.fs.read(templatePath);
  const openBeforeFill =
    deps.isMobile === true
      ? async (): Promise<void> => {
          await deps.open(path);
        }
      : undefined;
  const result = await ensureJournal(path, template, {
    fs: deps.fs,
    date: day,
    templatePath,
    weather: await resolveWeather(deps),
    ...(openBeforeFill === undefined ? {} : { openBeforeFill }),
  });
  let openCalls = 0;
  if (!result.openedBeforeFill) {
    await deps.open(path);
    openCalls = 1;
  }
  return makeOutcome({
    path,
    date: day,
    created: result.created,
    writes: result.writes,
    fillId: result.fillId,
    skipped: result.skipped,
    markerCount: result.markerCount,
    templateUsed: result.templateUsed,
    templateMissing: result.templateMissing,
    openedBeforeFill: result.openedBeforeFill,
    openCalls,
    n06: false,
  });
}

/**
 * 计算并返回「v1 遗留日记补段」的计划与最终文本（不落盘）。
 *
 * 模板缺失（`ensureJournal` 的 `AU01` 分支）时没有可追加的正文段 → `skip("template-empty")`；
 * 已有标记或已有 `type` 的日记一律 `skip`（标记优先 / P-40 A1 回归护栏）。
 */
async function appendLegacySegment(
  deps: JournalOpenDeps,
  path: string,
  day: IsoDate,
  templatePath: string,
  current: string,
): Promise<{ text: string; plan: ReturnType<typeof appendJournalSegment>["plan"] }> {
  const template = await deps.fs.read(templatePath);
  if (template === null) {
    return { text: current, plan: { action: "skip", reason: "template-empty", segment: "", segmentLines: 0, prefixBodyLines: 0, addType: false, markerCountAfter: 0 } };
  }
  const filled = fillJournalTemplate(template, { date: day, title: day, weather: "" });
  const body = splitJournalNote(filled).body;
  const result = appendJournalSegment(current, {
    marker: markerLine(computeFillId(path, templatePath, day)),
    templateBody: body,
  });
  return { text: result.text, plan: result.plan };
}

/**
 * `C-01` §6 `N-06`：frontmatter `date` 与文件名日期不同日（或缺失）→ 以文件名日期写回一次。
 *
 * 与 P-39 `journal-ops.openJournal` 的既有分支同口径（`applyJournalPatch` 只在内存对象上改，
 * 落盘由 `processFrontmatter` 一次完成）；`date` 已等于文件名日期时**零写**（A1 的主路径）。
 *
 * 返回 true = 真的写了（1 个写事件），false = 无需纠正。
 */
async function correctDateIfNeeded(
  fs: JournalFileSystem,
  path: string,
  day: IsoDate,
  text: string,
): Promise<boolean> {
  const frontmatter = splitJournalNote(text).frontmatter;
  if (frontmatter.date === day) {
    return false;
  }
  await fs.processFrontmatter(path, (current) => {
    applyJournalPatch(current, { date: day }, day);
  });
  return true;
}
