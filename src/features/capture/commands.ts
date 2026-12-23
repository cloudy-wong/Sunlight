import { asTFile } from "../../core/util/tfile";
/**
 * P-17 · 采集命令（A1）：`sunlight:capture-uri` / `sunlight:capture-clipboard` /
 * `sunlight:capture-import` 三条命令收在同一处注册，只在 `flags.capture` 为真时注册
 * （失败模式②：三条同生共死，避免只剩两条）。
 *
 * 剪贴板可用性判定（A1「剪贴板为空时前两条置灰」）：
 * - 桌面端 Electron 暴露同步 `clipboard.readText()`，`checkCallback(true)` 直接读真实剪贴板，
 *   为空返回 false → Obsidian 命令面板不给执行（置灰/隐藏由平台决定，本卡只保证返回值）；
 * - 移动端不调 `navigator.clipboard.readText()`（D8-05 / 被否方案②：无用户手势会被 WKWebView 拒绝），
 *   采集走 `mobile-entry` 的采集面板入口。
 *
 * 信封：每次批量写（每 20 条）发一条 C-04 `sunlight:write`（`feature.capture`），
 * 装配层可把任务的 EventBus 传进来；不传时只回调、不发总线（单测/证据可注入 spy）。
 */
import { Notice, Platform, type App, type Command, type TFile } from "obsidian";
import { EventBus, toIsoTimestamp } from "../../core/event-bus/bus";
import type { SunlightSettings } from "../../core/settings/schema";
import { captureFromClipboard, captureFromUri, type CaptureDeps, type CaptureRequest, type CaptureWriteEvent } from "./capture";
import { captureVaultOf, IMPORT_CHUNK_SIZE, importBatch, resolveFolderCase } from "./import-batch";
import { captureDedupeWindowDays, captureFolderOf } from "./settings";
import { registerMobileEntry } from "./mobile-entry";
import { parseClipboard } from "./parse-clipboard";
import { t } from "../../core/i18n/index";

export const CAPTURE_COMMAND_IDS = {
  uri: "capture-uri",
  clipboard: "capture-clipboard",
  import: "capture-import",
} as const;

export type CaptureCommandKind = keyof typeof CAPTURE_COMMAND_IDS;

/** 采集落点：卡面写 `Inbox/`；dev-vault 真实目录名是小写 `inbox`（Obsidian 路径缓存大小写敏感）。 */
export const CAPTURE_FOLDER = "inbox" as const;

/**
 * 确保采集目录存在（含多级）。
 *
 * 为什么需要：`capture.defaultFolder` 默认 `Inbox/Sunlight`，而 `vault.create` 不会自动建父目录；
 * 目录不存在时 create 会抛 ENOENT，命令 Promise 静默失败（无文件、无 Notice）。这里在写盘前
 * 逐级 `createFolder`；宿主没有 createFolder（单测替身）时跳过，保持既有测试口径。
 */
async function ensureCaptureFolder(app: App, folder: string): Promise<void> {
  const get = app.vault.getAbstractFileByPath?.bind(app.vault);
  if (typeof app.vault.createFolder !== "function" || typeof get !== "function") {
    return;
  }
  let current = "";
  for (const segment of folder.split("/").filter((part) => part.length > 0)) {
    current = current.length === 0 ? segment : `${current}/${segment}`;
    if (get(current) !== null) {
      continue;
    }
    try {
      await app.vault.createFolder(current);
    } catch {
      // 并发下目录已由别处创建；后续 create 会给出真实错误。
    }
  }
}

/** 已加载目录的路径（用于复用实际大小写；测试替身没有 getAllLoadedFiles 时返回空）。 */
function existingFolderPaths(app: App): string[] {
  const loaded =
    (app.vault as unknown as { getAllLoadedFiles?: () => Array<{ path: string; children?: unknown }> }).getAllLoadedFiles?.() ?? [];
  return loaded.filter((entry) => Array.isArray(entry.children)).map((entry) => entry.path);
}

export interface CapturePluginHost {
  app: App;
  settings: SunlightSettings;
  addCommand(command: Command): unknown;
}

export interface CaptureCommandResult {
  kind: CaptureCommandKind;
  ok: boolean;
  code?: string;
  paths: string[];
  imported?: number;
  newlyWritten?: number;
  deduped?: number;
  skipped?: number;
  envelopes?: number;
  elapsedMs: number;
  notice?: string;
}

interface ElectronClipboard {
  readText(): string;
}

/** Obsidian 桌面端：`window.require("electron").clipboard` 同步读剪贴板。 */
function electronClipboard(): ElectronClipboard | null {
  const host = window as { require?: (id: string) => unknown };
  if (typeof host.require !== "function") {
    return null;
  }
  try {
    const electron = host.require("electron") as { clipboard?: ElectronClipboard } | null;
    return electron?.clipboard ?? null;
  } catch {
    return null;
  }
}

/** 同步可用性探针（checkCallback 必须同步）：桌面端读真实剪贴板，其余平台视为空。 */
export function readClipboardSync(): string {
  const clipboard = electronClipboard();
  if (clipboard === null) {
    return "";
  }
  try {
    const text = clipboard.readText();
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/**
 * 点击执行时再读一次：
 * 1. 桌面端优先 Electron 同步 `clipboard.readText()`；
 * 2. 其余平台（含移动端）：`navigator.clipboard.readText()`——命令面板/按钮点击是用户手势，Android WebView 允许；
 * 3. 仍失败时退到 Capacitor 的 `Clipboard.read()`（Obsidian 移动端宿主）；
 * 4. 全失败才返回空串，并把失败原因写进 `__SL_CAPTURE__.lastClipboardError` 供排障用。
 */
export async function readClipboardText(): Promise<string> {
  const sync = electronClipboard();
  if (sync !== null) {
    try {
      return sync.readText();
    } catch {
      // 落到下面的异步兜底
    }
  }
  const host = window as unknown as {
    Capacitor?: { Plugins?: Record<string, { read?: () => Promise<{ value?: string }> }> };
  };
  // 移动端 WebView 在无剪贴板权限时 readText() 可能**永不 resolve**（真机实测：点采集后
  // 既无文件也无 Notice），所以每一次读取都必须带超时，超时后继续走下一级兜底。
  const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T | null> => {
    let timer: number | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = window.setTimeout(() => resolve(null), ms);
        }),
      ]).then((value) => {
        if (value === null) {
          recordClipboardError(`${label}:timeout`);
        }
        return value;
      });
    } catch (error) {
      recordClipboardError(`${label}:${error instanceof Error ? error.name : String(error)}`);
      return null;
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  };
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText !== undefined) {
    const text = await withTimeout(navigator.clipboard.readText(), 1200, "navigator");
    if (typeof text === "string") {
      return text;
    }
  }
  const capacitorRead = host.Capacitor?.Plugins?.Clipboard?.read;
  if (typeof capacitorRead === "function") {
    const result = await withTimeout(
      capacitorRead.call(host.Capacitor?.Plugins?.Clipboard) as Promise<{ value?: string }>,
      1200,
      "capacitor",
    );
    if (typeof result?.value === "string") {
      return result.value;
    }
  } else if (Platform.isMobile) {
    recordClipboardError("capacitor:unavailable");
  }
  return "";
}

/** 剪贴板读取失败原因（只做排障留痕，不参与业务判定）。 */
function recordClipboardError(reason: string): void {
  const state = (window as unknown as Record<string, unknown>).__SL_CAPTURE__ as
    | { lastClipboardError?: string }
    | undefined;
  if (state !== undefined) {
    state.lastClipboardError = reason;
  }
}

/** 读上一次剪贴板失败原因；成功读到内容时应为 null。 */
function clipboardErrorOf(): string | null {
  const state = (window as unknown as Record<string, unknown>).__SL_CAPTURE__ as
    | { lastClipboardError?: string }
    | undefined;
  return state?.lastClipboardError ?? null;
}

function publish(result: CaptureCommandResult): CaptureCommandResult {
  const state = (window as unknown as Record<string, unknown>).__SL_CAPTURE__ as
    | { last: CaptureCommandResult | null }
    | undefined;
  if (state !== undefined) {
    state.last = result;
  }
  return result;
}

function notice(text: string): string {
  new Notice(text);
  return text;
}

interface RunCaptureOptions {
  /** `capture-import` 指定 URL 列表文件；缺省用当前活动文件。 */
  file?: TFile | { path: string } | null;
  /** 信封出口（命令装配传 EventBus；单测/证据传 spy）。 */
  emit?: (event: CaptureWriteEvent) => void;
  /** 采集落点（C-03 `capture.defaultFolder`）；缺省 `inbox`。 */
  folder?: string;
  /** 去重窗口（C-03 `capture.dedupeWindowDays`）；缺省 0 = 不过滤。 */
  dedupeWindowDays?: number;
  /** 出网开关（C-03 `privacy.networkEnabled`）；缺省 false = 只写 URL。 */
  networkEnabled?: boolean;
  /** 出网实现由装配层注入（main.ts 是 `requestUrl` 的唯一注入点，见 repo-network-allowlist）。 */
  request?: CaptureRequest;
}

function emitViaBus(bus: EventBus | undefined): ((event: CaptureWriteEvent) => void) | undefined {
  if (bus === undefined) {
    return undefined;
  }
  return (event) => {
    bus.emit("sunlight:write", event, { authorized: true });
  };
}

/**
 * 卡面接口契约：`runCaptureCommand(app, kind)`。
 * `uri`：剪贴板按行拆 URL（1 行 1 条或 N 行 N 条，同一批共用一个 mutationId）；
 * `clipboard`：整段剪贴板正文入一条笔记（P-13 `captureFromClipboard` 语义）；
 * `import`：读活动文件（URL 列表）→ `importBatch`。
 */
export async function runCaptureCommand(
  app: App,
  kind: CaptureCommandKind,
  options: RunCaptureOptions = {},
): Promise<CaptureCommandResult> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsed = (): number => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    return Math.round((now - startedAt) * 1000) / 1000;
  };
  const folder = resolveFolderCase(options.folder ?? CAPTURE_FOLDER, existingFolderPaths(app));
  const dedupeWindowDays = options.dedupeWindowDays ?? 0;
  const networkEnabled = options.networkEnabled === true && options.request !== undefined;
  await ensureCaptureFolder(app, folder);
  const request: CaptureRequest = options.request ?? (async () => ({ status: 0, text: "" }));
  const captureDeps = (): CaptureDeps => ({
    vault: captureVaultOf(app),
    request,
    networkEnabled,
    folder,
    dedupeWindowDays,
    ...(options.emit === undefined ? {} : { emit: options.emit }),
  });

  if (kind === "uri") {
    const text = await readClipboardText();
    const parsed = parseClipboard(text);
    if (parsed.total === 0) {
      const message = notice(t("features.capture.c915f28d"));
      return publish({ kind, ok: false, code: "CAP-EMPTY", paths: [], elapsedMs: elapsed(), notice: message });
    }
    // P1a：不再只写 URL —— 走 captureFromUri（networkEnabled=false 时它按失败笔记写原始 URL，
    // 语义与旧版一致；开启网络时抓页并落正文）。
    const deps = captureDeps();
    const paths: string[] = [];
    let newlyWritten = 0;
    let deduped = 0;
    // 解析阶段就被判坏的行也要计数（审计 F1：重写 uri 分支时丢了 parsed.skipped）。
    let skipped = parsed.skipped.length;
    for (const entry of parsed.entries) {
      const result = await captureFromUri(entry.url, deps);
      if (!result.ok) {
        skipped += 1;
        continue;
      }
      if (result.path !== undefined) {
        paths.push(result.path);
      }
      if (result.deduped) {
        deduped += 1;
      } else {
        newlyWritten += 1;
      }
    }
    const suffix = skipped > 0 ? t("features.capture.36b72be6", { v0: skipped }) : "";
    const message =
      newlyWritten > 0
        ? notice(t("features.capture.f87ffa5b", { v0: suffix }))
        : deduped > 0
          ? notice(t("features.capture.a867d42d"))
          : notice(t("features.capture.44a8476b", { v0: suffix }));
    return publish({
      kind,
      ok: newlyWritten > 0 || deduped > 0,
      code: newlyWritten > 0 ? "CAP-OK" : deduped > 0 ? "CAP-DUPLICATE" : "CAP-BAD-URL",
      paths,
      imported: parsed.total,
      newlyWritten,
      deduped,
      skipped,
      envelopes: newlyWritten,
      elapsedMs: elapsed(),
      notice: message,
    });
  }

  if (kind === "clipboard") {
    const text = await readClipboardText();
    if (text.trim().length === 0) {
      // 区分「真的空」与「读不到」（移动端宿主限制）：后者给出可操作的替代入口。
      const reason = clipboardErrorOf();
      const message = notice(
        reason === null
          ? t("features.capture.c915f28d")
          : t("features.capture.eafbba75", { v0: reason }),
      );
      return publish({ kind, ok: false, code: "CAP-EMPTY", paths: [], elapsedMs: elapsed(), notice: message });
    }
    const result = await captureFromClipboard(
      { text },
      captureDeps(),
    );
    const message = result.ok === true && result.deduped === true ? notice(t("features.capture.a867d42d")) : notice(t("features.capture.2e780190"));
    return publish({
      kind,
      ok: result.ok === true,
      code: result.deduped === true ? "CAP-DUPLICATE" : "CAP-OK",
      paths: result.path === undefined ? [] : [result.path],
      imported: 1,
      newlyWritten: result.deduped === true ? 0 : 1,
      deduped: result.deduped === true ? 1 : 0,
      skipped: 0,
      envelopes: result.deduped === true ? 0 : 1,
      elapsedMs: elapsed(),
      notice: message,
    });
  }

  const file = resolveImportFile(app, options.file);
  if (file === null) {
    const message = notice(t("features.capture.b03f1145"));
    return publish({ kind, ok: false, code: "CAP-NO-FILE", paths: [], elapsedMs: elapsed(), notice: message });
  }
  const result = await importBatch({ vault: captureVaultOf(app) }, { path: file.path }, {
    folder,
    chunk: IMPORT_CHUNK_SIZE,
    emit: options.emit,
    urlCapture: async (url: string) => {
      const captured = await captureFromUri(url, captureDeps());
      return { ok: captured.ok, path: captured.path, deduped: captured.deduped };
    },
  });
  const message = notice(`imported=${result.imported} skipped=${result.skipped.length}`);
  return publish({
    kind,
    ok: true,
    code: "CAP-OK",
    paths: result.paths,
    imported: result.imported,
    newlyWritten: result.newlyWritten,
    deduped: result.deduped,
    skipped: result.skipped.length,
    envelopes: result.envelopes,
    elapsedMs: elapsed(),
    notice: message,
  });
}

function resolveImportFile(
  app: App,
  explicit: TFile | { path: string } | null | undefined,
): TFile | null {
  if (explicit !== null && explicit !== undefined) {
    return asTFile(app.vault.getAbstractFileByPath(explicit.path));
  }
  const active = app.workspace.getActiveFile();
  if (active !== null && active.extension === "md") {
    return active;
  }
  const fallback = app.vault.getAbstractFileByPath(`${CAPTURE_FOLDER}/import-urls.md`);
  return asTFile(fallback);
}

/**
 * 装配入口（main.ts 只加一行）：三条命令 + 移动端采集入口。
 * 只在 `flags.capture` 为真时注册（失败模式②）；`bus` 给定时命令写库也照发 C-04 信封。
 */
export function registerCaptureCommands(
  host: CapturePluginHost,
  bus?: EventBus,
  bridge: { request?: CaptureRequest } = {},
): void {
  const commands = (window as unknown as Record<string, unknown>).__SL_CAPTURE__ as
    | { commandIds: string[]; last: CaptureCommandResult | null; bus: EventBus | null }
    | undefined;
  if (!host.settings.flags.capture) {
    if (commands !== undefined) {
      commands.commandIds = [];
    }
    return;
  }
  const emit = emitViaBus(bus);
  const app = host.app;
  // P1a：设置项在装配时读一次，命令执行时带上（folder / dedupeWindowDays / networkEnabled）。
  const folder = captureFolderOf(host.settings);
  const shared: RunCaptureOptions = {
    folder,
    dedupeWindowDays: captureDedupeWindowDays(host.settings),
    networkEnabled: (host.settings.privacy as { networkEnabled?: boolean } | undefined)?.networkEnabled === true,
    ...(bridge.request === undefined ? {} : { request: bridge.request }),
    ...(emit === undefined ? {} : { emit }),
  };
  // 移动端同步探针读不到剪贴板（无 Electron），但命令必须可执行后才好给出真实原因，
  // 所以移动端一律视为「可能可用」，由 runCaptureCommand 真正读取后再报 CAP-EMPTY / 原因。
  const canReadClipboard = (): boolean => Platform.isMobile || readClipboardSync().trim().length > 0;
  const execute = (kind: CaptureCommandKind): (() => void) => () => {
    void runCaptureCommand(app, kind, shared);
  };

  host.addCommand({
    id: CAPTURE_COMMAND_IDS.uri,
    name: "采集 URI",
    checkCallback: (checking: boolean) => {
      const available = canReadClipboard();
      if (checking) {
        return available;
      }
      void runCaptureCommand(app, "uri", shared);
      return true;
    },
  });
  host.addCommand({
    id: CAPTURE_COMMAND_IDS.clipboard,
    name: "采集剪贴板",
    checkCallback: (checking: boolean) => {
      const available = canReadClipboard();
      if (checking) {
        return available;
      }
      void runCaptureCommand(app, "clipboard", shared);
      return true;
    },
  });
  host.addCommand({
    id: CAPTURE_COMMAND_IDS.import,
    name: "批量导入",
    callback: execute("import"),
  });

  // 排障入口：把「这台设备到底能不能读剪贴板」的探针结果写进 vault 的 QA/，
  // 便于手机端把结果随 vault 同步回电脑排查（真机反馈：手机上读不到剪贴板）。
  host.addCommand({
    id: "clipboard-diagnose",
    name: "诊断：剪贴板可读性",
    callback: () => {
      void (async () => {
        const hostGlobal = window as Window & {
          Capacitor?: { Plugins?: Record<string, unknown> };
        };
        const capabilities = {
          platform: {
            isMobile: Platform.isMobile,
            isDesktop: Platform.isDesktop,
            isDesktopApp: Platform.isDesktopApp,
            isAndroidApp: Platform.isAndroidApp,
            isIosApp: Platform.isIosApp,
          },
          navigatorClipboard:
            typeof navigator === "undefined" || navigator.clipboard === undefined
              ? "missing"
              : typeof navigator.clipboard.readText === "function"
                ? "readText-available"
                : "clipboard-without-readText",
          electronClipboard: electronClipboard() !== null,
          capacitor: hostGlobal.Capacitor === undefined ? "missing" : "present",
          capacitorPlugins:
            hostGlobal.Capacitor?.Plugins === undefined ? [] : Object.keys(hostGlobal.Capacitor.Plugins).slice(0, 40),
        };
        let readText: { ok: boolean; length: number; error?: string } = { ok: false, length: 0 };
        try {
          const text = await readClipboardText();
          readText = { ok: text.length > 0, length: text.length };
        } catch (error) {
          readText = { ok: false, length: 0, error: error instanceof Error ? `${error.name}:${error.message}` : String(error) };
        }
        const report = {
          at: toIsoTimestamp(),
          capabilities,
          readText,
          lastClipboardError: clipboardErrorOf(),
        };
        const path = `QA/clipboard-diagnose-${Date.now()}.json`;
        try {
          await app.vault.adapter.write(path, JSON.stringify(report, null, 2));
          notice(t("features.capture.af72d225", { v0: path }));
        } catch (error) {
          notice(t("features.capture.6731e906", { v0: error instanceof Error ? error.message : String(error) }));
        }
      })();
    },
  });

  (window as unknown as Record<string, unknown>).__SL_CAPTURE__ = {
    commandIds: [
      `sunlight:${CAPTURE_COMMAND_IDS.uri}`,
      `sunlight:${CAPTURE_COMMAND_IDS.clipboard}`,
      `sunlight:${CAPTURE_COMMAND_IDS.import}`,
    ],
    last: null,
    bus: bus ?? null,
    folder,
    chunk: IMPORT_CHUNK_SIZE,
    envelopeTs: toIsoTimestamp(),
  };

  registerMobileEntry(app, (kind) => void runCaptureCommand(app, kind, shared));
}
