/**
 * P-57 · 坏画布隔离（卡面动作序列 4 + 边界表第 3 行）。
 *
 * 口径：
 * - 坏 JSON **只隔离不写回**（失败模式③：`parseCanvas` 的 catch 里绝不能写默认文档）；
 * - 原 `.canvas` 保持坏内容、**不删不覆盖**；副本落 `xxx.canvas.bad`；
 * - 同时写 `xxx.canvas.err.json`，记录 `E-CANVAS-*` 错误码、hash、时间、副本路径（A4 证据）；
 * - `.bad` 已存在时先把它改名成带时间戳的旧副本（保留两份），再写新的 `.bad`；
 * - 「恢复自 .bad」只在用户点按钮时发生：先 `parseCanvas` 校验副本，校验通过才整份写回。
 *
 * 视图面（错误码 + 恢复按钮）在 `conflict-modal.ts` 的 `CanvasErrorModal`；
 * 本文件的 `attachCanvasQuarantine` 把「打开坏画布 → 隔离 → 弹错误面」串起来（main.ts 装配一次）。
 */
import { Notice, type App } from "obsidian";
import { parseCanvas, type CanvasErrorCode } from "./canvas-doc";
import { sha256Hex, utf8Bytes } from "./conflict";
import { CanvasErrorModal, type CanvasErrorSurfaceInfo } from "./conflict-modal";
import { toIsoTimestamp } from "../../core/event-bus/bus";

/** 隔离宿主：读原文、建副本、写错误记录、恢复时整份替换。 */
export interface CanvasQuarantineHost {
  read(path: string): Promise<string>;
  /** `Vault.create`（目标不存在）。 */
  create(path: string, text: string): Promise<unknown>;
  exists(path: string): boolean;
  /** `Vault.process`（恢复时全量替换；`transform` 抛错平台不提交）。 */
  process?(path: string, transform: (data: string) => string): Promise<unknown>;
  /** 覆盖写（`.err.json` 已存在时的回退；优先走 `process`）。 */
  write?(path: string, text: string): Promise<void>;
  /** `Vault.adapter.rename`（`.bad` 轮转用）。 */
  rename?(from: string, to: string): Promise<void> | void;
}

/** `.err.json` 记录的固定形状（A4 证据直接读它）。 */
export interface CanvasErrRecord {
  schema: "sunlight.canvas-err/1";
  /** 坏掉的 `.canvas` 库内路径（原文件，保持原样）。 */
  path: string;
  code: CanvasErrorCode;
  message: string;
  details: Record<string, unknown>;
  /** 坏内容 sha256（证明原文件没被改）。 */
  hash: string;
  size: number;
  /** 隔离时刻（ISO-8601 带偏移，复用 C-04 的时间格式）。 */
  at: string;
  /** `.bad` 副本路径。 */
  bad: string;
  /** `.err.json` 路径。 */
  err: string;
  /** 视图面据此决定是否给「恢复自 .bad」。 */
  recoverable: true;
}

export interface CanvasQuarantineError {
  code: CanvasErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type CanvasQuarantineResult =
  | { ok: true; record: CanvasErrRecord; badPath: string; errPath: string; rotated?: string }
  | { ok: false; code: "E-CANVAS-QUARANTINE"; path: string; error: string };

export interface CanvasRestoreResult {
  ok: boolean;
  path: string;
  badPath: string;
  code?: CanvasErrorCode | "E-CANVAS-QUARANTINE";
  message?: string;
  hash?: string;
  nodes?: number;
  edges?: number;
}

function stampFor(atMs: number): string {
  const date = new Date(atMs);
  const pad = (value: number, width = 2): string =>
    String(Math.trunc(Math.abs(value))).padStart(width, "0");
  return (
    `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

async function writeTextFile(host: CanvasQuarantineHost, path: string, text: string): Promise<void> {
  if (host.exists(path)) {
    if (host.process !== undefined) {
      await host.process(path, () => text);
      return;
    }
    if (host.write !== undefined) {
      await host.write(path, text);
      return;
    }
  }
  await host.create(path, text);
}

/**
 * A4：把坏画布隔离成 `xxx.canvas.bad` + `xxx.canvas.err.json`。
 *
 * 原文件一个字节都不动（不删、不重写）；`.bad` 冲突时先把旧 `.bad` 轮转成
 * `xxx.canvas.bad-YYYYMMDD-HHmmss`，两份都保留（边界表第 3 行）。
 */
export async function quarantineCanvas(
  host: CanvasQuarantineHost,
  path: string,
  error: CanvasQuarantineError,
  options: { now?: number } = {},
): Promise<CanvasQuarantineResult> {
  const at = options.now ?? Date.now();
  let text: string;
  try {
    text = await host.read(path);
  } catch (cause) {
    return {
      ok: false,
      code: "E-CANVAS-QUARANTINE",
      path,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const hash = sha256Hex(text);
  const badPath = `${path}.bad`;
  const errPath = `${path}.err.json`;
  let rotated: string | undefined;

  try {
    if (host.exists(badPath)) {
      const base = `${badPath}-${stampFor(at)}`;
      let candidate = base;
      let suffix = 1;
      while (host.exists(candidate)) {
        suffix += 1;
        candidate = `${base}-${suffix}`;
      }
      if (host.rename !== undefined) {
        await host.rename(badPath, candidate);
      } else {
        // 没有 rename 能力时退化为「读旧副本 → 建新副本」，同样保留两份。
        const previous = await host.read(badPath);
        await host.create(candidate, previous);
      }
      rotated = candidate;
    }
    await host.create(badPath, text);
  } catch (cause) {
    return {
      ok: false,
      code: "E-CANVAS-QUARANTINE",
      path,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const record: CanvasErrRecord = {
    schema: "sunlight.canvas-err/1",
    path,
    code: error.code,
    message: error.message,
    details: error.details ?? {},
    hash,
    size: utf8Bytes(text),
    at: toIsoTimestamp(at),
    bad: badPath,
    err: errPath,
    recoverable: true,
  };

  try {
    await writeTextFile(host, errPath, `${JSON.stringify(record, null, 2)}\n`);
  } catch (cause) {
    return {
      ok: false,
      code: "E-CANVAS-QUARANTINE",
      path,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const result: CanvasQuarantineResult = { ok: true, record, badPath, errPath };
  if (rotated !== undefined) {
    result.rotated = rotated;
  }
  return result;
}

/**
 * A4 的「恢复自 .bad」：先校验 `.bad` 能解析，再整份替换原 `.canvas`。
 *
 * 校验不过 → 不写盘、返回 `E-CANVAS-SHAPE`；原件与副本都保留（不删证据）。
 */
export async function restoreFromBad(
  host: CanvasQuarantineHost,
  path: string,
  options: { badPath?: string } = {},
): Promise<CanvasRestoreResult> {
  const badPath = options.badPath ?? `${path}.bad`;
  let text: string;
  try {
    text = await host.read(badPath);
  } catch (cause) {
    return {
      ok: false,
      path,
      badPath,
      code: "E-CANVAS-QUARANTINE",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const parsed = parseCanvas(text);
  if (!parsed.ok) {
    return { ok: false, path, badPath, code: parsed.error.code, message: parsed.error.message };
  }

  try {
    if (host.exists(path) && host.process !== undefined) {
      await host.process(path, () => text);
    } else if (host.exists(path) && host.write !== undefined) {
      await host.write(path, text);
    } else {
      await host.create(path, text);
    }
  } catch (cause) {
    return {
      ok: false,
      path,
      badPath,
      code: "E-CANVAS-QUARANTINE",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }

  return {
    ok: true,
    path,
    badPath,
    hash: sha256Hex(text),
    nodes: parsed.value.nodes.length,
    edges: parsed.value.edges.length,
  };
}

/* ------------------------------------------------------------------------- */
/* 生产适配：Obsidian `app.vault` → 隔离宿主；`file-open` → 隔离 → 错误面。     */
/* ------------------------------------------------------------------------- */

/** `app.vault` 的最小结构化接口（形状以 `ANCHORS#VaultProcess` 现场核验为准）。 */
export interface CanvasVaultLike {
  read(file: unknown): Promise<string>;
  create(path: string, data: string): Promise<unknown>;
  process(file: unknown, fn: (data: string) => string): Promise<unknown>;
  getAbstractFileByPath(path: string): unknown;
  /** P-57 现场结论：坏 JSON 画布在 Obsidian 1.15.1 里**打不开**（`file-open` 不触发），
   *  所以坏内容的检测点是 `vault.on("modify")`（文件被改坏的那一刻）。 */
  on?(name: string, callback: (file: CanvasFileRefLike) => void): unknown;
  offref?(ref: unknown): void;
  adapter?: {
    rename?(from: string, to: string): Promise<void> | void;
    write?(path: string, data: string): Promise<void>;
  };
}

export interface CanvasFileRefLike {
  path: string;
  extension?: string;
}

/** 把 `app.vault` 包成 `CanvasQuarantineHost`（生产路径；Node 单测用等价替身）。 */
export function quarantineHost(vault: CanvasVaultLike): CanvasQuarantineHost {
  const fileRef = (path: string): unknown => vault.getAbstractFileByPath(path) ?? { path };
  const host: CanvasQuarantineHost = {
    read: (path) => vault.read(fileRef(path)),
    create: (path, text) => vault.create(path, text),
    exists: (path) => vault.getAbstractFileByPath(path) !== null,
    process: (path, transform) => vault.process(fileRef(path), transform),
  };
  const adapter = vault.adapter;
  if (adapter?.rename !== undefined) {
    host.rename = (from, to) => adapter.rename?.(from, to);
  }
  if (adapter?.write !== undefined) {
    host.write = (path, text) => adapter.write?.(path, text) as Promise<void>;
  }
  return host;
}

/** 隔离附件的可观测状态（A4 证据会读 `handled`）。 */
export interface CanvasQuarantineAttachment {
  host: CanvasQuarantineHost;
  /** 本次会话已隔离过的路径 → 记录（避免反复弹窗）。 */
  handled: Map<string, CanvasErrRecord>;
  /** 手动检查一次（`file-open` 回调与证据脚本共用）。 */
  check(path: string): Promise<CanvasErrRecord | null>;
  /** 从 `.bad` 恢复（错误面按钮的回调）。 */
  restore(path: string): Promise<CanvasRestoreResult>;
  detach(): void;
}

export interface CanvasQuarantinePluginLike {
  app: {
    vault: CanvasVaultLike;
    workspace: {
      on(name: string, callback: (file: CanvasFileRefLike | null) => void): unknown;
      offref?(ref: unknown): void;
    };
  };
  registerEvent?(ref: unknown): void;
}

export interface CanvasQuarantineOptions {
  now?: () => number;
  /** 错误面；缺省 = `CanvasErrorModal`。测试可注入替身。 */
  showError?: (info: CanvasErrorSurfaceInfo, ctx: { restore: () => Promise<boolean> }) => void;
  notify?: (message: string) => void;
}

/**
 * 装配「视图打开坏画布」链路：`workspace.on("file-open")` → 读 → `parseCanvas` 失败才隔离。
 *
 * 注意：**解析成功什么都不做**（P-55/P-56 的画布仍由 Obsidian 原生视图打开）；
 * 这里只兜底坏 JSON，不在视图打开时做任何写盘冲突判定（guard 只在写入瞬间做）。
 */
export function attachCanvasQuarantine(
  plugin: CanvasQuarantinePluginLike,
  options: CanvasQuarantineOptions = {},
): CanvasQuarantineAttachment {
  const host = quarantineHost(plugin.app.vault);
  const handled = new Map<string, CanvasErrRecord>();
  const notify = options.notify ?? ((message: string) => new Notice(message));
  let disposed = false;

  const restore = async (path: string): Promise<CanvasRestoreResult> => {
    const restored = await restoreFromBad(host, path);
    if (restored.ok) {
      handled.delete(path);
      notify(`已从 .bad 恢复「${path}」`);
    } else {
      notify(`恢复失败（${restored.code ?? "E-CANVAS-QUARANTINE"}）：${restored.message ?? ""}`);
    }
    return restored;
  };

  const show = options.showError ??
    ((info: CanvasErrorSurfaceInfo, ctx: { restore: () => Promise<boolean> }) => {
      new CanvasErrorModal(plugin.app as unknown as App, info, { onRestore: ctx.restore }).open();
    });

  const check = async (path: string): Promise<CanvasErrRecord | null> => {
    if (disposed) {
      return null;
    }
    const previous = handled.get(path);
    if (previous !== undefined) {
      return previous;
    }
    let text: string;
    try {
      text = await host.read(path);
    } catch {
      return null;
    }
    const parsed = parseCanvas(text);
    if (parsed.ok) {
      return null;
    }
    const quarantined = await quarantineCanvas(host, path, parsed.error, {
      now: options.now?.() ?? Date.now(),
    });
    if (!quarantined.ok) {
      notify(`坏画布隔离失败：${quarantined.error}`);
      return null;
    }
    handled.set(path, quarantined.record);
    show(
      {
        code: quarantined.record.code,
        message: quarantined.record.message,
        path,
        badPath: quarantined.record.bad,
        errPath: quarantined.record.err,
      },
      {
        restore: async () => {
          const restored = await restore(path);
          return restored.ok;
        },
      },
    );
    return quarantined.record;
  };

  const callback = (file: CanvasFileRefLike | null): void => {
    if (file === null || !/\.canvas$/i.test(file.path)) {
      return;
    }
    void check(file.path);
  };
  const openRef = plugin.app.workspace.on("file-open", callback);
  plugin.registerEvent?.(openRef);
  // 坏 JSON 画布打不开（file-open 不触发），真正可靠的检测点是「文件被改坏/坏文件被放进库」那一刻。
  const vaultRefs: unknown[] = [];
  for (const name of ["modify", "create"] as const) {
    const ref = plugin.app.vault.on?.(name, (file) => callback(file ?? null));
    if (ref !== undefined) {
      vaultRefs.push(ref);
      plugin.registerEvent?.(ref);
    }
  }

  return {
    host,
    handled,
    check,
    restore,
    detach(): void {
      disposed = true;
      plugin.app.workspace.offref?.(openRef);
      for (const ref of vaultRefs) {
        plugin.app.vault.offref?.(ref);
      }
    },
  };
}
