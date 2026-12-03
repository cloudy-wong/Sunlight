/**
 * P-49 · 导出并发锁（`.export.lock`，覆盖 F6/L4 A4 的「两任务同目标只允许 1 个」）。
 *
 * 契约（卡面第 3 节动作 5 + 边界表第 5 行 + 深度附录接口契约）：
 *  - 锁文件固定名 `.export.lock`，内容 `{pid, startedAt}`（`startedAt` = 毫秒时间戳）；
 *  - 锁已存在且未过期 → `{ok:false, code:"D007", holderPid}`，**不做任何产品写入**；
 *  - `now - startedAt > 600_000ms`（10 分钟）视为过期：删掉旧锁再抢，避免崩溃后永久 `D007`；
 *  - `release()` 只删「自己写的那把锁」：pid 与 startedAt 都对上才删，防止误删后来者；
 *  - 成功/异常路径都由调用方 `finally` 调 `release()`（`export-guard.ts`）。
 *
 * 为什么是同步的：卡面 `acquireLock(targetDir)` 是同步签名，且并发判定的正确性依赖
 * 「同一 tick 内先到先得」——异步 `exists → write` 之间会留竞态窗口。宿主用同步文件 API
 * （`node:fs` 或 Obsidian 的同步适配层）注入；`configureExportLock(host)` 装配默认宿主。
 *
 * 0 依赖（不 import obsidian / node:fs）：Node 单测与 Obsidian 渲染进程跑同一份实现。
 */

/** 锁文件名（固定在目标目录下）。 */
export const EXPORT_LOCK_NAME = ".export.lock";
/** 过期阈值：10 分钟（卡面「超时 600s 视为过期可抢占」）。 */
export const EXPORT_LOCK_STALE_MS = 600_000;

/** 锁文件内容。 */
export interface ExportLockRecord {
  pid: number;
  /** 毫秒时间戳（`Date.now()` 口径）。 */
  startedAt: number;
}

/** 同步文件宿主（`node:fs` 直接满足；Obsidian 场景由装配层提供同步实现）。 */
export interface ExportLockHost {
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  existsSync(path: string): boolean;
  readFileSync(path: string): string;
  writeFileSync(path: string, data: string): void;
  removeSync(path: string): void;
}

export interface AcquireLockOptions {
  /** 默认 `process.pid`（浏览器里无 process 时退回 0，证据侧显式传）。 */
  pid?: number;
  now?: () => number;
}

export type AcquireLockResult =
  | { ok: true; record: ExportLockRecord; release: () => void }
  | { ok: false; code: "D007"; holderPid: number };

/** 锁通路 IO 失败（EACCES/EPERM/EROFS…）；调用方归一为 `D005`，不重试。 */
export class ExportLockIoError extends Error {
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "ExportLockIoError";
    this.cause = cause;
  }
}

/** 目标目录下的锁文件路径（统一 `/` 分隔，不拼盘符）。 */
export function lockPath(targetDir: string): string {
  return `${targetDir.replace(/[\\/]+$/, "")}/${EXPORT_LOCK_NAME}`;
}

function defaultPid(): number {
  const scope = globalThis as { process?: { pid?: number } };
  return typeof scope.process?.pid === "number" ? scope.process.pid : 0;
}

function isRecord(value: unknown): value is ExportLockRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<ExportLockRecord>;
  return typeof candidate.pid === "number" && typeof candidate.startedAt === "number";
}

/** 读锁；不存在或内容损坏返回 `null`（损坏按「未知持有者」处理，过期判定交给 `acquireLock`）。 */
export function readLock(targetDir: string, host: ExportLockHost = requireHost()): ExportLockRecord | null {
  const path = lockPath(targetDir);
  if (!host.existsSync(path)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(host.readFileSync(path));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 锁是否过期（`startedAt` 非有限数同样按过期处理，避免坏锁死锁）。 */
export function isLockStale(record: ExportLockRecord, now: number, staleMs = EXPORT_LOCK_STALE_MS): boolean {
  if (!Number.isFinite(record.startedAt)) {
    return true;
  }
  return now - record.startedAt > staleMs;
}

/** 锁文件是否存在（证据侧收尾断言用；不读内容）。 */
export function hasLock(targetDir: string, host?: ExportLockHost): boolean {
  const fs = host ?? requireHost();
  return fs.existsSync(lockPath(targetDir));
}

let defaultHost: ExportLockHost | null = null;
let defaultOptions: AcquireLockOptions = {};

/** 装配默认同步宿主（生产/证据各调一次；重复调覆盖）。 */
export function configureExportLock(host: ExportLockHost, options: AcquireLockOptions = {}): void {
  defaultHost = host;
  defaultOptions = options;
}

export function resetExportLock(): void {
  defaultHost = null;
  defaultOptions = {};
}

function requireHost(): ExportLockHost {
  if (defaultHost === null) {
    throw new Error("P-49 acquireLock: 未配置默认 ExportLockHost（先调 configureExportLock）");
  }
  return defaultHost;
}

/**
 * 抢锁：`mkdir -p targetDir` → 读旧锁 → 过期则删 → 写 `{pid, startedAt}`。
 * IO 失败抛 `ExportLockIoError`（由 `exportDeck` 归一为 `D005`）；锁存在且未过期返回 `D007`。
 */
export function acquireLock(
  targetDir: string,
  host?: ExportLockHost,
  options?: AcquireLockOptions,
): AcquireLockResult {
  const fs = host ?? requireHost();
  const merged: AcquireLockOptions = { ...defaultOptions, ...options };
  const pid = merged.pid ?? defaultPid();
  const now = merged.now ?? Date.now;
  const dir = targetDir.replace(/[\\/]+$/, "");
  const path = lockPath(dir);

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    // 目录已存在时不同平台抛 EEXIST/EPERM 的情况不同；已存在就继续。
    if (!fs.existsSync(dir)) {
      throw new ExportLockIoError(`mkdir ${dir} 失败`, error);
    }
  }

  if (fs.existsSync(path)) {
    const holder = readLock(dir, fs);
    const startedAt = holder?.startedAt ?? 0;
    const stale = holder === null || isLockStale(holder, now());
    if (!stale) {
      return { ok: false, code: "D007", holderPid: holder.pid };
    }
    try {
      fs.removeSync(path);
    } catch (error) {
      throw new ExportLockIoError(`清理过期锁 ${path} 失败`, error);
    }
    void startedAt;
  }

  const record: ExportLockRecord = { pid, startedAt: now() };
  try {
    fs.writeFileSync(path, `${JSON.stringify(record)}\n`);
  } catch (error) {
    throw new ExportLockIoError(`写锁 ${path} 失败`, error);
  }

  let released = false;
  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    const current = readLock(dir, fs);
    // 只删自己那把：pid + startedAt 都对上；锁已被抢走/已删则不动。
    if (current === null || current.pid !== record.pid || current.startedAt !== record.startedAt) {
      return;
    }
    try {
      fs.removeSync(path);
    } catch {
      // 释放失败不向上抛：调用方 finally 里已无补救手段；残留锁按 600s 过期可自愈。
    }
  };

  return { ok: true, record, release };
}
