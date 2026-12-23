import { asTFile } from "../../core/util/tfile";
/**
 * P-39 / F2 · 日记命令的 Obsidian 装配层（≥ 20 行以外只做注册与适配）。
 *
 * 两条命令（`package.json` 的 `sunlight.commands` 元数据与此对应）：
 *  - `open-journal` → 「Sunlight: 打开今日日记」：走 `journal-ops.openJournal`；
 *  - `writeback-journal` → 「Sunlight: 写回日记字段」：走 `journal-ops.writebackJournal`，
 *    渲染面是 `JournalFieldsModal`（Obsidian Modal，七行），状态栏复用 `.sl-status`。
 *
 * 业务全在 `journal-ops.ts`（零 obsidian import，可被 DOM 级 harness 直接驱动）；本文件只做
 * app.vault / app.metadataCache / app.fileManager / workspace 的适配，保持薄。
 */
import { Modal, Notice, Platform, normalizePath, type App, type TFile } from "obsidian";
import type { SunlightSettings } from "../../core/settings/schema";
import { applyModalA11y } from "../../core/a11y/dialog";
import { setStatusBarMessage } from "../../core/view-kit/status-bar";
import { processFrontMatterSafely } from "../../core/mutation/process";
import {
  DAILY_TEMPLATE_PATH,
  JOURNAL_COMMAND_IDS,
  JOURNAL_COMMAND_NAMES,
  normalizedJournalFolder,
  openJournal as openJournalViaOps,
  writebackJournal,
  type JournalHost,
} from "./journal-ops";
import { localDate, type IsoDate } from "./date";
import { resolveWeatherLocation } from "./cities";
import { openJournal as openJournalOfDay, type JournalOpenDeps, type OpenJournalOutcome } from "./open";
import { renderJournalRows, type JournalRow } from "./panel";
import { fetchWeather } from "./weather";
import {
  detectMode,
  journalCommandName,
  parsePeriodicNotesConfig,
  periodicNotesDataPath,
  selfJournalPath,
  type JournalMode,
  type ModeDecision,
  type ParsedPeriodicNotes,
} from "./mode";
import { t } from "../../core/i18n/index";
import { openJournalPeriod, type JournalPeriod } from "./period";

/** 只要求 main.ts 能提供的最小插件面（便于单测用假插件）。 */
export interface JournalCommandPlugin {
  app: App;
  settings: SunlightSettings;
  addCommand(command: { id: string; name: string; callback: () => void | Promise<void> }): unknown;
}

/** 七字段 Modal：打开时把行画进 `contentEl`，非法行带 `data-invalid="true"`。 */
export class JournalFieldsModal extends Modal {
  private readonly rows: readonly JournalRow[];

  constructor(app: App, rows: readonly JournalRow[]) {
    super(app);
    this.rows = rows;
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.journal.3ff00913"));
    applyModalA11y(this);
    this.contentEl.addClass("sunlight-journal-fields");
    renderJournalRows(this.contentEl, this.rows);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

function fileAt(app: App, path: string): TFile | null {
  return asTFile(app.vault.getAbstractFileByPath(path));
}

/** App → `JournalHost` 适配（读/建/元数据/原子写/打开/Modal/状态栏）。 */
export function createObsidianJournalHost(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  now: () => Date = () => new Date(),
): JournalHost {
  const app = plugin.app;
  return {
    settings: plugin.settings,
    now,
    async read(path: string): Promise<string | null> {
      const file = fileAt(app, path);
      return file === null ? null : app.vault.read(file);
    },
    async create(path: string, text: string): Promise<void> {
      await app.vault.create(path, text);
    },
    async ensureFolder(path: string): Promise<void> {
      if (path === "" || app.vault.getAbstractFileByPath(path) !== null) {
        return;
      }
      let current = "";
      for (const part of path.split("/")) {
        current = current === "" ? part : `${current}/${part}`;
        if (app.vault.getAbstractFileByPath(current) === null) {
          await app.vault.createFolder(current);
        }
      }
    },
    frontmatter(path: string): Record<string, unknown> | null {
      const file = fileAt(app, path);
      return file === null ? null : app.metadataCache.getFileCache(file)?.frontmatter ?? null;
    },
    async processFrontmatter(
      path: string,
      fn: (frontmatter: Record<string, unknown>) => void,
    ): Promise<void> {
      const file = fileAt(app, path);
      if (file === null) {
        throw new Error(`ENOENT: ${path}`);
      }
      await processFrontMatterSafely(
        { vault: app.vault, fileManager: app.fileManager },
        file,
        fn,
      );
    },
    async open(path: string): Promise<void> {
      const file = fileAt(app, path);
      if (file !== null) {
        await app.workspace.getLeaf(false).openFile(file);
      } else {
        await app.workspace.openLinkText(path, "", false);
      }
    },
    render(rows: readonly JournalRow[]): void {
      new JournalFieldsModal(app, rows).open();
    },
    status(message: string): void {
      if (statusEl !== null) {
        setStatusBarMessage(statusEl, message);
      }
    },
  };
}

/** `getAbstractFileByPath` 的返回值分类：TFile 有 `extension`，TFolder 只有 `children`。 */
function abstractKind(entry: unknown): "file" | "folder" | null {
  if (entry === null || entry === undefined) {
    return null;
  }
  return "extension" in (entry as Record<string, unknown>) ? "file" : "folder";
}

/** P-41：PN 判定 + 只读读取到的元数据（证据 `pn-mode.json` 从这里取）。 */
export interface JournalModeState extends ModeDecision {
  /** PN 配置文件状态：`ok` / `missing` / `corrupt`。 */
  pn_status: ParsedPeriodicNotes["status"];
  /** PN 文件 sha256（读不到为 `null`）。 */
  pn_sha256: string | null;
  /** PN 文件 mtime（毫秒；读不到为 `null`）。 */
  pn_mtime_ms: number | null;
  /** PN `daily.enabled`（配置不可读时 `false`）。 */
  pn_enabled: boolean;
  /** 判定用的「现在」（ISO-8601 带偏移）。 */
  detected_at: string;
}

/** 读 PN 的 `data.json` 原文：**只读**，`exists/read` 各一次，不写、不建目录。 */
export async function readPeriodicNotesRaw(
  app: App,
): Promise<{ raw: string | null; status: ParsedPeriodicNotes["status"] }> {
  try {
    const dataPath = periodicNotesDataPath(app.vault.configDir);
    const exists = await app.vault.adapter.exists(dataPath);
    if (!exists) {
      return { raw: null, status: "missing" };
    }
    const raw = await app.vault.adapter.read(dataPath);
    return { raw, status: "ok" };
  } catch {
    return { raw: null, status: "corrupt" };
  }
}

/** sha256（十六进制）：证据里证明 PN 文件前后相等；Node/Electron 渲染进程都有 `crypto.subtle`。 */
async function sha256Hex(text: string): Promise<string | null> {
  try {
    const subtle = window.crypto?.subtle;
    if (subtle === undefined) {
      return null;
    }
    const bytes = new TextEncoder().encode(text);
    const digest = await subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

/**
 * `detectJournalModeForApp(plugin)`：读 PN 三键 → `detectMode` → 带证据字段返回。
 *
 * 只在 `onLayoutReady`/命令执行时调用；不缓存文件内容，不写 PN 文件。
 */
export async function detectJournalModeForApp(
  plugin: JournalCommandPlugin,
  now: () => Date = () => new Date(),
): Promise<JournalModeState> {
  const date = localDate(now());
  const { raw, status } = await readPeriodicNotesRaw(plugin.app);
  const parsed: ParsedPeriodicNotes =
    status === "corrupt"
      ? { status: "corrupt", config: null, detail: `Periodic Notes 配置读取失败：${periodicNotesDataPath(plugin.app.vault.configDir)}` }
      : parsePeriodicNotesConfig(raw, periodicNotesDataPath(plugin.app.vault.configDir));
  const decision = detectMode(parsed, selfJournalPath(normalizedJournalFolder(plugin.settings), date), now());
  // 冲突抑制看的是 PN **当日笔记**的 mtime（open.ts 的 pn.mtimeMs 语义）；
  // data.json 只是配置，编辑配置不应误触发“PN 刚写过日记”。
  let pnMtime: number | null = null;
  if (decision.pn_path !== null) {
    try {
      const stat = await plugin.app.vault.adapter.stat(decision.pn_path);
      pnMtime = typeof stat?.mtime === "number" ? stat.mtime : null;
    } catch {
      pnMtime = null;
    }
  }
  return {
    ...decision,
    pn_status: parsed.status,
    pn_sha256: raw === null ? null : await sha256Hex(raw),
    pn_mtime_ms: pnMtime,
    pn_enabled: parsed.config?.enabled === true,
    detected_at: now().toISOString(),
  };
}

/**
 * P-41 / A6：把注册过的 `open-journal` 命令名改成「打开今日日记（只读）」或原名。
 *
 * Obsidian 的命令面板在打开时读 `app.commands.commands[id].name`，因此原地改名即可生效；
 * 找不到注册项时静默返回（不抛异常，边界表「无未捕获异常」）。
 */
export function syncJournalCommandName(plugin: JournalCommandPlugin, mode: JournalMode): string {
  const name = journalCommandName(mode);
  const commands = (
    plugin.app as unknown as { commands?: { commands?: Record<string, { name?: string }> } }
  ).commands?.commands;
  if (commands !== undefined) {
    for (const [id, command] of Object.entries(commands)) {
      if (id.endsWith(":open-journal") || id === JOURNAL_COMMAND_IDS.openToday) {
        command.name = name;
      }
    }
  }
  return name;
}

/**
 * P-41 装配：`onLayoutReady` 时判定一次模式（附录：模式切换在下次 onLayoutReady 生效）。
 *
 * 只做「读 PN → 改名 → 暴露 `__SL_JOURNAL_MODE__`（设置页/证据读取）」，不碰日记文件。
 */
export function attachJournalMode(plugin: JournalCommandPlugin): void {
  const refresh = async (): Promise<void> => {
    try {
      const state = await detectJournalModeForApp(plugin);
      (window as unknown as Record<string, unknown>).__SL_JOURNAL_MODE__ = state;
      syncJournalCommandName(plugin, state.mode);
    } catch (error) {
      console.warn(`[sunlight] 日记模式判定失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  plugin.app.workspace.onLayoutReady(() => {
    void refresh();
  });
}

/**
 * B4：把「设置 → 城市解析 → fetchWeather」收敛成一个可注入的 weather provider。
 * 日记新建与自动化 `{{weather}}` 共用；`networkEnabled=false` 或城市为空/无法解析时 0 请求。
 */
export function createJournalWeatherProvider(
  settings: Pick<SunlightSettings, "privacy">,
  now: () => Date = () => new Date(),
): () => Promise<string> {
  return async (): Promise<string> => {
    const result = await fetchWeather(localDate(now()), {
      networkEnabled: settings.privacy.networkEnabled,
      location: resolveWeatherLocation(settings.privacy.weatherCity),
    });
    return result.weather;
  };
}

/**
 * P-40：`JournalOpenDeps` 的 Obsidian 适配（`ANCHORS#normalizePath` + `Platform.isMobile`）。
 *
 * 复用 P-39 的 `JournalHost` 做读/建/目录/打开/状态栏；新增的两处平台语义：
 *  - `normalizePath`：路径归一（边界表第 5 行的同名目录冲突靠它 + `getAbstractFileByPath` 判）；
 *  - `weather`：只在**新建**时求值（`networkEnabled=false` 时 P-39 的 `fetchWeather` 立即返回 `""`，
 *    不占 400ms 预算）。
 */
export function createObsidianJournalOpenDeps(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  now: () => Date = () => new Date(),
  modeState: JournalModeState | null = null,
): JournalOpenDeps {
  const app = plugin.app;
  const base = createObsidianJournalHost(plugin, statusEl, now);
  return {
    now,
    folder: normalizedJournalFolder(plugin.settings),
    normalizePath,
    templatePath: DAILY_TEMPLATE_PATH,
    isMobile: Platform.isMobile,
    ...(modeState === null
      ? {}
      : {
          mode: modeState.mode,
          pn: {
            enabled: modeState.pn_enabled,
            mtimeMs: modeState.pn_mtime_ms,
          },
          nowMs: now().getTime(),
        }),
    weather: createJournalWeatherProvider(plugin.settings, now),
    fs: {
      kind(path: string): "file" | "folder" | null {
        return abstractKind(app.vault.getAbstractFileByPath(path));
      },
      read: (path: string) => base.read(path),
      create: (path: string, text: string) => base.create(path, text),
      async write(path: string, text: string): Promise<void> {
        const file = fileAt(app, path);
        if (file === null) {
          throw new Error(`ENOENT: ${path}`);
        }
        // ANCHORS#VaultProcess：一次原子读改写 = 1 个写事件。
        await app.vault.process(file, () => text);
      },
      ensureFolder: (path: string) => base.ensureFolder(path),
      // P-39 / C-01 §6 N-06：date 与文件名不同日时，按文件名日期写回（1 个写事件）。
      processFrontmatter: (path: string, fn: (frontmatter: Record<string, unknown>) => void) =>
        base.processFrontmatter(path, fn),
      status: (message: string) => base.status(message),
    },
    open: (path: string) => base.open(path),
  };
}

/**
 * main.ts 装配的回调（`sunlight:open-journal` 的唯一产品路径）。
 *
 * 异常一律转成 `Notice` 返回 `null`，保证「无未捕获异常」（A6）；`date` 只给证据/测试注入，
 * 生产不传（按 `localDate(now())` 取本地今日，`C-07` §1）。
 */
export async function openTodayJournal(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  options: { now?: () => Date; date?: IsoDate } = {},
): Promise<OpenJournalOutcome | null> {
  const now = options.now ?? (() => new Date());
  try {
    // P-41：命令执行时再判一次模式（PN 配置可能刚被外部改过），并同步命令名与状态栏。
    const modeState = await detectJournalModeForApp(plugin, now);
    (window as unknown as Record<string, unknown>).__SL_JOURNAL_MODE__ = modeState;
    syncJournalCommandName(plugin, modeState.mode);
    const outcome = await openJournalOfDay(
      options.date ?? null,
      createObsidianJournalOpenDeps(plugin, statusEl, now, modeState),
    );
    (window as unknown as Record<string, unknown>).__SL_JOURNAL_LAST__ = { outcome, mode: modeState };
    return outcome;
  } catch (error) {
    new Notice(t("features.journal.c79bd3fc", { v0: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** `writeback-journal` 的注册（P-39 行为不变；生产由 main.ts 单独调用）。 */
export function registerWritebackJournalCommand(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  options: { now?: () => Date } = {},
): void {
  const now = options.now ?? (() => new Date());
  plugin.addCommand({
    id: JOURNAL_COMMAND_IDS.writeback,
    name: t(JOURNAL_COMMAND_NAMES.writeback),
    callback: async () => {
      try {
        await writebackJournal(createObsidianJournalHost(plugin, statusEl, now));
      } catch (error) {
        new Notice(t("features.journal.e66baf8b", { v0: error instanceof Error ? error.message : String(error) }));
      }
    },
  });
}

/**
 * N3：年/月日记命令（用户 2026-12-05 拍板「做年、月、日」）。
 * 日日记仍走 `open-journal`；这里只加 `open-journal-year` / `open-journal-month`。
 */
export function registerJournalPeriodCommands(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  options: { now?: () => Date } = {},
): void {
  const now = options.now ?? (() => new Date());
  const register = (kind: JournalPeriod, id: string, key: string): void => {
    plugin.addCommand({
      id,
      name: t(key),
      callback: async () => {
        try {
          const deps = createObsidianJournalOpenDeps(plugin, statusEl, now);
          await openJournalPeriod(
            { folder: deps.folder, now: () => deps.now(), fs: deps.fs, open: (path) => deps.open(path) },
            kind,
          );
        } catch (error) {
          new Notice(
            t("features.journal.fc243e38", {
              v0: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      },
    });
  };
  register("year", "open-journal-year", "features.journal.5bff3ccc");
  register("month", "open-journal-month", "features.journal.ea03bd66");
  // 周日记（用户 2026-12-07 拍板）：ISO-8601 周，`Journal/2026-W49.md`。
  register("week", "open-journal-week", "features.journal.203b7ce8");
}

/**
 * P-39 的两条命令注册入口（单测 `tests/unit/journal-commands.spec.ts` 直接调它）。
 *
 * 生产装配不再调用本函数：`open-journal` 由 main.ts 的唯一 `addCommand` 行改接 P-40 的
 * `openTodayJournal`（A1 要求「已存在 = 0 写」，与 P-39 的 N-06 写回互斥），`writeback-journal`
 * 由 `registerWritebackJournalCommand` 单独注册；两条命令在命令面板各只出现 1 条。
 */
export function registerJournalCommands(
  plugin: JournalCommandPlugin,
  statusEl: HTMLElement | null,
  options: { now?: () => Date } = {},
): void {
  const now = options.now ?? (() => new Date());
  plugin.addCommand({
    id: JOURNAL_COMMAND_IDS.openToday,
    name: t(JOURNAL_COMMAND_NAMES.openToday),
    callback: async () => {
      try {
        await openJournalViaOps(createObsidianJournalHost(plugin, statusEl, now));
      } catch (error) {
        new Notice(t("features.journal.c79bd3fc", { v0: error instanceof Error ? error.message : String(error) }));
      }
    },
  });
  registerWritebackJournalCommand(plugin, statusEl, options);
}
